// /api/companies/:companyId/imports/... — Excel / CSV ile ürün ve envanter içe aktarma.
// Yetki company_id bazlıdır (üyelik her istekte kontrol edilir; üye değilse 404). Görüntüleme: tüm üyeler.
// Yükleme, eşleme, uygulama, geri alma, iptal: yalnızca owner/admin.
import express, { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { HttpError, errorBody, validate } from '../http.js';
import { canManage, findMembership } from '../company/service.js';
import { LIMITS, SpreadsheetError, readSpreadsheet } from '../spreadsheet/files.js';
import { PRODUCT_FIELDS } from '../spreadsheet/mapping.js';
import { audit } from '../audit.js';

/**
 * @param {{ db: any, importer: ReturnType<typeof import('../spreadsheet/importer.js').createImporter>, uploadLimit?: number, ai?: any, aiLimiter?: Function }} deps
 */
export function spreadsheetRouter({ db, importer, uploadLimit = 30, ai = null, aiLimiter = (_req, _res, next) => next() }) {
  const r = Router();
  const c = Router({ mergeParams: true });

  r.use(
    '/companies/:companyId/imports',
    requireAuth,
    async (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      const m = await findMembership(db, req.params.companyId, req.user.id);
      if (!m) throw new HttpError(404, 'Firma bulunamadı.', 'COMPANY_NOT_FOUND');
      req.company = { id: m.companyId, role: m.role };
      next();
    },
    c,
  );

  const manager = (req, _res, next) => {
    if (!canManage(req.company.role)) throw new HttpError(403, 'Bu işlem için firma yöneticisi yetkisi gerekir.', 'COMPANY_FORBIDDEN');
    next();
  };
  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: uploadLimit,
    keyGenerator: (req) => `import:${req.user.id}`,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: errorBody(429, 'Çok fazla dosya yüklendi. Lütfen biraz sonra tekrar deneyin.', 'RATE_LIMITED'),
  });
  const notFound = () => new HttpError(404, 'İçe aktarma bulunamadı.');
  const conflict = (status) => new HttpError(409, `Bu işlem içe aktarmanın şu anki durumunda yapılamaz (${status}).`, 'INVALID_STATE');
  // Ayrıntılar (ör. önizlemeden sonra değişen ürünler) alan bazlı hata listesi olarak döner
  const failure = (out) => {
    const fields = out.details?.length ? Object.fromEntries(out.details.map((d, i) => [d.line ? `satır ${d.line}` : d.name || `kayıt ${i + 1}`, d.message])) : undefined;
    return new HttpError(out.code === 'IMPORT_HAS_ERRORS' || out.code === 'LIMIT_REACHED' ? 422 : 409, out.error, out.code, fields);
  };

  c.get('/fields', (_req, res) => {
    res.json({ fields: PRODUCT_FIELDS.map(({ key, label }) => ({ key, label })), limits: { maxBytes: LIMITS.maxBytes, maxRows: LIMITS.maxRows, maxCols: LIMITS.maxCols } });
  });

  c.get('/', async (req, res) => {
    res.json({ imports: await importer.history(req.company.id) });
  });

  // Dosya yükleme: gövde dosyanın kendisidir (application/octet-stream); ad X-File-Name başlığında (encodeURIComponent).
  c.post(
    '/',
    manager,
    uploadLimiter,
    express.raw({ type: () => true, limit: LIMITS.maxBytes }),
    async (req, res) => {
      let fileName = '';
      try {
        fileName = decodeURIComponent(String(req.get('x-file-name') || '')).replace(/[\\/\r\n\u0000]/g, '_').slice(0, 255);
      } catch {
        fileName = '';
      }
      if (!fileName) throw new HttpError(400, 'Dosya adı eksik.', 'VALIDATION_ERROR');
      const sheet = typeof req.query.sheet === 'string' && req.query.sheet.length <= 100 ? req.query.sheet : null;
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      let table;
      try {
        table = await readSpreadsheet(body, fileName, { sheetName: sheet });
      } catch (err) {
        if (err instanceof SpreadsheetError) {
          await audit(db, { companyId: req.company.id, userId: req.user.id, action: 'import.rejected', targetType: 'file', detail: { fileName, code: err.code } });
          throw new HttpError(err.code === 'FILE_TOO_LARGE' ? 413 : 400, err.message, err.code);
        }
        throw err;
      }
      const job = await importer.createPreview({ companyId: req.company.id, userId: req.user.id, fileName, table });
      res.status(201).json({ import: job });
    },
  );

  c.get('/:id', async (req, res) => {
    const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(String(req.query.offset ?? '0'), 10) || 0));
    const job = await importer.get(req.company.id, req.params.id, { offset });
    if (!job) throw notFound();
    res.json({ import: job });
  });

  c.put('/:id/mapping', manager, async (req, res) => {
    const { mapping, defaultCurrency } = validate(
      z.object({
        mapping: z.record(z.string().max(300), z.string().max(40).nullable()),
        // Dosyada para birimi yoksa fiyatlı satırlara uygulanır; boş / null = kaldır, gönderilmezse önceki seçim korunur
        defaultCurrency: z.string().trim().toUpperCase().regex(/^([A-Z]{3})?$/, 'Para birimi 3 harfli kod olmalı (ör. USD, EUR, TRY).').nullable().optional(),
      }),
      req.body,
    );
    const out = await importer.remap(req.company.id, req.params.id, req.user.id, mapping, defaultCurrency);
    if (!out) throw notFound();
    if (out.conflict) throw conflict(out.conflict);
    if (out.invalid) throw new HttpError(400, out.invalid.join(' '), 'INVALID_MAPPING');
    res.json({ import: out.job });
  });

  // AI eşleme önerisi (isteğe bağlı): yalnızca başlıklar + 5 örnek satır gönderilir; öneri doğrulanıp önizleme yeniden hesaplanır
  c.post('/:id/ai-mapping', manager, aiLimiter, async (req, res) => {
    if (!ai) throw new HttpError(503, 'AI şu anda kullanılamıyor. Sütunları listeden elle eşleyebilirsiniz.', 'AI_NOT_CONFIGURED');
    const t = await importer.tableOf(req.company.id, req.params.id);
    if (!t) throw notFound();
    if (t.status !== 'preview') throw conflict(t.status);
    let suggestion;
    try {
      suggestion = await ai.suggestMapping(t.table.headers, t.table.rows);
    } catch (err) {
      await audit(db, { companyId: req.company.id, userId: req.user.id, action: 'ai.mapping_failed', targetType: 'import', targetId: req.params.id, detail: { error: String(err?.message || '').slice(0, 300) } });
      throw new HttpError(502, `AI önerisi alınamadı: ${String(err?.message || 'bilinmeyen hata').slice(0, 200)} Sütunları elle eşleyebilirsiniz.`, 'AI_FAILED');
    }
    const out = await importer.remap(req.company.id, req.params.id, req.user.id, suggestion.mapping);
    if (!out) throw notFound();
    if (out.conflict) throw conflict(out.conflict);
    if (out.invalid) throw new HttpError(422, out.invalid.join(' '), 'INVALID_MAPPING');
    await audit(db, { companyId: req.company.id, userId: req.user.id, action: 'ai.mapping', targetType: 'import', targetId: req.params.id, detail: { source: suggestion.source, rejected: suggestion.rejected } });
    res.json({ import: out.job, mappingSource: suggestion.source, rejected: suggestion.rejected });
  });

  c.post('/:id/apply', manager, async (req, res) => {
    const out = await importer.apply(req.company.id, req.params.id, req.user.id);
    if (!out) throw notFound();
    if (out.conflict) throw conflict(out.conflict);
    if (out.error) throw failure(out);
    res.json({ import: out.job });
  });

  c.post('/:id/rollback', manager, async (req, res) => {
    const out = await importer.rollback(req.company.id, req.params.id, req.user.id);
    if (!out) throw notFound();
    if (out.conflict) throw conflict(out.conflict);
    if (out.error) throw failure(out);
    res.json({ import: out.job });
  });

  c.delete('/:id', manager, async (req, res) => {
    const out = await importer.discard(req.company.id, req.params.id, req.user.id);
    if (!out) throw notFound();
    if (out.conflict) throw conflict(out.conflict);
    res.json({ ok: true });
  });

  return r;
}

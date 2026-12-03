// Microsoft OneDrive / Excel bağlantısı.
//   GET  /api/oauth/microsoft/callback            Microsoft'un yönlendirdiği adres (oturum + tek kullanımlık state + PKCE)
//   /api/companies/:companyId/microsoft/...         durum (tüm üyeler); bağlama, dosyalar, eşitleme, çakışma çözümü (owner/admin)
// Belirteç hiçbir yanıtta yer almaz. Firma her istekte üyelikten belirlenir (üye değilse 404).
import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { HttpError, validate } from '../http.js';
import { canManage, findMembership } from '../company/service.js';
import { pkcePair } from '../mail/gmail.js';
import { GraphError, isGraphId } from '../integrations/microsoft/graph.js';
import { REPORT_TYPES } from '../spreadsheet/reports.js';
import { audit } from '../audit.js';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** Graph / eşitleme hatası → anlaşılır HTTP hatası */
export function graphHttpError(err) {
  if (!(err instanceof GraphError)) return err;
  if (err.reconnect || err.code === 'RECONNECT') return new HttpError(409, err.message || 'Microsoft hesabını yeniden bağlayın.', 'MICROSOFT_RECONNECT');
  const map = { NOT_CONNECTED: [409, 'MICROSOFT_NOT_CONNECTED'], NOT_FOUND: [404, 'FILE_NOT_FOUND'], FILE_TOO_LARGE: [413, 'FILE_TOO_LARGE'], NAME_EXISTS: [409, 'NAME_EXISTS'], BAD_ID: [400, 'VALIDATION_ERROR'], NOT_XLSX: [400, 'UNSUPPORTED_TYPE'], NOT_FILE: [400, 'UNSUPPORTED_TYPE'], UNKNOWN_REPORT: [404, 'UNKNOWN_REPORT'], NO_ETAG: [409, 'INVALID_STATE'] };
  if (map[err.code]) return new HttpError(map[err.code][0], err.message, map[err.code][1]);
  if (err.code && /^[A-Z_]+$/.test(err.code) && !err.status) return new HttpError(400, err.message, err.code); // dosya doğrulama hataları
  if (err.retryable) return new HttpError(503, `${err.message} Lütfen biraz sonra tekrar deneyin.`, 'MICROSOFT_UNAVAILABLE');
  return new HttpError(502, err.message, 'MICROSOFT_ERROR');
}

/**
 * @param {{ db: any, cipher: any, ms: any, service: ReturnType<typeof import('../integrations/microsoft/service.js').createMicrosoftService> | null }} deps
 */
export function microsoftRouter({ db, cipher, ms, service }) {
  const r = Router();
  const c = Router({ mergeParams: true });
  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      throw graphHttpError(err);
    }
  };

  // ---- OAuth dönüşü ----
  r.get('/oauth/microsoft/callback', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    const fail = (reason) => res.redirect(303, `/#ms-oauth=error&reason=${encodeURIComponent(reason)}`);
    const { code, state, error } = req.query;
    if (!req.user) return fail('session');
    if (typeof state !== 'string' || state.length > 200) return fail('state');
    const st = await db.oAuthState.findUnique({ where: { stateHash: sha256(state) } });
    if (st) await db.oAuthState.delete({ where: { id: st.id } }).catch(() => {}); // tek kullanımlık
    if (!st || st.provider !== 'microsoft' || st.expiresAt < new Date() || st.userId !== req.user.id) return fail('state');
    if (error) return fail(error === 'access_denied' || error === 'consent_required' ? 'denied' : 'microsoft');
    if (typeof code !== 'string' || !ms?.configured || !cipher || !service) return fail('config');
    const m = await findMembership(db, st.companyId, req.user.id);
    if (!m || !canManage(m.role)) return fail('forbidden');
    try {
      const verifier = cipher.decrypt(st.codeVerifier, `oauth:${st.companyId}`).v;
      const tokens = await ms.exchangeCode({ code, codeVerifier: verifier });
      const account = await ms.me({ refreshToken: tokens.refreshToken });
      if (!account.id) return fail('exchange');
      await service.saveConnection(st.companyId, req.user.id, { refreshToken: tokens.refreshToken, scopes: tokens.scopes, account });
    } catch (err) {
      await audit(db, { companyId: st.companyId, userId: req.user.id, action: 'microsoft.connect_failed', detail: { error: String(err?.message || '').slice(0, 300) } });
      return fail(err?.code === 'SCOPES' ? 'scopes' : err?.code === 'NO_REFRESH_TOKEN' ? 'no_refresh_token' : 'exchange');
    }
    res.redirect(303, '/#ms-oauth=connected');
  });

  r.use(
    '/companies/:companyId/microsoft',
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
  const available = (_req, _res, next) => {
    if (!ms?.configured || !cipher || !service) throw new HttpError(503, 'Microsoft OneDrive bağlantısı şu anda kullanılamıyor. Lütfen daha sonra tekrar deneyin veya EasyHustle destek ekibine yazın.', 'MICROSOFT_NOT_CONFIGURED');
    next();
  };

  c.get('/', async (req, res) => {
    const st = service ? await service.status(req.company.id) : { connection: null, workbooks: [] };
    res.json({ available: Boolean(ms?.configured && cipher && service), canManage: canManage(req.company.role), ...st });
  });

  c.post('/connect', manager, available, async (req, res) => {
    const body = validate(z.object({ loginHint: z.string().trim().max(254).optional().default('') }), req.body);
    const state = randomBytes(32).toString('base64url');
    const { verifier, challenge } = pkcePair();
    await db.oAuthState.deleteMany({ where: { OR: [{ expiresAt: { lt: new Date() } }, { userId: req.user.id, provider: 'microsoft' }] } });
    await db.oAuthState.create({
      data: { provider: 'microsoft', stateHash: sha256(state), companyId: req.company.id, userId: req.user.id, codeVerifier: cipher.encrypt({ v: verifier }, `oauth:${req.company.id}`), expiresAt: new Date(Date.now() + 10 * 60_000) },
    });
    res.json({ url: ms.authUrl({ state, codeChallenge: challenge, loginHint: body.loginHint || undefined }) });
  });

  c.delete('/connection', manager, available, async (req, res) => {
    await service.disconnect(req.company.id, req.user.id);
    // Microsoft'ta tek uygulama için belirteç iptal uç noktası yok: kullanıcı izni hesabından da kaldırabilir.
    res.json({ ok: true, note: 'Bağlantı kaldırıldı. İsterseniz Microsoft hesabınızın "Uygulamalar ve hizmetler" sayfasından EasyHustle iznini de kaldırabilirsiniz.' });
  });

  c.get('/files', manager, available, wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
    res.json({ files: await service.search(req.company.id, q) });
  }));

  const LinkSchema = z.discriminatedUnion('direction', [
    z.object({ direction: z.literal('import'), driveId: z.string().refine(isGraphId, 'Geçersiz dosya.'), itemId: z.string().refine(isGraphId, 'Geçersiz dosya.'), sheetName: z.string().trim().max(100).optional().nullable() }),
    z.object({ direction: z.literal('export'), reportType: z.enum(REPORT_TYPES, { error: 'Geçersiz rapor türü.' }), params: z.record(z.string(), z.unknown()).optional().default({}), fileName: z.string().trim().min(1).max(120).optional() }),
  ]);

  c.post('/workbooks', manager, available, wrap(async (req, res) => {
    const d = validate(LinkSchema, req.body);
    const w = d.direction === 'import' ? await service.linkImport(req.company.id, req.user.id, d) : await service.createExport(req.company.id, req.user.id, d);
    res.status(201).json({ workbook: w });
  }));

  c.post('/workbooks/:id/sync', manager, available, wrap(async (req, res) => {
    const out = await service.sync(req.company.id, req.user.id, req.params.id);
    if (!out) throw new HttpError(404, 'Bağlı çalışma kitabı bulunamadı.');
    if (out.busy) throw new HttpError(409, out.status === 'conflict' ? 'Bu dosyada çözülmemiş bir çakışma var; önce nasıl devam edileceğini seçin.' : 'Bu dosya şu anda eşitleniyor.', out.status === 'conflict' ? 'SYNC_CONFLICT' : 'SYNC_IN_PROGRESS');
    if (out.conflict) return res.status(409).json({ error: out.conflict.message, code: 'SYNC_CONFLICT', conflict: out.conflict, workbook: out.workbook });
    res.json(out);
  }));

  c.post('/workbooks/:id/resolve', manager, available, wrap(async (req, res) => {
    const { action } = validate(z.object({ action: z.enum(['copy', 'overwrite', 'keep'], { error: 'Seçim "copy", "overwrite" veya "keep" olmalı.' }) }), req.body);
    const out = await service.resolve(req.company.id, req.user.id, req.params.id, action);
    if (!out) throw new HttpError(404, 'Bağlı çalışma kitabı bulunamadı.');
    if (out.busy) throw new HttpError(409, 'Bu dosyada çözülecek bir çakışma yok.', 'INVALID_STATE');
    if (out.conflict) return res.status(409).json({ error: out.conflict.message, code: 'SYNC_CONFLICT', conflict: out.conflict, workbook: out.workbook });
    res.json(out);
  }));

  c.delete('/workbooks/:id', manager, async (req, res) => {
    if (!service || !(await service.unlink(req.company.id, req.user.id, req.params.id))) throw new HttpError(404, 'Bağlı çalışma kitabı bulunamadı.');
    res.json({ ok: true });
  });

  return r;
}

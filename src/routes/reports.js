// /api/companies/:companyId/exports, /templates, /orders — dışa aktarma, şablonlar ve siparişler.
// Yetki company_id bazlıdır (üye değilse 404). Dışa aktarma / şablon / sipariş listesi: tüm üyeler.
// Sipariş oluşturma ve iptal: yalnızca owner/admin.
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { HttpError, errorBody, validate } from '../http.js';
import { canManage, findMembership } from '../company/service.js';
import { audit } from '../audit.js';
import { REPORTS, computeReport } from '../spreadsheet/reports.js';
import { renderCsv, renderProductTemplate, renderWorkbook, verifyWorkbook } from '../spreadsheet/workbook.js';
import { PRODUCT_FIELDS } from '../spreadsheet/mapping.js';
import { OrderSchema } from '../orders/service.js';

/** Raporun Türkçe açıklaması — AI metni değil, backend'in seçilen rapor ve parametrelerden ürettiği metin. */
export function describeReport(report) {
  const p = report.params || {};
  const parts = [report.title];
  if (p.from || p.to) parts.push(`${p.from || '…'} – ${p.to || '…'}`);
  if (p.customer) parts.push(`müşteri: ${p.customer}`);
  if (p.category) parts.push(`kategori: ${p.category}`);
  if (p.threshold !== null && p.threshold !== undefined) parts.push(`stok ≤ ${p.threshold}`);
  if (p.lowStockThreshold !== null && p.lowStockThreshold !== undefined) parts.push(`düşük stok eşiği ${p.lowStockThreshold}`);
  if (p.year) parts.push(String(p.year));
  if (p.includeCancelled) parts.push('iptaller dahil');
  return parts.join(' · ');
}

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Content-Disposition: ASCII yedek ad + UTF-8 ad (RFC 6266). */
function attachment(res, name, type) {
  const ascii = name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '_');
  res.set({
    'Content-Type': type,
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
}

/** Sorgu parametreleri → rapor parametreleri (tip dönüşümü; asıl doğrulama rapor şemasında). */
function paramsFromQuery(q) {
  const out = {};
  for (const [k, v] of Object.entries(q)) {
    if (k === 'format' || typeof v !== 'string' || v.length > 200) continue;
    if (v === 'true' || v === 'false') out[k] = v === 'true';
    else if (/^-?\d+(\.\d+)?$/.test(v) && !['from', 'to'].includes(k)) out[k] = Number(v);
    else out[k] = v;
  }
  return out;
}

/**
 * @param {{ db: any, orders: ReturnType<typeof import('../orders/service.js').createOrderService>, exportLimit?: number, now?: () => Date, ai?: any, aiLimiter?: Function }} deps
 */
export function reportsRouter({ db, orders, exportLimit = 120, now = () => new Date(), ai = null, aiLimiter = (_req, _res, next) => next() }) {
  const r = Router();
  const membership = async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const m = await findMembership(db, req.params.companyId, req.user.id);
    if (!m) throw new HttpError(404, 'Firma bulunamadı.', 'COMPANY_NOT_FOUND');
    req.company = { id: m.companyId, role: m.role };
    next();
  };
  const manager = (req, _res, next) => {
    if (!canManage(req.company.role)) throw new HttpError(403, 'Bu işlem için firma yöneticisi yetkisi gerekir.', 'COMPANY_FORBIDDEN');
    next();
  };
  const exportLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: exportLimit,
    keyGenerator: (req) => `export:${req.user.id}`,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: errorBody(429, 'Çok fazla dışa aktarma isteği. Lütfen biraz sonra tekrar deneyin.', 'RATE_LIMITED'),
  });
  const base = '/companies/:companyId';

  // ---- Dışa aktarma ----
  r.get(`${base}/exports`, requireAuth, membership, (_req, res) => {
    res.json({ reports: Object.entries(REPORTS).map(([type, d]) => ({ type, title: d.title, description: d.description })) });
  });

  r.get(`${base}/exports/:type`, requireAuth, membership, exportLimiter, async (req, res) => {
    const format = req.query.format === 'csv' ? 'csv' : req.query.format === 'json' ? 'json' : 'xlsx';
    let report;
    try {
      report = await computeReport(db, req.company.id, req.params.type, paramsFromQuery(req.query), { now: now() });
    } catch (err) {
      if (err.code === 'UNKNOWN_REPORT') throw new HttpError(404, 'Bilinmeyen rapor türü.', 'UNKNOWN_REPORT');
      if (err.code === 'INVALID_PARAMS') throw new HttpError(400, err.message, 'INVALID_PARAMS');
      throw err;
    }
    const company = await db.company.findUnique({ where: { id: req.company.id }, select: { name: true } });
    await audit(db, { companyId: req.company.id, userId: req.user.id, action: 'export.download', targetType: 'report', targetId: report.type, detail: { format, params: report.params, rows: report.sheets.map((s) => s.rows.length) } });
    if (format === 'json') return res.json({ report: { type: report.type, title: report.title, params: report.params, summary: report.summary, sheets: report.sheets.map((s) => ({ name: s.name, columns: s.columns.map(({ key, header, type }) => ({ key, header, type })), rows: s.rows.slice(0, 500), rowCount: s.rows.length })) } });
    const day = report.generatedAt.toISOString().slice(0, 10);
    if (format === 'csv') {
      attachment(res, `EasyHustle-${report.title}-${day}.csv`, 'text/csv; charset=utf-8');
      return res.send(renderCsv(report));
    }
    const buf = await renderWorkbook(report, { companyName: company?.name || '' });
    await verifyWorkbook(buf, report); // backend değerleriyle uyuşmayan dosya teslim edilmez
    attachment(res, `EasyHustle-${report.title}-${day}.xlsx`, XLSX_TYPE);
    res.send(buf);
  });

  // ---- AI rapor asistanı: doğal dil → rapor tanımı (AI) → hesap + dosya (backend) ----
  r.post(`${base}/reports/assistant`, requireAuth, membership, aiLimiter, async (req, res) => {
    const { request } = validate(z.object({ request: z.string({ error: 'İstek zorunludur.' }).trim().min(3, 'İsteğinizi biraz daha ayrıntılı yazın.').max(500, 'İstek en fazla 500 karakter olabilir.') }), req.body);
    if (!ai) throw new HttpError(503, 'AI şu anda kullanılamıyor. Raporları listeden seçebilirsiniz.', 'AI_NOT_CONFIGURED');
    const today = now().toISOString().slice(0, 10);
    let spec;
    try {
      spec = await ai.reportSpec(request, { today });
    } catch (err) {
      await audit(db, { companyId: req.company.id, userId: req.user.id, action: 'ai.report_failed', detail: { error: String(err?.message || '').slice(0, 300) } });
      throw new HttpError(502, `AI isteği yorumlayamadı: ${String(err?.message || 'bilinmeyen hata').slice(0, 200)}`, 'AI_FAILED');
    }
    await audit(db, { companyId: req.company.id, userId: req.user.id, action: 'ai.report', targetType: 'report', targetId: spec.ok ? spec.type : null, detail: { request: request.slice(0, 200), ok: spec.ok, params: spec.params ?? null, reason: spec.reason ?? null } });
    if (!spec.ok) throw new HttpError(422, spec.reason, 'REPORT_NOT_SUPPORTED');
    // Bütün sayılar backend'de hesaplanır; AI'nın ürettiği hiçbir tutar kullanılmaz
    let report;
    try {
      report = await computeReport(db, req.company.id, spec.type, spec.params, { now: now() });
    } catch (err) {
      if (err.code === 'INVALID_PARAMS') throw new HttpError(422, `AI geçersiz rapor parametresi önerdi: ${err.message}`, 'INVALID_PARAMS');
      throw err;
    }
    const qs = new URLSearchParams(Object.entries(report.params).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => [k, String(v)]));
    res.json({
      report: {
        type: report.type,
        title: report.title,
        params: report.params,
        description: describeReport(report),
        summary: report.summary,
        sheets: report.sheets.map((s) => ({ name: s.name, columns: s.columns.map(({ key, header, type }) => ({ key, header, type })), rows: s.rows.slice(0, 50), rowCount: s.rows.length })),
        downloadUrl: `api/companies/${req.company.id}/exports/${report.type}${qs.toString() ? `?${qs}` : ''}`,
      },
    });
  });

  // ---- Şablonlar ----
  r.get(`${base}/templates/products`, requireAuth, membership, async (_req, res) => {
    attachment(res, 'EasyHustle-urun-sablonu.xlsx', XLSX_TYPE);
    res.send(await renderProductTemplate(PRODUCT_FIELDS));
  });

  // ---- Siparişler ----
  r.get(`${base}/orders`, requireAuth, membership, async (req, res) => {
    res.json({ orders: await orders.list(req.company.id) });
  });

  r.post(`${base}/orders`, requireAuth, membership, manager, async (req, res) => {
    const data = validate(OrderSchema, req.body);
    const out = await orders.create(req.company.id, req.user.id, data);
    if (out.invalid) throw new HttpError(400, 'Sipariş kalemlerini kontrol edin.', 'VALIDATION_ERROR', out.invalid);
    res.status(201).json(out);
  });

  r.post(`${base}/orders/from-proforma/:proformaId`, requireAuth, membership, manager, async (req, res) => {
    const out = await orders.fromProforma(req.company.id, req.user.id, req.params.proformaId);
    if (!out) throw new HttpError(404, 'Proforma bulunamadı.');
    if (out.conflict) throw new HttpError(409, out.conflict, 'INVALID_STATE');
    res.status(201).json(out);
  });

  r.post(`${base}/orders/:orderId/cancel`, requireAuth, membership, manager, async (req, res) => {
    validate(z.object({}).passthrough(), req.body);
    const out = await orders.cancel(req.company.id, req.user.id, req.params.orderId);
    if (!out) throw new HttpError(404, 'Sipariş bulunamadı.');
    if (out.conflict) throw new HttpError(409, out.conflict, 'INVALID_STATE');
    res.json({ ok: true });
  });

  return r;
}

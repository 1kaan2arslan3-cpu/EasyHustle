// /api/status, /api/analyze, /api/draft-email — talep analizi ve e-posta taslağı (ana ekran).
//
// Analiz e-posta otomasyonuyla ORTAK yoldan yapılır: kullanıcının firmasının kayıtlı ürünleri (buildCompanyAiContext)
// → satış temsilcisinin extract adımı (AI; yoksa kural tabanlı) → assessRequest (firma ürün süzgeci + envanter kararı).
// Demo kataloğu (public/data/catalog.json) burada KULLANILMAZ; yalnızca sunucusuz statik demoda tarayıcıda okunur.
import { Router } from 'express';
import { z } from 'zod';
import { draftEmailWithAI, isAiConfigured, MODEL } from '../ai.js';
import { analyzeRequestDemo, draftEmailTemplate, parseFrom } from '../../public/js/demo-analyzer.js';
import { requireAuth } from '../auth.js';
import { validate } from '../http.js';
import { buildCompanyAiContext, ensureCompanyForUser } from '../company/service.js';
import { assessRequest } from '../mail/evaluate.js';
import { instructionsBlock } from '../mail/responder.js';
import { normalizeRequest } from '../mail/service.js';

// ---- Giriş doğrulama ----------------------------------------------------------------
// Taslak isteği arayüzün kendi ürettiği yapıları taşır; şablon/AI'ın kullandığı alanlar zorunlu ve tipli,
// diğer alanlar korunur (looseObject). Bozuk veri 500 yerine 400 VALIDATION_ERROR alır.

const text = (max) => z.string().max(max);
const optText = (max) => text(max).nullable().optional();

const RequestSchema = z.object({
  from: text(500).optional().default(''),
  subject: text(500).optional().default(''),
  body: z.string({ error: 'Talep metni zorunludur.' }).max(50_000, 'Talep metni en fazla 50.000 karakter olabilir.'),
});

const AnalyzeSchema = RequestSchema.extend({
  body: RequestSchema.shape.body.refine((s) => s.trim().length > 0, 'Talep metni boş olamaz.'),
});

const AnalysisSchema = z.looseObject({
  customer: z.looseObject({ company: optText(300), contactName: optText(300), email: optText(300) }).nullable().optional(),
  items: z.array(z.looseObject({ requestedText: text(2000), productCode: optText(50) })).max(200),
  incoterm: optText(20),
  destination: optText(300),
  paymentTerms: optText(500),
  deadline: optText(200),
  urgency: optText(20),
  missingInfo: z.array(text(1000)).max(100).optional().default([]),
});

const QuoteLineSchema = z.looseObject({
  code: text(50),
  name: text(300),
  unit: text(30),
  quantity: z.number().finite().nonnegative(),
  unitPrice: z.number().finite(),
  total: z.number().finite(),
  quantityAssumed: z.boolean().optional(),
});

const QuoteSchema = z.looseObject({
  currency: text(10),
  incoterm: text(20),
  lines: z.array(QuoteLineSchema).max(200),
  subtotal: z.number().finite(),
  extraDiscountPercent: z.number().finite().min(0).max(100),
  extraDiscountAmount: z.number().finite(),
  total: z.number().finite(),
  leadTimeDays: z.number().finite().nullable().optional(),
});

const SettingsSchema = z.looseObject({
  companyName: text(200),
  contactName: text(200),
  email: optText(254),
  phone: optText(50),
  validityDays: z.number().int().min(1).max(365),
  defaultPaymentTerms: optText(300),
});

const DraftSchema = z.object({
  request: RequestSchema,
  analysis: AnalysisSchema,
  quote: QuoteSchema,
  settings: SettingsSchema,
});

/** AI yokken / hata verince: kural tabanlı analiz firmanın ürünleriyle yapılır ve AI talebiyle aynı biçime çevrilir. */
function demoRequest(input, products) {
  const a = analyzeRequestDemo(input, { products });
  return normalizeRequest({
    language: 'tr',
    intent: 'quote_request',
    replyNeeded: true,
    summary: a.summary,
    customer: { name: a.customer.contactName, company: a.customer.company, country: a.customer.country, address: null },
    items: a.items.map((i) => ({ requestedText: i.requestedText, productId: i.productCode, quantity: i.quantity, unit: i.unit })),
    priceRequested: true,
    proformaRequested: /proforma|\bPI\b/i.test(`${input.subject}\n${input.body}`),
    incoterm: a.incoterm,
    destination: a.destination,
    paymentRequest: a.paymentTerms,
    deadline: { text: a.deadline, date: null },
    urgencyStated: a.urgency === 'yüksek',
    specialNotes: a.salesNotes,
    confidence: 0.5,
  });
}

/** Ortak değerlendirme → ana ekranın beklediği analiz biçimi (+ teklif için firmanın ürün listesi). */
function analysisOut({ request, evaluation, context, sender, source, warning }) {
  const alts = (row) => (row.alternatives?.length ? [`Alternatif: ${row.alternatives.map((a) => (a.sku ? `${a.name} (${a.sku})` : a.name)).join(', ')}`] : []);
  const notes = (row) => [...Object.values(row.checks || {}).filter((c) => c && c.ok !== true && c.note).map((c) => c.note), ...alts(row)].join(' · ') || null;
  return {
    source,
    ...(warning ? { warning } : {}),
    language: request.language,
    decision: evaluation.decision,
    customer: { company: request.customer.company, contactName: request.customer.name || sender.name, email: sender.email, country: request.customer.country, city: null },
    summary: request.summary,
    items: evaluation.items.map((r) => ({ requestedText: r.requestedText, productCode: r.productId, productName: r.productName, sku: r.sku, quantity: r.quantity, unit: r.unit || '', note: notes(r) })),
    incoterm: request.incoterm,
    destination: request.destination || request.deliveryAddress,
    paymentTerms: request.paymentRequest,
    deadline: evaluation.deadline.text,
    urgency: request.urgencyStated ? 'yüksek' : 'normal',
    proformaRequested: request.proformaRequested,
    missingInfo: evaluation.missingFromCustomer,
    salesNotes: [
      ...evaluation.blocking.map((b) => `Karşılanamıyor: ${b}`),
      ...evaluation.companyReview.map((c) => `Yetkili kontrolü: ${c}`),
      ...request.specialNotes,
    ],
    incoterms: evaluation.usedData.salesTerms.incoterms,
    products: context.products.map((p) => ({
      id: p.id,
      name: p.name,
      sku: p.sku ?? null,
      unit: p.unit ?? null,
      unitPrice: p.unitPrice ?? null,
      currency: p.currency ?? null,
      minOrderQty: p.minOrderQty ?? null,
      stockQuantity: p.stockQuantity ?? null,
      productionCapacity: p.productionCapacity ?? null,
      leadTimeDays: p.leadTimeDays ?? null,
    })),
  };
}

/**
 * @param {{ db: any, agent: any, email: any, verification: any, aiLimiter: Function, now?: () => Date }} deps
 *   agent: e-posta otomasyonunun satış temsilcisi (AI yoksa null → kural tabanlı)
 */
export function aiRouter({ db, agent, email, verification, aiLimiter, now = () => new Date() }) {
  const r = Router();

  r.get('/status', (_req, res) => {
    const ai = isAiConfigured();
    res.json({
      mode: ai ? 'ai' : 'demo',
      model: ai ? MODEL : null,
      auth: true,
      mailDelivery: email.delivers,
      verificationTtlHours: verification.ttlHours,
      resendCooldownSeconds: verification.cooldownSeconds,
    });
  });

  r.post('/analyze', requireAuth, aiLimiter, async (req, res) => {
    const input = validate(AnalyzeSchema, req.body);
    // Yalnızca kullanıcının kendi firmasının verisi (firma izolasyonu: başka firmanın ürünü bağlama girmez)
    const { company } = await ensureCompanyForUser(db, req.user.id);
    const context = await buildCompanyAiContext(db, company.id);
    const sender = parseFrom(input.from);
    const at = now();
    const mail = { companyId: company.id, id: null, fromAddress: sender.email || '', fromName: sender.name, subject: input.subject, textBody: input.body, receivedAt: at, createdAt: at, attachments: [] };
    let request = null;
    let source = 'demo';
    let warning;
    if (agent) {
      try {
        request = normalizeRequest(await agent.extract({ context, history: [], email: mail }));
        source = 'ai';
      } catch (err) {
        console.error('[analyze] AI hatası:', err?.message);
        warning = 'AI analizi başarısız oldu, kural tabanlı analiz kullanıldı.';
      }
    }
    if (!request) request = demoRequest(input, context.products);
    const evaluation = assessRequest({ request, context, email: mail, now: at });
    res.json(analysisOut({ request, evaluation, context, sender, source, warning }));
  });

  r.post('/draft-email', requireAuth, aiLimiter, async (req, res) => {
    const payload = validate(DraftSchema, req.body);
    if (!isAiConfigured()) return res.json(draftEmailTemplate(payload));
    try {
      const { company } = await ensureCompanyForUser(db, req.user.id);
      const companyInstructions = instructionsBlock({ instructions: company.salesTerms?.aiInstructions });
      res.json(await draftEmailWithAI(payload, { companyInstructions }));
    } catch (err) {
      console.error('[draft-email] AI hatası:', err?.message);
      res.json({ ...draftEmailTemplate(payload), warning: 'AI taslağı başarısız oldu, şablon kullanıldı.' });
    }
  });

  return r;
}

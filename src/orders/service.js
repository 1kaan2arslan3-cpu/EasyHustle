// Satış siparişleri — gerçek satış verisi (raporların kaynağı). Proformadan, elle veya (ileride) içe aktarmayla oluşur.
// Tutarlar her zaman backend'de hesaplanır: satır toplamı = miktar × birim fiyat (kuruş yuvarlaması), sipariş toplamı = satırlar.
import { z } from 'zod';
import { audit } from '../audit.js';

export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const MAX_LINES = 200;

const text = (max) => z.string().trim().max(max).optional().default('');
export const OrderSchema = z.object({
  orderDate: z
    .string({ error: 'Sipariş tarihi zorunludur.' })
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Tarih YYYY-AA-GG biçiminde olmalı.')
    .refine((s) => !Number.isNaN(new Date(`${s}T00:00:00Z`).getTime()), 'Geçerli bir tarih girin.'),
  customerName: text(200),
  customerCompany: text(200),
  customerEmail: z.union([z.literal(''), z.string().trim().toLowerCase().pipe(z.email('Geçerli bir e-posta girin.'))]).optional().default(''),
  country: text(100),
  currency: z.string({ error: 'Para birimi zorunludur.' }).trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Para birimi 3 harfli kod olmalı (ör. USD).'),
  notes: text(2000),
  status: z.enum(['confirmed', 'delivered']).optional().default('confirmed'),
  lines: z
    .array(
      z.object({
        productId: z.string().max(64).optional().nullable(),
        sku: text(64),
        name: text(300),
        quantity: z.coerce.number({ error: 'Miktar sayı olmalı.' }).positive('Miktar sıfırdan büyük olmalı.').max(1e9),
        unit: text(30),
        unitPrice: z.coerce.number({ error: 'Birim fiyat sayı olmalı.' }).min(0, 'Birim fiyat negatif olamaz.').max(1e9),
      }),
    )
    .min(1, 'En az bir kalem girin.')
    .max(MAX_LINES, `En fazla ${MAX_LINES} kalem girilebilir.`),
});

const dec = (n) => String(round2(n));
const num = (d) => (d === null || d === undefined ? null : Number(d));

export function orderOut(o) {
  return {
    id: o.id,
    number: o.number,
    source: o.source,
    proformaId: o.proformaId,
    status: o.status,
    orderDate: o.orderDate.toISOString().slice(0, 10),
    customerName: o.customerName,
    customerCompany: o.customerCompany,
    customerEmail: o.customerEmail,
    country: o.country,
    currency: o.currency,
    total: num(o.total),
    notes: o.notes,
    createdAt: o.createdAt.toISOString(),
    lines: (o.lines || []).map((l) => ({ id: l.id, productId: l.productId, sku: l.sku, name: l.name, quantity: num(l.quantity), unit: l.unit, unitPrice: num(l.unitPrice), total: num(l.total) })),
  };
}

/** @param {{ db: any, now?: () => Date }} deps */
export function createOrderService({ db, now = () => new Date() }) {
  async function nextNumberCreate(companyId, orderDate, data) {
    const year = orderDate.getUTCFullYear();
    for (let attempt = 0; attempt < 5; attempt++) {
      const count = await db.order.count({ where: { companyId, number: { startsWith: `SO-${year}-` } } });
      const number = `SO-${year}-${String(count + 1 + attempt).padStart(4, '0')}`;
      try {
        return await db.order.create({ data: { ...data, companyId, number }, include: { lines: true } });
      } catch (err) {
        if (err?.code === 'P2002') continue;
        throw err;
      }
    }
    throw new Error('Sipariş numarası ayrılamadı.');
  }

  /**
   * Elle sipariş. Ürün kimliği verilen kalemler firmanın ürünü olmalı; ad / SKU boşsa üründen alınır.
   * @returns {Promise<{ order: any } | { invalid: Record<string,string> }>}
   */
  async function create(companyId, userId, input, { source = 'manual', proformaId = null } = {}) {
    const ids = [...new Set(input.lines.map((l) => l.productId).filter(Boolean))];
    const products = ids.length ? await db.product.findMany({ where: { companyId, id: { in: ids } } }) : [];
    const byId = new Map(products.map((p) => [p.id, p]));
    const invalid = {};
    const lines = input.lines.map((l, i) => {
      const p = l.productId ? byId.get(l.productId) : null;
      if (l.productId && !p) invalid[`lines.${i}.productId`] = 'Ürün bulunamadı.';
      const name = l.name || p?.name || '';
      if (!name) invalid[`lines.${i}.name`] = 'Kalem adı zorunludur.';
      const total = round2(l.quantity * l.unitPrice);
      return { companyId, productId: p?.id ?? null, sku: l.sku || p?.sku || null, name, quantity: String(l.quantity), unit: l.unit || p?.unit || null, unitPrice: String(l.unitPrice), total: dec(total), _total: total };
    });
    if (Object.keys(invalid).length) return { invalid };
    const total = round2(lines.reduce((s, l) => s + l._total, 0));
    const orderDate = new Date(`${input.orderDate}T00:00:00Z`);
    const order = await nextNumberCreate(companyId, orderDate, {
      source,
      proformaId,
      status: input.status || 'confirmed',
      orderDate,
      customerName: input.customerName || null,
      customerCompany: input.customerCompany || null,
      customerEmail: input.customerEmail || null,
      country: input.country || null,
      currency: input.currency,
      total: dec(total),
      notes: input.notes || null,
      createdByUserId: userId,
      lines: { create: lines.map(({ _total, ...l }) => l) },
    });
    await audit(db, { companyId, userId, action: 'order.create', targetType: 'order', targetId: order.id, detail: { number: order.number, source, total, currency: order.currency } });
    return { order: orderOut(order) };
  }

  /** Gönderilmiş / taslak proformadan sipariş (proforma başına bir sipariş). Tutarlar proforma verisinden yeniden hesaplanır. */
  async function fromProforma(companyId, userId, proformaId) {
    const pf = await db.proforma.findFirst({ where: { id: proformaId, companyId } });
    if (!pf) return null;
    if (pf.status === 'void') return { conflict: 'Bu proforma iptal edilmiş.' };
    const existing = await db.order.findFirst({ where: { companyId, proformaId, status: { not: 'cancelled' } }, select: { number: true } });
    if (existing) return { conflict: `Bu proformadan zaten sipariş oluşturulmuş (${existing.number}).` };
    const d = pf.data || {};
    const lines = (d.lines || []).map((l) => ({ name: String(l.description || '').slice(0, 300), quantity: Number(l.quantity), unit: l.unit || '', unitPrice: Number(l.unitPrice), sku: '' }));
    if (d.freight?.amount) lines.push({ name: String(d.freight.label || 'Navlun').slice(0, 300), quantity: 1, unit: '', unitPrice: Number(d.freight.amount), sku: '' });
    const parsed = OrderSchema.safeParse({
      orderDate: now().toISOString().slice(0, 10),
      customerName: d.buyer?.contact || d.buyer?.name || '',
      customerCompany: d.buyer?.name || '',
      customerEmail: d.buyer?.email || '',
      country: d.buyer?.country || '',
      currency: pf.currency,
      notes: `Proforma ${pf.number}`,
      lines,
    });
    if (!parsed.success) return { conflict: `Proforma verisi siparişe çevrilemedi: ${parsed.error.issues[0]?.message}` };
    const out = await create(companyId, userId, parsed.data, { source: 'proforma', proformaId: pf.id });
    if (out.order && Math.abs(out.order.total - Number(pf.total)) > 0.005) {
      // Proforma toplamıyla tutmuyorsa sipariş geçerli sayılmaz
      await db.order.delete({ where: { id: out.order.id } });
      return { conflict: 'Proforma toplamı doğrulanamadı; sipariş oluşturulmadı.' };
    }
    return out;
  }

  async function list(companyId, { limit = 500 } = {}) {
    const rows = await db.order.findMany({ where: { companyId }, orderBy: [{ orderDate: 'desc' }, { number: 'desc' }], take: limit, include: { lines: true } });
    return rows.map(orderOut);
  }

  async function cancel(companyId, userId, orderId) {
    const { count } = await db.order.updateMany({ where: { id: orderId, companyId, status: { not: 'cancelled' } }, data: { status: 'cancelled' } });
    if (!count) {
      const o = await db.order.findFirst({ where: { id: orderId, companyId }, select: { status: true } });
      return o ? { conflict: 'Sipariş zaten iptal edilmiş.' } : null;
    }
    await audit(db, { companyId, userId, action: 'order.cancel', targetType: 'order', targetId: orderId });
    return { ok: true };
  }

  return { create, fromProforma, list, cancel };
}

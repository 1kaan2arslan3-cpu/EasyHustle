// Rapor tanımları — TÜM hesaplamalar burada (backend) yapılır. Excel dosyası yalnızca bu sonuçların biçimli halidir;
// dosyadaki formüllerin kayıtlı sonuçları da bu değerlerdir ve dışa aktarımdan önce yeniden okunup doğrulanır (workbook.js).
// AI (4. aşama) yalnızca buradaki rapor türlerinden birini ve parametrelerini seçebilir; hesap yapmaz.
import { z } from 'zod';
import { PRODUCT_FIELDS } from './mapping.js';
import { round2 } from '../money.js';

const num = (d) => (d === null || d === undefined ? null : Number(d));
const label = (key) => PRODUCT_FIELDS.find((f) => f.key === key).label;
const ym = (d) => d.toISOString().slice(0, 7);

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tarih YYYY-AA-GG olmalı.');
const monthStr = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Ay YYYY-AA olmalı.');

/** Toplamları para birimine göre (kuruş yuvarlamasıyla) hesaplar. */
export function sumByCurrency(rows, valueKey, currencyKey = 'currency') {
  const out = {};
  for (const r of rows) {
    const v = r[valueKey];
    if (v === null || v === undefined || !r[currencyKey]) continue;
    out[r[currencyKey]] = round2((out[r[currencyKey]] || 0) + v);
  }
  return out;
}

const productColumns = [
  { key: 'name', header: label('name'), type: 'text', width: 34 },
  { key: 'sku', header: label('sku'), type: 'text', width: 16 },
  { key: 'description', header: label('description'), type: 'text', width: 30 },
  { key: 'category', header: label('category'), type: 'text', width: 16 },
  { key: 'unit', header: label('unit'), type: 'text', width: 10 },
  { key: 'unitPrice', header: label('unitPrice'), type: 'money', currencyKey: 'currency', width: 14 },
  { key: 'currency', header: label('currency'), type: 'text', width: 10 },
  { key: 'minOrderQty', header: label('minOrderQty'), type: 'number', width: 14 },
  { key: 'stockQuantity', header: label('stockQuantity'), type: 'number', width: 12 },
  { key: 'productionCapacity', header: label('productionCapacity'), type: 'number', width: 16 },
  { key: 'leadTimeDays', header: label('leadTimeDays'), type: 'int', width: 16 },
  { key: 'leadTime', header: label('leadTime'), type: 'text', width: 18 },
  { key: 'dimensions', header: label('dimensions'), type: 'text', width: 16 },
  { key: 'packaging', header: label('packaging'), type: 'text', width: 20 },
  { key: 'isActive', header: label('isActive'), type: 'text', width: 12 },
];

const productRow = (p) => ({
  id: p.id,
  name: p.name,
  sku: p.sku || '',
  description: p.description || '',
  category: p.category || '',
  unit: p.unit || '',
  unitPrice: num(p.unitPrice),
  currency: p.currency || '',
  minOrderQty: num(p.minOrderQty),
  stockQuantity: num(p.stockQuantity),
  productionCapacity: num(p.productionCapacity),
  leadTimeDays: p.leadTimeDays ?? null,
  leadTime: p.leadTime || '',
  dimensions: p.dimensions || '',
  packaging: p.packaging || '',
  isActive: p.isActive ? 'aktif' : 'pasif',
});

const loadProducts = (db, companyId, where = {}) => db.product.findMany({ where: { companyId, ...where }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });

/** Düşük stok kuralı: eşik verilmişse stok ≤ eşik; verilmemişse stok ≤ 0 veya stok < minimum sipariş. Stok bilinmiyorsa düşük sayılmaz. */
export function isLowStock(p, threshold = null) {
  if (p.stockQuantity === null || p.stockQuantity === undefined) return false;
  if (threshold !== null && threshold !== undefined) return p.stockQuantity <= threshold;
  return p.stockQuantity <= 0 || (p.minOrderQty !== null && p.minOrderQty !== undefined && p.stockQuantity < p.minOrderQty);
}

// ---- Rapor tanımları -------------------------------------------------------------------------------------

export const REPORTS = {
  products: {
    title: 'Ürün listesi',
    description: 'Tüm ürünler (yeniden içe aktarılabilir biçimde).',
    params: z.object({ includeInactive: z.boolean().optional().default(true) }),
    async compute(db, companyId, p) {
      const rows = (await loadProducts(db, companyId, p.includeInactive ? {} : { isActive: true })).map(productRow);
      return { sheets: [{ name: 'Ürünler', columns: productColumns, rows }], summary: { products: rows.length } };
    },
  },

  priceList: {
    title: 'Fiyat listesi',
    description: 'Aktif ve fiyatı kayıtlı ürünler.',
    params: z.object({ category: z.string().trim().max(100).optional().default('') }),
    async compute(db, companyId, p) {
      const rows = (await loadProducts(db, companyId, { isActive: true, unitPrice: { not: null }, ...(p.category ? { category: p.category } : {}) })).map(productRow);
      const columns = ['name', 'sku', 'category', 'unit', 'unitPrice', 'currency', 'minOrderQty', 'leadTimeDays', 'dimensions', 'packaging'].map((k) => productColumns.find((c) => c.key === k));
      return { sheets: [{ name: 'Fiyat listesi', columns, rows }], summary: { products: rows.length } };
    },
  },

  inventory: {
    title: 'Envanter raporu',
    description: 'Stok, değer (stok × birim fiyat) ve para birimine göre toplam envanter değeri.',
    params: z.object({ lowStockThreshold: z.number().min(0).nullable().optional().default(null) }),
    async compute(db, companyId, p) {
      const rows = (await loadProducts(db, companyId, { isActive: true })).map(productRow).map((r) => ({
        ...r,
        value: r.stockQuantity !== null && r.unitPrice !== null ? round2(r.stockQuantity * r.unitPrice) : null,
        lowStock: isLowStock(r, p.lowStockThreshold) ? 'Düşük' : '',
      }));
      const columns = [
        ...['name', 'sku', 'unit'].map((k) => productColumns.find((c) => c.key === k)),
        { key: 'stockQuantity', header: 'Stok', type: 'number', width: 12 },
        { key: 'unitPrice', header: 'Birim fiyat', type: 'money', currencyKey: 'currency', width: 14 },
        { key: 'currency', header: 'Para birimi', type: 'text', width: 10 },
        { key: 'value', header: 'Envanter değeri', type: 'money', currencyKey: 'currency', width: 18, formula: { op: 'multiply', of: ['stockQuantity', 'unitPrice'] } },
        { key: 'productionCapacity', header: 'Üretim kapasitesi', type: 'number', width: 16 },
        { key: 'leadTimeDays', header: 'Üretim süresi (gün)', type: 'int', width: 16 },
        { key: 'lowStock', header: 'Stok durumu', type: 'text', width: 12 },
      ];
      const totals = sumByCurrency(rows, 'value');
      return {
        sheets: [{ name: 'Envanter', columns, rows, totals: { byCurrency: 'currency', sum: ['value'] } }],
        summary: { products: rows.length, lowStock: rows.filter((r) => r.lowStock).length, inventoryValue: totals, unknownStock: rows.filter((r) => r.stockQuantity === null).length },
      };
    },
  },

  lowStock: {
    title: 'Düşük stok raporu',
    description: 'Stoğu eşik değerin altında (veya minimum siparişin altında / sıfır) olan ürünler.',
    params: z.object({ threshold: z.number().min(0).nullable().optional().default(null) }),
    async compute(db, companyId, p) {
      const rows = (await loadProducts(db, companyId, { isActive: true }))
        .map(productRow)
        .filter((r) => isLowStock(r, p.threshold))
        .sort((a, b) => a.stockQuantity - b.stockQuantity || a.name.localeCompare(b.name, 'tr'));
      const columns = ['name', 'sku', 'unit', 'stockQuantity', 'minOrderQty', 'productionCapacity', 'leadTimeDays'].map((k) => productColumns.find((c) => c.key === k));
      return { sheets: [{ name: 'Düşük stok', columns, rows }], summary: { products: rows.length, threshold: p.threshold } };
    },
  },

  orders: {
    title: 'Müşteri sipariş raporu',
    description: 'Siparişler ve kalemleri (iptal edilenler hariç).',
    params: z.object({ from: dateStr.optional(), to: dateStr.optional(), customer: z.string().trim().max(200).optional().default(''), includeCancelled: z.boolean().optional().default(false) }),
    async compute(db, companyId, p) {
      const where = { companyId, ...(p.includeCancelled ? {} : { status: { not: 'cancelled' } }) };
      if (p.from || p.to) where.orderDate = { ...(p.from ? { gte: new Date(`${p.from}T00:00:00Z`) } : {}), ...(p.to ? { lte: new Date(`${p.to}T23:59:59Z`) } : {}) };
      let orders = await db.order.findMany({ where, orderBy: [{ orderDate: 'asc' }, { number: 'asc' }], include: { lines: true } });
      if (p.customer) {
        const q = p.customer.toLocaleLowerCase('tr');
        orders = orders.filter((o) => [o.customerName, o.customerCompany, o.customerEmail].some((v) => String(v || '').toLocaleLowerCase('tr').includes(q)));
      }
      const STATUS = { confirmed: 'Onaylandı', delivered: 'Teslim edildi', cancelled: 'İptal' };
      const orderRows = orders.map((o) => ({
        number: o.number,
        orderDate: o.orderDate,
        customer: o.customerCompany || o.customerName || '',
        email: o.customerEmail || '',
        country: o.country || '',
        status: STATUS[o.status] || o.status,
        lineCount: o.lines.length,
        total: round2(o.lines.reduce((s, l) => s + round2(Number(l.quantity) * Number(l.unitPrice)), 0)),
        storedTotal: num(o.total),
        currency: o.currency,
      }));
      // Kayıtlı sipariş toplamı kalemlerden yeniden hesaplanan tutarla aynı olmalı
      const mismatch = orderRows.filter((r) => Math.abs(r.total - r.storedTotal) > 0.005).map((r) => r.number);
      if (mismatch.length) throw new Error(`Sipariş toplamları doğrulanamadı: ${mismatch.join(', ')}`);
      const lineRows = orders.flatMap((o) =>
        o.lines.map((l) => ({ number: o.number, orderDate: o.orderDate, customer: o.customerCompany || o.customerName || '', sku: l.sku || '', name: l.name, quantity: num(l.quantity), unit: l.unit || '', unitPrice: num(l.unitPrice), total: round2(Number(l.quantity) * Number(l.unitPrice)), currency: o.currency })),
      );
      return {
        sheets: [
          {
            name: 'Siparişler',
            columns: [
              { key: 'number', header: 'Sipariş no', type: 'text', width: 14 },
              { key: 'orderDate', header: 'Tarih', type: 'date', width: 12 },
              { key: 'customer', header: 'Müşteri', type: 'text', width: 30 },
              { key: 'email', header: 'E-posta', type: 'text', width: 26 },
              { key: 'country', header: 'Ülke', type: 'text', width: 14 },
              { key: 'status', header: 'Durum', type: 'text', width: 14 },
              { key: 'lineCount', header: 'Kalem', type: 'int', width: 8 },
              { key: 'total', header: 'Toplam', type: 'money', currencyKey: 'currency', width: 16 },
              { key: 'currency', header: 'Para birimi', type: 'text', width: 10 },
            ],
            rows: orderRows,
            totals: { byCurrency: 'currency', sum: ['total'] },
          },
          {
            name: 'Kalemler',
            columns: [
              { key: 'number', header: 'Sipariş no', type: 'text', width: 14 },
              { key: 'orderDate', header: 'Tarih', type: 'date', width: 12 },
              { key: 'customer', header: 'Müşteri', type: 'text', width: 26 },
              { key: 'sku', header: 'SKU', type: 'text', width: 14 },
              { key: 'name', header: 'Ürün', type: 'text', width: 32 },
              { key: 'quantity', header: 'Miktar', type: 'number', width: 10 },
              { key: 'unit', header: 'Birim', type: 'text', width: 8 },
              { key: 'unitPrice', header: 'Birim fiyat', type: 'money', currencyKey: 'currency', width: 14 },
              { key: 'total', header: 'Tutar', type: 'money', currencyKey: 'currency', width: 16, formula: { op: 'multiply', of: ['quantity', 'unitPrice'] } },
              { key: 'currency', header: 'Para birimi', type: 'text', width: 10 },
            ],
            rows: lineRows,
            totals: { byCurrency: 'currency', sum: ['total'] },
          },
        ],
        summary: { orders: orderRows.length, totals: sumByCurrency(orderRows, 'total') },
      };
    },
  },

  monthlySales: {
    title: 'Aylık satış karşılaştırması',
    description: 'Aylara ve para birimine göre sipariş sayısı, satış toplamı ve önceki aya göre değişim.',
    params: z.object({ from: monthStr.optional(), to: monthStr.optional() }),
    async compute(db, companyId, p, { now = new Date() } = {}) {
      const to = p.to || ym(now);
      const from = p.from || ym(new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 12, 1)));
      if (from > to) throw Object.assign(new Error('Başlangıç ayı bitiş ayından sonra olamaz.'), { code: 'INVALID_PARAMS' });
      const start = new Date(`${from}-01T00:00:00Z`);
      const end = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)), 1));
      const orders = await db.order.findMany({ where: { companyId, status: { not: 'cancelled' }, orderDate: { gte: start, lt: end } }, include: { lines: true } });
      const months = [];
      for (let d = new Date(start); d < end; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) months.push(ym(d));
      // Tek geçişte para birimi + ay kovaları (her kova için tüm siparişleri yeniden taramak yerine)
      const buckets = new Map();
      for (const o of orders) {
        const k = `${o.currency}|${ym(o.orderDate)}`;
        const b = buckets.get(k) ?? buckets.set(k, { count: 0, sum: 0 }).get(k);
        b.count++;
        b.sum += o.lines.reduce((t, l) => t + round2(Number(l.quantity) * Number(l.unitPrice)), 0);
      }
      const currencies = [...new Set(orders.map((o) => o.currency))].sort();
      const rows = [];
      for (const currency of currencies) {
        let prev = null;
        for (const month of months) {
          const b = buckets.get(`${currency}|${month}`);
          const total = b ? round2(b.sum) : 0;
          rows.push({ month, currency, orders: b?.count ?? 0, total, change: prev === null || prev === 0 ? null : Math.round(((total - prev) / prev) * 10_000) / 10_000 });
          prev = total;
        }
      }
      return {
        sheets: [
          {
            name: 'Aylık satış',
            columns: [
              { key: 'month', header: 'Ay', type: 'text', width: 10 },
              { key: 'currency', header: 'Para birimi', type: 'text', width: 10 },
              { key: 'orders', header: 'Sipariş sayısı', type: 'int', width: 14 },
              { key: 'total', header: 'Satış toplamı', type: 'money', currencyKey: 'currency', width: 18 },
              { key: 'change', header: 'Önceki aya göre', type: 'percent', width: 16 },
            ],
            rows,
            totals: { byCurrency: 'currency', sum: ['total', 'orders'] },
          },
        ],
        summary: { from, to, totals: sumByCurrency(rows, 'total'), orders: orders.length },
      };
    },
  },

  proformas: {
    title: 'Proforma raporu',
    description: 'Oluşturulan proformalar (iptal edilenler hariç).',
    params: z.object({ from: dateStr.optional(), to: dateStr.optional() }),
    async compute(db, companyId, p) {
      const where = { companyId, status: { not: 'void' } };
      if (p.from || p.to) where.createdAt = { ...(p.from ? { gte: new Date(`${p.from}T00:00:00Z`) } : {}), ...(p.to ? { lte: new Date(`${p.to}T23:59:59Z`) } : {}) };
      const list = await db.proforma.findMany({ where, orderBy: { createdAt: 'asc' }, select: { number: true, createdAt: true, status: true, currency: true, total: true, data: true, sentAt: true } });
      const rows = list.map((pf) => ({ number: pf.number, date: pf.createdAt, customer: pf.data?.buyer?.name || '', status: pf.status === 'sent' ? 'Gönderildi' : 'Taslak', sentAt: pf.sentAt, total: num(pf.total), currency: pf.currency }));
      return {
        sheets: [
          {
            name: 'Proformalar',
            columns: [
              { key: 'number', header: 'Proforma no', type: 'text', width: 16 },
              { key: 'date', header: 'Tarih', type: 'date', width: 12 },
              { key: 'customer', header: 'Müşteri', type: 'text', width: 30 },
              { key: 'status', header: 'Durum', type: 'text', width: 12 },
              { key: 'sentAt', header: 'Gönderim', type: 'date', width: 12 },
              { key: 'total', header: 'Toplam', type: 'money', currencyKey: 'currency', width: 16 },
              { key: 'currency', header: 'Para birimi', type: 'text', width: 10 },
            ],
            rows,
            totals: { byCurrency: 'currency', sum: ['total'] },
          },
        ],
        summary: { proformas: rows.length, totals: sumByCurrency(rows, 'total') },
      };
    },
  },

  businessSummary: {
    title: 'İşletme özeti',
    description: 'Envanter değeri, yıllık satış, açık siparişler ve proformalar — para birimine göre.',
    params: z.object({ year: z.number().int().min(2000).max(2100).optional() }),
    async compute(db, companyId, p, { now = new Date() } = {}) {
      const year = p.year || now.getUTCFullYear();
      const inv = await REPORTS.inventory.compute(db, companyId, { lowStockThreshold: null });
      const yearOrders = await db.order.findMany({ where: { companyId, status: { not: 'cancelled' }, orderDate: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) } }, include: { lines: true } });
      const orderRows = yearOrders.map((o) => ({ currency: o.currency, total: round2(o.lines.reduce((s, l) => s + round2(Number(l.quantity) * Number(l.unitPrice)), 0)), open: o.status === 'confirmed' }));
      const pfs = await db.proforma.findMany({ where: { companyId, status: 'sent', createdAt: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) } }, select: { currency: true, total: true } });
      const pfRows = pfs.map((x) => ({ currency: x.currency, total: num(x.total) }));
      const sales = sumByCurrency(orderRows, 'total');
      const open = sumByCurrency(orderRows.filter((r) => r.open), 'total');
      const quoted = sumByCurrency(pfRows, 'total');
      const currencies = [...new Set([...Object.keys(inv.summary.inventoryValue), ...Object.keys(sales), ...Object.keys(quoted)])].sort();
      const rows = currencies.map((c) => ({
        currency: c,
        inventoryValue: inv.summary.inventoryValue[c] ?? 0,
        sales: sales[c] ?? 0,
        orders: orderRows.filter((r) => r.currency === c).length,
        openOrders: open[c] ?? 0,
        proformas: pfRows.filter((r) => r.currency === c).length,
        proformaTotal: quoted[c] ?? 0,
      }));
      return {
        sheets: [
          {
            name: `Özet ${year}`,
            columns: [
              { key: 'currency', header: 'Para birimi', type: 'text', width: 12 },
              { key: 'inventoryValue', header: 'Envanter değeri', type: 'money', currencyKey: 'currency', width: 18 },
              { key: 'sales', header: `${year} satış`, type: 'money', currencyKey: 'currency', width: 18 },
              { key: 'orders', header: 'Sipariş sayısı', type: 'int', width: 14 },
              { key: 'openOrders', header: 'Teslim bekleyen', type: 'money', currencyKey: 'currency', width: 18 },
              { key: 'proformas', header: 'Gönderilen proforma', type: 'int', width: 18 },
              { key: 'proformaTotal', header: 'Proforma toplamı', type: 'money', currencyKey: 'currency', width: 18 },
            ],
            rows,
          },
        ],
        summary: { year, products: inv.summary.products, lowStock: inv.summary.lowStock, inventoryValue: inv.summary.inventoryValue, sales, openOrders: open, proformaTotal: quoted },
      };
    },
  },
};

export const REPORT_TYPES = Object.keys(REPORTS);

/**
 * Raporu hesaplar. Parametreler rapora özgü şemayla doğrulanır.
 * @returns {Promise<{ type: string, title: string, params: any, generatedAt: Date, sheets: any[], summary: any }>}
 */
export async function computeReport(db, companyId, type, rawParams = {}, { now = new Date() } = {}) {
  const def = REPORTS[type];
  if (!def) throw Object.assign(new Error('Bilinmeyen rapor türü.'), { code: 'UNKNOWN_REPORT' });
  const parsed = def.params.safeParse(rawParams ?? {});
  if (!parsed.success) throw Object.assign(new Error(parsed.error.issues.map((i) => i.message).join(' ')), { code: 'INVALID_PARAMS' });
  const out = await def.compute(db, companyId, parsed.data, { now });
  return { type, title: def.title, params: parsed.data, generatedAt: now, ...out };
}

// Proforma fatura (ön fatura): veri, doğrulama ve PDF.
// - Tutarlar yalnızca backend'de, kayıtlı birim fiyat × miktar ile hesaplanır; PDF üretilmeden önce yeniden doğrulanır.
// - Zorunlu ticari bilgi (fiyat, miktar, alıcı, teslim şekli, ödeme koşulu, gerekirse navlun) eksikse proforma ÜRETİLMEZ.
// - Belge resmi fatura / e-fatura değildir; PDF'te açıkça belirtilir.
import { createRequire } from 'node:module';
import PDFDocument from 'pdfkit';
import { FREIGHT_INCOTERMS } from './evaluate.js';

const require = createRequire(import.meta.url);
const FONT = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf');
const FONT_BOLD = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf');

const round2 = (n) => Math.round(n * 100) / 100;
const PAYMENT_LABELS = { tt: 'T/T', advance: 'Peşin / Advance', lc: 'L/C', cad: 'CAD / D/P', da: 'D/A', open_account: 'Açık hesap / Open account', card: 'Kredi kartı / Card', other: 'Diğer / Other' };

export class ProformaError extends Error {
  constructor(reasons) {
    super(`Proforma oluşturulamadı: ${reasons.join('; ')}`);
    this.name = 'ProformaError';
    this.reasons = reasons;
  }
}

/** Proforma için zorunlu bilgiler hazır mı? (Eksik bilgiyle proforma üretilmez.) */
export function proformaReadiness({ evaluation, request, company, salesTerms, freight = null }) {
  const reasons = [];
  if (evaluation.decision !== 'fulfillable' || !evaluation.quote) reasons.push('Talep envantere tam uygun değil');
  else if (evaluation.quote.lines.length !== (evaluation.items || []).length) reasons.push('Tüm kalemler fiyatlandırılamadı');
  if (!company?.name) reasons.push('Satıcı firma adı kayıtlı değil');
  if (!(request.customer?.company || request.customer?.name)) reasons.push('Alıcı adı / firması bilinmiyor');
  if (evaluation.incoterm?.ok !== true) reasons.push('Teslim şekli (Incoterm) doğrulanmadı');
  if (!salesTerms?.paymentTerms) reasons.push('Ödeme koşulları kayıtlı değil');
  const inco = evaluation.incoterm?.requested;
  if (inco && FREIGHT_INCOTERMS.has(inco) && (freight == null || !(freight >= 0))) reasons.push(`${inco} için navlun bedeli kayıtlı değil (yetkili girmelidir)`);
  return { ready: reasons.length === 0, reasons };
}

/**
 * @param {{ number: string, date: Date, company: any, bankAccounts: any[], request: any, evaluation: any, customerEmail: string, freight?: number|null }} p
 */
export function buildProformaData({ number, date, company, bankAccounts = [], request, evaluation, customerEmail, freight = null }) {
  const terms = company.salesTerms || {};
  const logistics = company.logistics || {};
  const quote = evaluation.quote;
  const inco = evaluation.incoterm?.requested || null;
  const freightApplies = inco && FREIGHT_INCOTERMS.has(inco);
  const lines = quote.lines.map((l, i) => {
    const item = evaluation.items.find((x) => x.productId === l.productId) || {};
    const used = evaluation.usedData?.products?.[l.productId] || {};
    return {
      no: i + 1,
      description: l.name + (l.sku ? ` (${l.sku})` : ''),
      dimensions: used.dimensions || null,
      packaging: used.packaging || null,
      quantity: l.quantity,
      unit: l.unit || '',
      unitPrice: l.unitPrice,
      total: round2(l.quantity * l.unitPrice),
      leadTimeDays: item.checks?.leadTime?.days ?? used.leadTimeDays ?? null,
    };
  });
  const subtotal = round2(lines.reduce((s, l) => s + l.total, 0));
  const freightAmount = freightApplies ? round2(Number(freight)) : null;
  const validUntil = new Date(date.getTime() + (company.validityDays || 30) * 86_400_000);
  const leadDays = lines.map((l) => l.leadTimeDays).filter((d) => d != null);
  return {
    number,
    date: date.toISOString().slice(0, 10),
    validUntil: validUntil.toISOString().slice(0, 10),
    currency: quote.currency,
    seller: {
      name: company.name,
      address: [company.address, company.city, company.country].filter(Boolean).join(', ') || null,
      phone: company.phone || null,
      email: company.email || null,
      website: company.website || null,
      taxNumber: company.taxNumber || null,
    },
    buyer: {
      name: request.customer?.company || request.customer?.name,
      contact: request.customer?.company && request.customer?.name ? request.customer.name : null,
      email: customerEmail,
      address: request.customer?.address || request.deliveryAddress || null,
      country: request.customer?.country || null,
    },
    lines,
    subtotal,
    freight: freightApplies ? { amount: freightAmount, label: `Navlun / Freight (${inco})` } : null,
    grandTotal: round2(subtotal + (freightAmount ?? 0)),
    terms: {
      delivery: inco ? `${inco}${request.destination ? ` ${request.destination}` : ''}` : null,
      payment: terms.paymentTerms || null,
      paymentMethods: (terms.paymentMethods || []).map((k) => PAYMENT_LABELS[k] || k).join(', ') || null,
      production: leadDays.length ? `${Math.max(...leadDays)} gün / days` : terms.productionTime || null,
      origin: terms.originCountry || company.country || null,
      packaging: [...new Set(lines.map((l) => l.packaging).filter(Boolean))].join('; ') || logistics.packagingType || null,
    },
    bank: bankAccounts
      .filter((b) => !b.currencies?.length || b.currencies.includes(quote.currency))
      .map((b) => ({ bankName: b.bankName, branchName: b.branchName || null, accountHolder: b.accountHolder, iban: b.iban || null, accountNumber: b.accountNumber || null, swiftBic: b.swiftBic || null, currencies: b.currencies || [] })),
    disclaimer: 'Bu belge proforma faturadır (ön fatura); resmi fatura veya e-fatura değildir. / This is a proforma invoice, not a commercial or tax invoice.',
  };
}

/** PDF'ten önce tutarları yeniden hesaplayıp doğrular. */
export function verifyProformaTotals(d) {
  const errors = [];
  for (const l of d.lines) {
    if (!(l.quantity > 0) || !(l.unitPrice >= 0)) errors.push(`${l.no}. kalem: geçersiz miktar/fiyat`);
    if (Math.abs(round2(l.quantity * l.unitPrice) - l.total) > 0.001) errors.push(`${l.no}. kalem tutarı hatalı`);
  }
  const sub = round2(d.lines.reduce((s, l) => s + l.total, 0));
  if (Math.abs(sub - d.subtotal) > 0.001) errors.push('Ara toplam hatalı');
  const grand = round2(sub + (d.freight?.amount ?? 0));
  if (Math.abs(grand - d.grandTotal) > 0.001) errors.push('Genel toplam hatalı');
  if (d.freight && !(d.freight.amount >= 0)) errors.push('Navlun bedeli geçersiz');
  if (!d.lines.length) errors.push('Kalem yok');
  if (errors.length) throw new ProformaError(errors);
  return true;
}

const money = (n, cur) => `${cur} ${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
const qty = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 4 });

/** @returns {Promise<Buffer>} */
export function renderProformaPdf(d, { logo = null } = {}) {
  verifyProformaTotals(d);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `Proforma ${d.number}`, Author: d.seller.name, Subject: 'Proforma Invoice' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.registerFont('R', FONT);
    doc.registerFont('B', FONT_BOLD);
    const W = doc.page.width - 80;
    const L = 40;
    const brand = '#1d4ed8';
    const muted = '#64748b';

    // Başlık
    let y = 40;
    if (logo && /^image\/(png|jpeg)$/.test(logo.mime)) {
      try {
        doc.image(logo.data, L, y, { fit: [90, 50] });
      } catch {
        /* logo çizilemezse atla */
      }
    }
    const sx = logo ? L + 100 : L;
    doc.font('B').fontSize(13).fillColor('#0f172a').text(d.seller.name, sx, y, { width: 260 });
    doc.font('R').fontSize(8).fillColor(muted);
    for (const s of [d.seller.address, [d.seller.phone, d.seller.email].filter(Boolean).join(' · '), d.seller.website, d.seller.taxNumber ? `Vergi No / Tax ID: ${d.seller.taxNumber}` : null].filter(Boolean)) doc.text(s, sx, doc.y, { width: 260 });
    doc.font('B').fontSize(16).fillColor(brand).text('PROFORMA INVOICE', L + W - 220, y, { width: 220, align: 'right' });
    doc.font('R').fontSize(8).fillColor(muted).text('Proforma Fatura (Ön Fatura)', L + W - 220, doc.y, { width: 220, align: 'right' });
    doc.font('R').fontSize(9).fillColor('#0f172a');
    doc.text(`No: ${d.number}`, L + W - 220, doc.y + 4, { width: 220, align: 'right' });
    doc.text(`Tarih / Date: ${d.date}`, L + W - 220, doc.y, { width: 220, align: 'right' });
    doc.text(`Geçerlilik / Valid until: ${d.validUntil}`, L + W - 220, doc.y, { width: 220, align: 'right' });
    y = Math.max(doc.y, 120) + 14;

    // Satıcı / Alıcı kutuları
    const box = (x, title, lines) => {
      doc.rect(x, y, W / 2 - 6, 78).strokeColor('#e2e8f0').stroke();
      doc.font('B').fontSize(8).fillColor(brand).text(title, x + 8, y + 7);
      doc.font('R').fontSize(8.5).fillColor('#0f172a');
      let ty = y + 20;
      for (const l of lines.filter(Boolean).slice(0, 5)) {
        doc.text(l, x + 8, ty, { width: W / 2 - 22, height: 11, ellipsis: true }); // tek satır; sığmazsa "…"
        ty += 11;
      }
    };
    box(L, 'SATICI / SELLER', [d.seller.name, d.seller.address, d.seller.email, d.seller.phone, d.seller.taxNumber ? `Tax ID: ${d.seller.taxNumber}` : null]);
    box(L + W / 2 + 6, 'ALICI / BUYER', [d.buyer.name, d.buyer.contact, d.buyer.address, d.buyer.country, d.buyer.email]);
    y += 92;

    // Kalemler tablosu
    const cols = [
      { k: 'no', t: '#', w: 22, a: 'left' },
      { k: 'description', t: 'Ürün / Description', w: W - 22 - 60 - 45 - 85 - 95, a: 'left' },
      { k: 'quantity', t: 'Miktar / Qty', w: 60, a: 'right' },
      { k: 'unit', t: 'Birim / Unit', w: 45, a: 'left' },
      { k: 'unitPrice', t: 'Birim fiyat / Unit price', w: 85, a: 'right' },
      { k: 'total', t: 'Tutar / Amount', w: 95, a: 'right' },
    ];
    const drawHeader = () => {
      doc.rect(L, y, W, 20).fill('#eff6ff');
      let x = L;
      doc.font('B').fontSize(7.5).fillColor('#1e3a8a');
      for (const c of cols) {
        doc.text(c.t, x + 4, y + 6, { width: c.w - 8, align: c.a });
        x += c.w;
      }
      y += 20;
    };
    drawHeader();
    doc.font('R').fontSize(8.5).fillColor('#0f172a');
    for (const l of d.lines) {
      const desc = [l.description, l.dimensions ? `Ölçü / Size: ${l.dimensions}` : null, l.packaging ? `Paketleme / Packing: ${l.packaging}` : null].filter(Boolean).join('\n');
      const h = Math.max(20, doc.heightOfString(desc, { width: cols[1].w - 8 }) + 10);
      if (y + h > doc.page.height - 200) {
        doc.addPage();
        y = 40;
        drawHeader();
        doc.font('R').fontSize(8.5).fillColor('#0f172a');
      }
      const vals = { no: String(l.no), description: desc, quantity: qty(l.quantity), unit: l.unit, unitPrice: money(l.unitPrice, d.currency), total: money(l.total, d.currency) };
      let x = L;
      for (const c of cols) {
        doc.text(vals[c.k], x + 4, y + 5, { width: c.w - 8, align: c.a });
        x += c.w;
      }
      y += h;
      doc.moveTo(L, y).lineTo(L + W, y).strokeColor('#e2e8f0').stroke();
    }

    // Toplamlar
    y += 8;
    const tx = L + W - 230;
    const totalRow = (label, value, bold = false) => {
      doc.font(bold ? 'B' : 'R').fontSize(bold ? 10 : 9).fillColor('#0f172a');
      doc.text(label, tx, y, { width: 130 });
      doc.text(value, tx + 130, y, { width: 100, align: 'right' });
      y += bold ? 16 : 13;
    };
    totalRow('Ara toplam / Subtotal', money(d.subtotal, d.currency));
    if (d.freight) totalRow(d.freight.label, money(d.freight.amount, d.currency));
    doc.moveTo(tx, y).lineTo(L + W, y).strokeColor('#0f172a').stroke();
    y += 4;
    totalRow('GENEL TOPLAM / GRAND TOTAL', money(d.grandTotal, d.currency), true);

    // Koşullar
    y += 10;
    doc.font('B').fontSize(9).fillColor(brand).text('KOŞULLAR / TERMS', L, y);
    y = doc.y + 4;
    const term = (label, value) => {
      if (!value) return;
      doc.font('B').fontSize(8.5).fillColor('#0f172a').text(`${label}: `, L, y, { continued: true });
      doc.font('R').text(String(value), { width: W });
      y = doc.y + 3;
    };
    term('Teslim şekli / Delivery terms', d.terms.delivery);
    term('Ödeme koşulları / Payment terms', d.terms.payment);
    term('Ödeme yöntemleri / Payment methods', d.terms.paymentMethods);
    term('Üretim süresi / Production time', d.terms.production);
    term('Menşei / Origin', d.terms.origin);
    term('Paketleme / Packing', d.terms.packaging);
    term('Geçerlilik / Validity', d.validUntil);

    // Banka bilgileri
    if (d.bank.length) {
      y += 6;
      if (y > doc.page.height - 160) {
        doc.addPage();
        y = 40;
      }
      doc.font('B').fontSize(9).fillColor(brand).text('BANKA BİLGİLERİ / BANK DETAILS', L, y);
      y = doc.y + 4;
      for (const b of d.bank) {
        term('Banka / Bank', [b.bankName, b.branchName].filter(Boolean).join(' – '));
        term('Hesap sahibi / Beneficiary', b.accountHolder);
        term('IBAN', b.iban ? b.iban.replace(/(.{4})/g, '$1 ').trim() : null);
        term('Hesap no / Account no', b.accountNumber);
        term('SWIFT / BIC', b.swiftBic);
        y += 4;
      }
    }

    // Alt bilgi
    doc.font('R').fontSize(7.5).fillColor(muted).text(d.disclaimer, L, doc.page.height - 60, { width: W, align: 'center' });
    doc.end();
  });
}

/**
 * Proforma numarası ayırır, PDF'i üretir ve saklar. Numara çakışmasında yeniden dener.
 * @returns {Promise<any>} Proforma kaydı
 */
export async function createProforma(db, { companyId, threadId, build, logo, userId = null, now = new Date() }) {
  const year = now.getUTCFullYear();
  for (let attempt = 0; attempt < 5; attempt++) {
    const count = await db.proforma.count({ where: { companyId, number: { startsWith: `PI-${year}-` } } });
    const number = `PI-${year}-${String(count + 1 + attempt).padStart(4, '0')}`;
    const data = build(number, now);
    const pdf = await renderProformaPdf(data, { logo });
    try {
      return await db.proforma.create({
        data: { companyId, threadId, number, currency: data.currency, total: String(data.grandTotal), data, pdf, createdByUserId: userId },
      });
    } catch (err) {
      if (err?.code === 'P2002' || /unique/i.test(String(err?.message))) continue;
      throw err;
    }
  }
  throw new Error('Proforma numarası ayrılamadı.');
}

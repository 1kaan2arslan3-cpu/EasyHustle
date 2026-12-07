// Envantere bağlı ticari karar (AI değil, backend verir).
// Her talep firmanın KAYITLI verisiyle karşılaştırılır: ürün var mı, fiyat kayıtlı mı, miktar stok + üretim kapasitesiyle
// karşılanabiliyor mu, ölçü/paketleme kayıtlı mı ve uyuyor mu, teslim şekli ve ödeme koşulu kabul ediliyor mu,
// üretim süresi müşterinin AÇIKÇA yazdığı son tarihe yetişiyor mu.
//
// Bilinmeyen (kayıtlı olmayan) her değer "unknown" sayılır; unknown asla "uygun" kabul edilmez.
//
// Karar:
//   fulfillable      → her şey kayıtlı ve uygun (otomatik gönderilebilir)
//   partial          → eksik müşteri bilgisi, bilinmeyen firma verisi veya kısmi kısıt (kesin kabul yok)
//   not_fulfillable  → ürün yok, stok/kapasite hiç yok veya hiçbir kalem karşılanamıyor

import { round2 } from '../money.js';

export const FREIGHT_INCOTERMS = new Set(['CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP']);
const DAY = 86_400_000;

/** Türkçe duyarsız karşılaştırma için: küçük harf + aksan/özel harf sadeleştirme */
export const fold = (s) =>
  String(s || '')
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c');

/** "70x140 cm" / "70 x 140" / "70*140" → [70, 140] (sıralı) */
export function dimensionNumbers(s) {
  return (String(s || '').replace(/,/g, '.').match(/\d+(?:\.\d+)?/g) || []).map(Number).sort((a, b) => a - b);
}

/** Ürünün kayıtlı ölçüsü: ölçü alanı, sektör alanları (dimensions/width/sizes) veya ürün adındaki NxN */
export function registeredDimensions(p) {
  if (p.dimensions) return p.dimensions;
  const specs = p.specs || {};
  for (const [k, v] of Object.entries(specs)) if (/ölçü|ebat|en \/|dimension|boyut/i.test(k) && v) return String(v);
  const m = String(p.name || '').match(/\d+(?:[.,]\d+)?\s*[x×*]\s*\d+(?:[.,]\d+)?(?:\s*[x×*]\s*\d+(?:[.,]\d+)?)?(?:\s*(?:cm|mm|m)\b)?/i);
  return m ? m[0] : null;
}

const sameDims = (a, b) => {
  const x = dimensionNumbers(a);
  const y = dimensionNumbers(b);
  return x.length > 0 && x.length === y.length && x.every((v, i) => Math.abs(v - y[i]) < 1e-9);
};

/** AI'ın bildirdiği son tarihi doğrular: ifade e-postada gerçekten geçmeli ve geçerli bir tarih olmalı. */
export function verifyDeadline(deadline, emailText) {
  const text = deadline?.text ? String(deadline.text).trim() : null;
  const iso = deadline?.date && /^\d{4}-\d{2}-\d{2}$/.test(deadline.date) ? deadline.date : null;
  if (!text || !fold(emailText).includes(fold(text))) return { text: null, date: null, note: text ? 'Son tarih ifadesi e-postada doğrulanamadı' : null };
  const date = iso ? new Date(`${iso}T23:59:59Z`) : null;
  return { text, date: date && !Number.isNaN(date.getTime()) ? date : null };
}

/**
 * Ortak satış değerlendirmesi — e-posta otomasyonu ve ana ekran ("Talebi analiz et") aynı yoldan geçer:
 * talepteki ürün kimlikleri yalnızca BU firmanın kayıtlı ürünleriyle sınırlanır (başka firmanın / uydurma kimlik
 * eşleşemez), ardından envanter kararı backend'de verilir.
 * @param {{ request: any, context: any, email: { textBody: string, subject: string }, now?: Date }} input
 */
export function assessRequest({ request, context, email, now = new Date() }) {
  const ids = new Set(context.products.map((p) => p.id));
  for (const it of request.items || []) {
    if (it.productId && !ids.has(it.productId)) it.productId = null;
    // AI eşleştiremediyse sistem kesin eşleşmeyi kendisi bulur: SKU kalemde geçiyor ya da ad birebir aynı (tekil olmalı)
    if (!it.productId) it.productId = exactProductMatch(context.products, it.requestedText)?.id ?? null;
  }
  return evaluateRequest({ request, context, email, now });
}

const words = (s) => fold(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 || (w.length === 2 && /\d/.test(w)));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasToken = (text, token) => new RegExp(`(^|[^a-z0-9])${escapeRe(token)}($|[^a-z0-9])`).test(text);

/** Kalem metninde SKU'su geçen ya da adı birebir aynı olan TEK ürün; birden fazla aday varsa null (tahmin yok). */
export function exactProductMatch(products, requestedText) {
  const t = fold(requestedText).trim();
  if (!t) return null;
  const hits = products.filter((p) => {
    const sku = fold(p.sku).trim();
    return (sku.length >= 3 && hasToken(t, sku)) || fold(p.name).trim() === t;
  });
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Metne göre ürün sıralaması: SKU geçiyorsa > ad aynen geçiyorsa > ortak ad/kategori kelimeleri. Yalnızca ön eleme ve
 * alternatif önerisi içindir; ticari karar her zaman evaluateRequest'te kayıtlı veriyle verilir.
 * @returns {{ p: any, score: number }[]} skora göre azalan (eşitlikte orijinal sıra)
 */
export function rankProducts(products, text) {
  const t = fold(text);
  const tw = new Set(words(text));
  return products
    .map((p, i) => {
      const sku = fold(p.sku).trim();
      const name = fold(p.name).trim();
      let score = 0;
      if (sku.length >= 3 && hasToken(t, sku)) score += 100;
      if (name.length >= 3 && t.includes(name)) score += 50;
      for (const w of new Set(words(p.name))) if (tw.has(w)) score += 3;
      for (const w of new Set(words(p.category))) if (tw.has(w)) score += 1;
      return { p, score, i };
    })
    .sort((a, b) => b.score - a.score || a.i - b.i);
}

const MAX_ALTERNATIVES = 3;
const availableOf = (p) => (p.stockQuantity == null && p.productionCapacity == null ? null : (p.stockQuantity ?? 0) + (p.productionCapacity ?? 0));
const altOut = (p) =>
  Object.fromEntries(
    Object.entries({
      productId: p.id,
      name: p.name,
      sku: p.sku ?? null,
      unit: p.unit ?? null,
      unitPrice: p.unitPrice ?? null,
      currency: p.currency ?? null,
      minOrderQty: p.minOrderQty ?? null,
      available: availableOf(p),
      leadTimeDays: p.leadTimeDays ?? null,
      dimensions: registeredDimensions(p),
    }).filter(([, v]) => v !== null),
  );

/**
 * Karşılanamayan kalem için kayıtlı ürünlerden benzerleri (yalnızca kayıtlı veriyle; teklif değil, seçenek).
 *  - ürün kayıtlı değilse: kalem metnine en çok benzeyen ürünler
 *  - stok + kapasite yetmiyorsa: aynı ada / kategoriye benzeyen ve istenen miktarı karşılayabilen diğer ürünler
 */
function alternativesFor(row, product, products, similarIds = []) {
  // AI'ın önerdiği benzer ürünler (farklı dilde yazılan talepler için) önce, sistemin kelime eşleşmesi sonra; kimlikler firma ürünleriyle sınırlı
  const byId = new Map(products.map((p) => [p.id, p]));
  const suggested = similarIds.map((id) => byId.get(id)).filter(Boolean);
  const ranked = product
    ? rankProducts(products, `${product.name} ${product.category || ''}`).filter((r) => r.score > 0).map((r) => r.p)
    : rankProducts(products, row.requestedText).filter((r) => r.score >= 3).map((r) => r.p);
  const fits = (p) => p.id !== product?.id && (!product || (availableOf(p) != null && availableOf(p) >= row.quantity));
  return [...new Set([...suggested, ...ranked])].filter(fits).slice(0, MAX_ALTERNATIVES).map(altOut);
}

/**
 * @param {{ request: any, context: any, email: { textBody: string, subject: string, receivedAt?: Date|null, createdAt?: Date }, now?: Date }} input
 */
export function evaluateRequest({ request, context, email, now = new Date() }) {
  const byId = new Map(context.products.map((p) => [p.id, p]));
  const terms = context.salesTerms || {};
  const missingFromCustomer = []; // müşteriden istenecek bilgiler
  const companyReview = []; // yetkilinin değerlendirmesi gereken konular (kayıtsız veri, kısıt)
  const blocking = []; // talebin karşılanamadığı noktalar
  const usedData = {}; // kararda kullanılan kayıtlı veriler (denetim kaydı)
  const items = [];

  const deadline = verifyDeadline(request.deadline, `${email.subject}\n${email.textBody}`);
  const daysLeft = deadline.date ? Math.ceil((deadline.date.getTime() - now.getTime()) / DAY) : null;

  for (const it of request.items || []) {
    const p = it.productId ? byId.get(it.productId) : null;
    const row = {
      requestedText: it.requestedText,
      productId: p?.id ?? null,
      productName: p?.name ?? null,
      sku: p?.sku ?? null,
      quantity: it.quantity ?? null,
      unit: it.unit || p?.unit || null,
      requestedDimensions: it.dimensions ?? null,
      requestedPackaging: it.packaging ?? null,
      checks: {},
    };
    if (!p) {
      row.checks.product = { ok: false, note: 'Firmanın kayıtlı ürünlerinde yok' };
      blocking.push(`"${it.requestedText}" kayıtlı bir ürün değil`);
      const alts = alternativesFor(row, null, context.products, it.similarProductIds);
      if (alts.length) row.alternatives = alts;
      items.push(row);
      continue;
    }
    usedData[p.id] = {
      name: p.name,
      sku: p.sku ?? null,
      unitPrice: p.unitPrice ?? null,
      currency: p.currency ?? null,
      unit: p.unit ?? null,
      minOrderQty: p.minOrderQty ?? null,
      stockQuantity: p.stockQuantity ?? null,
      productionCapacity: p.productionCapacity ?? null,
      leadTimeDays: p.leadTimeDays ?? null,
      dimensions: registeredDimensions(p),
      packaging: p.packaging ?? null,
    };
    row.checks.product = { ok: true };

    // Fiyat
    row.checks.price = p.unitPrice != null && p.currency ? { ok: true, unitPrice: p.unitPrice, currency: p.currency } : { ok: null, note: 'Fiyat kayıtlı değil' };
    if (row.checks.price.ok === null && (request.priceRequested || request.proformaRequested || ['quote_request', 'proforma_request', 'order'].includes(request.intent))) {
      companyReview.push(`${p.name}: fiyat kayıtlı değil`);
    }

    // Miktar, MOQ, stok ve üretim kapasitesi
    const q = row.quantity;
    if (q == null) {
      row.checks.quantity = { ok: null, note: 'Miktar belirtilmemiş' };
      if (request.intent !== 'product_question') missingFromCustomer.push(`${p.name}: istenen miktar`);
    } else {
      if (p.minOrderQty != null && q < p.minOrderQty) {
        row.checks.moq = { ok: false, minOrderQty: p.minOrderQty, note: `Minimum sipariş miktarı ${p.minOrderQty} ${p.unit || ''}`.trim() };
        companyReview.push(`${p.name}: istenen ${q}, minimum sipariş ${p.minOrderQty}`);
      }
      const stock = p.stockQuantity;
      const cap = p.productionCapacity;
      if (stock == null && cap == null) {
        row.checks.availability = { ok: null, note: 'Stok ve üretim kapasitesi kayıtlı değil' };
        companyReview.push(`${p.name}: stok / üretim kapasitesi kayıtlı değil`);
      } else {
        const available = (stock ?? 0) + (cap ?? 0);
        if (stock != null && q <= stock) row.checks.availability = { ok: true, source: 'stock', stock, available };
        else if (q <= available) row.checks.availability = { ok: true, source: 'production', stock: stock ?? null, capacity: cap ?? null, available, fromProduction: round2(q - (stock ?? 0)) };
        else {
          row.checks.availability = { ok: false, stock: stock ?? null, capacity: cap ?? null, available, shortfall: round2(q - available), note: `En fazla ${available} ${row.unit || ''} karşılanabilir`.trim() };
          if (available > 0) companyReview.push(`${p.name}: istenen ${q}, karşılanabilir en fazla ${available}`);
          else blocking.push(`${p.name}: stok ve üretim kapasitesi yok`);
        }
      }
      // Üretim süresi ve son tarih (yalnızca üretim gerekiyorsa veya tarih istenmişse)
      if (p.leadTimeDays == null) {
        row.checks.leadTime = { ok: null, note: 'Üretim süresi (gün) kayıtlı değil' };
        if (deadline.date || row.checks.availability?.source === 'production') companyReview.push(`${p.name}: üretim süresi kayıtlı değil`);
      } else if (daysLeft != null) {
        row.checks.leadTime = p.leadTimeDays <= daysLeft ? { ok: true, days: p.leadTimeDays, daysLeft } : { ok: false, days: p.leadTimeDays, daysLeft, note: `Kayıtlı üretim süresi ${p.leadTimeDays} gün, son tarihe ${daysLeft} gün var` };
        if (row.checks.leadTime.ok === false) companyReview.push(`${p.name}: ${row.checks.leadTime.note}`);
      } else {
        row.checks.leadTime = { ok: true, days: p.leadTimeDays };
      }
    }

    // Ölçüler
    const reg = registeredDimensions(p);
    if (it.dimensions) {
      if (!reg) {
        row.checks.dimensions = { ok: null, note: 'Ürün ölçüleri kayıtlı değil' };
        companyReview.push(`${p.name}: ölçüler kayıtlı değil`);
      } else if (sameDims(it.dimensions, reg)) row.checks.dimensions = { ok: true, registered: reg };
      else {
        row.checks.dimensions = { ok: false, registered: reg, note: `İstenen ölçü (${it.dimensions}) kayıtlı ölçüden (${reg}) farklı` };
        companyReview.push(`${p.name}: ${row.checks.dimensions.note}`);
      }
    } else if (request.asksDimensions) {
      row.checks.dimensions = reg ? { ok: true, registered: reg } : { ok: null, note: 'Ölçü soruldu ama kayıtlı değil' };
      if (!reg) companyReview.push(`${p.name}: ölçü soruldu, kayıtlı değil`);
    }

    // Paketleme
    if (it.packaging) {
      const regPack = p.packaging || context.logistics?.packagingType || null;
      if (!regPack) {
        row.checks.packaging = { ok: null, note: 'Paketleme bilgisi kayıtlı değil' };
        companyReview.push(`${p.name}: istenen paketleme (${it.packaging}) için kayıtlı bilgi yok`);
      } else if (it.packagingMatchesRegistered === true) row.checks.packaging = { ok: true, registered: regPack };
      else {
        row.checks.packaging = { ok: it.packagingMatchesRegistered === false ? false : null, registered: regPack, note: `İstenen paketleme (${it.packaging}) kayıtlı paketlemeyle doğrulanamadı` };
        companyReview.push(`${p.name}: ${row.checks.packaging.note}`);
      }
    }
    if (row.checks.availability?.ok === false) {
      const alts = alternativesFor(row, p, context.products, it.similarProductIds);
      if (alts.length) row.alternatives = alts;
    }
    items.push(row);
  }

  if (!items.length && ['quote_request', 'proforma_request', 'order'].includes(request.intent)) missingFromCustomer.push('İstenen ürün ve miktar');

  // Teslim şekli
  const incoterm = request.incoterm ? String(request.incoterm).trim().toUpperCase() : null;
  const supported = terms.incoterms || [];
  let incotermCheck = null;
  const salesIntent = ['quote_request', 'proforma_request', 'order'].includes(request.intent);
  if (!incoterm) {
    if (salesIntent) {
      incotermCheck = { ok: null, note: 'Teslim şekli belirtilmemiş' };
      missingFromCustomer.push('Teslim şekli (Incoterm)');
    }
  } else if (!supported.length) {
    incotermCheck = { ok: null, requested: incoterm, note: 'Firmanın kabul ettiği teslim şekilleri kayıtlı değil' };
    companyReview.push(`Teslim şekli ${incoterm}: kabul edilen teslim şekilleri kayıtlı değil`);
  } else if (supported.includes(incoterm)) incotermCheck = { ok: true, requested: incoterm, supported };
  else {
    incotermCheck = { ok: false, requested: incoterm, supported, note: `${incoterm} kabul edilmiyor; kabul edilenler: ${supported.join(', ')}` };
    companyReview.push(incotermCheck.note);
  }
  if (incoterm && FREIGHT_INCOTERMS.has(incoterm) && !request.destination && !request.deliveryAddress) missingFromCustomer.push('Varış limanı / teslim adresi');

  // Ödeme
  let paymentCheck = null;
  if (request.paymentMethod) {
    const methods = terms.paymentMethods || [];
    if (!methods.length) {
      paymentCheck = { ok: null, requested: request.paymentMethod, note: 'Kabul edilen ödeme yöntemleri kayıtlı değil' };
      companyReview.push('Ödeme yöntemi: kabul edilenler kayıtlı değil');
    } else if (methods.includes(request.paymentMethod)) paymentCheck = { ok: true, requested: request.paymentMethod };
    else {
      paymentCheck = { ok: false, requested: request.paymentMethod, accepted: methods, note: 'Müşterinin istediği ödeme yöntemi firmada kabul edilmiyor' };
      companyReview.push(paymentCheck.note);
    }
  } else if (request.paymentRequest) {
    paymentCheck = { ok: null, requested: request.paymentRequest, note: 'Müşterinin ödeme talebi yetkili tarafından değerlendirilmeli' };
    companyReview.push(`Ödeme talebi: "${request.paymentRequest}"`);
  }

  // Teklif satırları (yalnızca fiyatı, miktarı ve uygunluğu doğrulanmış kalemler; tutarlar backend'de hesaplanır)
  const lines = items
    .filter((r) => r.productId && r.checks.price?.ok && r.quantity != null && r.checks.availability?.ok === true && r.checks.moq?.ok !== false)
    .map((r) => ({
      productId: r.productId,
      name: r.productName,
      sku: r.sku,
      quantity: r.quantity,
      unit: r.unit,
      unitPrice: r.checks.price.unitPrice,
      currency: r.checks.price.currency,
      total: round2(r.quantity * r.checks.price.unitPrice),
    }));
  const currencies = [...new Set(lines.map((l) => l.currency))];
  if (currencies.length > 1) companyReview.push(`Kalemler farklı para birimlerinde (${currencies.join(', ')})`);
  const quote = lines.length && currencies.length === 1 ? { lines, currency: currencies[0], subtotal: round2(lines.reduce((s, l) => s + l.total, 0)) } : null;

  // Karar
  const found = items.filter((r) => r.productId);
  let decision;
  if (items.length && !found.length) decision = 'not_fulfillable';
  else if (found.length && found.every((r) => r.checks.availability?.ok === false && r.checks.availability.available === 0)) decision = 'not_fulfillable';
  else if (blocking.length || companyReview.length || missingFromCustomer.length || !quote || lines.length !== items.length) decision = 'partial';
  else decision = 'fulfillable';
  // Yalnızca ürün sorusu (sipariş/miktar yok) ve kayıtlı bilgilerle cevaplanabiliyorsa: bilgi verilir
  if (request.intent === 'product_question' && found.length && !blocking.length && !companyReview.length) decision = 'fulfillable';

  const onlyMissingInfo = decision === 'partial' && !blocking.length && !companyReview.length && missingFromCustomer.length > 0;

  return {
    decision,
    onlyMissingInfo,
    items,
    quote,
    incoterm: incotermCheck,
    payment: paymentCheck,
    deadline: { text: deadline.text, date: deadline.date ? deadline.date.toISOString().slice(0, 10) : null, daysLeft, note: deadline.note ?? null },
    missingFromCustomer: [...new Set(missingFromCustomer)],
    companyReview: [...new Set(companyReview)],
    blocking: [...new Set(blocking)],
    usedData: { products: usedData, salesTerms: { incoterms: supported, paymentMethods: terms.paymentMethods || [], paymentTerms: terms.paymentTerms || null, productionTime: terms.productionTime || null, originCountry: terms.originCountry || null } },
    evaluatedAt: now.toISOString(),
  };
}

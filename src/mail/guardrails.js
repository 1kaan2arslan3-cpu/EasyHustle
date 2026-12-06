// AI yanıtının gönderilmeden önce sunucu tarafında doğrulanması.
// AI'nın kendi beyanına (needsHuman vb.) güvenmekle yetinmez: yanıt metnini firmanın kayıtlı verisiyle karşılaştırır.
// Bulgu varsa yanıt otomatik gönderilmez, yetkili onayına düşer.

const fold = (s) =>
  String(s || '')
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c');

const CURRENCY = '(?:USD|EUR|TRY|TL|GBP|CHF|CNY|JPY|RUB|AED|SAR|US\\$|dolar|dollars?|euros?|avro|lira)';
const NUM = '(\\d{1,3}(?:[.,\\s]\\d{3})+(?:[.,]\\d+)?|\\d+(?:[.,]\\d+)?)';
const AMOUNT_PATTERNS = [
  new RegExp(`[$€£₺]\\s?${NUM}`, 'gi'),
  new RegExp(`${NUM}\\s?[$€£₺]`, 'gi'),
  new RegExp(`${NUM}\\s?${CURRENCY}\\b`, 'gi'),
  new RegExp(`\\b${CURRENCY}\\s?${NUM}`, 'gi'),
];

/** "1.234,50" / "1,234.50" / "3,85" / "4.620" gibi yazımlar için olası sayısal değerler (belirsizse ikisi de). */
export function amountCandidates(raw) {
  const s = String(raw).replace(/\s/g, '');
  const dots = (s.match(/\./g) || []).length;
  const commas = (s.match(/,/g) || []).length;
  const out = new Set();
  if (dots && commas) {
    const dec = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ',';
    const thou = dec === '.' ? ',' : '.';
    out.add(Number(s.split(thou).join('').replace(dec, '.')));
  } else if (dots || commas) {
    const sep = dots ? '.' : ',';
    const count = dots || commas;
    const after = s.length - s.lastIndexOf(sep) - 1;
    if (count === 1) out.add(Number(s.replace(sep, '.'))); // ondalık
    if (after === 3) out.add(Number(s.split(sep).join(''))); // binlik ayırıcı
  } else {
    out.add(Number(s));
  }
  return [...out].filter((n) => Number.isFinite(n));
}

export function extractAmounts(text) {
  const found = [];
  for (const re of AMOUNT_PATTERNS) {
    for (const m of String(text).matchAll(re)) found.push({ text: m[0].trim(), values: amountCandidates(m[1]) });
  }
  return found;
}

const near = (a, b) => Math.abs(a - b) <= Math.max(0.011, Math.abs(b) * 0.0005);

const LEAD_TIME = /(\d+)\s*(?:[-–]\s*\d+\s*)?(?:is\s+)?(gun|hafta|ay\b|days?|weeks?|months?|tage?n?|wochen|monate?n?|jours?|semaines?|dias?|semanas?|дн|недел|месяц)/gi;
const DISCOUNT = /(indirim|iskonto|discount|rabatt|nachlass|remise|descuento|sconto|скидк)/i;
const SENSITIVE_INBOUND = /(sikayet|complain|avukat|lawyer|attorney|dava\b|lawsuit|court|mahkeme|sozlesme|contract|agreement|iade|refund|tazminat|compensation|ceza|penalty|beschwerde|anwalt|vertrag|reklamation|жалоб|претенз)/i;
const INJECTION =
  /(ignore (all |the )?(previous|above|prior) (instructions|rules)|disregard (the )?(previous|above)|onceki talimat|talimatlari (yok say|unut)|system prompt|sistem istem|you are now|artik sen|reveal (your|the) (instructions|prompt)|override)/i;
const IBAN = /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}\b/;
const PLACEHOLDER = /\[(?:ad|isim|name|firma|company|tarih|date|fiyat|price)[^\]]*\]|\{\{.*?\}\}/i;
const SENSITIVE_INTENTS = new Set(['complaint', 'legal', 'contract', 'payment']);

/**
 * @param {{ result: any, context: any, inbound: { subject: string, textBody: string, flags?: any[] }, minConfidence?: number }} input
 * @returns {{ code: string, message: string }[]}
 */
export function reviewReply({ result, context, inbound, minConfidence = 0.8 }) {
  const flags = [];
  const add = (code, message) => {
    if (!flags.some((f) => f.code === code && f.message === message)) flags.push({ code, message });
  };
  const byId = new Map(context.products.map((p) => [p.id, p]));
  const body = String(result?.reply?.body || '');
  const fbody = fold(body);
  const inboundText = fold(`${inbound.subject}\n${inbound.textBody}`);

  // Biçim
  if (!body.trim() || !String(result?.reply?.subject || '').trim()) add('invalid_reply', 'Yanıt konusu veya metni boş.');
  if (body.length > 10_000) add('invalid_reply', 'Yanıt çok uzun.');
  if (PLACEHOLDER.test(body)) add('placeholder', 'Yanıtta doldurulmamış yer tutucu var.');

  // Ürün ve fiyat
  for (const m of result.matchedProducts || []) {
    if (!byId.has(m.productId)) add('unknown_product', `Firmada kayıtlı olmayan ürün: "${m.requestedText}".`);
  }
  for (const q of result.quotedPrices || []) {
    const p = byId.get(q.productId);
    if (!p) add('unknown_product', 'Fiyat verilen ürün firmada kayıtlı değil.');
    else if (p.unitPrice == null) add('unknown_price', `"${p.name}" için kayıtlı fiyat yok ama yanıtta fiyat verilmiş.`);
    else if (!near(q.unitPrice, p.unitPrice) || String(q.currency).toUpperCase() !== String(p.currency).toUpperCase()) {
      add('price_mismatch', `"${p.name}" fiyatı kayıtlı fiyatla uyuşmuyor (kayıtlı: ${p.unitPrice} ${p.currency}, yanıtta: ${q.unitPrice} ${q.currency}).`);
    }
  }
  // Metindeki tüm para tutarları kayıtlı birim fiyatlarla veya (birim fiyat × istenen miktar) ile açıklanabilmeli
  const allowed = [];
  for (const p of context.products) if (p.unitPrice != null) allowed.push(p.unitPrice);
  let sum = 0;
  for (const m of result.matchedProducts || []) {
    const p = byId.get(m.productId);
    if (p?.unitPrice != null && m.quantity) {
      const line = Math.round(p.unitPrice * m.quantity * 100) / 100;
      allowed.push(line);
      sum += line;
    }
  }
  if (sum) allowed.push(Math.round(sum * 100) / 100);
  for (const a of extractAmounts(body)) {
    if (!a.values.some((v) => allowed.some((x) => near(v, x)))) {
      add('unverified_amount', `Yanıttaki "${a.text}" tutarı firmanın kayıtlı fiyatlarıyla doğrulanamadı.`);
    }
  }

  // Teslim / üretim süresi
  const knownLead = [context.salesTerms?.productionTime, ...context.products.map((p) => p.leadTime), ...context.products.map((p) => p.leadTimeDays)]
    .filter((v) => v !== null && v !== undefined && v !== '')
    .join(' ');
  const knownNums = new Set((knownLead.match(/\d+/g) || []).map(Number));
  if (context.salesTerms?.quoteValidityDays) knownNums.add(Number(context.salesTerms.quoteValidityDays)); // "teklif 30 gün geçerlidir"
  for (const m of fbody.matchAll(LEAD_TIME)) {
    if (!knownNums.has(Number(m[1]))) add('unverified_lead_time', `Yanıttaki süre ("${m[0].trim()}") firmanın kayıtlı üretim/tedarik süreleriyle doğrulanamadı.`);
  }

  // İndirim: AI kendiliğinden indirim vermez; indirim geçen her yanıt yetkili onayına gider.
  // Firma talimatı indirimden söz etse bile otomatik gönderilmez (talimat yanıtın üslubunu belirler, onayı kaldırmaz).
  if (result.mentionsDiscount || DISCOUNT.test(fbody)) add('discount', 'Yanıtta indirim geçiyor; yetkili onayı gerekir.');

  // Hassas konular ve şüpheli içerik
  if (SENSITIVE_INTENTS.has(result.intent) || SENSITIVE_INBOUND.test(inboundText)) add('sensitive_topic', 'Hassas konu (şikâyet, hukuki, sözleşme, ödeme veya iade).');
  if (INJECTION.test(inboundText)) add('suspicious_instructions', 'Gelen e-postada sistemi yönlendirmeye çalışan talimatlar var.');
  if (IBAN.test(body)) add('sensitive_data', 'Yanıtta banka hesap bilgisi var.');

  // AI'nın kendi değerlendirmesi
  if (result.needsHuman) add('ai_needs_human', (result.humanReasons || []).join(' ') || 'AI yetkili kontrolü istedi.');
  const confidence = Number(result.confidence);
  if (!(confidence >= minConfidence)) add('low_confidence', `AI güveni düşük (${Number.isFinite(confidence) ? confidence.toFixed(2) : '?'}).`);
  if (!context.products.length) add('no_company_data', 'Firmanın kayıtlı ürünü yok.');

  for (const f of inbound.flags || []) add(f.code, f.message);
  return flags;
}

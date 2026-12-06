// Satır doğrulama: dosyadaki ham hücre → doğrulanmış ürün alanları.
// Son kontrol her zaman uygulamanın kendi ürün şemasıyla (ProductSchema) yapılır — elle girişle aynı kurallar.
import { ProductSchema } from '../company/schemas.js';
import { unguardText } from './safety.js';

const CURRENCY_SYMBOLS = [
  [/₺|\bTL\b|\bYTL\b/i, 'TRY'],
  [/€|\bEURO?\b/i, 'EUR'],
  [/US\$|\$|\bUSD\b|\bdolar\b/i, 'USD'],
  [/£|\bGBP\b|\bsterlin\b/i, 'GBP'],
];

/** "TL", "₺", "euro", "usd" → ISO kodu; tanınmazsa olduğu gibi (büyük harf). */
export function normalizeCurrency(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  for (const [re, code] of CURRENCY_SYMBOLS) if (re.test(s)) return code;
  return s.toUpperCase();
}

/** Başlıktaki para birimi: "Birim Fiyat (USD)", "Fiyat TL", "Price €" → ISO kodu; yoksa null. */
export function headerCurrency(header) {
  const s = String(header ?? '');
  for (const [re, code] of CURRENCY_SYMBOLS) if (re.test(s)) return code;
  return null;
}

/**
 * Dosyadaki metin sayıların yazım biçimi: "3,85" / "1.234,50" görülürse Türkçe (virgül ondalık, nokta binlik).
 * @param {string[]} samples
 * @returns {'tr'|'en'}
 */
export function detectNumberLocale(samples) {
  let tr = 0;
  let en = 0;
  for (const raw of samples) {
    const s = String(raw).replace(/[^\d.,-]/g, '');
    if (/^\d{1,3}(\.\d{3})+,\d+$/.test(s) || /^\d+,\d{1,2}$/.test(s) || /^\d+,\d{4,}$/.test(s)) tr++;
    else if (/^\d{1,3}(,\d{3})+\.\d+$/.test(s) || /^\d+\.\d{1,2}$/.test(s) || /^\d+\.\d{4,}$/.test(s)) en++;
  }
  return tr > en ? 'tr' : 'en';
}

/**
 * Hücre → sayı. Para birimi işaretleri ayıklanır (ayrıca döndürülür). Biçim belirsizse dosyanın yazım biçimi kullanılır.
 * @returns {{ value: number|null, currency: string|null, error?: string }}
 */
export function parseNumberCell(v, locale = 'en') {
  if (v === null || v === undefined || v === '') return { value: null, currency: null };
  if (typeof v === 'number') return Number.isFinite(v) ? { value: v, currency: null } : { value: null, currency: null, error: 'sayı değil' };
  if (typeof v === 'boolean' || v instanceof Date) return { value: null, currency: null, error: 'sayı değil' };
  const raw = String(v).trim();
  if (!raw) return { value: null, currency: null };
  const currency = normalizeCurrency(raw.replace(/[\d.,\s-]/g, '')) || null;
  let s = raw.replace(/[^\d.,-]/g, '');
  if (!/\d/.test(s)) return { value: null, currency: null, error: 'sayı değil' };
  if (/-/.test(s.slice(1))) return { value: null, currency, error: 'sayı değil' };
  const dots = (s.match(/\./g) || []).length;
  const commas = (s.match(/,/g) || []).length;
  if (dots && commas) {
    const dec = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ',';
    s = s.split(dec === '.' ? ',' : '.').join('').replace(dec, '.');
  } else if (commas) {
    s = commas > 1 || (locale === 'en' && /,\d{3}$/.test(s)) ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (dots) {
    if (dots > 1 || (locale === 'tr' && /\.\d{3}$/.test(s))) s = s.replace(/\./g, '');
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return { value: null, currency, error: 'sayı değil' };
  // Metindeki para işareti yalnızca "geçerli" bir kod verdiyse anlamlı
  return { value: n, currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : null };
}

const BOOL = new Map([
  ['1', true], ['true', true], ['evet', true], ['aktif', true], ['var', true], ['yes', true], ['active', true], ['x', true],
  ['0', false], ['false', false], ['hayir', false], ['hayır', false], ['pasif', false], ['yok', false], ['no', false], ['inactive', false],
]);

const textCell = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return unguardText(String(v)).replace(/\u0000/g, '').trim();
};

const NUMERIC = { unitPrice: 'Birim fiyat', minOrderQty: 'Minimum sipariş', stockQuantity: 'Stok', productionCapacity: 'Üretim kapasitesi', leadTimeDays: 'Üretim süresi (gün)' };

/**
 * Tek satırı eşlemeye göre okur. Yalnızca DOLU hücreler döner (boş hücre = "değiştirme").
 * Fiyatlı satırda para birimi sırası: para birimi sütunu → fiyat hücresindeki işaret → fiyat başlığı → kullanıcının seçtiği varsayılan.
 * @param {string|null} [defaultCurrency]  dosyada para birimi yoksa önizlemede seçilen kod
 * @returns {{ values: Record<string, any>, errors: string[] }}
 */
export function readRow(cells, headers, mapping, locale, defaultCurrency = null) {
  const values = {};
  const errors = [];
  let priceCurrency = null;
  let priceHeaderCurrency = null;
  headers.forEach((h, i) => {
    const field = mapping[h];
    if (!field) return;
    const v = cells[i];
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) return;
    if (field in NUMERIC) {
      const n = parseNumberCell(v, locale);
      if (n.error) errors.push(`${NUMERIC[field]}: "${textCell(v).slice(0, 40)}" sayı değil`);
      else if (n.value !== null) {
        values[field] = n.value;
        if (field === 'unitPrice') {
          priceCurrency = n.currency;
          priceHeaderCurrency = headerCurrency(h);
        }
      }
      return;
    }
    if (field === 'isActive') {
      const b = typeof v === 'boolean' ? v : BOOL.get(textCell(v).toLocaleLowerCase('tr'));
      if (b === undefined) errors.push(`Durum: "${textCell(v).slice(0, 40)}" anlaşılamadı (aktif / pasif)`);
      else values.isActive = b;
      return;
    }
    if (field === 'currency') {
      values.currency = normalizeCurrency(textCell(v));
      return;
    }
    values[field] = typeof v === 'number' && field === 'sku' ? String(v) : textCell(v);
  });
  // Yalnızca fiyatı olan satırda: fiyatsız satırda mevcut ürünün para birimi değiştirilmez
  if (values.unitPrice !== undefined && !values.currency) {
    const c = priceCurrency || priceHeaderCurrency || defaultCurrency;
    if (c) values.currency = c;
  }
  return { values, errors };
}

/** ProductSchema hata mesajlarını tek satırlık listeye çevirir. */
function schemaErrors(result) {
  return result.error.issues.map((i) => i.message);
}

/**
 * Oluşturulacak / güncellenecek ürünün son hali uygulamanın ürün şemasından geçer.
 * @param {Record<string, any>} values  dosyadan okunan (yalnızca dolu) alanlar
 * @param {Record<string, any>|null} existing  mevcut ürünün API biçimi (productOut) veya null
 */
export function finalizeProduct(values, existing) {
  const base = existing
    ? {
        name: existing.name,
        sku: existing.sku,
        description: existing.description,
        category: existing.category,
        unit: existing.unit,
        unitPrice: existing.unitPrice,
        currency: existing.currency,
        minOrderQty: existing.minOrderQty,
        leadTime: existing.leadTime,
        packaging: existing.packaging,
        stockQuantity: existing.stockQuantity,
        productionCapacity: existing.productionCapacity,
        leadTimeDays: existing.leadTimeDays,
        dimensions: existing.dimensions,
        attributes: existing.attributes,
        isActive: existing.isActive,
      }
    : {};
  const r = ProductSchema.safeParse({ ...base, ...values });
  return r.success ? { ok: true, product: r.data } : { ok: false, errors: schemaErrors(r) };
}

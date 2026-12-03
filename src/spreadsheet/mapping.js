// Sütun eşleme: dosyadaki başlık → EasyHustle ürün alanı.
// Önce sözlükle (TR / EN eş anlamlılar) otomatik eşlenir; kullanıcı önizlemede değiştirebilir.
// AI önerisi (4. aşama) de buradaki validateMapping'den geçmeden kullanılmaz.
import { createHash } from 'node:crypto';

/** Hedef alanlar (kullanıcıya gösterilen ad + eş anlamlılar). Sıra = önizleme sütun sırası. */
export const PRODUCT_FIELDS = [
  { key: 'name', label: 'Ürün adı', synonyms: ['urun adi', 'urun', 'ad', 'adi', 'urun ismi', 'isim', 'product', 'product name', 'name', 'item', 'item name', 'title', 'aciklama kisa', 'mal adi', 'malzeme adi', 'stok adi'] },
  { key: 'sku', label: 'SKU / ürün kodu', synonyms: ['sku', 'urun kodu', 'kod', 'stok kodu', 'malzeme kodu', 'kod no', 'product code', 'item code', 'code', 'article no', 'article number', 'artikelnummer', 'art nr', 'ref', 'referans', 'model', 'model no', 'part number', 'part no'] },
  { key: 'description', label: 'Açıklama', synonyms: ['aciklama', 'urun aciklamasi', 'detay', 'description', 'details', 'notes', 'not'] },
  { key: 'category', label: 'Kategori', synonyms: ['kategori', 'grup', 'urun grubu', 'category', 'group', 'product group', 'type', 'tur', 'cins'] },
  { key: 'unit', label: 'Birim', synonyms: ['birim', 'olcu birimi', 'unit', 'uom', 'unit of measure'] },
  { key: 'unitPrice', label: 'Birim fiyat', synonyms: ['fiyat', 'birim fiyat', 'satis fiyati', 'liste fiyati', 'price', 'unit price', 'sales price', 'list price', 'tutar', 'fob fiyat', 'exw fiyat'] },
  { key: 'currency', label: 'Para birimi', synonyms: ['para birimi', 'doviz', 'doviz cinsi', 'kur', 'currency', 'cur', 'ccy'] },
  { key: 'minOrderQty', label: 'Minimum sipariş', synonyms: ['moq', 'minimum siparis', 'min siparis', 'asgari siparis', 'minimum order', 'min order', 'minimum order quantity', 'min qty'] },
  { key: 'stockQuantity', label: 'Stok', synonyms: ['stok', 'stok miktari', 'mevcut', 'mevcut stok', 'eldeki', 'miktar', 'stock', 'stock qty', 'quantity', 'qty', 'on hand', 'inventory', 'available'] },
  { key: 'productionCapacity', label: 'Üretim kapasitesi', synonyms: ['uretim kapasitesi', 'kapasite', 'aylik kapasite', 'production capacity', 'capacity', 'monthly capacity'] },
  { key: 'leadTimeDays', label: 'Üretim süresi (gün)', synonyms: ['uretim suresi', 'uretim suresi gun', 'termin', 'termin gun', 'teslim suresi', 'tedarik suresi', 'gun', 'lead time', 'lead time days', 'production time', 'delivery time', 'days'] },
  { key: 'leadTime', label: 'Üretim süresi (metin)', synonyms: ['termin aciklamasi', 'teslim notu', 'lead time note', 'lead time text'] },
  { key: 'dimensions', label: 'Ölçüler', synonyms: ['olcu', 'olculer', 'ebat', 'ebatlar', 'boyut', 'boyutlar', 'dimensions', 'size', 'sizes', 'measure', 'measurements'] },
  { key: 'packaging', label: 'Paketleme', synonyms: ['paketleme', 'ambalaj', 'paket', 'koli', 'koli ici', 'packaging', 'package', 'packing', 'pack'] },
  { key: 'isActive', label: 'Durum (aktif/pasif)', synonyms: ['durum', 'aktif', 'aktif mi', 'status', 'active', 'enabled'] },
];
export const FIELD_KEYS = PRODUCT_FIELDS.map((f) => f.key);

/** Türkçe karakterleri ve noktalamayı sadeleştirir: "Ürün Adı:" → "urun adi" */
export function normalizeHeader(s) {
  return String(s ?? '')
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/\(([^)]*)\)/g, ' $1 ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const SYN = new Map();
for (const f of PRODUCT_FIELDS) for (const s of [f.key.toLowerCase(), normalizeHeader(f.label), ...f.synonyms]) SYN.set(normalizeHeader(s), f.key);

/** Tek başlık için en iyi alan ve güven (1 = birebir, 0.7 = parça eşleşmesi). */
function guess(header) {
  const h = normalizeHeader(header);
  if (!h) return null;
  if (SYN.has(h)) return { field: SYN.get(h), confidence: 1 };
  // "Birim Fiyat (USD)" → "birim fiyat usd": en uzun eş anlamlı parça
  let best = null;
  for (const [syn, field] of SYN) {
    if (syn.length < 3) continue;
    const re = new RegExp(`(^| )${syn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`);
    if (re.test(h) && (!best || syn.length > best.len)) best = { field, len: syn.length };
  }
  return best ? { field: best.field, confidence: 0.7 } : null;
}

/**
 * Otomatik eşleme. Her alan en fazla bir sütuna; çakışmada güveni yüksek olan kazanır.
 * @param {string[]} headers
 * @returns {{ mapping: Record<string, string|null>, confidence: Record<string, number> }}
 */
export function autoMap(headers) {
  const guesses = headers.map((h) => ({ h, g: guess(h) }));
  const taken = new Map();
  for (const { h, g } of guesses) {
    if (!g) continue;
    const prev = taken.get(g.field);
    if (!prev || g.confidence > prev.confidence) taken.set(g.field, { h, confidence: g.confidence });
  }
  const mapping = {};
  const confidence = {};
  for (const h of headers) {
    mapping[h] = null;
    confidence[h] = 0;
  }
  for (const [field, { h, confidence: c }] of taken) {
    mapping[h] = field;
    confidence[h] = c;
  }
  return { mapping, confidence };
}

/**
 * Eşlemeyi doğrular (kullanıcıdan veya AI'dan gelen). Bilinmeyen başlık / alan, aynı alanın iki sütuna verilmesi reddedilir.
 * @returns {{ ok: true, mapping: Record<string, string|null> } | { ok: false, errors: string[] }}
 */
export function validateMapping(mapping, headers) {
  const errors = [];
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return { ok: false, errors: ['Eşleme geçersiz.'] };
  const out = Object.fromEntries(headers.map((h) => [h, null]));
  const used = new Map();
  for (const [h, field] of Object.entries(mapping)) {
    if (!Object.hasOwn(out, h)) {
      errors.push(`Dosyada "${h}" adlı sütun yok.`);
      continue;
    }
    if (field === null || field === '' || field === undefined) continue;
    if (!FIELD_KEYS.includes(field)) {
      errors.push(`"${h}" sütunu için geçersiz alan: ${String(field).slice(0, 40)}.`);
      continue;
    }
    if (used.has(field)) {
      errors.push(`"${PRODUCT_FIELDS.find((f) => f.key === field).label}" alanı birden fazla sütuna eşlenmiş ("${used.get(field)}", "${h}").`);
      continue;
    }
    used.set(field, h);
    out[h] = field;
  }
  if (!used.has('name') && !used.has('sku')) errors.push('Ürünleri tanımak için en az "Ürün adı" veya "SKU / ürün kodu" sütunu eşlenmelidir.');
  return errors.length ? { ok: false, errors } : { ok: true, mapping: out };
}

export const mappingHash = (mapping) =>
  createHash('sha256')
    .update(JSON.stringify(Object.entries(mapping).filter(([, v]) => v).sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex');

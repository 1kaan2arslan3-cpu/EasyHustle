// Firma Bilgileri için seçenek listeleri ve sektöre özel ürün alanları.
// Arayüz bu tanımları /api/company-schema ucundan alır; yeni bir sektör veya alan eklemek için yalnızca bu dosya değişir.
//
// Sektör alanları ürünün `attributes.fields` nesnesinde { anahtar: değer } olarak saklanır. Hiçbiri zorunlu değildir.
// Sektörü değiştirilen firmanın önceki alan değerleri silinmez (yalnızca arayüzde gösterilmez).

/** @typedef {{ key: string, label: string, type?: 'text'|'number', placeholder?: string, unit?: string }} SectorField */

/** @type {{ key: string, label: string, productFields: SectorField[] }[]} */
export const SECTORS = [
  { key: 'general', label: 'Genel / diğer', productFields: [] },
  {
    key: 'textile',
    label: 'Tekstil ve hazır giyim',
    productFields: [
      { key: 'composition', label: 'Kumaş içeriği', placeholder: '%100 pamuk' },
      { key: 'gsm', label: 'Gramaj', type: 'number', unit: 'g/m²', placeholder: '450' },
      { key: 'width', label: 'En / ebat', placeholder: '50x90 cm' },
      { key: 'colors', label: 'Renk seçenekleri', placeholder: 'Beyaz, gri, lacivert' },
      { key: 'sizes', label: 'Beden / ölçü aralığı', placeholder: 'S–XXL' },
      { key: 'certifications', label: 'Sertifikalar', placeholder: 'OEKO-TEX, GOTS' },
    ],
  },
  {
    key: 'packaging',
    label: 'Ambalaj',
    productFields: [
      { key: 'material', label: 'Malzeme', placeholder: 'Oluklu mukavva, PE, PET' },
      { key: 'dimensions', label: 'Ölçüler', placeholder: '30x20x15 cm' },
      { key: 'thickness', label: 'Kalınlık', placeholder: '50 mikron / 5 katlı' },
      { key: 'printing', label: 'Baskı seçenekleri', placeholder: '4 renk ofset' },
      { key: 'foodContact', label: 'Gıdaya uygunluk', placeholder: 'Evet (AB 10/2011)' },
    ],
  },
  {
    key: 'food',
    label: 'Gıda ve tarım',
    productFields: [
      { key: 'netWeight', label: 'Net ağırlık / hacim', placeholder: '500 g' },
      { key: 'shelfLife', label: 'Raf ömrü', placeholder: '18 ay' },
      { key: 'storage', label: 'Saklama koşulları', placeholder: 'Serin ve kuru yerde' },
      { key: 'ingredients', label: 'İçindekiler', placeholder: '' },
      { key: 'certifications', label: 'Sertifikalar', placeholder: 'Helal, ISO 22000, BRC' },
      { key: 'hsCode', label: 'GTİP / HS kodu', placeholder: '0802.12' },
    ],
  },
  {
    key: 'chemicals',
    label: 'Kimya ve plastik',
    productFields: [
      { key: 'casNumber', label: 'CAS numarası', placeholder: '7732-18-5' },
      { key: 'purity', label: 'Saflık / konsantrasyon', placeholder: '%99,5' },
      { key: 'form', label: 'Fiziksel form', placeholder: 'Granül, sıvı, toz' },
      { key: 'hazardClass', label: 'Tehlike sınıfı (ADR/IMDG)', placeholder: 'Sınıf 3' },
      { key: 'sds', label: 'Güvenlik bilgi formu (SDS)', placeholder: 'Mevcut' },
    ],
  },
  {
    key: 'machinery',
    label: 'Makine ve ekipman',
    productFields: [
      { key: 'model', label: 'Model', placeholder: '' },
      { key: 'capacity', label: 'Kapasite', placeholder: '1.200 adet/saat' },
      { key: 'power', label: 'Güç / enerji', placeholder: '7,5 kW, 380 V' },
      { key: 'dimensions', label: 'Ölçüler', placeholder: '' },
      { key: 'warranty', label: 'Garanti', placeholder: '2 yıl' },
      { key: 'certifications', label: 'Sertifikalar', placeholder: 'CE' },
    ],
  },
  {
    key: 'construction',
    label: 'Yapı malzemeleri',
    productFields: [
      { key: 'material', label: 'Malzeme', placeholder: '' },
      { key: 'dimensions', label: 'Ölçüler', placeholder: '60x120 cm' },
      { key: 'thickness', label: 'Kalınlık', placeholder: '10 mm' },
      { key: 'standard', label: 'Standart', placeholder: 'TS EN 14411' },
      { key: 'colors', label: 'Renk / desen', placeholder: '' },
    ],
  },
  {
    key: 'furniture',
    label: 'Mobilya ve ev ürünleri',
    productFields: [
      { key: 'material', label: 'Malzeme', placeholder: 'Masif meşe, MDF' },
      { key: 'dimensions', label: 'Ölçüler', placeholder: '' },
      { key: 'colors', label: 'Renk seçenekleri', placeholder: '' },
      { key: 'assembly', label: 'Montaj', placeholder: 'Demonte / monteli' },
    ],
  },
  {
    key: 'automotive',
    label: 'Otomotiv yan sanayi',
    productFields: [
      { key: 'oemNumber', label: 'OEM / referans no', placeholder: '' },
      { key: 'compatibility', label: 'Uyumlu araçlar', placeholder: '' },
      { key: 'material', label: 'Malzeme', placeholder: '' },
      { key: 'certifications', label: 'Sertifikalar', placeholder: 'IATF 16949, E-Mark' },
    ],
  },
];

export const SECTOR_KEYS = SECTORS.map((s) => s.key);

/** Kabul edilen ödeme yöntemleri */
export const PAYMENT_METHODS = [
  { key: 'tt', label: 'Banka havalesi (T/T)' },
  { key: 'advance', label: 'Peşin ödeme' },
  { key: 'lc', label: 'Akreditif (L/C)' },
  { key: 'cad', label: 'Vesaik mukabili (CAD / D/P)' },
  { key: 'da', label: 'Kabul kredili (D/A)' },
  { key: 'open_account', label: 'Açık hesap' },
  { key: 'card', label: 'Kredi kartı' },
  { key: 'other', label: 'Diğer' },
];

/** Incoterms® 2020 */
export const INCOTERMS = ['EXW', 'FCA', 'FAS', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP'];

/** Sık kullanılan para birimleri (her geçerli 3 harfli ISO 4217 kodu kabul edilir) */
export const CURRENCIES = ['USD', 'EUR', 'TRY', 'GBP', 'CHF', 'CNY', 'JPY', 'RUB', 'AED', 'SAR'];

/** Ölçü birimi önerileri (serbest metin de girilebilir) */
export const UNITS = ['adet', 'kg', 'ton', 'g', 'm', 'm²', 'm³', 'litre', 'koli', 'palet', 'set', 'çift', 'rulo', 'top', 'düzine', 'saat'];

export function companySchemaOut() {
  return { sectors: SECTORS, paymentMethods: PAYMENT_METHODS, incoterms: INCOTERMS, currencies: CURRENCIES, units: UNITS };
}

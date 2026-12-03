// Firma Bilgileri doğrulama şemaları (zod). Firma adı dışındaki tüm alanlar isteğe bağlıdır:
// her firma yalnızca kendi faaliyetiyle ilgili bilgileri doldurur. Boş metinler veritabanına null olarak yazılır.
import { z } from 'zod';
import { INCOTERMS, PAYMENT_METHODS, SECTOR_KEYS } from './sectors.js';

/** İsteğe bağlı metin: kırpılır, sınır aşılırsa alan adıyla Türkçe mesaj. */
const text = (label, max) =>
  z
    .string({ error: `${label} metin olmalı.` })
    .trim()
    .max(max, `${label} en fazla ${max} karakter olabilir.`)
    .optional()
    .default('');

const required = (label, max) =>
  z
    .string({ error: `${label} zorunludur.` })
    .trim()
    .min(1, `${label} zorunludur.`)
    .max(max, `${label} en fazla ${max} karakter olabilir.`);

const noLineBreaks = (s) => !/[\r\n\u0000]/.test(s);

/** "" / null → null; "2,35" → 2.35; sayı değilse NaN (zod "sayı olmalı" der). */
const toNumberOrNull = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  if (typeof v === 'string') {
    const s = v.trim().replace(/\s/g, '');
    if (!s) return null;
    return Number(s.includes('.') ? s.replace(/,/g, '') : s.replace(',', '.'));
  }
  return v;
};

const optionalNumber = (label, { min = 0, exclusiveMin = false, max = 1e12 } = {}) =>
  z.preprocess(
    toNumberOrNull,
    z
      .number({ error: `${label} sayı olmalı.` })
      .finite(`${label} sayı olmalı.`)
      .refine((n) => (exclusiveMin ? n > min : n >= min), exclusiveMin ? `${label} ${min}'dan büyük olmalı.` : `${label} negatif olamaz.`)
      .max(max, `${label} çok büyük.`)
      .nullable(),
  );

const currencyCode = z
  .string()
  .trim()
  .toUpperCase()
  .refine((s) => s === '' || /^[A-Z]{3}$/.test(s), 'Para birimi 3 harfli kod olmalı (ör. USD, EUR, TRY).')
  .optional()
  .default('');

// ---- A. Temel firma bilgileri ----------------------------------------------------

export const ProfileSchema = z.object({
  name: required('Firma adı', 200).refine(noLineBreaks, 'Firma adı tek satır olmalı.'),
  sector: z.enum(SECTOR_KEYS, { error: 'Geçerli bir sektör seçin.' }).optional().default('general'),
  description: text('Firma açıklaması', 3000),
  address: text('Adres', 500),
  city: text('Şehir', 100),
  country: text('Ülke', 100),
  phone: text('Telefon', 50).refine((s) => /^[+0-9 ()\-./]*$/.test(s), 'Telefon yalnızca rakam, boşluk ve + ( ) - karakterlerini içerebilir.'),
  email: text('E-posta', 254).refine((s) => s === '' || z.email().safeParse(s).success, 'Geçerli bir e-posta adresi girin.'),
  website: text('Web sitesi', 300)
    .transform((s) => (s && !/^https?:\/\//i.test(s) ? `https://${s}` : s))
    .refine((s) => {
      if (!s) return true;
      try {
        const u = new URL(s);
        return /^https?:$/.test(u.protocol) && u.hostname.includes('.');
      } catch {
        return false;
      }
    }, 'Geçerli bir web sitesi adresi girin (ör. www.firmaniz.com).'),
  taxNumber: text('Vergi numarası', 50).refine((s) => /^[A-Za-z0-9 \-./]*$/.test(s), 'Vergi numarası yalnızca harf, rakam ve - . / içerebilir.'),
  contactName: text('Yetkili / imza', 200),
});

// ---- C. Satış ve ticaret koşulları --------------------------------------------------

const PAYMENT_METHOD_KEYS = PAYMENT_METHODS.map((p) => p.key);

export const SalesTermsSchema = z.object({
  paymentMethods: z
    .array(z.enum(PAYMENT_METHOD_KEYS, { error: 'Geçersiz ödeme yöntemi.' }))
    .max(PAYMENT_METHOD_KEYS.length)
    .optional()
    .default([])
    .transform((a) => [...new Set(a)]),
  paymentTerms: text('Ödeme koşulları', 1000),
  incoterms: z
    .array(z.enum(INCOTERMS, { error: 'Geçersiz teslim şekli (Incoterm).' }))
    .max(INCOTERMS.length)
    .optional()
    .default([])
    .transform((a) => INCOTERMS.filter((t) => a.includes(t))),
  deliveryRegions: text('Teslimat bölgeleri', 1000),
  productionTime: text('Üretim süresi', 300),
  shippingInfo: text('Nakliye ve taşıma bilgileri', 2000),
  returnPolicy: text('İade ve iptal politikası', 2000),
  orderTerms: text('Sipariş şartları', 2000),
  originCountry: text('Menşei ülkesi', 100),
  aiInstructions: text('Özel ticari talimatlar', 4000),
  validityDays: z.preprocess(
    toNumberOrNull,
    z
      .number({ error: 'Teklif geçerlilik süresi sayı olmalı.' })
      .int('Teklif geçerlilik süresi tam sayı olmalı.')
      .min(1, 'Teklif geçerliliği en az 1 gün olmalı.')
      .max(365, 'Teklif geçerliliği en fazla 365 gün olabilir.')
      .nullable(),
  ),
});

// ---- D. Paketleme ve lojistik --------------------------------------------------------

export const LogisticsSchema = z.object({
  packagingType: text('Paketleme türü', 300),
  unitsPerCarton: text('Koli başına ürün miktarı', 100),
  cartonDimensions: text('Koli ölçüleri', 100),
  palletInfo: text('Palet bilgileri', 500),
  grossWeight: text('Brüt ağırlık', 100),
  netWeight: text('Net ağırlık', 100),
  shipmentCapacity: text('Toplam sevkiyat kapasitesi', 500),
  notes: text('Lojistik notları', 2000),
});

// ---- B. Ürün ve hizmetler --------------------------------------------------------------

const AttributesSchema = z
  .object({
    fields: z
      .record(
        z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/, 'Geçersiz özellik anahtarı.'),
        z.string().trim().max(500, 'Özellik değeri en fazla 500 karakter olabilir.'),
      )
      .optional()
      .default({})
      .refine((o) => Object.keys(o).length <= 40, 'En fazla 40 sektör özelliği girilebilir.')
      .transform((o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== ''))),
    custom: z
      .array(
        z.object({
          label: z.string().trim().max(80, 'Özellik adı en fazla 80 karakter olabilir.'),
          value: z.string().trim().max(500, 'Özellik değeri en fazla 500 karakter olabilir.'),
        }),
      )
      .max(30, 'En fazla 30 ek özellik girilebilir.')
      .optional()
      .default([])
      .transform((a) => a.filter((x) => x.label || x.value))
      .refine((a) => a.every((x) => x.label), { message: 'Değeri girilen her özelliğin bir adı olmalı.' }),
  })
  .optional()
  .default({ fields: {}, custom: [] });

export const ProductSchema = z
  .object({
    name: required('Ürün adı', 200).refine(noLineBreaks, 'Ürün adı tek satır olmalı.'),
    sku: text('Ürün kodu', 64),
    description: text('Ürün açıklaması', 4000),
    category: text('Kategori', 100),
    unit: text('Ölçü birimi', 30),
    unitPrice: optionalNumber('Birim fiyat'),
    currency: currencyCode,
    minOrderQty: optionalNumber('Minimum sipariş miktarı', { exclusiveMin: true }),
    leadTime: text('Üretim / tedarik süresi', 200),
    packaging: text('Paketleme bilgisi', 1000),
    // Envanter: boş bırakılırsa "bilinmiyor" sayılır; AI bilinmeyen değer için taahhütte bulunmaz
    stockQuantity: optionalNumber('Stok miktarı'),
    productionCapacity: optionalNumber('Üretim kapasitesi'),
    leadTimeDays: z.preprocess(
      toNumberOrNull,
      z.number({ error: 'Üretim süresi (gün) sayı olmalı.' }).int('Üretim süresi tam gün olmalı.').min(0, 'Üretim süresi negatif olamaz.').max(3650, 'Üretim süresi çok uzun.').nullable(),
    ),
    dimensions: text('Ölçüler', 200),
    attributes: AttributesSchema,
    isActive: z.boolean({ error: 'Durum true/false olmalı.' }).optional().default(true),
  })
  .superRefine((p, ctx) => {
    if (p.unitPrice !== null && p.unitPrice !== undefined && !p.currency) {
      ctx.addIssue({ code: 'custom', path: ['currency'], message: 'Fiyat girildiyse para birimini seçin.' });
    }
  });

// ---- E. Banka ve ödeme bilgileri ----------------------------------------------------

/** ISO 13616 IBAN sağlama (mod 97). */
export function isValidIban(iban) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const n = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of n) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

const compact = (s) => s.replace(/\s+/g, '').toUpperCase();

export const BankAccountSchema = z
  .object({
    bankName: required('Banka adı', 120),
    branchName: text('Şube', 120),
    accountHolder: required('Hesap sahibi', 200),
    accountNumber: text('Hesap numarası', 40).refine((s) => /^[A-Za-z0-9 \-]*$/.test(s), 'Hesap numarası yalnızca harf, rakam, boşluk ve - içerebilir.'),
    iban: text('IBAN', 42)
      .transform(compact)
      .refine((s) => s === '' || isValidIban(s), 'IBAN geçersiz. Ülke kodu, kontrol basamakları ve uzunluğu kontrol edin.'),
    swiftBic: text('SWIFT/BIC', 15)
      .transform(compact)
      .refine((s) => s === '' || /^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(s), 'SWIFT/BIC 8 veya 11 karakter olmalı (ör. TCZBTR2AXXX).'),
    currencies: z
      .array(z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Para birimi 3 harfli kod olmalı.'))
      .max(10, 'En fazla 10 para birimi seçilebilir.')
      .optional()
      .default([])
      .transform((a) => [...new Set(a)]),
  })
  .superRefine((b, ctx) => {
    if (!b.iban && !b.accountNumber) {
      ctx.addIssue({ code: 'custom', path: ['iban'], message: 'IBAN veya hesap numarasından en az birini girin.' });
    }
  });

export const LogoSchema = z.object({
  dataUrl: z.string({ error: 'Logo dosyası gerekli.' }).max(400_000, 'Logo en fazla 256 KB olabilir.'),
});

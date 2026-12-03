// Firma verisine erişimin tek noktası. Bütün sorgular companyId ile sınırlandırılır.
import { SECTORS } from './sectors.js';

export const MANAGE_ROLES = ['owner', 'admin'];
export const canManage = (role) => MANAGE_ROLES.includes(role);

export const MAX_PRODUCTS = 5000;
/** AI satış temsilcisine bağlam olarak giden en fazla ürün (istem boyutu / maliyet sınırı). */
export const MAX_AI_CONTEXT_PRODUCTS = 500;

/**
 * SKU karşılaştırma anahtarı: boşluk/sekme silinir, yalnızca ASCII harfler büyütülür (migration'daki SQL UPPER ile aynı).
 * "hvl 001" ve "HVL001" aynı ürün kodudur. Boş SKU → null (tekillik aranmaz).
 */
export function skuKey(sku) {
  const k = String(sku ?? '').replace(/[ 	]/g, '').trim().replace(/[a-z]/g, (c) => c.toUpperCase());
  return k || null;
}
export const MAX_BANK_ACCOUNTS = 10;

const SALES_TERM_DEFAULTS = {
  paymentMethods: [],
  paymentTerms: '',
  incoterms: [],
  deliveryRegions: '',
  productionTime: '',
  shippingInfo: '',
  returnPolicy: '',
  orderTerms: '',
  originCountry: '',
  aiInstructions: '',
};
const LOGISTICS_DEFAULTS = {
  packagingType: '',
  unitsPerCarton: '',
  cartonDimensions: '',
  palletInfo: '',
  grossWeight: '',
  netWeight: '',
  shipmentCapacity: '',
  notes: '',
};

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const pick = (defaults, value) => Object.fromEntries(Object.keys(defaults).map((k) => [k, obj(value)[k] ?? defaults[k]]));
const nullIfEmpty = (s) => (s === '' || s === undefined ? null : s);
const num = (d) => (d === null || d === undefined ? null : Number(d));

// ---- Firma oluşturma / bulma ------------------------------------------------------

// Aynı kullanıcının eşzamanlı ilk istekleri iki firma oluşturmasın (tek süreç; SQLite ile tek örnek çalışır).
const pending = new Map();

/**
 * Kullanıcının firmasını döner; yoksa kullanıcıyı "owner" yaparak boş bir firma oluşturur.
 * @returns {Promise<{ company: any, role: 'owner'|'admin'|'member' }>}
 */
export function ensureCompanyForUser(db, userId) {
  if (pending.has(userId)) return pending.get(userId);
  const p = (async () => {
    const m = await db.companyMember.findFirst({ where: { userId }, orderBy: { createdAt: 'asc' }, include: { company: true } });
    if (m) return { company: m.company, role: m.role };
    const company = await db.company.create({ data: { members: { create: { userId, role: 'owner' } } } });
    return { company, role: 'owner' };
  })().finally(() => pending.delete(userId));
  pending.set(userId, p);
  return p;
}

/** Üyelik: kullanıcı bu firmanın üyesi değilse null (firmanın var olup olmadığı da açığa çıkmaz). */
export async function findMembership(db, companyId, userId) {
  if (typeof companyId !== 'string' || companyId.length > 64) return null;
  return db.companyMember.findUnique({ where: { companyId_userId: { companyId, userId } }, select: { companyId: true, role: true } });
}

// ---- Çıktı biçimleri -------------------------------------------------------------------

export function companyOut(c, role) {
  return {
    id: c.id,
    name: c.name,
    sector: c.sector,
    description: c.description ?? '',
    address: c.address ?? '',
    city: c.city ?? '',
    country: c.country ?? '',
    phone: c.phone ?? '',
    email: c.email ?? '',
    website: c.website ?? '',
    taxNumber: c.taxNumber ?? '',
    contactName: c.contactName ?? '',
    validityDays: c.validityDays,
    salesTerms: pick(SALES_TERM_DEFAULTS, c.salesTerms),
    logistics: pick(LOGISTICS_DEFAULTS, c.logistics),
    logo: c.logoUpdatedAt ? { version: c.logoUpdatedAt.getTime(), mime: c.logoMime } : null,
    role,
    canManage: canManage(role),
    updatedAt: c.updatedAt.toISOString(),
  };
}

export function productOut(p) {
  const a = obj(p.attributes);
  return {
    id: p.id,
    name: p.name,
    sku: p.sku ?? '',
    description: p.description ?? '',
    category: p.category ?? '',
    unit: p.unit ?? '',
    unitPrice: num(p.unitPrice),
    currency: p.currency ?? '',
    minOrderQty: num(p.minOrderQty),
    leadTime: p.leadTime ?? '',
    packaging: p.packaging ?? '',
    stockQuantity: num(p.stockQuantity),
    productionCapacity: num(p.productionCapacity),
    leadTimeDays: p.leadTimeDays ?? null,
    dimensions: p.dimensions ?? '',
    attributes: { fields: obj(a.fields), custom: Array.isArray(a.custom) ? a.custom : [] },
    isActive: p.isActive,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

/** Doğrulanmış ürün verisi → Prisma alanları */
export function productData(p) {
  return {
    name: p.name,
    sku: nullIfEmpty(p.sku),
    skuKey: skuKey(p.sku),
    description: nullIfEmpty(p.description),
    category: nullIfEmpty(p.category),
    unit: nullIfEmpty(p.unit),
    unitPrice: p.unitPrice === null ? null : String(p.unitPrice),
    currency: nullIfEmpty(p.currency),
    minOrderQty: p.minOrderQty === null ? null : String(p.minOrderQty),
    leadTime: nullIfEmpty(p.leadTime),
    packaging: nullIfEmpty(p.packaging),
    stockQuantity: p.stockQuantity === null || p.stockQuantity === undefined ? null : String(p.stockQuantity),
    productionCapacity: p.productionCapacity === null || p.productionCapacity === undefined ? null : String(p.productionCapacity),
    leadTimeDays: p.leadTimeDays ?? null,
    dimensions: nullIfEmpty(p.dimensions),
    attributes: p.attributes,
    isActive: p.isActive,
  };
}

export function profileData(p) {
  return {
    name: p.name,
    sector: p.sector,
    description: nullIfEmpty(p.description),
    address: nullIfEmpty(p.address),
    city: nullIfEmpty(p.city),
    country: nullIfEmpty(p.country),
    phone: nullIfEmpty(p.phone),
    email: nullIfEmpty(p.email),
    website: nullIfEmpty(p.website),
    taxNumber: nullIfEmpty(p.taxNumber),
    contactName: nullIfEmpty(p.contactName),
  };
}

/** "TR33 0006 1005 1978 6457 8413 26" → "TR33 •••• •••• 1326" */
export function maskIban(iban) {
  if (!iban) return '';
  return `${iban.slice(0, 4)} •••• •••• ${iban.slice(-4)}`;
}

export function bankAccountOut(row, data) {
  return {
    id: row.id,
    bankName: data.bankName ?? '',
    branchName: data.branchName ?? '',
    accountHolder: data.accountHolder ?? '',
    accountNumber: data.accountNumber ?? '',
    iban: data.iban ?? '',
    ibanMasked: maskIban(data.iban),
    swiftBic: data.swiftBic ?? '',
    currencies: Array.isArray(data.currencies) ? data.currencies : [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// ---- Eski /api/settings biçimi (e-posta taslağı ve imza bunu kullanır) ------------------

export function settingsFromCompany(c) {
  if (!c?.name) return null;
  return {
    companyName: c.name,
    contactName: c.contactName ?? '',
    email: c.email ?? '',
    phone: c.phone ?? '',
    validityDays: c.validityDays,
    defaultPaymentTerms: obj(c.salesTerms).paymentTerms ?? '',
  };
}

// ---- Yapay zekâ bağlamı -------------------------------------------------------------------

const compactObj = (o) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== '' && !(Array.isArray(v) && !v.length)));

/**
 * İleride gelen e-postayı yanıtlayacak AI için firmanın bilgileri. YALNIZCA verilen companyId'nin verisini okur.
 * Banka bilgileri varsayılan olarak dahil edilmez (proforma gibi ihtiyaç duyulan durumlarda açıkça istenir).
 * @param {import('../db.js').Db} db
 * @param {string} companyId
 * @param {{ includeBankAccounts?: boolean, cipher?: ReturnType<typeof import('../data-crypto.js').createDataCipher> | null }} [opts]
 */
export async function buildCompanyAiContext(db, companyId, { includeBankAccounts = false, cipher = null } = {}) {
  const company = await db.company.findUnique({ where: { id: companyId } });
  if (!company) return null;
  const products = await db.product.findMany({
    where: { companyId, isActive: true },
    orderBy: { name: 'asc' },
    take: MAX_AI_CONTEXT_PRODUCTS,
  });
  const sector = SECTORS.find((s) => s.key === company.sector) ?? SECTORS[0];
  const fieldLabels = Object.fromEntries(SECTORS.flatMap((s) => s.productFields.map((f) => [f.key, f.unit ? `${f.label} (${f.unit})` : f.label])));
  const terms = pick(SALES_TERM_DEFAULTS, company.salesTerms);

  const context = {
    companyId: company.id,
    company: compactObj({
      name: company.name,
      sector: sector.label,
      description: company.description,
      country: company.country,
      city: company.city,
      website: company.website,
      email: company.email,
      phone: company.phone,
      contactName: company.contactName,
    }),
    salesTerms: compactObj({ ...terms, aiInstructions: undefined, quoteValidityDays: company.validityDays }),
    logistics: compactObj(pick(LOGISTICS_DEFAULTS, company.logistics)),
    instructions: terms.aiInstructions || null,
    products: products.map((p) => {
      const out = productOut(p);
      const specs = {};
      for (const [k, v] of Object.entries(out.attributes.fields)) specs[fieldLabels[k] ?? k] = v;
      for (const { label, value } of out.attributes.custom) specs[label] = value;
      return compactObj({
        id: out.id,
        name: out.name,
        sku: out.sku,
        category: out.category,
        description: out.description,
        unit: out.unit,
        unitPrice: out.unitPrice,
        currency: out.currency,
        minOrderQty: out.minOrderQty,
        leadTime: out.leadTime,
        leadTimeDays: out.leadTimeDays,
        stockQuantity: out.stockQuantity,
        productionCapacity: out.productionCapacity,
        dimensions: out.dimensions,
        packaging: out.packaging,
        specs: Object.keys(specs).length ? specs : null,
      });
    }),
  };

  if (includeBankAccounts) {
    if (!cipher) throw new Error('Banka bilgileri için şifreleme anahtarı gerekli.');
    const rows = await db.companyBankAccount.findMany({ where: { companyId }, orderBy: { createdAt: 'asc' } });
    context.bankAccounts = rows.map((r) => {
      const { id, createdAt, updatedAt, ibanMasked, ...rest } = bankAccountOut(r, cipher.decrypt(r.encryptedData, companyId));
      return compactObj(rest);
    });
  }
  return context;
}

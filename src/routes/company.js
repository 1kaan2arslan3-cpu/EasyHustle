// /api/company-schema ve /api/companies/:companyId/... — Firma Bilgileri.
//
// Yetkilendirme company_id bazlıdır: her istekte kullanıcının o firmaya üyeliği veritabanından kontrol edilir.
// Üye olmayan kullanıcı için firma "yok" gibi davranılır (404) — başka firmaların varlığı açığa çıkmaz.
// Değiştirme işlemleri ve banka bilgileri yalnızca owner/admin rolündedir.
import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { DecryptError } from '../data-crypto.js';
import { HttpError, validate } from '../http.js';
import { BankAccountSchema, LogisticsSchema, LogoSchema, ProductSchema, ProfileSchema, SalesTermsSchema } from '../company/schemas.js';
import { companySchemaOut } from '../company/sectors.js';
import {
  MAX_BANK_ACCOUNTS,
  MAX_PRODUCTS,
  bankAccountOut,
  buildCompanyAiContext,
  canManage,
  companyOut,
  ensureCompanyForUser,
  findMembership,
  productData,
  productOut,
  profileData,
} from '../company/service.js';

const MAX_LOGO_BYTES = 256 * 1024;

/** Dosyanın gerçek türü (uzantıya / bildirilen türe güvenilmez). SVG kabul edilmez (betik içerebilir). */
function detectImageType(buf) {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * @param {{ db: import('../db.js').Db, cipher: ReturnType<typeof import('../data-crypto.js').createDataCipher> | null }} deps
 */
export function companyRouter({ db, cipher }) {
  const r = Router();

  // Seçenek listeleri ve sektör alanları (gizli bilgi içermez)
  r.get('/company-schema', (_req, res) => {
    res.set('Cache-Control', 'private, max-age=300').json(companySchemaOut());
  });

  r.use('/companies', requireAuth, (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Giriş yapmış kullanıcının firması (yoksa oluşturulur)
  r.get('/companies/current', async (req, res) => {
    const { company, role } = await ensureCompanyForUser(db, req.user.id);
    res.json({ company: companyOut(company, role) });
  });

  // ---- Firma kapsamındaki uçlar: üyelik kontrolü ----
  const c = Router({ mergeParams: true });
  r.use(
    '/companies/:companyId',
    async (req, _res, next) => {
      const m = await findMembership(db, req.params.companyId, req.user.id);
      if (!m) throw new HttpError(404, 'Firma bulunamadı.', 'COMPANY_NOT_FOUND');
      req.company = { id: m.companyId, role: m.role };
      next();
    },
    c,
  );

  const requireManager = (req, _res, next) => {
    if (!canManage(req.company.role)) throw new HttpError(403, 'Bu işlem için firma yöneticisi yetkisi gerekir.', 'COMPANY_FORBIDDEN');
    next();
  };
  const requireCipher = (_req, _res, next) => {
    if (!cipher) {
      throw new HttpError(
        503,
        'Banka bilgileri için sunucuda şifreleme anahtarı (DATA_ENCRYPTION_KEY) tanımlı değil. Yönetici .env dosyasına ekledikten sonra kullanılabilir.',
        'ENCRYPTION_UNAVAILABLE',
      );
    }
    next();
  };

  const loadCompany = async (req) => companyOut(await db.company.findUniqueOrThrow({ where: { id: req.company.id } }), req.company.role);

  c.get('/', async (req, res) => {
    res.json({ company: await loadCompany(req) });
  });

  // ---- A. Temel bilgiler ----
  c.put('/profile', requireManager, async (req, res) => {
    const data = profileData(validate(ProfileSchema, req.body));
    await db.company.update({ where: { id: req.company.id }, data });
    res.json({ company: await loadCompany(req) });
  });

  // ---- C. Satış ve ticaret koşulları ----
  c.put('/sales-terms', requireManager, async (req, res) => {
    const { validityDays, ...salesTerms } = validate(SalesTermsSchema, req.body);
    await db.company.update({
      where: { id: req.company.id },
      data: { salesTerms, ...(validityDays !== null ? { validityDays } : {}) },
    });
    res.json({ company: await loadCompany(req) });
  });

  // ---- D. Paketleme ve lojistik ----
  c.put('/logistics', requireManager, async (req, res) => {
    const logistics = validate(LogisticsSchema, req.body);
    await db.company.update({ where: { id: req.company.id }, data: { logistics } });
    res.json({ company: await loadCompany(req) });
  });

  // ---- Logo ----
  c.get('/logo', async (req, res) => {
    const row = await db.company.findUnique({ where: { id: req.company.id }, select: { logoData: true, logoMime: true } });
    if (!row?.logoData) throw new HttpError(404, 'Logo yok.', 'NOT_FOUND');
    res.set({
      'Content-Type': row.logoMime,
      // ?v= sürümüyle istenir; logo değişince adres de değişir
      'Cache-Control': req.query.v ? 'private, max-age=31536000, immutable' : 'private, no-cache',
      'Content-Security-Policy': "default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(Buffer.from(row.logoData));
  });

  c.put('/logo', requireManager, async (req, res) => {
    const { dataUrl } = validate(LogoSchema, req.body);
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(dataUrl);
    if (!m) throw new HttpError(400, 'Logo PNG, JPEG veya WebP olmalı.', 'VALIDATION_ERROR', { logo: 'Logo PNG, JPEG veya WebP olmalı.' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > MAX_LOGO_BYTES) {
      throw new HttpError(400, 'Logo en fazla 256 KB olabilir.', 'VALIDATION_ERROR', { logo: 'Logo en fazla 256 KB olabilir.' });
    }
    const type = detectImageType(buf);
    if (!type || type !== m[1]) {
      throw new HttpError(400, 'Dosya geçerli bir PNG, JPEG veya WebP görseli değil.', 'VALIDATION_ERROR', { logo: 'Dosya geçerli bir görsel değil.' });
    }
    await db.company.update({ where: { id: req.company.id }, data: { logoData: buf, logoMime: type, logoUpdatedAt: new Date() } });
    res.json({ company: await loadCompany(req) });
  });

  c.delete('/logo', requireManager, async (req, res) => {
    await db.company.update({ where: { id: req.company.id }, data: { logoData: null, logoMime: null, logoUpdatedAt: null } });
    res.json({ company: await loadCompany(req) });
  });

  // ---- B. Ürünler ----
  const skuTaken = () => new HttpError(409, 'Bu ürün kodu (SKU) firmanızda başka bir üründe kayıtlı.', 'SKU_TAKEN', { sku: 'Bu ürün kodu başka bir üründe kayıtlı.' });
  c.get('/products', async (req, res) => {
    const rows = await db.product.findMany({
      where: { companyId: req.company.id },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      take: MAX_PRODUCTS,
    });
    res.json({ products: rows.map(productOut) });
  });

  c.post('/products', requireManager, async (req, res) => {
    const data = productData(validate(ProductSchema, req.body));
    const count = await db.product.count({ where: { companyId: req.company.id } });
    if (count >= MAX_PRODUCTS) throw new HttpError(409, `Bir firma en fazla ${MAX_PRODUCTS} ürün ekleyebilir.`, 'LIMIT_REACHED');
    let row;
    try {
      row = await db.product.create({ data: { ...data, companyId: req.company.id } });
    } catch (err) {
      if (err?.code === 'P2002') throw skuTaken();
      throw err;
    }
    res.status(201).json({ product: productOut(row) });
  });

  c.put('/products/:productId', requireManager, async (req, res) => {
    const data = productData(validate(ProductSchema, req.body));
    let count;
    try {
      ({ count } = await db.product.updateMany({ where: { id: req.params.productId, companyId: req.company.id }, data }));
    } catch (err) {
      if (err?.code === 'P2002') throw skuTaken();
      throw err;
    }
    if (!count) throw new HttpError(404, 'Ürün bulunamadı.');
    const row = await db.product.findFirst({ where: { id: req.params.productId, companyId: req.company.id } });
    res.json({ product: productOut(row) });
  });

  c.delete('/products/:productId', requireManager, async (req, res) => {
    const { count } = await db.product.deleteMany({ where: { id: req.params.productId, companyId: req.company.id } });
    if (!count) throw new HttpError(404, 'Ürün bulunamadı.');
    res.json({ ok: true });
  });

  // ---- E. Banka hesapları (yalnızca owner/admin; şifreli saklanır) ----
  const decryptRow = (row) => {
    try {
      return bankAccountOut(row, cipher.decrypt(row.encryptedData, row.companyId));
    } catch (err) {
      if (err instanceof DecryptError) {
        throw new HttpError(500, 'Banka bilgileri çözülemedi. Şifreleme anahtarı (DATA_ENCRYPTION_KEY) değişmiş olabilir.', 'DECRYPT_FAILED');
      }
      throw err;
    }
  };

  c.get('/bank-accounts', requireManager, requireCipher, async (req, res) => {
    const rows = await db.companyBankAccount.findMany({ where: { companyId: req.company.id }, orderBy: { createdAt: 'asc' } });
    res.json({ bankAccounts: rows.map(decryptRow) });
  });

  c.post('/bank-accounts', requireManager, requireCipher, async (req, res) => {
    const data = validate(BankAccountSchema, req.body);
    const count = await db.companyBankAccount.count({ where: { companyId: req.company.id } });
    if (count >= MAX_BANK_ACCOUNTS) throw new HttpError(409, `En fazla ${MAX_BANK_ACCOUNTS} banka hesabı eklenebilir.`, 'LIMIT_REACHED');
    const row = await db.companyBankAccount.create({
      data: { companyId: req.company.id, encryptedData: cipher.encrypt(data, req.company.id) },
    });
    res.status(201).json({ bankAccount: bankAccountOut(row, data) });
  });

  c.put('/bank-accounts/:accountId', requireManager, requireCipher, async (req, res) => {
    const data = validate(BankAccountSchema, req.body);
    const { count } = await db.companyBankAccount.updateMany({
      where: { id: req.params.accountId, companyId: req.company.id },
      data: { encryptedData: cipher.encrypt(data, req.company.id) },
    });
    if (!count) throw new HttpError(404, 'Banka hesabı bulunamadı.');
    const row = await db.companyBankAccount.findFirst({ where: { id: req.params.accountId, companyId: req.company.id } });
    res.json({ bankAccount: bankAccountOut(row, data) });
  });

  c.delete('/bank-accounts/:accountId', requireManager, async (req, res) => {
    const { count } = await db.companyBankAccount.deleteMany({ where: { id: req.params.accountId, companyId: req.company.id } });
    if (!count) throw new HttpError(404, 'Banka hesabı bulunamadı.');
    res.json({ ok: true });
  });

  // ---- AI veri önizlemesi: gelecekteki e-posta yanıtlayıcının göreceği veriler (banka bilgileri hariç) ----
  c.get('/ai-context', requireManager, async (req, res) => {
    res.json({ context: await buildCompanyAiContext(db, req.company.id) });
  });

  return r;
}

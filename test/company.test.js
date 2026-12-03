// Firma Bilgileri: firma oluşturma, bölüm bölüm kaydetme, ürünler, banka hesapları (şifreli), logo,
// company_id bazlı yetkilendirme (firmalar arası izolasyon), roller, AI bağlamı ve eski /api/settings uyumluluğu.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.DEMO_MODE = '1';

const { createApp } = await import('../src/app.js');
const { createTestDb } = await import('./helpers/db.js');
const { loadConfig } = await import('../src/config.js');
const { createEmailService } = await import('../src/email/service.js');
const { createMemoryProvider } = await import('../src/email/providers.js');
const { buildCompanyAiContext } = await import('../src/company/service.js');
const { isValidIban } = await import('../src/company/schemas.js');
const { createDataCipher, parseEncryptionKey } = await import('../src/data-crypto.js');

const KEY = randomBytes(32).toString('base64');
const VALID_IBAN = 'TR330006100519786457841326';
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const email = createEmailService({ provider: createMemoryProvider(), from: 'Test <t@example.test>', appUrl: 'http://app.test', appName: 'EasyHustle' });

let testDb;
let db;
const servers = [];

async function startApp(env = {}) {
  const config = loadConfig({ NODE_ENV: 'test', APP_URL: 'http://app.test', ...env }, process.cwd());
  const app = createApp({ db, email, config, limits: { auth: 1000, send: 1000 } });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

let base;
before(async () => {
  testDb = await createTestDb();
  db = testDb.db;
  base = await startApp({ DATA_ENCRYPTION_KEY: KEY });
});
after(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  await testDb?.cleanup();
});

function client(url = base) {
  let cookie = '';
  return async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(url + path, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('ita_session='));
    if (set) cookie = set.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : await res.arrayBuffer();
    return { status: res.status, data, headers: res.headers };
  };
}

let seq = 0;
async function newUser(name = 'Deniz Kaya', url = base) {
  const c = client(url);
  const r = await c('/api/auth/register', { method: 'POST', body: { name, email: `firma${++seq}@ornek.com`, password: 'guclu-sifre-2026' } });
  assert.equal(r.status, 201);
  const { data } = await c('/api/companies/current');
  return { c, user: r.data.user, company: data.company, path: `/api/companies/${data.company.id}` };
}

// ---- Firma oluşturma ---------------------------------------------------------------------

describe('firma oluşturma ve şema', () => {
  test('seçenek listeleri ve sektör alanları gelir', async () => {
    const { status, data } = await client()('/api/company-schema');
    assert.equal(status, 200);
    assert.ok(data.sectors.find((s) => s.key === 'textile').productFields.some((f) => f.key === 'composition'));
    assert.ok(data.incoterms.includes('FOB'));
    assert.ok(data.paymentMethods.some((p) => p.key === 'lc'));
  });

  test('giriş yapmadan firma uçlarına erişilemez', async () => {
    assert.equal((await client()('/api/companies/current')).status, 401);
    assert.equal((await client()('/api/companies/abc/products')).status, 401);
  });

  test('ilk erişimde boş firma oluşur, kullanıcı owner olur; eşzamanlı istekler tek firma oluşturur', async () => {
    const c = client();
    await c('/api/auth/register', { method: 'POST', body: { name: 'Eş Zaman', email: 'eszaman@ornek.com', password: 'guclu-sifre-2026' } });
    const results = await Promise.all([1, 2, 3].map(() => c('/api/companies/current')));
    const ids = new Set(results.map((r) => r.data.company.id));
    assert.equal(ids.size, 1);
    const { company } = results[0].data;
    assert.equal(company.role, 'owner');
    assert.equal(company.canManage, true);
    assert.equal(company.name, '');
    assert.equal(company.sector, 'general');
    assert.equal(company.validityDays, 30);
    assert.deepEqual(company.salesTerms.incoterms, []);
    const me = (await c('/api/auth/me')).data.user;
    assert.equal(await db.companyMember.count({ where: { userId: me.id } }), 1);
  });

  test('yanıtlar önbelleğe alınmaz', async () => {
    const { c, path } = await newUser();
    const r = await c(path);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  });
});

// ---- A. Temel bilgiler -------------------------------------------------------------------------

describe('temel bilgiler', () => {
  test('firma adı zorunlu; hatalı e-posta / web sitesi / telefon / sektör alan bazında reddedilir', async () => {
    const { c, path } = await newUser();
    const r = await c(`${path}/profile`, { method: 'PUT', body: { name: '  ', email: 'x@', website: 'not a site', phone: 'abc', sector: 'uzay' } });
    assert.equal(r.status, 400);
    assert.equal(r.data.code, 'VALIDATION_ERROR');
    assert.match(r.data.fields.name, /zorunlu/);
    assert.match(r.data.fields.email, /e-posta/);
    assert.match(r.data.fields.website, /web sitesi/);
    assert.match(r.data.fields.phone, /Telefon/);
    assert.match(r.data.fields.sector, /sektör/);
  });

  test('kaydedilir, web sitesine https eklenir, boş alanlar boş döner', async () => {
    const { c, path } = await newUser();
    const body = {
      name: 'Anadolu Tekstil A.Ş.',
      sector: 'textile',
      description: 'Havlu ve bornoz üreticisi.',
      country: 'Türkiye',
      city: 'Denizli',
      phone: '+90 258 000 00 00',
      email: 'export@anadolu.example',
      website: 'www.anadolu.example',
      taxNumber: '1234567890',
      contactName: 'İhracat Ekibi',
      address: '',
    };
    const r = await c(`${path}/profile`, { method: 'PUT', body });
    assert.equal(r.status, 200);
    assert.equal(r.data.company.website, 'https://www.anadolu.example');
    assert.equal(r.data.company.sector, 'textile');
    assert.equal(r.data.company.address, '');
    const row = await db.company.findUnique({ where: { id: r.data.company.id } });
    assert.equal(row.address, null, 'boş metin null saklanır');
    assert.equal((await c(path)).data.company.name, 'Anadolu Tekstil A.Ş.');
  });
});

// ---- C / D. Satış koşulları ve lojistik ---------------------------------------------------------

describe('satış koşulları ve lojistik', () => {
  test('ödeme yöntemleri ve Incoterm listesi doğrulanır, sıralanır ve tekrarlar ayıklanır', async () => {
    const { c, path } = await newUser();
    const bad = await c(`${path}/sales-terms`, { method: 'PUT', body: { paymentMethods: ['bitcoin'], incoterms: ['XYZ'], validityDays: 0 } });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields['paymentMethods.0']);
    assert.ok(bad.data.fields['incoterms.0']);
    assert.match(bad.data.fields.validityDays, /en az 1/);

    const ok = await c(`${path}/sales-terms`, {
      method: 'PUT',
      body: { paymentMethods: ['lc', 'tt', 'lc'], incoterms: ['CIF', 'EXW', 'FOB', 'CIF'], paymentTerms: '%30 peşin', validityDays: '45', aiInstructions: 'Numune ücretlidir.' },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.data.company.salesTerms.paymentMethods, ['lc', 'tt']);
    assert.deepEqual(ok.data.company.salesTerms.incoterms, ['EXW', 'FOB', 'CIF']);
    assert.equal(ok.data.company.validityDays, 45);
    assert.equal(ok.data.company.salesTerms.aiInstructions, 'Numune ücretlidir.');
  });

  test('lojistik bilgileri isteğe bağlı ve kaydedilir; çok uzun değer reddedilir', async () => {
    const { c, path } = await newUser();
    const empty = await c(`${path}/logistics`, { method: 'PUT', body: {} });
    assert.equal(empty.status, 200);
    const r = await c(`${path}/logistics`, { method: 'PUT', body: { packagingType: 'Polibag + koli', unitsPerCarton: '24 adet', grossWeight: '12,5 kg' } });
    assert.equal(r.data.company.logistics.unitsPerCarton, '24 adet');
    assert.equal(r.data.company.logistics.netWeight, '');
    const long = await c(`${path}/logistics`, { method: 'PUT', body: { cartonDimensions: 'x'.repeat(101) } });
    assert.equal(long.status, 400);
    assert.match(long.data.fields.cartonDimensions, /100 karakter/);
  });
});

// ---- Eski /api/settings ------------------------------------------------------------------------

describe('eski /api/settings uyumluluğu', () => {
  test('ayarlar firmaya yazılır ve firmadan okunur', async () => {
    const { c, path } = await newUser();
    assert.equal((await c('/api/settings')).data.settings, null, 'firma adı boşken ayar yok');
    const put = await c('/api/settings', {
      method: 'PUT',
      body: { companyName: 'Eski Ayar Ltd.', contactName: 'Satış', email: 'satis@eski.example', phone: '', validityDays: 20, defaultPaymentTerms: 'Peşin' },
    });
    assert.equal(put.status, 200);
    assert.equal(put.data.settings.companyName, 'Eski Ayar Ltd.');
    const { company } = (await c(path)).data;
    assert.equal(company.name, 'Eski Ayar Ltd.');
    assert.equal(company.validityDays, 20);
    assert.equal(company.salesTerms.paymentTerms, 'Peşin');

    await c(`${path}/sales-terms`, { method: 'PUT', body: { paymentTerms: 'L/C' } });
    assert.equal((await c('/api/settings')).data.settings.defaultPaymentTerms, 'L/C');
  });
});

// ---- B. Ürünler --------------------------------------------------------------------------------------

describe('ürünler', () => {
  test('yalnızca ad zorunlu; fiyat varsa para birimi zorunlu; sayılar doğrulanır', async () => {
    const { c, path } = await newUser();
    const noName = await c(`${path}/products`, { method: 'POST', body: {} });
    assert.equal(noName.status, 400);
    assert.match(noName.data.fields.name, /zorunlu/);

    const noCurrency = await c(`${path}/products`, { method: 'POST', body: { name: 'Havlu', unitPrice: 2.5 } });
    assert.equal(noCurrency.status, 400);
    assert.match(noCurrency.data.fields.currency, /para birimi/);

    const badNum = await c(`${path}/products`, { method: 'POST', body: { name: 'Havlu', unitPrice: -1, currency: 'USD', minOrderQty: 0 } });
    assert.equal(badNum.status, 400);
    assert.ok(badNum.data.fields.unitPrice);
    assert.ok(badNum.data.fields.minOrderQty);

    const minimal = await c(`${path}/products`, { method: 'POST', body: { name: 'Danışmanlık hizmeti' } });
    assert.equal(minimal.status, 201);
    assert.equal(minimal.data.product.unitPrice, null);
    assert.equal(minimal.data.product.isActive, true);
  });

  test('ekle, listele, güncelle, sil — sektör ve serbest özelliklerle', async () => {
    const { c, path } = await newUser();
    const body = {
      name: 'Banyo havlusu 70x140',
      sku: 'HVL-002',
      category: 'Havlu',
      unit: 'adet',
      unitPrice: '3,85',
      currency: 'usd',
      minOrderQty: 500,
      leadTime: '20 gün',
      packaging: '24 adet / koli',
      attributes: { fields: { composition: '%100 pamuk', gsm: '500', colors: '' }, custom: [{ label: 'Nakış', value: 'Var' }, { label: '', value: '' }] },
    };
    const created = await c(`${path}/products`, { method: 'POST', body });
    assert.equal(created.status, 201);
    const p = created.data.product;
    assert.equal(p.unitPrice, 3.85);
    assert.equal(p.currency, 'USD');
    assert.deepEqual(p.attributes.fields, { composition: '%100 pamuk', gsm: '500' }, 'boş özellikler atılır');
    assert.deepEqual(p.attributes.custom, [{ label: 'Nakış', value: 'Var' }]);

    const badAttr = await c(`${path}/products`, { method: 'POST', body: { name: 'X', attributes: { custom: [{ label: '', value: 'değer' }] } } });
    assert.equal(badAttr.status, 400);
    assert.ok(badAttr.data.fields['attributes.custom']);

    const updated = await c(`${path}/products/${p.id}`, { method: 'PUT', body: { ...body, unitPrice: 4.1, isActive: false } });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.product.unitPrice, 4.1);
    assert.equal(updated.data.product.isActive, false);

    const list = (await c(`${path}/products`)).data.products;
    assert.equal(list.length, 1);

    assert.equal((await c(`${path}/products/${p.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await c(`${path}/products/${p.id}`, { method: 'DELETE' })).status, 404);
    assert.equal((await c(`${path}/products`)).data.products.length, 0);
  });
});

// ---- Firmalar arası izolasyon ve roller --------------------------------------------------------------

describe('company_id bazlı yetkilendirme', () => {
  test('başka bir firmanın verisine hiçbir yoldan erişilemez', async () => {
    const a = await newUser('Ayşe A');
    const b = await newUser('Burak B');
    await a.c(`${a.path}/profile`, { method: 'PUT', body: { name: 'A Firması' } });
    const prodA = (await a.c(`${a.path}/products`, { method: 'POST', body: { name: 'A ürünü', unitPrice: 10, currency: 'EUR' } })).data.product;

    // B, A'nın firma yoluna erişemez (var olduğu da anlaşılmaz)
    for (const [method, p, body] of [
      ['GET', a.path],
      ['PUT', `${a.path}/profile`, { name: 'Ele geçirildi' }],
      ['GET', `${a.path}/products`],
      ['POST', `${a.path}/products`, { name: 'Sızma' }],
      ['DELETE', `${a.path}/products/${prodA.id}`],
      ['GET', `${a.path}/bank-accounts`],
      ['GET', `${a.path}/ai-context`],
      ['GET', `${a.path}/logo`],
    ]) {
      const r = await b.c(p, { method, body });
      assert.equal(r.status, 404, `${method} ${p}`);
      assert.equal(r.data.code, 'COMPANY_NOT_FOUND');
    }
    assert.equal((await b.c('/api/companies/olmayan-firma')).status, 404);

    // B kendi firma yolunda A'nın ürün kimliğini kullanamaz
    assert.equal((await b.c(`${b.path}/products/${prodA.id}`, { method: 'PUT', body: { name: 'Değişti' } })).status, 404);
    assert.equal((await b.c(`${b.path}/products/${prodA.id}`, { method: 'DELETE' })).status, 404);

    // A'nın verisi değişmedi
    const aCompany = (await a.c(a.path)).data.company;
    assert.equal(aCompany.name, 'A Firması');
    const aProducts = (await a.c(`${a.path}/products`)).data.products;
    assert.deepEqual(aProducts.map((p) => p.name), ['A ürünü']);
    assert.equal((await b.c(`${b.path}/products`)).data.products.length, 0);
  });

  test('member rolü görüntüler ama değiştiremez; banka bilgilerine erişemez', async () => {
    const owner = await newUser('Sahip');
    const viewer = await newUser('Görüntüleyen');
    await db.companyMember.create({ data: { companyId: owner.company.id, userId: viewer.user.id, role: 'member' } });

    const view = await viewer.c(owner.path);
    assert.equal(view.status, 200);
    assert.equal(view.data.company.role, 'member');
    assert.equal(view.data.company.canManage, false);
    assert.equal((await viewer.c(`${owner.path}/products`)).status, 200);

    for (const [method, p, body] of [
      ['PUT', `${owner.path}/profile`, { name: 'X' }],
      ['PUT', `${owner.path}/sales-terms`, {}],
      ['PUT', `${owner.path}/logistics`, {}],
      ['POST', `${owner.path}/products`, { name: 'X' }],
      ['PUT', `${owner.path}/logo`, { dataUrl: `data:image/png;base64,${PNG_1PX}` }],
      ['GET', `${owner.path}/bank-accounts`],
      ['POST', `${owner.path}/bank-accounts`, { bankName: 'X', accountHolder: 'Y', iban: VALID_IBAN }],
      ['GET', `${owner.path}/ai-context`],
    ]) {
      const r = await viewer.c(p, { method, body });
      assert.equal(r.status, 403, `${method} ${p}`);
      assert.equal(r.data.code, 'COMPANY_FORBIDDEN');
    }
  });
});

// ---- E. Banka hesapları ------------------------------------------------------------------------------

describe('banka hesapları', () => {
  test('IBAN sağlaması', () => {
    assert.equal(isValidIban(VALID_IBAN), true);
    assert.equal(isValidIban('TR330006100519786457841327'), false);
    assert.equal(isValidIban('GB82WEST12345698765432'), true);
    assert.equal(isValidIban('TR12'), false);
  });

  test('doğrulama, şifreli saklama, maskeleme, güncelleme ve silme', async () => {
    const { c, path, company } = await newUser();
    const bad = await c(`${path}/bank-accounts`, { method: 'POST', body: { bankName: '', accountHolder: 'A', iban: 'TR00 1234', swiftBic: '12' } });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields.bankName);
    assert.match(bad.data.fields.iban, /IBAN/);
    assert.match(bad.data.fields.swiftBic, /SWIFT/);

    const neither = await c(`${path}/bank-accounts`, { method: 'POST', body: { bankName: 'Banka', accountHolder: 'A' } });
    assert.match(neither.data.fields.iban, /en az birini/);

    const created = await c(`${path}/bank-accounts`, {
      method: 'POST',
      body: { bankName: 'Ziraat Bankası', branchName: 'Denizli', accountHolder: 'Anadolu Tekstil', iban: 'tr33 0006 1005 1978 6457 8413 26', swiftBic: 'tczb tr2a xxx', currencies: ['usd', 'EUR', 'USD'] },
    });
    assert.equal(created.status, 201);
    const acc = created.data.bankAccount;
    assert.equal(acc.iban, VALID_IBAN);
    assert.equal(acc.ibanMasked, 'TR33 •••• •••• 1326');
    assert.equal(acc.swiftBic, 'TCZBTR2AXXX');
    assert.deepEqual(acc.currencies, ['USD', 'EUR']);

    // Veritabanında düz metin yok
    const row = await db.companyBankAccount.findUnique({ where: { id: acc.id } });
    assert.ok(row.encryptedData.startsWith('v1.'));
    for (const secret of [VALID_IBAN, 'Ziraat', 'TCZBTR2AXXX', 'Anadolu']) assert.ok(!row.encryptedData.includes(secret), secret);
    // Kayıt başka firmaya kopyalansa çözülemez (companyId ek doğrulama verisi)
    const cipher = createDataCipher(parseEncryptionKey(KEY));
    assert.equal(cipher.decrypt(row.encryptedData, company.id).iban, VALID_IBAN);
    assert.throws(() => cipher.decrypt(row.encryptedData, 'baska-firma'));

    const list = await c(`${path}/bank-accounts`);
    assert.equal(list.headers.get('cache-control'), 'no-store');
    assert.equal(list.data.bankAccounts[0].iban, VALID_IBAN);

    const upd = await c(`${path}/bank-accounts/${acc.id}`, { method: 'PUT', body: { bankName: 'Ziraat Bankası', accountHolder: 'Anadolu Tekstil A.Ş.', accountNumber: '12345678' } });
    assert.equal(upd.status, 200);
    assert.equal(upd.data.bankAccount.iban, '');
    assert.equal(upd.data.bankAccount.accountNumber, '12345678');

    assert.equal((await c(`${path}/bank-accounts/${acc.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await c(`${path}/bank-accounts`)).data.bankAccounts.length, 0);
  });

  test('şifreleme anahtarı yoksa banka uçları 503, diğer firma uçları çalışır', async () => {
    const url = await startApp({});
    const { c, path } = await newUser('Anahtarsız', url);
    const r = await c(`${path}/bank-accounts`);
    assert.equal(r.status, 503);
    assert.equal(r.data.code, 'ENCRYPTION_UNAVAILABLE');
    assert.equal((await c(`${path}/profile`, { method: 'PUT', body: { name: 'Çalışıyor' } })).status, 200);
  });

  test('geçersiz DATA_ENCRYPTION_KEY sunucuyu başlatmaz', () => {
    assert.throws(() => loadConfig({ DATA_ENCRYPTION_KEY: 'kisa' }, process.cwd()), /DATA_ENCRYPTION_KEY/);
  });
});

// ---- Logo -----------------------------------------------------------------------------------------------

describe('logo', () => {
  test('PNG yüklenir ve güvenli başlıklarla sunulur; SVG ve türü uyuşmayan dosya reddedilir', async () => {
    const { c, path } = await newUser();
    const svg = await c(`${path}/logo`, { method: 'PUT', body: { dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}` } });
    assert.equal(svg.status, 400);
    const lying = await c(`${path}/logo`, { method: 'PUT', body: { dataUrl: `data:image/jpeg;base64,${PNG_1PX}` } });
    assert.equal(lying.status, 400);
    const big = await c(`${path}/logo`, { method: 'PUT', body: { dataUrl: `data:image/png;base64,${Buffer.alloc(300 * 1024).toString('base64')}` } });
    assert.equal(big.status, 400);

    const ok = await c(`${path}/logo`, { method: 'PUT', body: { dataUrl: `data:image/png;base64,${PNG_1PX}` } });
    assert.equal(ok.status, 200);
    assert.equal(typeof ok.data.company.logo.version, 'number');
    const img = await c(`${path}/logo?v=${ok.data.company.logo.version}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    assert.match(img.headers.get('cache-control'), /private/);
    assert.deepEqual(Buffer.from(img.data), Buffer.from(PNG_1PX, 'base64'));

    const del = await c(`${path}/logo`, { method: 'DELETE' });
    assert.equal(del.data.company.logo, null);
    assert.equal((await c(`${path}/logo`)).status, 404);
  });
});

// ---- AI bağlamı ----------------------------------------------------------------------------------------

describe('yapay zekâ bağlamı', () => {
  test('yalnızca ilgili firmanın aktif ürünleri, koşulları ve talimatları; banka bilgisi yok', async () => {
    const a = await newUser('AI A');
    const b = await newUser('AI B');
    await a.c(`${a.path}/profile`, { method: 'PUT', body: { name: 'A Tekstil', sector: 'textile', description: 'Havlu üreticisi' } });
    await a.c(`${a.path}/sales-terms`, { method: 'PUT', body: { incoterms: ['FOB'], aiInstructions: 'Numune ücretlidir.', paymentTerms: '%30 peşin' } });
    await a.c(`${a.path}/products`, { method: 'POST', body: { name: 'Havlu', unitPrice: 3.5, currency: 'USD', attributes: { fields: { gsm: '500' } } } });
    await a.c(`${a.path}/products`, { method: 'POST', body: { name: 'Eski ürün', isActive: false } });
    await a.c(`${a.path}/bank-accounts`, { method: 'POST', body: { bankName: 'Gizli Banka', accountHolder: 'A', iban: VALID_IBAN } });
    await b.c(`${b.path}/profile`, { method: 'PUT', body: { name: 'B Ambalaj' } });
    await b.c(`${b.path}/products`, { method: 'POST', body: { name: 'Koli', unitPrice: 1, currency: 'EUR' } });

    const ctx = (await a.c(`${a.path}/ai-context`)).data.context;
    assert.equal(ctx.companyId, a.company.id);
    assert.equal(ctx.company.name, 'A Tekstil');
    assert.equal(ctx.company.sector, 'Tekstil ve hazır giyim');
    assert.equal(ctx.instructions, 'Numune ücretlidir.');
    assert.deepEqual(ctx.salesTerms.incoterms, ['FOB']);
    assert.deepEqual(ctx.products.map((p) => p.name), ['Havlu'], 'pasif ürün dahil değil');
    assert.deepEqual(ctx.products[0].specs, { 'Gramaj (g/m²)': '500' });
    const text = JSON.stringify(ctx);
    for (const leak of ['B Ambalaj', 'Koli', 'Gizli Banka', VALID_IBAN]) assert.ok(!text.includes(leak), leak);

    // Banka bilgisi yalnızca açıkça istenirse ve yine yalnızca bu firmanınki
    const withBank = await buildCompanyAiContext(db, a.company.id, { includeBankAccounts: true, cipher: createDataCipher(parseEncryptionKey(KEY)) });
    assert.equal(withBank.bankAccounts[0].iban, VALID_IBAN);
    assert.equal((await buildCompanyAiContext(db, b.company.id)).products[0].name, 'Koli');
  });
});

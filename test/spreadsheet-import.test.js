// Excel sistemi — 2. aşama: ürün / envanter içe aktarma (uçtan uca, gerçek API + gerçek veritabanı).
// Eşleme, doğrulama, önizleme, transaction'lı uygulama, geri alma, tekrar / eşzamanlılık koruması, firma izolasyonu.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';

const { createApp } = await import('../src/app.js');
const { createTestDb } = await import('./helpers/db.js');
const { loadConfig } = await import('../src/config.js');
const { createEmailService } = await import('../src/email/service.js');
const { createMemoryProvider } = await import('../src/email/providers.js');
const { autoMap, validateMapping, normalizeHeader } = await import('../src/spreadsheet/mapping.js');
const { parseNumberCell, detectNumberLocale, normalizeCurrency, headerCurrency, readRow } = await import('../src/spreadsheet/validate.js');
const { buildPlan } = await import('../src/spreadsheet/importer.js');
const { MAX_PRODUCTS } = await import('../src/company/service.js');

let testDb;
let db;
let server;
let base;

before(async () => {
  testDb = await createTestDb();
  db = testDb.db;
  const config = loadConfig({ NODE_ENV: 'test', APP_URL: 'http://app.test' }, process.cwd());
  const email = createEmailService({ provider: createMemoryProvider(), from: 'T <t@example.test>', appUrl: 'http://app.test', appName: 'EasyHustle' });
  const app = createApp({ db, email, config, limits: { auth: 1000, imports: 1000 }, mailDeps: { agent: null, sync: async () => ({}) } });
  server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server?.close(r));
  await testDb?.cleanup();
});

let seq = 0;
async function company(name = 'Firma') {
  let cookie = '';
  const c = async (p, { method = 'GET', body, raw, fileName } = {}) => {
    const headers = { ...(cookie ? { Cookie: cookie } : {}) };
    let payload;
    if (raw) {
      headers['Content-Type'] = 'application/octet-stream';
      headers['X-File-Name'] = encodeURIComponent(fileName);
      payload = raw;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(base + p, { method, headers, body: payload });
    const set = res.headers.getSetCookie().find((x) => x.startsWith('ita_session='));
    if (set) cookie = set.split(';')[0];
    const t = await res.text();
    let data = null;
    try {
      data = t ? JSON.parse(t) : null;
    } catch {
      data = t;
    }
    return { status: res.status, data };
  };
  const reg = await c('/api/auth/register', { method: 'POST', body: { name, email: `imp${++seq}@ornek.com`, password: 'guclu-sifre-2026' } });
  assert.equal(reg.status, 201);
  const { company: co } = (await c('/api/companies/current')).data;
  const p = `/api/companies/${co.id}`;
  return {
    c,
    id: co.id,
    userId: reg.data.user.id,
    path: p,
    upload: (buf, fileName = 'urunler.xlsx', query = '') => c(`${p}/imports${query}`, { method: 'POST', raw: buf, fileName }),
    apply: (id) => c(`${p}/imports/${id}/apply`, { method: 'POST' }),
    rollback: (id) => c(`${p}/imports/${id}/rollback`, { method: 'POST' }),
    products: async () => (await c(`${p}/products`)).data.products,
  };
}

async function xlsx(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Ürünler');
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const HEAD = ['Ürün Adı', 'Stok Kodu', 'Birim Fiyat', 'Para Birimi', 'Stok', 'Üretim Kapasitesi', 'Termin (gün)', 'Ölçüler', 'Paketleme', 'Birim'];
const bySku = (list) => Object.fromEntries(list.map((p) => [p.sku, p]));

describe('sütun eşleme', () => {
  test('Türkçe / İngilizce başlıklar otomatik eşlenir; tanınmayan sütun boş kalır', () => {
    const { mapping, confidence } = autoMap([...HEAD, 'Satış Fiyatı (EUR)', 'Renk', 'MOQ', 'Product Name']);
    assert.deepEqual(
      { ...mapping },
      {
        'Ürün Adı': 'name',
        'Stok Kodu': 'sku',
        'Birim Fiyat': 'unitPrice',
        'Para Birimi': 'currency',
        Stok: 'stockQuantity',
        'Üretim Kapasitesi': 'productionCapacity',
        'Termin (gün)': 'leadTimeDays',
        Ölçüler: 'dimensions',
        Paketleme: 'packaging',
        Birim: 'unit',
        'Satış Fiyatı (EUR)': null, // fiyat alanı daha güvenli "Birim Fiyat"a verildi
        Renk: null,
        MOQ: 'minOrderQty',
        'Product Name': null, // ad alanı zaten "Ürün Adı"na verildi
      },
    );
    assert.equal(confidence['Ürün Adı'], 1);
    assert.equal(normalizeHeader('  Ürün Adı: '), 'urun adi');
    assert.equal(autoMap(['Item', 'Price (USD)', 'Qty on hand']).mapping['Price (USD)'], 'unitPrice');
  });

  test('geçersiz eşleme reddedilir: bilinmeyen alan / sütun, aynı alan iki sütuna, ad ve SKU yok', () => {
    const h = ['A', 'B'];
    assert.equal(validateMapping({ A: 'name', B: 'sku' }, h).ok, true);
    assert.match(validateMapping({ A: 'fiyat_uydurma' }, h).errors.join(), /geçersiz alan/);
    assert.match(validateMapping({ C: 'name' }, h).errors.join(), /"C" adlı sütun yok/);
    assert.match(validateMapping({ A: 'name', B: 'name' }, h).errors.join(), /birden fazla sütuna/);
    assert.match(validateMapping({ A: 'unitPrice' }, h).errors.join(), /en az "Ürün adı" veya "SKU/);
    assert.equal(validateMapping(null, h).ok, false);
    assert.equal(validateMapping({ __proto__: { A: 'name' } }, h).ok, false);
  });
});

describe('sayı ve para birimi okuma', () => {
  test('Türkçe / İngilizce yazımlar, para işaretleri, hatalı değerler', () => {
    assert.deepEqual(parseNumberCell('1.234,50', 'tr'), { value: 1234.5, currency: null });
    assert.deepEqual(parseNumberCell('1,234.50', 'en'), { value: 1234.5, currency: null });
    assert.equal(parseNumberCell('3,85', 'tr').value, 3.85);
    assert.equal(parseNumberCell('1.500', 'tr').value, 1500);
    assert.equal(parseNumberCell('1.500', 'en').value, 1.5);
    assert.equal(parseNumberCell('1,500', 'en').value, 1500);
    assert.deepEqual(parseNumberCell('$3.85', 'en'), { value: 3.85, currency: 'USD' });
    assert.deepEqual(parseNumberCell('12,50 TL', 'tr'), { value: 12.5, currency: 'TRY' });
    assert.deepEqual(parseNumberCell('€ 7', 'en'), { value: 7, currency: 'EUR' });
    assert.equal(parseNumberCell('-5', 'en').value, -5, 'negatif sayı okunur; şema reddeder');
    assert.ok(parseNumberCell('abc', 'en').error);
    assert.ok(parseNumberCell('5-3', 'en').error);
    assert.ok(parseNumberCell(new Date(), 'en').error);
    assert.equal(parseNumberCell('', 'en').value, null);
    assert.equal(detectNumberLocale(['3,85', '1.234,50', '12']), 'tr');
    assert.equal(detectNumberLocale(['3.85', '1,234.50']), 'en');
    assert.equal(normalizeCurrency('tl'), 'TRY');
    assert.equal(normalizeCurrency('Euro'), 'EUR');
  });

  test('fiyat başlığındaki para birimi; öncelik: sütun > hücre işareti > başlık > varsayılan; fiyatsız satıra yazılmaz', () => {
    assert.equal(headerCurrency('Birim Fiyat (USD)'), 'USD');
    assert.equal(headerCurrency('Fiyat TL'), 'TRY');
    assert.equal(headerCurrency('Price €'), 'EUR');
    assert.equal(headerCurrency('FOB Fiyat'), null, 'FOB / EXW para birimi değildir');
    assert.equal(headerCurrency('Birim Fiyat'), null);

    const H = ['Ad', 'Fiyat (USD)', 'Döviz'];
    const m = { Ad: 'name', 'Fiyat (USD)': 'unitPrice', Döviz: 'currency' };
    assert.equal(readRow(['A', '5', 'TRY'], H, m, 'en', 'GBP').values.currency, 'TRY', 'para birimi sütunu önce gelir');
    assert.equal(readRow(['A', '5 €', null], H, m, 'en', 'GBP').values.currency, 'EUR', 'sonra hücredeki işaret');
    assert.equal(readRow(['A', '5', null], H, m, 'en', 'GBP').values.currency, 'USD', 'sonra fiyat başlığı');
    const plain = { Ad: 'name', Fiyat: 'unitPrice' };
    assert.equal(readRow(['A', '5'], ['Ad', 'Fiyat'], plain, 'en', 'GBP').values.currency, 'GBP', 'en son seçilen varsayılan');
    assert.equal('currency' in readRow(['A', null], ['Ad', 'Fiyat'], plain, 'en', 'GBP').values, false, 'fiyatsız satırda mevcut para birimi değişmez');
  });
});

describe('içe aktarma — uçtan uca', () => {
  test('XLSX: önizleme → uygula → ürünler, değişiklik kaydı, denetim kaydı, geçmiş', async () => {
    const A = await company('Anadolu Havlu');
    const buf = await xlsx([
      HEAD,
      ['Banyo havlusu 70x140', 'HVL-001', 3.85, 'USD', 3000, 2000, 20, '70 x 140 cm', '24 adet / koli', 'adet'],
      ['El havlusu', 'HVL-002', '2,10', 'usd', '1.500', null, 15, null, null, 'adet'],
      ['Bornoz', 'BRN-001', '12,50 $', null, 100, null, null, null, null, 'adet'],
    ]);
    const up = await A.upload(buf);
    assert.equal(up.status, 201, JSON.stringify(up.data));
    const job = up.data.import;
    assert.equal(job.status, 'preview');
    assert.deepEqual(job.totals, { rows: 3, valid: 3, invalid: 0, create: 3, update: 0, unchanged: 0 });
    assert.equal(job.canApply, true);
    assert.equal(job.mapping['Stok Kodu'], 'sku');
    assert.equal(job.preview.length, 3);
    assert.equal((await A.products()).length, 0, 'önizleme hiçbir şey yazmaz');

    const ap = await A.apply(job.id);
    assert.equal(ap.status, 200, JSON.stringify(ap.data));
    assert.equal(ap.data.import.status, 'applied');
    const p = bySku(await A.products());
    assert.equal(p['HVL-001'].unitPrice, 3.85);
    assert.equal(p['HVL-001'].stockQuantity, 3000);
    assert.equal(p['HVL-001'].leadTimeDays, 20);
    assert.equal(p['HVL-002'].unitPrice, 2.1, 'Türkçe ondalık virgül');
    assert.equal(p['HVL-002'].stockQuantity, 1500, 'Türkçe binlik nokta');
    assert.equal(p['HVL-002'].currency, 'USD');
    assert.equal(p['BRN-001'].currency, 'USD', 'para birimi fiyattaki $ işaretinden');
    assert.equal(await db.importChange.count({ where: { jobId: job.id } }), 3);
    const actions = (await db.auditLog.findMany({ where: { companyId: A.id }, orderBy: { createdAt: 'asc' } })).map((l) => l.action);
    assert.deepEqual(actions, ['import.preview', 'import.apply']);
    const hist = await A.c(`${A.path}/imports`);
    assert.equal(hist.data.imports[0].status, 'applied');
    assert.equal(hist.data.imports[0].preview, undefined, 'geçmiş listesi satır verisi taşımaz');
  });

  test('güncelleme: SKU ile eşleşir (büyük/küçük harf, boşluk), yalnızca değişen alanlar; boş hücre mevcut değeri silmez', async () => {
    const A = await company();
    await A.c(`${A.path}/products`, { method: 'POST', body: { name: 'Banyo havlusu', sku: 'HVL-001', unitPrice: 3.85, currency: 'USD', stockQuantity: 3000, dimensions: '70 x 140 cm' } });
    await A.c(`${A.path}/products`, { method: 'POST', body: { name: 'El havlusu', sku: 'HVL-002', unitPrice: 2.1, currency: 'USD', stockQuantity: 50 } });
    const buf = await xlsx([
      ['SKU', 'Ürün adı', 'Stok', 'Ölçüler', 'Fiyat'],
      [' hvl-001 ', null, 2500, null, null], // yalnızca stok değişir; ad / ölçü / fiyat korunur
      ['HVL-002', 'El havlusu', 50, null, 2.1], // değişiklik yok
      ['HVL-003', 'Kadife bornoz', 10, null, null], // yeni
    ]);
    const job = (await A.upload(buf)).data.import;
    assert.deepEqual(job.totals, { rows: 3, valid: 3, invalid: 0, create: 1, update: 1, unchanged: 1 });
    const upd = job.preview.find((r) => r.action === 'update');
    assert.deepEqual(upd.changed, [{ field: 'stockQuantity', label: 'Stok', before: 3000, after: 2500 }]);
    assert.equal((await A.apply(job.id)).status, 200);
    const p = bySku(await A.products());
    assert.equal(p['HVL-001'].stockQuantity, 2500);
    assert.equal(p['HVL-001'].name, 'Banyo havlusu');
    assert.equal(p['HVL-001'].dimensions, '70 x 140 cm');
    assert.equal(p['HVL-001'].unitPrice, 3.85);
    assert.equal(p['HVL-003'].name, 'Kadife bornoz');
    assert.equal(await db.importChange.count({ where: { jobId: job.id } }), 2, 'değişmeyen satır kaydedilmez');
  });

  test('hatalı veri: negatif stok, geçersiz fiyat, para birimsiz fiyat, yanlış tip, boş ad → satır numarasıyla rapor; uygulanamaz, hiçbir şey yazılmaz', async () => {
    const A = await company();
    const buf = await xlsx([
      ['Ürün adı', 'SKU', 'Fiyat', 'Para birimi', 'Stok', 'Termin (gün)', 'Durum'],
      ['Geçerli ürün', 'OK-1', 5, 'EUR', 10, 5, 'aktif'],
      ['Negatif stok', 'N-1', 5, 'EUR', -5, null, null],
      ['Bozuk fiyat', 'F-1', 'beş lira', 'EUR', 1, null, null],
      ['Negatif fiyat', 'F-2', -3, 'EUR', 1, null, null],
      ['Parasız fiyat', 'F-3', 7, null, 1, null, null],
      ['Kesirli termin', 'T-1', 1, 'EUR', 1, 2.5, null],
      ['Yanlış durum', 'D-1', 1, 'EUR', 1, null, 'belki'],
      [null, 'AD-YOK', 1, 'EUR', 1, null, null],
      ['Kötü para', 'C-1', 1, 'DOLLARS', 1, null, null],
      ['Çift hata', 'C-2', 'abc', 'EUR', -1, null, null],
    ]);
    const job = (await A.upload(buf)).data.import;
    assert.equal(job.totals.valid, 1);
    assert.equal(job.totals.invalid, 9);
    assert.equal(job.canApply, false);
    const at = (line) => job.issues.filter((i) => i.line === line).map((i) => i.message).join(' | ');
    assert.match(at(3), /Stok miktarı negatif olamaz/);
    assert.match(at(4), /Birim fiyat: "beş lira" sayı değil/);
    assert.match(at(5), /Birim fiyat negatif olamaz/);
    assert.match(at(6), /para birimini seçin/);
    assert.match(at(7), /tam gün/);
    assert.match(at(8), /Durum: "belki" anlaşılamadı/);
    assert.match(at(9), /Ürün adı zorunludur/);
    assert.match(at(10), /3 harfli kod/);
    assert.match(at(11), /"abc" sayı değil/);
    assert.match(at(11), /Stok miktarı negatif olamaz/, 'aynı satırdaki tüm hatalar');
    const ap = await A.apply(job.id);
    assert.equal(ap.status, 422);
    assert.equal(ap.data.code, 'IMPORT_HAS_ERRORS');
    assert.equal((await A.products()).length, 0);
  });

  test('eksik sütun: ad ve SKU bulunamazsa eşleme istenir; kullanıcı eşlemesiyle önizleme yeniden hesaplanır', async () => {
    const A = await company();
    const job = (await A.upload(await xlsx([['Mal', 'Adet'], ['Havlu', 5]]))).data.import;
    assert.equal(job.totals.mappingInvalid, true);
    assert.match(job.issues[0].message, /en az "Ürün adı" veya "SKU/);
    assert.equal(job.canApply, false);
    const bad = await A.c(`${A.path}/imports/${job.id}/mapping`, { method: 'PUT', body: { mapping: { Mal: 'name', Adet: 'name' } } });
    assert.equal(bad.status, 400);
    const ok = await A.c(`${A.path}/imports/${job.id}/mapping`, { method: 'PUT', body: { mapping: { Mal: 'name', Adet: 'stockQuantity' } } });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.deepEqual(ok.data.import.totals, { rows: 1, valid: 1, invalid: 0, create: 1, update: 0, unchanged: 0 });
    assert.equal((await A.apply(job.id)).status, 200);
    assert.equal((await A.products())[0].stockQuantity, 5);
  });

  test('tekrar eden SKU: dosya içinde (yazım farkıyla) hata; aynı ada sahip birden çok ürün belirsiz', async () => {
    const A = await company();
    await A.c(`${A.path}/products`, { method: 'POST', body: { name: 'Havlu' } });
    await A.c(`${A.path}/products`, { method: 'POST', body: { name: 'havlu ' , sku: 'X-1' } });
    const job = (await A.upload(await xlsx([['SKU', 'Ürün adı', 'Stok'], ['AB-1', 'A', 1], ['ab-1 ', 'B', 2], [null, 'Havlu', 3], [null, 'Yeni', 1], [null, 'yeni', 2]]))).data.import;
    const msgs = job.issues.map((i) => `${i.line}: ${i.message}`).join('\n');
    assert.match(msgs, /3: SKU "ab-1" dosyada tekrar ediyor \(satır 2\)/);
    assert.match(msgs, /4: "Havlu" adında 2 ürün var/);
    assert.match(msgs, /6: "yeni" dosyada SKU olmadan tekrar ediyor \(satır 5\)/);
    assert.equal(job.totals.valid, 2);
  });

  test('CSV: noktalı virgül, Türkçe sayı biçimi, Windows-1254 kodlama, formül görünümlü metin çalıştırılmaz', async () => {
    const A = await company();
    const text = 'Ürün Adı;Stok Kodu;Birim Fiyat;Para Birimi;Stok\nŞal örtü;SAL-1;"1.234,50";TL;12\n"=HYPERLINK(""http://kotu.example"",""tık"")";INJ-1;1;EUR;1\n';
    const cp1254 = Buffer.from([...text].map((ch) => ({ Ş: 0xde, ş: 0xfe, Ü: 0xdc, ü: 0xfc, ö: 0xf6, ı: 0xfd, İ: 0xdd, ğ: 0xf0 })[ch] ?? ch.charCodeAt(0)));
    const job = (await A.upload(cp1254, 'urunler.csv')).data.import;
    assert.equal(job.fileType, 'csv');
    assert.deepEqual(job.totals, { rows: 2, valid: 2, invalid: 0, create: 2, update: 0, unchanged: 0 });
    assert.equal((await A.apply(job.id)).status, 200);
    const p = bySku(await A.products());
    assert.equal(p['SAL-1'].name, 'Şal örtü');
    assert.equal(p['SAL-1'].unitPrice, 1234.5);
    assert.equal(p['SAL-1'].currency, 'TRY');
    assert.equal(p['INJ-1'].name, '=HYPERLINK("http://kotu.example","tık")', 'metin olarak saklanır, çalıştırılmaz');
  });

  test('para birimi yok: başlıktan okunur; yoksa tek yol gösteren not; seçilen varsayılan tüm fiyatlı satırlara uygulanır', async () => {
    const A = await company();
    const fromHeader = (await A.upload(Buffer.from('Ürün Adı;Stok Kodu;Birim Fiyat (USD)\nHavlu;H-1;3,40\n'), 'baslik.csv')).data.import;
    assert.equal(fromHeader.totals.invalid, 0, 'başlıktaki USD kullanılır');

    // Para birimi sütunu olmayan 60 ürünlük CSV (+ fiyatsız bir satır)
    const lines = Array.from({ length: 60 }, (_, i) => `Ürün ${i + 1};P-${i + 1};${i + 1},50;10`);
    const csv = `Ürün Adı;Stok Kodu;Birim Fiyat;Stok\n${lines.join('\n')}\nFiyatsız;P-X;;5\n`;
    const job = (await A.upload(Buffer.from(csv), 'urunler.csv')).data.import;
    assert.equal(job.totals.invalid, 60);
    assert.equal(job.defaultCurrency, null);
    assert.equal(job.issues[0].line, null, 'dosya düzeyinde not listenin başında');
    assert.match(job.issues[0].message, /^60 satırda fiyat var ama para birimi yok\. Aşağıdan tüm satırlar için para birimi seçin/);

    const put = (body) => A.c(`${A.path}/imports/${job.id}/mapping`, { method: 'PUT', body });
    assert.equal((await put({ mapping: job.mapping, defaultCurrency: 'EURO' })).status, 400, 'geçersiz kod');
    const fixed = await put({ mapping: job.mapping, defaultCurrency: 'eur' });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.data));
    assert.equal(fixed.data.import.defaultCurrency, 'EUR');
    assert.deepEqual(fixed.data.import.totals, { rows: 61, valid: 61, invalid: 0, create: 61, update: 0, unchanged: 0 });
    assert.equal(fixed.data.import.issues.length, 0);

    const kept = await put({ mapping: job.mapping });
    assert.equal(kept.data.import.defaultCurrency, 'EUR', 'gönderilmezse önceki seçim korunur (ör. AI eşleme)');
    const cleared = await put({ mapping: job.mapping, defaultCurrency: null });
    assert.equal(cleared.data.import.totals.invalid, 60, 'seçim kaldırılınca yeniden hatalı');
    await put({ mapping: job.mapping, defaultCurrency: 'EUR' });

    assert.equal((await A.apply(job.id)).status, 200);
    const p = bySku(await A.products());
    assert.equal(p['P-1'].unitPrice, 1.5);
    assert.equal(p['P-1'].currency, 'EUR');
    assert.ok(!p['P-X'].currency, 'fiyatsız ürüne para birimi yazılmaz');
  });

  test('geri alma: oluşturulanlar silinir, güncellenenler eski haline döner; ikinci geri alma 409', async () => {
    const A = await company();
    await A.c(`${A.path}/products`, { method: 'POST', body: { name: 'Havlu', sku: 'H-1', unitPrice: 4, currency: 'USD', stockQuantity: 100 } });
    const before = bySku(await A.products());
    const job = (await A.upload(await xlsx([['SKU', 'Ürün adı', 'Stok', 'Fiyat', 'Para birimi'], ['H-1', 'Havlu', 80, 4.5, 'USD'], ['H-2', 'Yeni', 5, 1, 'USD']]))).data.import;
    assert.equal((await A.apply(job.id)).status, 200);
    assert.equal(bySku(await A.products())['H-1'].stockQuantity, 80);
    const rb = await A.rollback(job.id);
    assert.equal(rb.status, 200, JSON.stringify(rb.data));
    assert.equal(rb.data.import.status, 'rolled_back');
    const after = bySku(await A.products());
    assert.deepEqual(Object.keys(after), ['H-1']);
    for (const k of ['name', 'sku', 'unitPrice', 'currency', 'stockQuantity', 'dimensions', 'isActive']) assert.deepEqual(after['H-1'][k], before['H-1'][k], k);
    assert.equal((await A.rollback(job.id)).status, 409);
    assert.ok((await db.auditLog.findMany({ where: { companyId: A.id, action: 'import.rollback' } })).length === 1);
  });

  test('geri alma çakışması: içe aktarmadan sonra elle değiştirilen ürün varsa hiçbir şey geri alınmaz', async () => {
    const A = await company();
    const job = (await A.upload(await xlsx([['SKU', 'Ürün adı', 'Stok'], ['K-1', 'Koli', 10], ['K-2', 'Bant', 5]]))).data.import;
    await A.apply(job.id);
    const k1 = bySku(await A.products())['K-1'];
    await A.c(`${A.path}/products/${k1.id}`, { method: 'PUT', body: { name: 'Koli', sku: 'K-1', stockQuantity: 7 } });
    const rb = await A.rollback(job.id);
    assert.equal(rb.status, 409);
    assert.equal(rb.data.code, 'ROLLBACK_CONFLICT');
    assert.match(Object.values(rb.data.fields || {}).join(), /Stok/);
    const now = bySku(await A.products());
    assert.deepEqual(Object.keys(now).sort(), ['K-1', 'K-2'], 'kısmi geri alma yok');
    assert.equal(now['K-1'].stockQuantity, 7);
    assert.equal((await A.c(`${A.path}/imports/${job.id}`)).data.import.status, 'applied');
  });

  test('eşzamanlı uygulama: aynı iş için paralel istekler tek uygulama yapar', async () => {
    const A = await company();
    const job = (await A.upload(await xlsx([['SKU', 'Ürün adı'], ...Array.from({ length: 30 }, (_, i) => [`P-${i}`, `Ürün ${i}`])]))).data.import;
    const rs = await Promise.all([A.apply(job.id), A.apply(job.id), A.apply(job.id)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409, 409]);
    assert.equal((await A.products()).length, 30);
    assert.equal(await db.importChange.count({ where: { jobId: job.id } }), 30);
  });

  test('önizlemeden sonra elle değiştirilen ürün: uygulama durur, hiçbir şey yazılmaz', async () => {
    const A = await company();
    const p = (await A.c(`${A.path}/products`, { method: 'POST', body: { name: 'Havlu', sku: 'S-1', stockQuantity: 1 } })).data.product;
    const job = (await A.upload(await xlsx([['SKU', 'Ürün adı', 'Stok'], ['S-1', 'Havlu', 9], ['S-2', 'Yeni', 1]]))).data.import;
    await new Promise((r) => setTimeout(r, 5));
    await A.c(`${A.path}/products/${p.id}`, { method: 'PUT', body: { name: 'Havlu', sku: 'S-1', stockQuantity: 2 } });
    const ap = await A.apply(job.id);
    assert.equal(ap.status, 409);
    assert.equal(ap.data.code, 'STALE_PREVIEW');
    const list = bySku(await A.products());
    assert.equal(list['S-1'].stockQuantity, 2);
    assert.equal(list['S-2'], undefined, 'transaction geri alındı');
    assert.equal((await A.c(`${A.path}/imports/${job.id}`)).data.import.status, 'failed');
  });

  test('tekrar işleme: aynı dosya önizlemedeyken yeniden yüklenirse aynı iş; uygulandıktan sonra uyarı ve değişiklik yok', async () => {
    const A = await company();
    const buf = await xlsx([['SKU', 'Ürün adı', 'Stok'], ['R-1', 'Ürün', 3]]);
    const j1 = (await A.upload(buf)).data.import;
    const j2 = (await A.upload(buf)).data.import;
    assert.equal(j2.id, j1.id);
    await A.apply(j1.id);
    const j3 = (await A.upload(buf)).data.import;
    assert.notEqual(j3.id, j1.id);
    assert.equal(j3.previouslyApplied.id, j1.id);
    assert.deepEqual(j3.totals, { rows: 1, valid: 1, invalid: 0, create: 0, update: 0, unchanged: 1 });
    assert.equal(j3.canApply, false, 'değişiklik yoksa uygulanacak bir şey yok');
    assert.equal((await A.products()).length, 1);
  });

  test('firma izolasyonu ve yetki: başka firma göremez / uygulayamaz / geri alamaz; üye (yönetici olmayan) yükleyemez', async () => {
    const A = await company('Firma A');
    const B = await company('Firma B');
    const job = (await A.upload(await xlsx([['SKU', 'Ürün adı'], ['Z-1', 'Gizli ürün']]))).data.import;
    assert.equal((await B.c(`${A.path}/imports/${job.id}`)).status, 404);
    assert.equal((await B.c(`${A.path}/imports`)).status, 404);
    assert.equal((await B.c(`${A.path}/imports/${job.id}/apply`, { method: 'POST' })).status, 404);
    assert.equal((await B.c(`${B.path}/imports/${job.id}/apply`, { method: 'POST' })).status, 404, 'kendi firma yolundan başka firmanın işi');
    assert.equal((await B.c(`${B.path}/imports/${job.id}`)).status, 404);
    assert.equal((await A.products()).length, 0);
    await A.apply(job.id);
    assert.equal((await B.c(`${B.path}/imports/${job.id}/rollback`, { method: 'POST' })).status, 404);
    assert.equal((await B.products()).length, 0);

    // Yönetici olmayan üye
    await db.companyMember.create({ data: { companyId: A.id, userId: B.userId, role: 'member' } });
    assert.equal((await B.c(`${A.path}/imports`)).status, 200, 'üye geçmişi görebilir');
    assert.equal((await B.c(`${A.path}/imports`, { method: 'POST', raw: await xlsx([['Ad'], ['x']]), fileName: 'a.xlsx' })).status, 403);
    assert.equal((await B.c(`${A.path}/imports/${job.id}/rollback`, { method: 'POST' })).status, 403);
  });

  test('dosya hataları API üzerinden: türü desteklenmeyen, makrolu, boyut sınırı, dosya adı eksik', async () => {
    const A = await company();
    assert.equal((await A.upload(Buffer.from('MZ...'), 'virus.exe')).data.code, 'UNSUPPORTED_TYPE');
    assert.equal((await A.upload(await xlsx([['A']]), 'makro.xlsm')).data.code, 'UNSUPPORTED_TYPE');
    const big = await A.upload(Buffer.alloc(11 * 1024 * 1024, 65), 'buyuk.csv');
    assert.equal(big.status, 413);
    const noName = await A.c(`${A.path}/imports`, { method: 'POST', raw: Buffer.from('Ad\nx'), fileName: '' });
    assert.equal(noName.status, 400);
    assert.ok((await db.auditLog.count({ where: { companyId: A.id, action: 'import.rejected' } })) >= 2);
  });

  test('ürün sınırı: içe aktarmayla sınır aşılacaksa uygulanamaz', () => {
    const existing = Array.from({ length: MAX_PRODUCTS - 1 }, (_, i) => ({ id: `p${i}`, name: `Ürün ${i}`, skuKey: null }));
    const r = buildPlan({ headers: ['Ürün adı'], rows: [{ line: 2, cells: ['Yeni 1'] }, { line: 3, cells: ['Yeni 2'] }] }, { 'Ürün adı': 'name' }, existing);
    assert.equal(r.totals.overLimit, true);
    assert.match(r.issues.at(-1).message, /en fazla 5000 ürün/);
  });

  test('büyük dosya: 3.000 satır önizlenir ve tek transaction ile uygulanır', async () => {
    const A = await company();
    const rows = [['SKU', 'Ürün adı', 'Fiyat', 'Para birimi', 'Stok'], ...Array.from({ length: 3000 }, (_, i) => [`B-${i}`, `Ürün ${i}`, 1 + (i % 50), 'USD', i])];
    const t0 = Date.now();
    const job = (await A.upload(await xlsx(rows))).data.import;
    assert.equal(job.totals.create, 3000);
    assert.equal(job.preview.length, 200, 'önizleme sayfalı');
    assert.equal((await A.c(`${A.path}/imports/${job.id}?offset=2900`)).data.import.preview.length, 100);
    assert.equal((await A.apply(job.id)).status, 200);
    assert.equal((await A.products()).length, 3000);
    assert.ok(Date.now() - t0 < 60_000, `süre: ${Date.now() - t0} ms`);
  });

  test('önizlemeyi iptal etme', async () => {
    const A = await company();
    const job = (await A.upload(await xlsx([['Ürün adı'], ['X']]))).data.import;
    assert.equal((await A.c(`${A.path}/imports/${job.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await A.apply(job.id)).status, 409);
    assert.equal((await A.products()).length, 0);
  });
});

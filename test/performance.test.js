// Performans iyileştirmeleri: HTTP sıkıştırma ve önbellek başlıkları, Gmail eşitlemesinde toplu kontrol + sınırlı
// paralel indirme, aylık satış raporunun tek geçişte hesaplanması.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';

process.env.DEMO_MODE = '1';

const { createApp } = await import('../src/app.js');
const { createTestDb } = await import('./helpers/db.js');
const { loadConfig } = await import('../src/config.js');
const { createEmailService } = await import('../src/email/service.js');
const { createMemoryProvider } = await import('../src/email/providers.js');
const { syncGmailMailbox } = await import('../src/mail/gmail.js');
const { createDataCipher, parseEncryptionKey } = await import('../src/data-crypto.js');
const { encryptSecret } = await import('../src/mail/mailbox.js');
const { REPORTS } = await import('../src/spreadsheet/reports.js');
const { round2 } = await import('../src/money.js');

let testDb;
let db;
let server;
let base;
before(async () => {
  testDb = await createTestDb();
  db = testDb.db;
  const config = loadConfig({ NODE_ENV: 'test', APP_URL: 'http://app.test' }, process.cwd());
  const email = createEmailService({ provider: createMemoryProvider(), from: 'T <t@example.test>', appUrl: 'http://app.test', appName: 'EasyHustle' });
  const app = createApp({ db, email, config, mailDeps: { agent: null, sync: async () => ({}) } });
  server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server?.close(r));
  await testDb?.cleanup();
});

test('arayüz dosyaları ve API yanıtları sıkıştırılır; yazı tipleri uzun süre önbelleğe alınır, JS yeniden doğrulanır', async () => {
  const js = await fetch(`${base}/js/app.js`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('content-encoding'), 'gzip');
  assert.ok(js.headers.get('etag'), 'JS ETag ile doğrulanır');
  assert.doesNotMatch(js.headers.get('cache-control') || '', /immutable/);

  const font = readdirSync('public/fonts').find((f) => f.endsWith('.woff2'));
  const f = await fetch(`${base}/fonts/${font}`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(f.status, 200);
  assert.match(f.headers.get('cache-control'), /max-age=31536000, immutable/);
  assert.equal(f.headers.get('content-encoding'), null, 'woff2 zaten sıkıştırılmış');

  const plain = await fetch(`${base}/js/app.js`, { headers: { 'Accept-Encoding': 'identity' } });
  assert.equal(plain.headers.get('content-encoding'), null, 'sıkıştırma istemeyen istemciye düz gönderilir');
  assert.equal((await plain.text()).length > 0, true);
});

test('Gmail eşitleme: kayıtlı e-postalar tek sorguda elenir, yeniler en fazla 5 paralel indirilir, tekrar eden kimlik bir kez', async () => {
  const cipher = createDataCipher(parseEncryptionKey(randomBytes(32).toString('base64')));
  const company = await db.company.create({ data: { name: 'Perf A.Ş.' } });
  const mailbox = await db.companyMailbox.create({
    data: { companyId: company.id, provider: 'gmail', emailAddress: 'satis@perf.test', encryptedSecret: encryptSecret(cipher, company.id, 'rt'), status: 'active' },
  });
  let inbox = Array.from({ length: 12 }, (_, i) => `m${i}`);
  let active = 0;
  let peak = 0;
  const fetchedIds = [];
  const gmail = {
    profile: async () => ({ historyId: '1' }),
    history: async () => null,
    listInbox: async () => inbox,
    async getRaw(_rt, id) {
      fetchedIds.push(id);
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      const n = Number(id.slice(1));
      const raw = `From: Alıcı ${n} <alici${n}@musteri.test>\r\nTo: satis@perf.test\r\nSubject: Talep ${n}\r\nMessage-ID: <${id}@musteri.test>\r\nDate: Mon, 7 Dec 2026 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${n * 100} adet havlu fiyatı rica ederiz.\r\n`;
      return { id, threadId: `t${id}`, internalDate: n, raw: Buffer.from(raw) };
    },
  };

  const s1 = await syncGmailMailbox({ db, cipher, gmail }, mailbox);
  assert.equal(s1.created, 12);
  assert.ok(peak > 1 && peak <= 5, `paralel ama sınırlı (en çok ${peak})`);
  const order = (await db.emailMessage.findMany({ where: { companyId: company.id }, orderBy: { createdAt: 'asc' }, select: { externalId: true } })).map((m) => m.externalId);
  assert.deepEqual(order, inbox, 'paralel indirmeye rağmen gelen sırasıyla kaydedilir');

  fetchedIds.length = 0;
  inbox = [...inbox, 'm12', 'm12'];
  const s2 = await syncGmailMailbox({ db, cipher, gmail }, { ...mailbox, gmailHistoryId: null });
  assert.deepEqual(fetchedIds, ['m12'], 'yalnızca yeni e-posta indirilir, bir kez');
  assert.equal(s2.created, 1);
  assert.equal(s2.duplicates, 13);
});

test('aylık satış raporu tek geçişte: para birimi × ay toplamları kalem bazında hesapla aynı', async () => {
  const company = await db.company.create({ data: { name: 'Rapor A.Ş.' } });
  const orders = [
    ['2026-09-03', 'USD', [[3, 1.005], [2, 10]]],
    ['2026-09-20', 'USD', [[1, 0.335]]],
    ['2026-10-02', 'EUR', [[7, 3.33]]],
    ['2026-11-15', 'USD', [[4, 2.5]]],
  ];
  for (const [i, [date, currency, lines]] of orders.entries()) {
    const total = round2(lines.reduce((s, [q, p]) => s + round2(q * p), 0));
    await db.order.create({
      data: { companyId: company.id, number: `S-${i}`, orderDate: new Date(`${date}T12:00:00Z`), currency, total: String(total), lines: { create: lines.map(([q, p], j) => ({ companyId: company.id, name: `Ürün ${j}`, quantity: String(q), unitPrice: String(p), total: String(round2(q * p)) })) } },
    });
  }
  const r = await REPORTS.monthlySales.compute(db, company.id, { from: '2026-09', to: '2026-11' });
  const rows = Object.fromEntries(r.sheets[0].rows.map((x) => [`${x.currency} ${x.month}`, [x.orders, x.total]]));
  // Beklenen: her kova için siparişleri ayrı ayrı süzüp kalem bazında hesaplamak (eski yöntem)
  const naive = (currency, month) => {
    const list = orders.filter(([d, c]) => c === currency && d.startsWith(month));
    return [list.length, round2(list.reduce((s, [, , lines]) => s + lines.reduce((t, [q, p]) => t + round2(q * p), 0), 0))];
  };
  const expected = {};
  for (const c of ['EUR', 'USD']) for (const m of ['2026-09', '2026-10', '2026-11']) expected[`${c} ${m}`] = naive(c, m);
  assert.deepEqual(rows, expected);
  assert.deepEqual(rows['USD 2026-09'], [2, 23.35]);
  assert.deepEqual(rows['EUR 2026-11'], [0, 0], 'siparişsiz ay sıfır');
  assert.equal(r.summary.orders, 4);
});

test('para yuvarlaması tek kural: ikilik tabanda tam gösterilemeyen yarım kuruşlar yukarı yuvarlanır', () => {
  assert.equal(round2(1.005), 1.01);
  assert.equal(round2(0.285), 0.29);
  assert.equal(round2('2.675'), 2.68, 'metin / Decimal girdi');
  assert.equal(round2(10), 10);
});

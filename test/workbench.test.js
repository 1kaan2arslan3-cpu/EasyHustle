// GEÇİCİ DEMO — Claude Workbench: kuyruk kalıcılığı, tekrar işleme koruması, yeniden deneme, otomasyon moduna göre
// gönderim, üretimden bağımsızlık (OpenAI kullanılmaz) ve komut satırı aracı. Ağ kullanılmaz; envanter kararı / proforma gerçek kodla çalışır.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const { createApp } = await import('../src/app.js');
const { createTestDb } = await import('./helpers/db.js');
const { loadConfig } = await import('../src/config.js');
const { createEmailService } = await import('../src/email/service.js');
const { createMemoryProvider } = await import('../src/email/providers.js');
const { createDataCipher, parseEncryptionKey } = await import('../src/data-crypto.js');
const { encryptSecret } = await import('../src/mail/mailbox.js');
const { createMailService } = await import('../src/mail/service.js');
const { createWorkbenchAgent, createWorkbenchQueue, workbenchAllowed, WORKBENCH_AGENT } = await import('../src/ai/workbench.js');
const { selectSalesAgent } = await import('../src/ai/select.js');

const KEY = randomBytes(32).toString('base64');
const cipher = createDataCipher(parseEncryptionKey(KEY));
const IBAN = 'TR330006100519786457841326';

const sent = [];
const fakeTransport = {
  async send(mailbox, msg) {
    sent.push(msg);
    return { mode: 'gmail', providerMessageId: 'x', externalId: 'x', externalThreadId: 't' };
  },
};

let testDb;
let db;
let server;
let base;
let mail;
let queue;
let co;
const P = {};

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('ita_session='));
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null, text };
  };
}

before(async () => {
  testDb = await createTestDb();
  db = testDb.db;
  const config = loadConfig({ NODE_ENV: 'test', APP_URL: 'http://app.test', DATA_ENCRYPTION_KEY: KEY }, process.cwd());
  const email = createEmailService({ provider: createMemoryProvider(), from: 'T <t@example.test>', appUrl: 'http://app.test', appName: 'EasyHustle' });
  const app = createApp({
    db,
    email,
    config,
    limits: { auth: 1000, send: 1000 },
    mailDeps: { agent: createWorkbenchAgent({ db, cipher }), transport: fakeTransport, testers: { imap: async () => {}, smtp: async () => {} }, allowSimulation: true, log: () => {}, sync: async () => ({ created: 0 }) },
  });
  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
  mail = app.locals.mail.service;
  queue = createWorkbenchQueue({ db, cipher });

  const c = client();
  const r = await c('/api/auth/register', { method: 'POST', body: { name: 'Ayşe', email: 'wb@ornek.com', password: 'guclu-sifre-2026' } });
  assert.equal(r.status, 201);
  const { company } = (await c('/api/companies/current')).data;
  co = { c, id: company.id, userId: r.data.user.id, path: `/api/companies/${company.id}`, mail: `/api/companies/${company.id}/mail` };
  await c(`${co.path}/profile`, { method: 'PUT', body: { name: 'Anadolu Havlu A.Ş.', sector: 'textile', contactName: 'Ayşe Yılmaz', country: 'Türkiye', city: 'Denizli', address: 'OSB 3. Cadde No 12' } });
  await c(`${co.path}/sales-terms`, { method: 'PUT', body: { paymentTerms: '%30 peşin', paymentMethods: ['tt'], incoterms: ['EXW', 'FOB'], originCountry: 'Türkiye' } });
  await c(`${co.path}/bank-accounts`, { method: 'POST', body: { bankName: 'Ziraat Bankası', accountHolder: 'Anadolu Havlu A.Ş.', iban: IBAN, swiftBic: 'TCZBTR2AXXX', currencies: ['USD'] } });
  P.towel = (await c(`${co.path}/products`, { method: 'POST', body: { name: 'Banyo havlusu 70x140', sku: 'HVL-70140', unitPrice: 3.85, currency: 'USD', unit: 'adet', minOrderQty: 500, stockQuantity: 3000, productionCapacity: 2000, leadTimeDays: 20, dimensions: '70 x 140 cm', packaging: '24 adet / koli' } })).data.product.id;
  await db.companyMailbox.create({
    data: { companyId: co.id, provider: 'gmail', emailAddress: 'satis@anadolu-havlu.test', displayName: 'Anadolu Havlu', encryptedSecret: encryptSecret(cipher, co.id, 'token'), status: 'active', smtpHost: 'smtp.test', username: 'satis@anadolu-havlu.test' },
  });
  // Otomatik mod: yalnızca envantere uygun ve kontrollerden geçen yanıtlar gönderilir
  await c(`${co.mail}/automation`, { method: 'PUT', body: { mode: 'auto' } });
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await testDb?.cleanup();
});

const extraction = (over = {}) => ({
  language: 'tr',
  intent: 'proforma_request',
  replyNeeded: true,
  summary: 'Müşteri 2000 adet banyo havlusu için FOB proforma istiyor.',
  customer: { name: 'Mehmet Aliyev', company: 'Bakü Home MMC', country: 'Azerbaycan', address: 'Nizami küç. 10, Bakı' },
  items: [{ requestedText: '2000 adet banyo havlusu 70x140', productId: P.towel, similarProductIds: [], quantity: 2000, unit: 'adet', dimensions: null, packaging: null, packagingMatchesRegistered: null }],
  asksDimensions: false,
  priceRequested: true,
  proformaRequested: true,
  incoterm: 'FOB',
  destination: 'Mersin',
  deliveryAddress: null,
  paymentRequest: null,
  paymentMethod: null,
  deadline: { text: null, date: null },
  urgencyStated: false,
  specialNotes: [],
  suspicious: false,
  confidence: 0.95,
  ...over,
});

let mid = 0;
async function incoming(subject = `Havlu talebi ${++mid}`) {
  const r = await co.c(`${co.mail}/simulate`, {
    method: 'POST',
    body: { fromAddress: `musteri${mid}@bakuhome.test`, fromName: 'Mehmet Aliyev', subject, text: 'Merhaba, 2000 adet banyo havlusu 70x140 için FOB Mersin proforma rica ederiz.', messageId: `<wb-${++mid}@musteri.test>` },
  });
  assert.ok([200, 201].includes(r.status), r.text);
  return r.data;
}
const jobsOf = (messageId) => db.aiJob.findMany({ where: { messageId }, orderBy: { createdAt: 'asc' } });

describe('Claude Workbench kuyruğu', () => {
  let flow; // ilk testin e-postası (yeniden işle testi kullanır)

  test('uçtan uca: talep → (kuyruk) → karar + proforma → (kuyruk) → yanıt; proformalı yanıt yetkili onayıyla gönderilir', async () => {
    const subject = 'Havlu-Proforma-ZX81';
    const r = await incoming(subject);
    flow = r;
    assert.deepEqual({ pending: r.result.pending, task: r.result.task }, { pending: true, task: 'extract' });
    let msg = await db.emailMessage.findUnique({ where: { id: r.ingest.messageId } });
    assert.equal(msg.status, 'received');
    assert.equal(msg.attempts, 0, 'bekleme deneme hakkı harcamaz');
    assert.equal(msg.ai.pending, 'extract');
    let jobs = await jobsOf(msg.id);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'pending');
    assert.ok(!jobs[0].input.includes(subject) && !jobs[0].input.includes('havlusu'), 'istem şifreli saklanır');

    // Tekrar işleme: yeni iş / yeni olay oluşmaz
    const again = await mail.processInbound(msg.id);
    assert.equal(again.jobId, jobs[0].id);
    assert.equal((await jobsOf(msg.id)).length, 1);
    assert.equal(await db.emailEvent.count({ where: { messageId: msg.id, type: 'ai_pending' } }), 1);

    // İstem: kurallar + firma verisi + e-posta + şema; banka bilgisi yok
    const job = await queue.next();
    assert.equal(job.id, jobs[0].id);
    assert.match(job.system, /<company_data>/);
    assert.match(job.user, new RegExp(subject));
    assert.ok(!job.system.includes(IBAN) && !job.user.includes(IBAN), 'banka bilgisi istemde yok');
    assert.equal(job.jsonSchema.type, 'object');
    assert.ok(job.jsonSchema.required.includes('items'));

    // Şemaya uymayan cevap reddedilir, iş beklemede kalır
    const bad = await queue.submit(job.id, { language: 'tr' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid');
    assert.match(bad.issues, /intent/);
    assert.equal((await db.aiJob.findUnique({ where: { id: job.id } })).status, 'pending');
    assert.equal((await db.aiJob.findUnique({ where: { id: job.id } })).submitAttempts, 1);

    // Geçerli cevap bir kez kabul edilir
    assert.equal((await queue.submit(job.id, extraction())).ok, true);
    const dup = await queue.submit(job.id, extraction());
    assert.deepEqual({ ok: dup.ok, error: dup.error, status: dup.status }, { ok: false, error: 'not_pending', status: 'done' });

    // Sonraki adım: karar + proforma oluşur, yanıt metni kuyruğa girer
    const step2 = await mail.processInbound(msg.id);
    assert.equal(step2.task, 'reply');
    const proformas = () => db.proforma.findMany({ where: { companyId: co.id, threadId: r.ingest.threadId } });
    assert.equal((await proformas()).length, 1);
    msg = await db.emailMessage.findUnique({ where: { id: msg.id } });
    assert.equal(msg.ai.pendingProformaId, (await proformas())[0].id);
    // Beklerken tekrar işleme proformayı yeniden üretmez
    assert.equal((await mail.processInbound(msg.id)).jobId, step2.jobId);
    assert.equal((await proformas()).length, 1);

    const replyJob = await queue.show(step2.jobId);
    assert.match(replyJob.user, /<verified_facts>/);
    const number = (await proformas())[0].number;
    assert.match(replyJob.user, new RegExp(number));
    assert.ok(!replyJob.user.includes(IBAN));

    assert.equal(
      (await queue.submit(step2.jobId, { subject: `Re: ${subject}`, body: `Merhaba Mehmet Bey,\n\nBanyo havlusu 70x140: USD 3.85 / adet × 2000 = USD 7700.00\nProforma faturamız (${number}) ektedir.\n\nSaygılarımızla,\nAyşe Yılmaz\nAnadolu Havlu A.Ş.` })).ok,
      true,
    );
    const done = await mail.processInbound(msg.id);
    assert.deepEqual(done.flags.map((f) => f.code), ['proforma_needs_approval'], 'yalnızca proforma onayı; arayüzde Workbench uyarısı gösterilmez');
    assert.equal(done.autoSend, false, 'proforma içeren yanıt otomatik modda bile kendiliğinden gönderilmez');
    assert.equal(sent.length, 0);
    const ap = await co.c(`${co.mail}/drafts/${done.draftId}/approve`, { method: 'POST' });
    assert.equal(ap.data.result.status, 'sent', 'yetkili onayıyla gönderilir');
    const draft = await db.emailMessage.findUnique({ where: { id: done.draftId } });
    assert.equal(draft.status, 'sent');
    assert.equal(draft.proformaId, (await proformas())[0].id, 'bekleyen proforma taslağa bağlanır');
    assert.equal(draft.ai.agent, WORKBENCH_AGENT);
    assert.equal((await proformas()).length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].attachments[0].filename, `Proforma-${number}.pdf`);
    await mail.runDue();
    assert.equal(sent.length, 1, 'aynı yanıt ikinci kez gönderilmez');

    const ov = (await co.c(`${co.mail}/overview`)).data;
    assert.equal('aiProvider' in ov, false, 'arayüze sağlayıcı bilgisi verilmez');
    // Genel durum ucu (girişsiz) e-posta AI sağlayıcısını bildirmez
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal('mailAgent' in status, false);
  });

  test('kalıcılık: süreç yeniden başlasa da (yeni ajan örneği) kuyruk kaldığı yerden sürer', async () => {
    const r = await incoming();
    const first = (await jobsOf(r.ingest.messageId))[0];
    const restarted = createMailService({ db, agent: createWorkbenchAgent({ db, cipher }), transport: fakeTransport, cipher, log: () => {} });
    assert.equal((await restarted.processInbound(r.ingest.messageId)).jobId, first.id);
    await queue.submit(first.id, extraction());
    assert.equal((await restarted.processInbound(r.ingest.messageId)).task, 'reply');
  });

  test('başarısız iş: hata görünür, deneme sayılır; yeniden denemede iş tekrar kuyruğa girer', async () => {
    const r = await incoming();
    const id = r.ingest.messageId;
    const job = (await jobsOf(id))[0];
    assert.equal((await queue.fail(job.id, 'e-posta okunamadı')).ok, true);
    const out = await mail.processInbound(id);
    assert.match(out.error, /Claude Workbench bu adımı tamamlamadı: e-posta okunamadı/);
    assert.equal(out.willRetry, true);
    let msg = await db.emailMessage.findUnique({ where: { id } });
    assert.equal(msg.status, 'failed');
    assert.equal(msg.attempts, 1);
    await db.emailMessage.update({ where: { id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    assert.equal((await mail.processInbound(id)).jobId, job.id, 'aynı iş yeniden beklemeye alınır');
    assert.equal((await db.aiJob.findUnique({ where: { id: job.id } })).status, 'pending');
    msg = await db.emailMessage.findUnique({ where: { id } });
    assert.equal(msg.status, 'received');
  });

  test('istem değişirse (ürün güncellendi) eski iş geçersiz olur, eski cevap kullanılmaz', async () => {
    const r = await incoming();
    const old = (await jobsOf(r.ingest.messageId))[0];
    await co.c(`${co.path}/products/${P.towel}`, { method: 'PUT', body: { name: 'Banyo havlusu 70x140', sku: 'HVL-70140', unitPrice: 3.95, currency: 'USD', unit: 'adet', minOrderQty: 500, stockQuantity: 3000, productionCapacity: 2000, leadTimeDays: 20, dimensions: '70 x 140 cm', packaging: '24 adet / koli' } });
    const next = await mail.processInbound(r.ingest.messageId);
    assert.notEqual(next.jobId, old.id);
    assert.equal((await db.aiJob.findUnique({ where: { id: old.id } })).status, 'superseded');
    assert.equal((await queue.submit(old.id, extraction())).error, 'not_pending');
  });

  test('yeniden işle: önceki cevaplar ve taslak kullanılmaz, adımlar yeniden sorulur; gönderilmiş yanıt yeniden işlenmez', async () => {
    // Gönderilmiş yanıtı olan e-posta yeniden işlenmez
    assert.deepEqual(await mail.reprocess(co.id, flow.ingest.messageId, co.userId), { conflict: 'sent' });

    // Manuel modda onay bekleyen (proformalı) taslak
    await co.c(`${co.mail}/automation`, { method: 'PUT', body: { mode: 'manual' } });
    const r = await incoming();
    const id = r.ingest.messageId;
    await queue.submit((await jobsOf(id))[0].id, extraction());
    const step = await mail.processInbound(id);
    await queue.submit(step.jobId, { subject: 'Re: talep', body: 'Merhaba,\n\nProforma faturamız ektedir.\n\nSaygılarımızla,\nAyşe Yılmaz\nAnadolu Havlu A.Ş.' });
    assert.ok((await mail.processInbound(id)).draftId);
    await co.c(`${co.mail}/automation`, { method: 'PUT', body: { mode: 'auto' } });

    const before = await db.emailMessage.findUnique({ where: { sourceMessageId: id } });
    assert.equal(before.status, 'pending_approval');
    assert.ok(before.proformaId);
    const out = await mail.reprocess(co.id, id, co.userId);
    assert.equal(out.result.pending, true);
    assert.equal(out.result.task, 'extract');
    assert.equal(await db.emailMessage.findUnique({ where: { id: before.id } }), null, 'eski taslak silindi');
    assert.equal((await db.proforma.findUnique({ where: { id: before.proformaId } })).status, 'void');
    const active = (await jobsOf(id)).filter((j) => j.status !== 'superseded');
    assert.equal(active.length, 1);
    assert.equal(active[0].status, 'pending');
  });

  test('otomatik modda envantere uygun olmayan talep onaya düşer, gönderilmez', async () => {
    const n = sent.length;
    const r = await incoming();
    const id = r.ingest.messageId;
    // Kayıtlı stok + kapasiteyi aşan miktar → yetkili değerlendirmesi / uygun değil
    await queue.submit((await jobsOf(id))[0].id, extraction({ proformaRequested: false, items: [{ ...extraction().items[0], quantity: 900000 }] }));
    const step = await mail.processInbound(id);
    assert.equal(step.task, 'reply');
    await queue.submit(step.jobId, { subject: 'Re: talep', body: 'Merhaba,\n\nTalebiniz yetkilimiz tarafından değerlendirilecek.\n\nSaygılarımızla,\nAyşe Yılmaz' });
    const done = await mail.processInbound(id);
    assert.equal(done.autoSend, false);
    assert.notEqual(done.decision, 'fulfillable');
    assert.equal((await db.emailMessage.findUnique({ where: { id: done.draftId } })).status, 'pending_approval');
    await mail.runDue();
    assert.equal(sent.length, n, 'onay bekleyen yanıt gönderilmez');
  });

  test('komut satırı modu (sendInline=false): uygun yanıt onaylanır, gönderimi sunucu yapar', async () => {
    const n = sent.length;
    const noSend = { async send() { throw new Error('komut satırı aracı göndermemeli'); } };
    const cli = createMailService({ db, agent: createWorkbenchAgent({ db, cipher }), transport: noSend, cipher, log: () => {}, sendInline: false });
    const r = await incoming();
    const id = r.ingest.messageId;
    await queue.submit((await jobsOf(id))[0].id, extraction({ proformaRequested: false }));
    const step = await cli.processInbound(id);
    await queue.submit(step.jobId, { subject: 'Re: talep', body: 'Merhaba,\n\n2000 adet banyo havlusu talebiniz stoktan karşılanabilir.\n\nSaygılarımızla,\nAyşe Yılmaz' });
    const done = await cli.processInbound(id);
    assert.equal(done.autoSend, true);
    assert.equal(done.send, undefined, 'komut satırı aracı e-posta göndermez');
    assert.equal((await db.emailMessage.findUnique({ where: { id: done.draftId } })).status, 'approved');
    await mail.runDue();
    assert.equal(sent.length, n + 1, 'sunucu döngüsü gönderir');
    assert.equal((await db.emailMessage.findUnique({ where: { id: done.draftId } })).status, 'sent');
  });

  test('yarıda kalan e-posta (işlenirken süreç durdu) kurtarılır', async () => {
    const r = await incoming();
    await db.emailMessage.update({ where: { id: r.ingest.messageId }, data: { status: 'processing' } });
    const later = createWorkbenchQueue({ db, cipher, now: () => new Date(Date.now() + 11 * 60_000) });
    assert.equal(await later.recoverStuck(), 1);
    assert.equal((await db.emailMessage.findUnique({ where: { id: r.ingest.messageId } })).status, 'received');
  });
});

describe('üretimden bağımsızlık', () => {
  const dev = { env: 'development', isProduction: false, appUrl: 'http://localhost:3000' };
  const WB = { AI_PROVIDER: 'workbench' };
  const FAKE_OPENAI = 'sk-test-' + 'x'.repeat(40); // gerçek anahtar değil; ağ isteği yapılmaz
  test('AI_PROVIDER=workbench: yalnızca yerel geliştirmede seçilir; OpenAI anahtarı olsa bile OpenAI kullanılmaz', () => {
    const pick = (config, extra = {}) => selectSalesAgent({ config, db, cipher, env: WB, log: () => {}, ...extra })?.name ?? null;
    const prod = { ...dev, env: 'production', isProduction: true };
    assert.equal(pick(dev), WORKBENCH_AGENT);
    assert.equal(pick(dev, { env: { ...WB, OPENAI_API_KEY: FAKE_OPENAI } }), WORKBENCH_AGENT, 'OpenAI kodu yerinde ama kullanılmaz');
    assert.equal(pick(prod), null, 'canlı ortamda Workbench açılmaz');
    assert.equal(pick(prod, { env: { ...WB, OPENAI_API_KEY: FAKE_OPENAI } }), null, 'canlı ortamda sessizce OpenAI kullanılmaz');
    assert.equal(pick({ ...dev, env: 'test' }), null);
    assert.equal(pick({ ...dev, appUrl: 'https://easyhustle-production.up.railway.app' }), null, 'yerel olmayan adres');
    assert.equal(pick(dev, { env: { ...WB, AI_WORKBENCH: 'off' } }), null);
    assert.equal(pick(dev, { cipher: null }), null);
    assert.equal(workbenchAllowed({ config: null }), false);
  });

  test('AI_PROVIDER workbench değilse önceki seçim aynen geçerli (OpenAI / Claude / yok)', () => {
    const pick = (env) => selectSalesAgent({ config: dev, db, cipher, env, log: () => {} })?.name ?? null;
    assert.equal(pick({ OPENAI_API_KEY: FAKE_OPENAI }), 'openai');
    assert.equal(pick({ ANTHROPIC_API_KEY: 'a' }), 'claude');
    assert.equal(pick({}), null);
    assert.equal(selectSalesAgent({ env: {}, log: () => {} }), null, 'argümansız çağrı da çalışır');
  });
});

describe('komut satırı aracı', () => {
  const run = (args, env) =>
    new Promise((resolve) => {
      execFile(process.execPath, ['scripts/ai-workbench.js', ...args], { env: { ...process.env, ...env }, encoding: 'utf8' }, (err, stdout, stderr) =>
        resolve({ code: err ? err.code : 0, stdout, stderr }),
      );
    });

  test('list / answer / tekrar cevap reddi; canlı ortamda çalışmaz; anahtar yazdırılmaz', async () => {
    const env = { NODE_ENV: 'development', APP_URL: 'http://localhost:3999', DATABASE_URL: testDb.url, DATA_ENCRYPTION_KEY: KEY };
    const r = await incoming('CLI-Talebi-Q7');
    const job = (await jobsOf(r.ingest.messageId))[0];

    const list = await run(['list'], env);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, new RegExp(job.id));
    assert.match(list.stdout, /CLI-Talebi-Q7/);

    const dir = path.join(process.cwd(), 'test', '.tmp', `wb-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const file = path.join(dir, 'a.json');
      writeFileSync(file, '{ bozuk json');
      const broken = await run(['answer', job.id, file], env);
      assert.equal(broken.code, 1);
      assert.match(broken.stderr, /geçerli JSON değil/);

      writeFileSync(file, JSON.stringify(extraction()));
      const ok = await run(['answer', job.id, file], env);
      assert.equal(ok.code, 0, ok.stderr);
      assert.match(ok.stdout, /Cevap kaydedildi \(extract\)/);
      assert.match(ok.stdout, /Sıradaki adım kuyrukta: reply/);
      const again = await run(['answer', job.id, file], env);
      assert.equal(again.code, 1);
      assert.match(again.stderr, /beklemede değil \(durum: done\)/);
      for (const out of [list, ok, again]) assert.ok(!(out.stdout + out.stderr).includes(KEY), 'şifreleme anahtarı yazdırılmaz');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const prod = await run(['list'], { ...env, NODE_ENV: 'production', APP_URL: 'https://easyhustle.example' });
    assert.notEqual(prod.code, 0);
    assert.doesNotMatch(prod.stdout, new RegExp(job.id));
  });
});

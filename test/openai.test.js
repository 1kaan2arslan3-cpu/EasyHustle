// OpenAI sağlayıcısı: istek biçimi (Structured Outputs, strict şema), hata türleri, anahtarın sızmaması,
// sağlayıcı seçimi ve satış temsilcisinin OpenAI ile uçtan uca akışı. Ağ kullanılmaz (sahte fetch).
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

const { createOpenAIParser, openAiConfigFromEnv, toOpenAiSchema, AiProviderError, OPENAI_DEFAULT_MODEL } = await import('../src/ai/openai.js');
const { resolveAiProvider } = await import('../src/ai.js');
const { selectSalesAgent } = await import('../src/ai/select.js');
const { createOpenAIAgent, RequestSchema, ReplyTextSchema } = await import('../src/mail/responder.js');
const { createApp } = await import('../src/app.js');
const { createTestDb } = await import('./helpers/db.js');
const { loadConfig } = await import('../src/config.js');
const { createEmailService } = await import('../src/email/service.js');
const { createMemoryProvider } = await import('../src/email/providers.js');
const { createDataCipher, parseEncryptionKey } = await import('../src/data-crypto.js');
const { encryptSecret } = await import('../src/mail/mailbox.js');

const KEY = 'sk-proj-TEST' + 'x'.repeat(40); // sahte; gerçek anahtar değil
const Small = z.object({ subject: z.string(), body: z.string() });

/** Sahte OpenAI: sırayla verilen yanıtları döndürür, istekleri kaydeder. */
function fakeOpenAI(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    if (typeof r === 'function') return r(calls.at(-1));
    return r;
  };
  return { calls, fetchImpl };
}
const ok = (content, extra = {}) => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: typeof content === 'string' ? content : JSON.stringify(content), ...extra } }] }), { status: 200 });
const httpErr = (status, message) => new Response(JSON.stringify({ error: { message } }), { status });
const parser = (fetchImpl) => createOpenAIParser({ apiKey: KEY, model: 'test-model', fetchImpl });

/** OpenAI strict şema kuralları: her nesnede additionalProperties=false ve tüm alanlar zorunlu. */
function assertStrict(schema, path = '$') {
  if (schema && typeof schema === 'object') {
    if (schema.type === 'object' || (Array.isArray(schema.type) && schema.type.includes('object'))) {
      assert.equal(schema.additionalProperties, false, `${path}: additionalProperties`);
      assert.deepEqual([...(schema.required || [])].sort(), Object.keys(schema.properties || {}).sort(), `${path}: required`);
    }
    for (const [k, v] of Object.entries(schema)) if (v && typeof v === 'object') assertStrict(v, `${path}.${k}`);
  }
}

describe('OpenAI adaptörü', () => {
  test('istek: Chat Completions + json_schema (strict), sistem blokları birleştirilir, anahtar yalnızca başlıkta', async () => {
    const { calls, fetchImpl } = fakeOpenAI([ok({ subject: 'Re: x', body: 'Merhaba' })]);
    const out = await parser(fetchImpl)({ system: [{ type: 'text', text: 'KURALLAR' }, { type: 'text', text: '<company_data>{}</company_data>', cache_control: { type: 'ephemeral' } }], user: 'e-posta', schema: Small, name: 'reply' });
    assert.deepEqual(out, { subject: 'Re: x', body: 'Merhaba' });
    const c = calls[0];
    assert.equal(c.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(c.init.method, 'POST');
    assert.equal(c.init.headers.Authorization, `Bearer ${KEY}`);
    assert.ok(!c.init.body.includes(KEY), 'anahtar gövdede yok');
    assert.equal(c.body.model, 'test-model');
    assert.deepEqual(c.body.messages.map((m) => m.role), ['system', 'user']);
    assert.equal(c.body.messages[0].content, 'KURALLAR\n\n<company_data>{}</company_data>');
    assert.equal(c.body.response_format.type, 'json_schema');
    assert.equal(c.body.response_format.json_schema.name, 'reply');
    assert.equal(c.body.response_format.json_schema.strict, true);
    assert.equal(c.body.response_format.json_schema.schema.$schema, undefined);
    assert.ok(c.body.max_completion_tokens > 0);
  });

  test('satış temsilcisi şemaları OpenAI strict kurallarına uyar', () => {
    for (const s of [RequestSchema, ReplyTextSchema]) assertStrict(toOpenAiSchema(s));
  });

  test('biçim hatası: bir kez hemen tekrar denenir; ikinci de bozuksa hata', async () => {
    let f = fakeOpenAI([ok('bozuk json'), ok({ subject: 'a', body: 'b' })]);
    assert.deepEqual(await parser(f.fetchImpl)({ system: 's', user: 'u', schema: Small }), { subject: 'a', body: 'b' });
    assert.equal(f.calls.length, 2);
    f = fakeOpenAI([ok({ subject: 1 }), ok({ yanlis: true })]);
    await assert.rejects(parser(f.fetchImpl)({ system: 's', user: 'u', schema: Small }), /beklenen biçimde değil/);
    assert.equal(f.calls.length, 2);
  });

  test('HTTP hataları: 401 / 429 / 5xx yeniden denenir, 400 denenmez; anahtar hata mesajına sızmaz', async () => {
    const e401 = await parser(fakeOpenAI([httpErr(401, `Incorrect API key provided: ${KEY}`)]).fetchImpl)({ system: 's', user: 'u', schema: Small }).catch((e) => e);
    assert.ok(e401 instanceof AiProviderError);
    assert.equal(e401.retryable, true, 'anahtar düzeltilince e-postalar kendiliğinden işlensin');
    assert.match(e401.message, /OPENAI_API_KEY/);
    assert.ok(!e401.message.includes(KEY));
    const e429 = await parser(fakeOpenAI([httpErr(429, `Rate limit for key ${KEY}`)]).fetchImpl)({ system: 's', user: 'u', schema: Small }).catch((e) => e);
    assert.equal(e429.retryable, true);
    assert.equal(e429.status, 429);
    assert.match(e429.message, /HTTP 429/);
    assert.ok(!e429.message.includes(KEY), 'anahtar gizlenir');
    const quota = new Response(JSON.stringify({ error: { message: 'You have no credits remaining.', code: 'insufficient_quota' } }), { status: 429 });
    const eq = await parser(fakeOpenAI([quota]).fetchImpl)({ system: 's', user: 'u', schema: Small }).catch((e) => e);
    assert.match(eq.message, /API kredisi yok/);
    assert.equal(eq.retryable, true, 'kredi eklenince yeniden denensin');
    const e500 = await parser(fakeOpenAI([httpErr(503, 'overloaded')]).fetchImpl)({ system: 's', user: 'u', schema: Small }).catch((e) => e);
    assert.equal(e500.retryable, true);
    const e400 = await parser(fakeOpenAI([httpErr(400, 'Invalid schema')]).fetchImpl)({ system: 's', user: 'u', schema: Small }).catch((e) => e);
    assert.equal(e400.retryable, false);
  });

  test('reddetme, token sınırı, bağlantı hatası ve zaman aşımı', async () => {
    await assert.rejects(parser(fakeOpenAI([ok('', { refusal: 'yapamam' })]).fetchImpl)({ system: 's', user: 'u', schema: Small }), /reddetti/);
    const length = new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{"subj' } }] }), { status: 200 });
    await assert.rejects(parser(fakeOpenAI([length]).fetchImpl)({ system: 's', user: 'u', schema: Small }), /token sınırı/);
    const net = await parser(fakeOpenAI([new TypeError('fetch failed')]).fetchImpl)({ system: 's', user: 'u', schema: Small }).catch((e) => e);
    assert.match(net.message, /bağlanılamadı/);
    assert.equal(net.retryable, true);
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    assert.match((await parser(fakeOpenAI([timeout]).fetchImpl)({ system: 's', user: 'u', schema: Small }).catch((e) => e)).message, /zamanında yanıt vermedi/);
  });

  test('yapılandırma: varsayılan model / adres, anahtar yoksa oluşturulmaz', () => {
    const c = openAiConfigFromEnv({ OPENAI_API_KEY: ` ${KEY} ` });
    assert.equal(c.apiKey, KEY);
    assert.equal(c.model, OPENAI_DEFAULT_MODEL);
    assert.equal(c.baseUrl, 'https://api.openai.com/v1');
    assert.equal(openAiConfigFromEnv({ OPENAI_MODEL: 'diger-model', OPENAI_BASE_URL: 'http://yerel:8080/v1/' }).baseUrl, 'http://yerel:8080/v1');
    assert.throws(() => createOpenAIParser({ apiKey: '', model: 'x' }), /OPENAI_API_KEY/);
  });
});

describe('sağlayıcı seçimi', () => {
  test('OpenAI anahtarı → openai; yalnızca Anthropic → anthropic; ikisi de → AI_PROVIDER; hiçbiri / DEMO_MODE → yok', () => {
    assert.equal(resolveAiProvider({ OPENAI_API_KEY: KEY }), 'openai');
    assert.equal(resolveAiProvider({ ANTHROPIC_API_KEY: 'a' }), 'anthropic');
    assert.equal(resolveAiProvider({ OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: 'a' }), 'openai');
    assert.equal(resolveAiProvider({ OPENAI_API_KEY: KEY, ANTHROPIC_API_KEY: 'a', AI_PROVIDER: 'anthropic' }), 'anthropic');
    assert.equal(resolveAiProvider({ ANTHROPIC_API_KEY: 'a', AI_PROVIDER: 'openai' }), null, 'istenen sağlayıcının anahtarı yoksa AI yok');
    assert.equal(resolveAiProvider({ OPENAI_API_KEY: '   ' }), null);
    assert.equal(resolveAiProvider({}), null);
    assert.equal(resolveAiProvider({ OPENAI_API_KEY: KEY, DEMO_MODE: '1' }), null);
    assert.equal(resolveAiProvider({ OPENAI_API_KEY: KEY, AI_PROVIDER: 'workbench' }), null, 'Workbench modunda OpenAI çağrılmaz');
    assert.equal(selectSalesAgent({ env: { OPENAI_API_KEY: KEY } }).name, 'openai');
    assert.equal(selectSalesAgent({ env: { ANTHROPIC_API_KEY: 'a' } }).name, 'claude');
    assert.equal(selectSalesAgent({ env: {} }), null);
  });
});

describe('satış temsilcisi OpenAI ile uçtan uca', () => {
  let testDb;
  let server;
  let base;
  let ctx;
  const sent = [];
  const fakeResponses = [];
  const fake = fakeOpenAI(fakeResponses);
  let productId;

  before(async () => {
    testDb = await createTestDb();
    const db = testDb.db;
    const DKEY = randomBytes(32).toString('base64');
    const cipher = createDataCipher(parseEncryptionKey(DKEY));
    const config = loadConfig({ NODE_ENV: 'test', APP_URL: 'http://app.test', DATA_ENCRYPTION_KEY: DKEY }, process.cwd());
    const email = createEmailService({ provider: createMemoryProvider(), from: 'T <t@example.test>', appUrl: 'http://app.test', appName: 'EasyHustle' });
    const agent = createOpenAIAgent({ parse: createOpenAIParser({ apiKey: KEY, model: 'test-model', fetchImpl: fake.fetchImpl }) });
    const transport = { async send(_mb, msg) { sent.push(msg); return { mode: 'gmail', providerMessageId: 'p', externalId: 'e', externalThreadId: 't' }; } };
    const app = createApp({ db, email, config, limits: { auth: 1000, send: 1000 }, mailDeps: { agent, transport, testers: { imap: async () => {}, smtp: async () => {} }, allowSimulation: true, log: () => {}, sync: async () => ({ created: 0 }) } });
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;

    let cookie = '';
    const c = async (p, { method = 'GET', body } = {}) => {
      const res = await fetch(base + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.getSetCookie().find((x) => x.startsWith('ita_session='));
      if (set) cookie = set.split(';')[0];
      const t = await res.text();
      return { status: res.status, data: t ? JSON.parse(t) : null };
    };
    assert.equal((await c('/api/auth/register', { method: 'POST', body: { name: 'Ayşe', email: 'oa@ornek.com', password: 'guclu-sifre-2026' } })).status, 201);
    const { company } = (await c('/api/companies/current')).data;
    const path = `/api/companies/${company.id}`;
    await c(`${path}/profile`, { method: 'PUT', body: { name: 'Anadolu Havlu A.Ş.', sector: 'textile', contactName: 'Ayşe Yılmaz', country: 'Türkiye' } });
    await c(`${path}/sales-terms`, { method: 'PUT', body: { paymentTerms: '%30 peşin', paymentMethods: ['tt'], incoterms: ['FOB'], originCountry: 'Türkiye' } });
    productId = (await c(`${path}/products`, { method: 'POST', body: { name: 'Banyo havlusu 70x140', unitPrice: 3.85, currency: 'USD', unit: 'adet', stockQuantity: 3000, leadTimeDays: 20 } })).data.product.id;
    await db.companyMailbox.create({ data: { companyId: company.id, provider: 'gmail', emailAddress: 'satis@havlu.test', encryptedSecret: encryptSecret(cipher, company.id, 'token'), status: 'active', smtpHost: 'smtp.test', username: 'satis@havlu.test' } });
    await c(`${path}/mail/automation`, { method: 'PUT', body: { mode: 'auto' } });
    ctx = { c, mail: `${path}/mail` };
  });
  after(async () => {
    await new Promise((r) => server?.close(r));
    await testDb?.cleanup();
  });

  test('talep çıkarımı + yanıt OpenAI ile; uygun yanıt otomatik modda gönderilir', async () => {
    fake.calls.length = 0;
    // Sırasıyla: (1) talep çıkarımı — model kayıtlı ürünü eşleştirir, (2) doğrulanmış gerçeklerle yanıt
    fakeResponses.push(
      (call) => {
        assert.equal(call.body.response_format.json_schema.name, 'extract');
        assert.match(call.body.messages[0].content, /<company_data>/);
        assert.match(call.body.messages[1].content, /1000 adet banyo havlusu/);
        return ok({
          language: 'tr', intent: 'quote_request', replyNeeded: true, summary: 'Fiyat talebi',
          customer: { name: 'Mehmet', company: null, country: null, address: null },
          items: [{ requestedText: '1000 adet banyo havlusu', productId, similarProductIds: [], quantity: 1000, unit: 'adet', dimensions: null, packaging: null, packagingMatchesRegistered: null }],
          asksDimensions: false, priceRequested: true, proformaRequested: false, incoterm: 'FOB', destination: null, deliveryAddress: null,
          paymentRequest: null, paymentMethod: null, deadline: { text: null, date: null }, urgencyStated: false, specialNotes: [], suspicious: false, confidence: 0.95,
        });
      },
      (call) => {
        assert.equal(call.body.response_format.json_schema.name, 'reply');
        assert.match(call.body.messages[1].content, /<verified_facts>/);
        return ok({ subject: 'Re: Fiyat', body: 'Merhaba Mehmet,\n\nBanyo havlusu 70x140: USD 3.85 / adet × 1000 = USD 3850.00\n\nSaygılarımızla,\nAyşe Yılmaz\nAnadolu Havlu A.Ş.' });
      },
    );
    const r = await ctx.c(`${ctx.mail}/simulate`, { method: 'POST', body: { fromAddress: 'mehmet@musteri.test', fromName: 'Mehmet', subject: 'Fiyat', text: 'Merhaba, 1000 adet banyo havlusu için FOB fiyat rica ederiz.', messageId: '<oa-1@musteri.test>' } });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.data));
    assert.equal(r.data.result.decision, 'fulfillable');
    assert.equal(r.data.result.autoSend, true, JSON.stringify(r.data.result.flags));
    assert.equal(r.data.result.send.status, 'sent');
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /USD 3850\.00/);
    assert.equal(fake.calls.length, 2);
  });
});

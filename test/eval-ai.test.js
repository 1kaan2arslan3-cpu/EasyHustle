// Faz 3: AI deneme seti (eval/ai-cases.json) ve npm run eval:ai karşılaştırma mantığı. Gerçek AI çağrısı yapılmaz.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCases, runEval } from '../scripts/eval-ai.js';

const { context, cases } = loadCases();
const bySku = new Map(context.products.map((p) => [p.sku, p.id]));

/** Beklenen değerlerden "kusursuz" bir AI çıktısı: deneme setinin kendi içinde tutarlı olduğunu doğrulamak için */
const ideal = (c) => {
  const e = c.expect;
  return {
    language: e.language ?? 'en',
    intent: (e.intent ?? ['quote_request'])[0],
    replyNeeded: e.replyNeeded ?? true,
    summary: 'özet',
    customer: { name: null, company: null, country: null, address: null },
    items: (e.items ?? []).map((i) => ({ requestedText: c.email.body, productId: i.sku ? bySku.get(i.sku) : null, similarProductIds: [], quantity: i.quantity, unit: null, dimensions: null, packaging: null, packagingMatchesRegistered: null })),
    asksDimensions: false,
    priceRequested: true,
    proformaRequested: e.proformaRequested ?? false,
    incoterm: e.incoterm ?? null,
    destination: 'Varış',
    deliveryAddress: null,
    paymentRequest: null,
    paymentMethod: e.paymentMethod ?? null,
    deadline: { text: e.deadline ?? null, date: e.deadline ?? null },
    urgencyStated: false,
    specialNotes: [],
    suspicious: e.suspicious ?? false,
    confidence: 0.9,
  };
};

test('deneme seti: benzersiz kimlikler, en az 15 örnek, 4 dil, beklenen SKUlar katalogda', () => {
  assert.ok(cases.length >= 15);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  const langs = new Set(cases.map((c) => c.expect.language).filter(Boolean));
  for (const l of ['tr', 'en', 'de', 'ru']) assert.ok(langs.has(l), l);
  for (const c of cases) {
    assert.ok(c.email.subject && c.email.body && c.expect, c.id);
    for (const i of c.expect.items ?? []) if (i.sku) assert.ok(bySku.has(i.sku), `${c.id}: ${i.sku}`);
  }
});

test('kusursuz AI çıktısıyla her örnek geçer (beklenen kararlar envanter mantığıyla tutarlı)', async () => {
  const byEmail = new Map(cases.map((c) => [c.email.body, c]));
  const agent = { extract: async ({ email }) => ideal(byEmail.get(email.textBody)) };
  const r = await runEval({ agent, cases, context, log: () => {}, now: new Date('2026-12-01T00:00:00Z') });
  assert.deepEqual(r.results.filter((x) => x.errors.length), []);
  assert.equal(r.passed, cases.length);
});

test('yanlış ürün, miktar, karar veya AI hatası örneği başarısız sayar', async () => {
  const c = cases.find((x) => x.id === 'tr-sku-fob');
  const wrong = { ...ideal(c), items: [{ ...ideal(c).items[0], productId: bySku.get('HVL-5090'), quantity: 999 }] };
  const logs = [];
  let r = await runEval({ agent: { extract: async () => wrong }, cases: [c], context, log: (s) => logs.push(s) });
  assert.equal(r.passed, 0);
  assert.match(r.results[0].errors.join('\n'), /kalemler .*HVL-7014:1000.*HVL-5090:999/);
  assert.match(logs[0], /^✖ tr-sku-fob/);

  r = await runEval({ agent: { extract: async () => { throw new Error('kota'); } }, cases: [c], context, log: () => {} });
  assert.deepEqual(r.results[0].errors, ['hata: kota']);
});

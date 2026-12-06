// Faz 2: sistem tarafı ürün eşleştirme, GPT'ye giden ürün listesinin daraltılması ve alternatif önerisi.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessRequest, exactProductMatch, rankProducts } from '../src/mail/evaluate.js';
import { buildExtractRequest, buildReplyRequest, promptCompanyData, PROMPT_DETAIL_PRODUCTS } from '../src/mail/responder.js';

const product = (i, extra = {}) => ({
  id: `p${i}`,
  name: `Ürün ${i}`,
  sku: `EH-${String(i).padStart(4, '0')}`,
  unit: 'adet',
  unitPrice: 10 + i,
  currency: 'USD',
  stockQuantity: 100,
  ...extra,
});

const ctx = (products) => ({ companyId: 'c1', company: { name: 'Firma' }, salesTerms: { incoterms: ['FOB'] }, logistics: {}, instructions: 'Gizli talimat', products });
const email = { subject: 'Talep', textBody: '' };
const req = (items) => ({ intent: 'quote_request', items, incoterm: 'FOB', deadline: {}, priceRequested: true });
const item = (requestedText, extra = {}) => ({ requestedText, productId: null, quantity: 10, unit: null, dimensions: null, packaging: null, packagingMatchesRegistered: null, ...extra });

test('exactProductMatch: SKU kelime olarak geçmeli, ad birebir aynı olmalı, birden fazla aday varsa eşleşme yok', () => {
  const ps = [product(1), product(12), { id: 'x', name: 'Banyo Havlusu', sku: null }];
  assert.equal(exactProductMatch(ps, '500 adet eh-0001 lütfen')?.id, 'p1');
  assert.equal(exactProductMatch(ps, 'EH-00012'), null, 'SKU parçası eşleşmez');
  assert.equal(exactProductMatch(ps, 'banyo havlusu')?.id, 'x');
  assert.equal(exactProductMatch(ps, 'banyo havlusu beyaz'), null, 'ad birebir değilse tahmin yok');
  assert.equal(exactProductMatch(ps, 'EH-0001 veya EH-0012'), null, 'iki aday → null');
  assert.equal(exactProductMatch(ps, ''), null);
});

test('assessRequest: AI eşleştiremediğinde SKU ile sistem eşleştirir; AI seçimini ve firma süzgecini değiştirmez', () => {
  const ps = [product(1), product(2)];
  const r = req([item('EH-0002 kodlu ürün'), item('EH-0002', { productId: 'p1' }), item('başka firma', { productId: 'B-ürünü' })]);
  const ev = assessRequest({ request: r, context: ctx(ps), email });
  assert.deepEqual(ev.items.map((i) => i.productId), ['p2', 'p1', null]);
});

test('rankProducts: SKU > tam ad > ortak kelime; eşitlikte orijinal sıra', () => {
  const ps = [{ id: 'a', name: 'Pamuk Havlu 50x90', category: 'Havlu' }, { id: 'b', name: 'Bornoz', sku: 'BR-100' }, { id: 'c', name: 'Pamuk Havlu 70x140' }, { id: 'd', name: 'Nevresim' }];
  const order = rankProducts(ps, 'Need BR-100 and pamuk havlu 70x140').map((r) => r.p.id);
  assert.deepEqual(order, ['b', 'c', 'a', 'd']);
});

test('alternatifler: kayıtlı olmayan ürün için benzerleri, stok yetmeyen ürün için miktarı karşılayan benzerleri önerir', () => {
  const ps = [
    { id: 'h1', name: 'Pamuk Havlu 50x90', category: 'Havlu', unitPrice: 3, currency: 'USD', stockQuantity: 5, productionCapacity: 0 },
    { id: 'h2', name: 'Pamuk Havlu 70x140', category: 'Havlu', unitPrice: 5, currency: 'USD', stockQuantity: 1000 },
    { id: 'h3', name: 'Bambu Havlu 70x140', category: 'Havlu', stockQuantity: null, productionCapacity: null },
    { id: 'n1', name: 'Nevresim Takımı', category: 'Nevresim', stockQuantity: 9999 },
  ];
  const ev = assessRequest({ request: req([item('Pamuk havlu 30x30', { quantity: 50 }), item('', { productId: 'h1', quantity: 500 })]), context: ctx(ps), email });
  const [missing, short] = ev.items;
  assert.equal(missing.productId, null);
  assert.deepEqual(missing.alternatives.map((a) => a.productId), ['h1', 'h2', 'h3']);
  assert.equal(missing.alternatives[1].unitPrice, 5, 'alternatif yalnızca kayıtlı veriyi taşır');
  assert.equal(missing.alternatives[2].available, undefined, 'bilinmeyen stok uydurulmaz');
  assert.equal(short.checks.availability.ok, false);
  assert.deepEqual(short.alternatives.map((a) => a.productId), ['h2'], 'yalnızca 500 adedi karşılayabilen benzer ürün');
  assert.equal(ev.decision, 'partial', 'alternatif kararı değiştirmez');

  const none = assessRequest({ request: req([item('Çelik vida', { quantity: 5 })]), context: ctx(ps), email });
  assert.equal(none.items[0].alternatives, undefined);
  assert.equal(none.decision, 'not_fulfillable');
});

test('alternatifler: AI önerdiği benzer kimlikler (farklı dil) firma ürünleriyle süzülür; stok yetmeyende miktarı karşılamalı', () => {
  const ps = [
    { id: 's1', name: 'Atlas Ofis Sandalyesi', stockQuantity: 8, unitPrice: 100, currency: 'TRY' },
    { id: 's2', name: 'Nova Bahçe Koltuğu', stockQuantity: 500 },
    { id: 's3', name: 'Lumo Tabure', stockQuantity: 2 },
  ];
  const r = req([
    item('titanium garden chairs', { quantity: 200, similarProductIds: ['s2', 'BASKA-FIRMA', 's1'] }),
    item('', { productId: 's1', quantity: 300, similarProductIds: ['s3', 's2'] }),
  ]);
  const [missing, short] = assessRequest({ request: r, context: ctx(ps), email }).items;
  assert.deepEqual(missing.alternatives.map((a) => a.productId), ['s2', 's1'], 'başka firmanın kimliği düşer');
  assert.deepEqual(short.alternatives.map((a) => a.productId), ['s2'], 's3 300 adedi karşılayamaz');
});

test('promptCompanyData: az üründe liste aynen gider; çok üründe ilgili ürünler ayrıntılı, kalanı kısa listede, hiçbiri kaybolmaz', () => {
  const few = promptCompanyData(ctx([product(1), product(2)]), 'x');
  assert.equal(few.products.length, 2);
  assert.equal(few.otherProducts, undefined);
  assert.equal(few.instructions, undefined, 'talimatlar ayrı blokta');

  const all = Array.from({ length: 120 }, (_, i) => product(i + 1));
  const d = promptCompanyData(ctx(all), 'Please quote EH-0097 and Ürün 55', ['p3']);
  assert.equal(d.products.length, PROMPT_DETAIL_PRODUCTS);
  const ids = d.products.map((p) => p.id);
  assert.ok(ids.includes('p97') && ids.includes('p55') && ids.includes('p3'), 'SKU, ad ve zorunlu kimlik ayrıntılı listede');
  assert.equal(d.otherProducts.length, 120 - PROMPT_DETAIL_PRODUCTS);
  assert.match(d.otherProducts[0], /^p\d+ \| EH-\d{4} \| Ürün \d+$/);
  const covered = new Set([...ids, ...d.otherProducts.map((s) => s.split(' | ')[0])]);
  assert.equal(covered.size, 120);
});

test('extract / reply istemleri: daraltılmış firma verisi + alternatif kuralı; tam liste karara gider', () => {
  const all = Array.from({ length: 300 }, (_, i) => product(i + 1));
  const context = ctx(all);
  const mail = { subject: 'RFQ', textBody: 'We need 100 pcs of EH-0250', fromAddress: 'a@b.com', attachments: [] };
  const ex = buildExtractRequest({ context, history: [], email: mail });
  const data = JSON.parse(ex.system[1].text.replace(/^<company_data>\n|\n<\/company_data>$/g, ''));
  assert.ok(data.products.some((p) => p.id === 'p250' && p.unitPrice === 260), 'SKU geçen ürün tam ayrıntısıyla');
  assert.equal(data.products.length + data.otherProducts.length, 300);
  assert.ok(ex.system[1].text.length < JSON.stringify(all, null, 2).length / 2, 'istem belirgin biçimde küçülür');
  assert.match(ex.system[0].text, /otherProducts/);
  assert.match(ex.system[2].text, /Gizli talimat/);

  const facts = { items: [{ productId: 'p7', alternatives: [{ productId: 'p8' }] }] };
  const rp = buildReplyRequest({ context, history: [], email: mail, facts });
  const rdata = JSON.parse(rp.system[1].text.replace(/^<company_data>\n|\n<\/company_data>$/g, ''));
  for (const id of ['p7', 'p8', 'p250']) assert.ok(rdata.products.some((p) => p.id === id), `${id} ayrıntılı`);
  assert.match(rp.system[0].text, /alternatives/);
  assert.equal(context.products.length, 300, 'bağlam değişmez (karar ve kontroller tam listeyle)');
});

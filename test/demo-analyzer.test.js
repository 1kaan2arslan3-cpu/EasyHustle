// Kural tabanlı analiz + teklif hesabı. Ürün listesi dışarıdan verilir: uygulamada firmanın kayıtlı ürünleri,
// sunucusuz statik demoda örnek katalog (demoCatalogProducts ile aynı biçime çevrilir). Kademe indirimi / Incoterm farkı yoktur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzeRequestDemo, demoCatalogProducts, draftEmailTemplate, productKeywords } from '../public/js/demo-analyzer.js';
import { calculateQuote, createQuoteLines } from '../public/js/quote.js';

const catalog = JSON.parse(readFileSync(new URL('../public/data/catalog.json', import.meta.url)));
const samples = JSON.parse(readFileSync(new URL('../public/data/sample-requests.json', import.meta.url)));
const products = demoCatalogProducts(catalog);
const settings = { companyName: 'Test A.Ş.', contactName: 'Test', email: 't@t.com', phone: '', validityDays: 30, defaultPaymentTerms: 'Peşin' };
const quoteOf = (a, list = products, extra = {}) => calculateQuote({ lines: createQuoteLines(a, list), incoterm: a.incoterm, extraDiscountPercent: 0, ...extra }, list);

test('Bakü talebi: ürünler, miktarlar ve CIF tespit edilir', () => {
  const a = analyzeRequestDemo(samples[0], { products });
  assert.equal(a.customer.company, 'Bakü Home');
  assert.equal(a.customer.country, 'Azerbaycan');
  assert.equal(a.incoterm, 'CIF');
  assert.deepEqual(a.items.map((i) => [i.productCode, i.quantity]), [['HVL-002', 5000], ['BRN-001', 400]]);
});

test('Almanya talebi: 12.000 adet ayrıştırılır; kayıtlı birim fiyat kullanılır (kademe indirimi yok)', () => {
  const a = analyzeRequestDemo(samples[1], { products });
  assert.equal(a.urgency, 'yüksek');
  assert.equal(a.paymentTerms, 'Akreditif (L/C)');
  const towel = quoteOf(a).lines.find((l) => l.code === 'HVL-003');
  assert.equal(towel.quantity, 12000);
  assert.equal(towel.unitPrice, 3.6);
  assert.equal(towel.listPrice, 3.6);
  assert.equal('discountPct' in towel, false);
});

test('Miktarsız talep MOQ ile fiyatlanır ve eksik bilgi olarak işaretlenir', () => {
  const a = analyzeRequestDemo(samples[2], { products });
  assert.equal(a.items[0].productCode, 'PST-001');
  assert.equal(a.items[0].quantity, null);
  assert.ok(a.missingInfo.some((m) => m.includes('miktar')));
  const q = quoteOf(a);
  assert.equal(q.lines[0].quantity, 500);
  assert.ok(q.lines[0].quantityAssumed);
});

test('Incoterm fiyatı değiştirmez; ek indirim ve elle fiyat yalnızca kullanıcının girdiği kadar yansır', () => {
  const q = calculateQuote({ lines: [{ code: 'BRN-001', quantity: 400, priceOverride: null }], incoterm: 'cif', extraDiscountPercent: 10 }, products);
  assert.equal(q.incoterm, 'CIF');
  assert.equal(q.lines[0].unitPrice, 14.5);
  assert.equal(q.subtotal, 5800);
  assert.equal(q.extraDiscountAmount, 580);
  assert.equal(q.total, 5220);
  const o = calculateQuote({ lines: [{ code: 'BRN-001', quantity: 400, priceOverride: 15 }], incoterm: 'CIF', extraDiscountPercent: 0 }, products);
  assert.equal(o.lines[0].priceOverridden, true);
  assert.equal(o.total, 6000);
});

test('Şablon e-posta toplamı, SKU ve imzayı içerir; indirim yoksa indirimden söz etmez', () => {
  const a = analyzeRequestDemo(samples[0], { products });
  const e = draftEmailTemplate({ request: samples[0], analysis: a, quote: quoteOf(a), settings });
  assert.match(e.body, /Sayın Rashad Aliyev/);
  assert.match(e.body, /\(HVL-002\)/);
  assert.match(e.body, /34\.800,00 USD/);
  assert.match(e.body, /Test A\.Ş\./);
  assert.doesNotMatch(e.body, /indirim/i);
});

test('firma ürünleri (anahtar kelimesiz): SKU ve ürün adı öbekleriyle eşleşir; eşleşmeyen miktarlı satır ürünsüz kalem olur', () => {
  const company = [
    { id: 'p-1', name: 'Nova Masa Lambası', sku: 'EH-0001', unit: 'adet', unitPrice: 2925, currency: 'TRY', minOrderQty: 10, stockQuantity: 6, productionCapacity: null, leadTimeDays: 8 },
    { id: 'p-2', name: 'Orbit Bluetooth Hoparlör', sku: 'EH-0002', unit: 'adet', unitPrice: 3625, currency: 'TRY', minOrderQty: null, stockQuantity: 40, productionCapacity: null, leadTimeDays: 5 },
  ];
  assert.deepEqual(productKeywords(company[0]), ['EH-0001', 'Nova Masa Lambası', 'Nova Masa', 'Masa Lambası']);
  const a = analyzeRequestDemo({ from: 'Ali <ali@ornek.de>', subject: 'Teklif', body: '20 adet nova masa lambası\n5 adet EH-0002\n100 adet kırmızı sandalye' }, { products: company });
  assert.deepEqual(a.items.map((i) => [i.productCode, i.quantity]), [['p-1', 20], ['p-2', 5], [null, 100]]);
  assert.match(a.items[2].note, /Kayıtlı ürünlerle net eşleşme bulunamadı/);
});

test('teklif uyarıları: MOQ altı, stok + kapasite aşımı, fiyatı kayıtlı olmayan ürün, farklı para birimleri, silinmiş ürün', () => {
  const list = [
    { id: 'a', name: 'A', sku: 'A1', unit: 'adet', unitPrice: 10, currency: 'USD', minOrderQty: 100, stockQuantity: 50, productionCapacity: 20, leadTimeDays: 7 },
    { id: 'b', name: 'B', sku: null, unit: 'kg', unitPrice: null, currency: null, minOrderQty: null, stockQuantity: null, productionCapacity: null, leadTimeDays: null },
    { id: 'c', name: 'C', sku: 'C1', unit: 'adet', unitPrice: 5, currency: 'EUR', minOrderQty: null, stockQuantity: null, productionCapacity: null, leadTimeDays: 3 },
  ];
  const q = calculateQuote({ lines: [{ code: 'a', quantity: 80 }, { code: 'b', quantity: 2 }, { code: 'gone', quantity: 1 }], incoterm: '', extraDiscountPercent: 0 }, list);
  assert.equal(q.lines.length, 2, 'silinmiş ürün teklife girmez');
  const w = q.warnings.join(' | ');
  assert.match(w, /A: 80 adet, minimum sipariş miktarının \(100\) altında/);
  assert.match(w, /A: istenen 80, stok \+ üretim kapasitesi 70/);
  assert.match(w, /B: fiyat kayıtlı değil/);
  assert.match(w, /bulunamadı/);
  assert.equal(q.lines[1].unitPrice, 0);
  assert.equal(q.currency, 'USD');
  assert.equal(q.leadTimeDays, 7);

  const mixed = calculateQuote({ lines: [{ code: 'a', quantity: 100 }, { code: 'c', quantity: 1 }], incoterm: 'FOB', extraDiscountPercent: 0 }, list);
  assert.equal(mixed.mixedCurrency, true);
  assert.match(mixed.warnings.join(' '), /farklı para birimlerinde \(USD, EUR\)/);
});

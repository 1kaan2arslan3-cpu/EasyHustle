// Teklif hesaplama (ana ekran). Fiyatlar firmanın KAYITLI ürün fiyatlarıdır (Firma bilgileri → Ürünler); AI fiyat üretmez.
// Ürün listesi analiz yanıtıyla gelir (sunucu: firmanın ürünleri; sunucusuz statik demo: örnek katalog aynı biçimde).
// Yetkili kullanıcı satır fiyatını elle değiştirebilir ve ek indirim girebilir — bunlar yalnızca kullanıcının kararıdır;
// teslim şekli (Incoterm) fiyatı otomatik değiştirmez, kademe indirimi uygulanmaz.

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100; // sunucu ile aynı kural (src/money.js)

/** @param {{ id: string }[]} products */
export function findProduct(products, id) {
  return (products || []).find((p) => p.id === id) || null;
}

/** Analizdeki eşleşen kalemlerden düzenlenebilir teklif satırları. Miktar yazılmamışsa minimum sipariş (yoksa 1) varsayılır. */
export function createQuoteLines(analysis, products) {
  const lines = [];
  for (const item of analysis.items || []) {
    const product = item.productCode && findProduct(products, item.productCode);
    if (!product) continue;
    const given = Number(item.quantity) > 0;
    const qty = given ? round2(Number(item.quantity)) : product.minOrderQty > 0 ? product.minOrderQty : 1;
    const existing = lines.find((l) => l.code === product.id);
    if (existing) existing.quantity = round2(existing.quantity + qty);
    else lines.push({ code: product.id, quantity: qty, quantityAssumed: !given, priceOverride: null });
  }
  return lines;
}

/**
 * @param {{ lines: { code: string, quantity: number, priceOverride: number|null, quantityAssumed?: boolean }[], incoterm: string, extraDiscountPercent: number }} input
 * @param {any[]} products
 */
export function calculateQuote(input, products) {
  const warnings = [];
  const lines = input.lines
    .map((line) => {
      const p = findProduct(products, line.code);
      if (!p) {
        warnings.push('Teklifteki bir ürün firmanızın ürünlerinde bulunamadı (silinmiş veya pasif olabilir); kalem çıkarıldı.');
        return null;
      }
      const quantity = Math.max(0, round2(Number(line.quantity) || 0));
      const hasOverride = line.priceOverride !== null && line.priceOverride !== undefined && line.priceOverride !== '';
      const listPrice = p.unitPrice ?? null;
      const unitPrice = hasOverride ? round2(Number(line.priceOverride)) : (listPrice ?? 0);
      const unit = p.unit || '';
      if (listPrice === null && !hasOverride) warnings.push(`${p.name}: fiyat kayıtlı değil — birim fiyatı elle girin veya ürüne fiyat ekleyin.`);
      if (p.minOrderQty != null && quantity < p.minOrderQty) {
        warnings.push(`${p.name}: ${formatNumber(quantity)} ${unit}, minimum sipariş miktarının (${formatNumber(p.minOrderQty)}) altında.`.replace(/\s+,/, ','));
      }
      const known = p.stockQuantity != null || p.productionCapacity != null;
      const available = (p.stockQuantity ?? 0) + (p.productionCapacity ?? 0);
      if (known && quantity > available) warnings.push(`${p.name}: istenen ${formatNumber(quantity)}, stok + üretim kapasitesi ${formatNumber(available)}.`);
      return {
        code: p.id,
        sku: p.sku ?? null,
        name: p.name,
        unit,
        quantity,
        listPrice,
        unitPrice,
        priceOverridden: hasOverride,
        currency: p.currency || null,
        total: round2(unitPrice * quantity),
        moq: p.minOrderQty ?? null,
        leadTimeDays: p.leadTimeDays ?? null,
        stockQuantity: p.stockQuantity ?? null,
        quantityAssumed: !!line.quantityAssumed,
      };
    })
    .filter(Boolean);

  const currencies = [...new Set(lines.map((l) => l.currency).filter(Boolean))];
  if (currencies.length > 1) warnings.push(`Kalemler farklı para birimlerinde (${currencies.join(', ')}); teklif tek para biriminde olmalı.`);
  const subtotal = round2(lines.reduce((s, l) => s + l.total, 0));
  const extraDiscountPercent = Math.min(100, Math.max(0, Number(input.extraDiscountPercent) || 0));
  const extraDiscountAmount = round2((subtotal * extraDiscountPercent) / 100);
  const leadTimes = lines.map((l) => l.leadTimeDays).filter((d) => d != null);

  return {
    currency: currencies[0] || '',
    mixedCurrency: currencies.length > 1,
    incoterm: String(input.incoterm || '').toUpperCase().trim(),
    lines,
    subtotal,
    extraDiscountPercent,
    extraDiscountAmount,
    total: round2(subtotal - extraDiscountAmount),
    leadTimeDays: leadTimes.length ? Math.max(...leadTimes) : null,
    warnings: [...new Set(warnings)],
  };
}

export function formatMoney(value, currency = 'USD') {
  return new Intl.NumberFormat('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value) + (currency ? ' ' + currency : '');
}

export function formatNumber(value) {
  return new Intl.NumberFormat('tr-TR').format(value);
}

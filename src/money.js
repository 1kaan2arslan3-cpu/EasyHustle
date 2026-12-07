// Para tutarlarının tek yuvarlama kuralı (teklif, proforma, sipariş, rapor ve Excel aynı sonucu verir).
// Number.EPSILON: 1.005 gibi ikilik tabanda tam gösterilemeyen değerler 1.00 yerine doğru şekilde 1.01'e yuvarlanır.
// Prisma Decimal / metin girdiler de kabul edilir.
export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

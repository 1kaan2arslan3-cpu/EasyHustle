// Rapor → biçimli Excel (XLSX) / CSV.
//
// - Değerler backend'in hesapladığı sayılardır. Satır formülleri (ör. stok × fiyat) ve para birimine göre toplamlar
//   (SUMIFS) Excel'de çalışır; formüllerin kayıtlı sonucu backend değeridir, böylece dosya hesaplanmadan da doğru görünür.
// - Dosya teslim edilmeden önce yeniden okunur ve her hücre / toplam backend değerleriyle karşılaştırılır (verifyWorkbook).
// - Metin hücreleri formül enjeksiyonuna karşı korunur (safety.js).
import ExcelJS from 'exceljs';
import { csvField, safeCell } from './safety.js';

const MONEY_DECIMALS = { JPY: 0, KRW: 0 };
const moneyFmt = (cur) => {
  const d = MONEY_DECIMALS[cur] ?? 2;
  const code = /^[A-Z]{3}$/.test(cur || '') ? cur : '';
  return `#,##0${d ? `.${'0'.repeat(d)}` : ''}${code ? ` "${code}"` : ''}`;
};
const FORMATS = { int: '#,##0', number: '#,##0.###', date: 'dd.mm.yyyy', percent: '0.0%' };
const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } };
const TOTAL_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F8' } };

export const sheetName = (s) => String(s).replace(/[[\]:*?/\\]/g, ' ').slice(0, 31) || 'Sayfa';
const colLetter = (n) => {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
/** ExcelJS sıfır olan formül sonucunu dosyaya yazmıyor; sonuç 0 ise düz 0 yazılır (görüntüleyicilerde boş görünmesin). */
const formulaCell = (formula, result) => (result === 0 ? 0 : { formula, result });

/** Başlık satırının numarası (başlık + alt başlık + boş satır). */
export const HEADER_ROW = 4;

/**
 * @param {{ title: string, generatedAt: Date, sheets: any[], companyName?: string }} report
 * @returns {Promise<Buffer>}
 */
export async function renderWorkbook(report, { companyName = '' } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'EasyHustle';
  wb.created = report.generatedAt;
  wb.calcProperties.fullCalcOnLoad = true; // Excel açılışta formülleri yeniden hesaplasın

  for (const sh of report.sheets) {
    const ws = wb.addWorksheet(sheetName(sh.name), { views: [{ state: 'frozen', ySplit: HEADER_ROW }] });
    const cols = sh.columns;
    const idx = Object.fromEntries(cols.map((c, i) => [c.key, i + 1]));
    ws.columns = cols.map((c) => ({ key: c.key, width: c.width || 14 }));

    // Başlık
    ws.getCell(1, 1).value = safeCell(`${report.title}${companyName ? ` — ${companyName}` : ''}`);
    ws.getCell(1, 1).font = { bold: true, size: 14 };
    ws.getCell(2, 1).value = `Oluşturma: ${report.generatedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC · EasyHustle`;
    ws.getCell(2, 1).font = { italic: true, color: { argb: 'FF666666' }, size: 9 };

    const header = ws.getRow(HEADER_ROW);
    cols.forEach((c, i) => {
      const cell = header.getCell(i + 1);
      cell.value = c.header;
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = HEADER_FILL;
      cell.alignment = { vertical: 'middle', wrapText: true };
    });
    header.height = 28;

    // Veri satırları
    sh.rows.forEach((row, r) => {
      const rn = HEADER_ROW + 1 + r;
      const xr = ws.getRow(rn);
      cols.forEach((c, i) => {
        const cell = xr.getCell(i + 1);
        let v = row[c.key];
        if (v === undefined || v === '') v = null;
        if (c.formula && c.formula.op === 'multiply') {
          const [a, b] = c.formula.of;
          const ok = isNum(row[a]) && isNum(row[b]);
          cell.value = ok ? formulaCell(`${colLetter(idx[a])}${rn}*${colLetter(idx[b])}${rn}`, v) : null;
        } else if (c.type === 'date') {
          cell.value = v ? new Date(v) : null;
        } else if (['money', 'number', 'int', 'percent'].includes(c.type)) {
          cell.value = isNum(v) ? v : null;
        } else {
          cell.value = safeCell(v);
        }
        if (c.type === 'money') cell.numFmt = moneyFmt(row[c.currencyKey]);
        else if (FORMATS[c.type]) cell.numFmt = FORMATS[c.type];
      });
    });

    // Para birimine göre toplamlar (SUMIFS); sonuç backend'de hesaplanan toplamdır
    const first = HEADER_ROW + 1;
    const last = HEADER_ROW + sh.rows.length;
    if (sh.totals && sh.rows.length) {
      const curKey = sh.totals.byCurrency;
      const currencies = [...new Set(sh.rows.map((r) => r[curKey]).filter(Boolean))].sort();
      let rn = last + 2;
      for (const cur of currencies) {
        const xr = ws.getRow(rn);
        xr.getCell(1).value = `Toplam (${cur})`;
        xr.getCell(1).font = { bold: true };
        const cc = colLetter(idx[curKey]);
        for (const key of sh.totals.sum) {
          const col = cols.find((c) => c.key === key);
          const L = colLetter(idx[key]);
          const result = round2(sh.rows.filter((r) => r[curKey] === cur && isNum(r[key])).reduce((s, r) => s + r[key], 0));
          const cell = xr.getCell(idx[key]);
          cell.value = formulaCell(`SUMIFS(${L}${first}:${L}${last},${cc}${first}:${cc}${last},"${cur}")`, result);
          cell.numFmt = col.type === 'money' ? moneyFmt(cur) : FORMATS[col.type] || FORMATS.number;
          cell.font = { bold: true };
        }
        xr.eachCell((cell) => (cell.fill = TOTAL_FILL));
        rn++;
      }
    }
    if (sh.rows.length) ws.autoFilter = { from: { row: HEADER_ROW, column: 1 }, to: { row: last, column: cols.length } };
    else ws.getCell(HEADER_ROW + 1, 1).value = 'Kayıt yok.';
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * Üretilen dosyayı yeniden okur; her veri hücresini, formül sonucunu ve toplamı backend değerleriyle karşılaştırır.
 * Uyuşmazlık varsa hata fırlatır (yanlış dosya kullanıcıya verilmez).
 */
export async function verifyWorkbook(buf, report) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const errors = [];
  const close = (a, b) => Math.abs(a - b) <= 0.005;
  for (const sh of report.sheets) {
    const ws = wb.getWorksheet(sheetName(sh.name));
    if (!ws) {
      errors.push(`${sh.name}: sayfa yok`);
      continue;
    }
    sh.columns.forEach((c, i) => {
      if (ws.getCell(HEADER_ROW, i + 1).value !== c.header) errors.push(`${sh.name}: başlık ${c.header}`);
    });
    sh.rows.forEach((row, r) => {
      const rn = HEADER_ROW + 1 + r;
      sh.columns.forEach((c, i) => {
        const raw = ws.getCell(rn, i + 1).value;
        const got = raw && typeof raw === 'object' && 'formula' in raw ? raw.result : raw;
        const want = row[c.key];
        if (['money', 'number', 'int', 'percent'].includes(c.type)) {
          if (isNum(want) ? !(isNum(got) && close(got, want)) : got !== null && got !== undefined) errors.push(`${sh.name}!${colLetter(i + 1)}${rn}: ${got} ≠ ${want}`);
          if (c.formula && isNum(want)) {
            const [a, b] = c.formula.of;
            if (!close(round2(row[a] * row[b]), want)) errors.push(`${sh.name}!${colLetter(i + 1)}${rn}: formül sonucu backend hesabıyla uyuşmuyor`);
          }
        }
      });
    });
    // Toplam satırları: dosyadaki veri hücrelerinden yeniden topla
    if (sh.totals && sh.rows.length) {
      const idx = Object.fromEntries(sh.columns.map((c, i) => [c.key, i + 1]));
      const curKey = sh.totals.byCurrency;
      const currencies = [...new Set(sh.rows.map((r) => r[curKey]).filter(Boolean))].sort();
      currencies.forEach((cur, k) => {
        const rn = HEADER_ROW + sh.rows.length + 2 + k;
        if (ws.getCell(rn, 1).value !== `Toplam (${cur})`) errors.push(`${sh.name}: toplam satırı ${cur}`);
        for (const key of sh.totals.sum) {
          let fromFile = 0;
          for (let r = 0; r < sh.rows.length; r++) {
            const rr = HEADER_ROW + 1 + r;
            if (ws.getCell(rr, idx[curKey]).value !== cur) continue;
            const v = ws.getCell(rr, idx[key]).value;
            const n = v && typeof v === 'object' && 'formula' in v ? v.result : v;
            if (isNum(n)) fromFile += n;
          }
          const cell = ws.getCell(rn, idx[key]).value;
          const expected = round2(fromFile);
          const okCell = cell === 0 ? expected === 0 : Boolean(cell) && typeof cell === 'object' && /^SUMIFS\(/.test(cell.formula) && close(cell.result, expected);
          if (!okCell) errors.push(`${sh.name}: ${cur} ${key} toplamı doğrulanamadı`);
        }
      });
    }
  }
  if (errors.length) throw Object.assign(new Error(`Excel doğrulaması başarısız: ${errors.slice(0, 5).join('; ')}`), { code: 'EXPORT_VERIFY_FAILED', errors });
  return true;
}

/** İlk sayfa → CSV (UTF-8 BOM, virgül ayırıcı, nokta ondalık; metinler enjeksiyona karşı korunur). */
export function renderCsv(report) {
  const sh = report.sheets[0];
  const lines = [sh.columns.map((c) => csvField(c.header)).join(',')];
  for (const row of sh.rows) {
    lines.push(
      sh.columns
        .map((c) => {
          const v = row[c.key];
          if (c.type === 'date') return v ? new Date(v).toISOString().slice(0, 10) : '';
          return csvField(v);
        })
        .join(','),
    );
  }
  return Buffer.from(`﻿${lines.join('\r\n')}\r\n`, 'utf8');
}

/** Ürün içe aktarma şablonu: başlıklar otomatik eşlemeyle birebir uyumlu, örnek satır, açıklama sayfası, liste doğrulamaları. */
export async function renderProductTemplate(fields) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'EasyHustle';
  const ws = wb.addWorksheet('Ürünler', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = fields.map((f) => ({ header: f.label, key: f.key, width: Math.max(14, f.label.length + 4) }));
  ws.getRow(1).eachCell((c) => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = HEADER_FILL;
  });
  ws.addRow({ name: 'Banyo havlusu 70x140', sku: 'HVL-001', description: '%100 pamuk', category: 'Havlu', unit: 'adet', unitPrice: 3.85, currency: 'USD', minOrderQty: 500, stockQuantity: 3000, productionCapacity: 2000, leadTimeDays: 20, leadTime: '20 gün', dimensions: '70 x 140 cm', packaging: '24 adet / koli', isActive: 'aktif' });
  const colOf = (key) => fields.findIndex((f) => f.key === key) + 1;
  for (let r = 2; r <= 1000; r++) {
    ws.getCell(r, colOf('currency')).dataValidation = { type: 'list', allowBlank: true, formulae: ['"USD,EUR,TRY,GBP"'], showErrorMessage: false };
    ws.getCell(r, colOf('isActive')).dataValidation = { type: 'list', allowBlank: true, formulae: ['"aktif,pasif"'] };
    for (const k of ['unitPrice', 'minOrderQty', 'stockQuantity', 'productionCapacity']) {
      ws.getCell(r, colOf(k)).dataValidation = { type: 'decimal', operator: 'greaterThanOrEqual', allowBlank: true, formulae: [0], showErrorMessage: true, errorTitle: 'Geçersiz değer', error: 'Negatif olamaz.' };
    }
    ws.getCell(r, colOf('leadTimeDays')).dataValidation = { type: 'whole', operator: 'between', allowBlank: true, formulae: [0, 3650], showErrorMessage: true, error: '0–3650 arası tam gün.' };
  }
  const help = wb.addWorksheet('Açıklamalar');
  help.columns = [
    { header: 'Sütun', key: 'col', width: 26 },
    { header: 'Açıklama', key: 'desc', width: 90 },
  ];
  help.getRow(1).font = { bold: true };
  const notes = {
    name: 'Zorunlu (SKU yoksa ürün adla eşleştirilir).',
    sku: 'Önerilir. Aynı SKU mevcut ürünü günceller; büyük/küçük harf ve boşluk farkı önemsizdir.',
    unitPrice: 'Sayı. Fiyat girilirse para birimi de girilmeli.',
    currency: 'USD, EUR, TRY (TL / ₺ da kabul edilir), GBP …',
    stockQuantity: 'Negatif olamaz. Boş bırakılırsa "bilinmiyor" sayılır.',
    leadTimeDays: 'Tam gün (0–3650).',
    isActive: 'aktif / pasif (boşsa aktif).',
  };
  for (const f of fields) help.addRow({ col: f.label, desc: notes[f.key] || 'İsteğe bağlı.' });
  help.addRow({});
  help.addRow({ col: 'Not', desc: 'Boş hücre mevcut değeri silmez. Dosya yüklendikten sonra önizleme gösterilir; onaylamadan hiçbir şey değişmez.' });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

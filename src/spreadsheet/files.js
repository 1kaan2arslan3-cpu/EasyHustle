// Yüklenen tablo dosyasının güvenli okunması (XLSX / CSV).
//
// Güvenlik:
//   - Yalnızca .xlsx ve .csv kabul edilir; makrolu / eski biçimler (.xlsm, .xls, .xlsb) reddedilir.
//   - Dosya türü uzantıdan değil içerikten doğrulanır (XLSX = zip imzası; CSV = ikili içerik yok).
//   - XLSX açılmadan önce zip içeriği gerçekten açılarak sayılır (zip-bomb): toplam açılmış boyut, dosya sayısı,
//     sıkıştırma oranı, yol aşımı ("../") ve makro (vbaProject.bin) kontrol edilir.
//   - Formüller hiçbir zaman hesaplanmaz; yalnızca dosyada kayıtlı son değer okunur. Dış bağlantılar yok sayılır.
//   - Satır / sütun sayısı sınırlıdır.
import { createHash } from 'node:crypto';
import yauzl from 'yauzl';
import ExcelJS from 'exceljs';

export const LIMITS = {
  maxBytes: 10 * 1024 * 1024, // yüklenen dosya
  maxUncompressed: 50 * 1024 * 1024, // XLSX açılmış toplam boyut
  maxZipEntries: 2000,
  maxCompressionRatio: 200, // tek dosya için (büyük girdilerde)
  maxRows: 20_000,
  maxCols: 100,
  headerSearchRows: 10,
};

/** Kullanıcıya gösterilecek, dosyayla ilgili doğrulama hatası. */
export class SpreadsheetError extends Error {
  constructor(message, code = 'INVALID_FILE') {
    super(message);
    this.name = 'SpreadsheetError';
    this.code = code;
  }
}

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const ext = (name) => (String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
const isZip = (buf) => buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

/**
 * Dosya türünü uzantı + içerik imzasıyla belirler.
 * @param {Buffer} buf
 * @param {string} fileName
 * @returns {'xlsx'|'csv'}
 */
export function detectFileType(buf, fileName) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new SpreadsheetError('Dosya boş.', 'EMPTY_FILE');
  if (buf.length > LIMITS.maxBytes) throw new SpreadsheetError(`Dosya çok büyük (en fazla ${LIMITS.maxBytes / 1024 / 1024} MB).`, 'FILE_TOO_LARGE');
  const e = ext(fileName);
  if (['xlsm', 'xltm', 'xlsb', 'xls', 'xlam'].includes(e)) {
    throw new SpreadsheetError('Bu dosya türü desteklenmiyor. Lütfen makro içermeyen .xlsx veya .csv dosyası yükleyin.', 'UNSUPPORTED_TYPE');
  }
  if (e === 'xlsx') {
    if (!isZip(buf)) throw new SpreadsheetError('Dosya geçerli bir Excel (.xlsx) dosyası değil.', 'INVALID_XLSX');
    return 'xlsx';
  }
  if (e === 'csv' || e === 'txt') {
    if (isZip(buf)) throw new SpreadsheetError('Dosya CSV değil (sıkıştırılmış ikili içerik).', 'INVALID_CSV');
    const head = buf.subarray(0, 8192);
    if (head.includes(0)) throw new SpreadsheetError('Dosya CSV değil (ikili içerik).', 'INVALID_CSV');
    return 'csv';
  }
  throw new SpreadsheetError('Yalnızca .xlsx ve .csv dosyaları yüklenebilir.', 'UNSUPPORTED_TYPE');
}

/**
 * XLSX (zip) içeriğini açmadan önce denetler: her girdi gerçekten açılarak bayt sayılır (beyan edilen boyuta güvenilmez).
 * @returns {Promise<{ entries: number, uncompressed: number, externalLinks: boolean }>}
 */
export async function inspectXlsxZip(buf, limits = LIMITS) {
  let zip;
  try {
    zip = await yauzl.fromBufferPromise(buf, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true });
  } catch {
    throw new SpreadsheetError('Excel dosyası bozuk veya okunamıyor.', 'INVALID_XLSX');
  }
  const names = new Set();
  let entries = 0;
  let total = 0;
  let externalLinks = false;
  try {
    await new Promise((resolve, reject) => {
      const fail = (err) => {
        zip.close();
        reject(err);
      };
      zip.on('error', () => fail(new SpreadsheetError('Excel dosyası bozuk veya okunamıyor.', 'INVALID_XLSX')));
      zip.on('end', resolve);
      zip.on('entry', (entry) => {
        entries++;
        const name = entry.fileName;
        if (entries > limits.maxZipEntries) return fail(new SpreadsheetError('Excel dosyası beklenmeyen sayıda parça içeriyor.', 'SUSPICIOUS_FILE'));
        if (name.includes('..') || name.startsWith('/') || name.includes('\\')) return fail(new SpreadsheetError('Excel dosyasında geçersiz yol var.', 'SUSPICIOUS_FILE'));
        if (/vbaProject\.bin$/i.test(name) || /activeX/i.test(name)) return fail(new SpreadsheetError('Makro veya ActiveX içeren dosyalar kabul edilmez.', 'MACRO_FILE'));
        if (/^xl\/externalLinks\//i.test(name)) externalLinks = true;
        names.add(name);
        if (/\/$/.test(name)) return zip.readEntry();
        zip.openReadStream(entry, (err, stream) => {
          if (err) return fail(new SpreadsheetError('Excel dosyası bozuk veya okunamıyor.', 'INVALID_XLSX'));
          let size = 0;
          stream.on('data', (chunk) => {
            size += chunk.length;
            total += chunk.length;
            const ratio = size / Math.max(1, entry.compressedSize);
            if (total > limits.maxUncompressed || (size > 1024 * 1024 && ratio > limits.maxCompressionRatio)) {
              stream.destroy();
              fail(new SpreadsheetError('Excel dosyasının açılmış boyutu izin verilen sınırı aşıyor.', 'FILE_TOO_LARGE'));
            }
          });
          stream.on('error', () => fail(new SpreadsheetError('Excel dosyası bozuk veya okunamıyor.', 'INVALID_XLSX')));
          stream.on('end', () => zip.readEntry());
        });
      });
      zip.readEntry();
    });
  } finally {
    zip.close?.();
  }
  if (!names.has('[Content_Types].xml') || !names.has('xl/workbook.xml')) throw new SpreadsheetError('Dosya geçerli bir Excel (.xlsx) çalışma kitabı değil.', 'INVALID_XLSX');
  return { entries, uncompressed: total, externalLinks };
}

/** ExcelJS hücre değeri → düz değer. Formül hesaplanmaz: dosyada kayıtlı sonuç kullanılır. */
export function cellValue(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'object') {
    if ('formula' in v || 'sharedFormula' in v) return cellValue(v.result ?? null);
    if (Array.isArray(v.richText)) return v.richText.map((r) => r.text ?? '').join('');
    if ('text' in v) return String(v.text ?? '');
    if ('error' in v) return null;
  }
  return null;
}

const isEmptyRow = (r) => r.every((c) => c === null || c === undefined || (typeof c === 'string' && !c.trim()));

/** Başlık satırı: ilk birkaç dolu satır içinde en çok metin hücresi olan satır. Satır numaraları dosyadaki gibidir. */
function toTable(matrix, limits) {
  const filled = [];
  for (let i = 0; i < matrix.length; i++) if (matrix[i] && !isEmptyRow(matrix[i])) filled.push(i);
  if (!filled.length) throw new SpreadsheetError('Dosyada veri bulunamadı.', 'EMPTY_FILE');
  // Başlık: ilk satırlar içinde, en dolu satırın en az %60'ı kadar metin hücresi olan İLK satır
  // (üstteki tek hücreli başlık / açıklama satırları atlanır; metin ağırlıklı veri satırı başlığı geçemez)
  const candidates = filled.slice(0, limits.headerSearchRows).map((i) => [i, matrix[i].filter((c) => typeof c === 'string' && c.trim()).length]);
  const maxText = Math.max(...candidates.map(([, n]) => n));
  const need = Math.max(Math.min(2, maxText), Math.ceil(maxText * 0.6));
  const headerIdx = (candidates.find(([, n]) => n >= need) || candidates[0])[0];
  const dataIdx = filled.filter((i) => i > headerIdx);
  if (dataIdx.length > limits.maxRows) throw new SpreadsheetError(`Dosyada çok fazla satır var (en fazla ${limits.maxRows.toLocaleString('tr-TR')}).`, 'TOO_MANY_ROWS');
  let width = 0;
  for (const i of [headerIdx, ...dataIdx]) {
    let w = matrix[i].length;
    while (w > 0 && (matrix[i][w - 1] === null || matrix[i][w - 1] === undefined || matrix[i][w - 1] === '')) w--;
    width = Math.max(width, w);
  }
  if (width > limits.maxCols) throw new SpreadsheetError(`Dosyada çok fazla sütun var (en fazla ${limits.maxCols}).`, 'TOO_MANY_COLUMNS');
  const header = matrix[headerIdx];
  const headers = [];
  const seen = new Map();
  for (let i = 0; i < width; i++) {
    let h = String(header[i] ?? '').replace(/\s+/g, ' ').trim() || `Sütun ${i + 1}`;
    const n = (seen.get(h) || 0) + 1;
    seen.set(h, n);
    if (n > 1) h = `${h} (${n})`;
    headers.push(h);
  }
  return { headers, headerLine: headerIdx + 1, rows: dataIdx.map((i) => ({ line: i + 1, cells: headers.map((_, c) => matrix[i][c] ?? null) })) };
}

/** @returns {Promise<{ sheets: string[], sheetName: string, headers: string[], rows: { line: number, cells: any[] }[], warnings: string[] }>} */
export async function readXlsx(buf, { sheetName = null, limits = LIMITS } = {}) {
  const zipInfo = await inspectXlsxZip(buf, limits);
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf);
  } catch {
    throw new SpreadsheetError('Excel dosyası okunamadı.', 'INVALID_XLSX');
  }
  const sheets = wb.worksheets.filter((w) => w.state !== 'veryHidden').map((w) => w.name);
  if (!sheets.length) throw new SpreadsheetError('Çalışma kitabında sayfa yok.', 'EMPTY_FILE');
  const ws = sheetName ? wb.getWorksheet(sheetName) : wb.worksheets.find((w) => w.state === 'visible' && w.actualRowCount > 0) || wb.worksheets[0];
  if (!ws) throw new SpreadsheetError(`"${sheetName}" adlı sayfa bulunamadı.`, 'SHEET_NOT_FOUND');
  if (ws.rowCount > limits.maxRows + limits.headerSearchRows + 1000) throw new SpreadsheetError(`Dosyada çok fazla satır var (en fazla ${limits.maxRows.toLocaleString('tr-TR')}).`, 'TOO_MANY_ROWS');
  const matrix = [];
  ws.eachRow({ includeEmpty: true }, (row, n) => {
    const vals = [];
    const count = Math.min(row.cellCount, limits.maxCols + 1);
    for (let i = 1; i <= count; i++) vals.push(cellValue(row.getCell(i).value));
    matrix[n - 1] = vals;
  });
  for (let i = 0; i < matrix.length; i++) if (!matrix[i]) matrix[i] = [];
  const warnings = [];
  if (zipInfo.externalLinks) warnings.push('Dosyadaki dış bağlantılar yok sayıldı.');
  return { sheets, sheetName: ws.name, ...toTable(matrix, limits), warnings };
}

/** Metin kodlaması: BOM'lu / geçerli UTF-8, değilse Windows-1254 (Türkçe Excel'in CSV kaydı). */
export function decodeText(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1254').decode(buf);
  }
}

/** Ayırıcı: ilk satırda (tırnak dışında) en sık geçen , ; veya sekme. */
export function detectDelimiter(text) {
  const firstLine = [];
  let q = false;
  for (const ch of text.slice(0, 20_000)) {
    if (ch === '"') q = !q;
    else if (!q && (ch === '\n' || ch === '\r')) break;
    firstLine.push(ch);
  }
  const line = firstLine.join('');
  const counts = [',', ';', '\t'].map((d) => [d, line.split(d).length - 1]);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 0 ? counts[0][0] : ',';
}

/** RFC 4180 CSV ayrıştırma (tırnak içinde ayırıcı / satır sonu, "" kaçışı). */
export function parseCsv(text, delimiter = detectDelimiter(text), limits = LIMITS) {
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  let i = 0;
  const push = () => {
    row.push(field);
    field = '';
  };
  while (i < text.length) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        q = false;
      } else field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === '') q = true;
    else if (ch === delimiter) push();
    else if (ch === '\n' || ch === '\r') {
      push();
      rows.push(row);
      row = [];
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (rows.length > limits.maxRows + limits.headerSearchRows + 1000) throw new SpreadsheetError(`Dosyada çok fazla satır var (en fazla ${limits.maxRows.toLocaleString('tr-TR')}).`, 'TOO_MANY_ROWS');
    } else field += ch;
    i++;
  }
  if (q) throw new SpreadsheetError('CSV dosyasında kapanmamış tırnak var.', 'INVALID_CSV');
  if (field !== '' || row.length) {
    push();
    rows.push(row);
  }
  return rows;
}

/** @returns {{ sheets: string[], sheetName: null, headers: string[], rows: { line: number, cells: any[] }[], warnings: string[], delimiter: string }} */
export function readCsv(buf, { limits = LIMITS } = {}) {
  const text = decodeText(buf);
  const delimiter = detectDelimiter(text);
  const matrix = parseCsv(text, delimiter, limits).map((r) => r.map((c) => (c === '' ? null : c)));
  return { sheets: [], sheetName: null, ...toTable(matrix, limits), warnings: [], delimiter };
}

/**
 * Yüklenen dosyayı doğrular ve tabloya çevirir.
 * @param {Buffer} buf
 * @param {string} fileName
 */
export async function readSpreadsheet(buf, fileName, { sheetName = null, limits = LIMITS } = {}) {
  const type = detectFileType(buf, fileName);
  const table = type === 'xlsx' ? await readXlsx(buf, { sheetName, limits }) : readCsv(buf, { limits });
  return { type, hash: sha256(buf), ...table };
}

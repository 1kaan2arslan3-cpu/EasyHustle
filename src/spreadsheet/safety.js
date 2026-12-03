// Tablo (formül) enjeksiyonu koruması — OWASP "CSV Injection".
//
// Dışa aktarım: = + - @ sekme veya satır başıyla başlayan METİN hücreleri, Excel / LibreOffice / Google Sheets'te
// formül olarak çalıştırılmasın diye başına tek tırnak (') alır. Sayılar ve tarihler olduğu gibi kalır.
// İçe aktarım: formüller hesaplanmaz (bkz. files.js → cellValue); dışa aktarımda eklediğimiz tek tırnak geri alınır.

// Tam genişlikli eşdeğerleri (＝ ＋ － ＠) de bazı uygulamalarda formül başlatır
const DANGEROUS_START = /^[=+\-@\t\r＝＋－＠]/;

/** Hücre değeri formül olarak yorumlanabilir mi? (yalnızca metin) */
export const isDangerousText = (v) => typeof v === 'string' && DANGEROUS_START.test(v);

/** Dışa aktarılacak hücre değerini güvenli hale getirir. */
export function safeCell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'boolean' || v instanceof Date) return v;
  const s = String(v);
  return DANGEROUS_START.test(s) ? `'${s}` : s;
}

/** İçe aktarılan metinden dışa aktarımda eklenmiş koruma tırnağını kaldırır ("'=A1" → "=A1" metin olarak). */
export function unguardText(v) {
  if (typeof v !== 'string') return v;
  return v.length > 1 && v[0] === "'" && DANGEROUS_START.test(v.slice(1)) ? v.slice(1) : v;
}

/** CSV alanı: koruma + RFC 4180 tırnaklama. */
export function csvField(v, delimiter = ',') {
  const s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(safeCell(v));
  return /["\r\n]/.test(s) || s.includes(delimiter) ? `"${s.replace(/"/g, '""')}"` : s;
}

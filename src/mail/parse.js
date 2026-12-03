// Ham e-postayı (RFC 5322 / MIME) uygulamanın kullandığı sade biçime çevirir.
// Ek dosyaların yalnızca meta verisi tutulur (ad, tür, boyut); içerik saklanmaz ve AI'ya gönderilmez.
import { createHash } from 'node:crypto';
import { simpleParser } from 'mailparser';

export const MAX_BODY_CHARS = 20_000;

const lower = (s) => String(s || '').trim().toLowerCase();

function addresses(field) {
  if (!field) return [];
  const list = Array.isArray(field) ? field : [field];
  return list.flatMap((f) => f.value || []).map((a) => ({ address: lower(a.address), name: (a.name || '').trim() || null })).filter((a) => a.address);
}

/** HTML'den okunabilir düz metin (yalnızca text/plain yoksa kullanılır). */
export function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/** Message-ID başlığı yoksa içerikten kararlı bir kimlik üretir (aynı e-posta iki kez işlenmesin). */
export function fallbackMessageId({ from, date, subject, text }) {
  const h = createHash('sha256').update([from, date, subject, text].join('\u0000')).digest('hex').slice(0, 32);
  return `<${h}@no-message-id.easyhustle>`;
}

const header = (headers, name) => {
  const v = headers?.get?.(name);
  return v === undefined || v === null ? '' : typeof v === 'string' ? v : v.value ?? String(v);
};

/** mailparser'ın birleştirdiği List-* başlığından bir alan (ör. "id", "unsubscribe"); yoksa ''. */
const listField = (headers, key) => {
  const f = headers?.get?.('list')?.[key];
  if (!f) return '';
  if (typeof f === 'string') return f;
  return String(f.id || f.url || f.mail || f.name || 'var');
};

/**
 * @param {Buffer|string} raw
 * @returns {Promise<{ messageId: string, inReplyTo: string|null, references: string[], from: {address:string,name:string|null}|null,
 *   to: {address:string}[], cc: {address:string}[], subject: string, text: string, date: Date,
 *   attachments: {filename:string,contentType:string,size:number}[], autoSubmitted: string, precedence: string, listId: string, listUnsubscribe: boolean }>}
 */
export async function parseRawEmail(raw) {
  const m = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  const from = addresses(m.from)[0] || null;
  let text = (m.text || '').trim() || htmlToText(m.html || '');
  if (text.length > MAX_BODY_CHARS) text = `${text.slice(0, MAX_BODY_CHARS)}\n[… e-posta kısaltıldı]`;
  const date = m.date instanceof Date && !Number.isNaN(m.date.getTime()) ? m.date : new Date();
  const subject = (m.subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
  const references = Array.isArray(m.references) ? m.references : m.references ? String(m.references).split(/\s+/) : [];
  return {
    messageId: (m.messageId || '').trim() || fallbackMessageId({ from: from?.address, date: date.toISOString(), subject, text }),
    inReplyTo: (m.inReplyTo || '').trim() || null,
    references: references.map((r) => r.trim()).filter(Boolean).slice(-20),
    from,
    to: addresses(m.to),
    cc: addresses(m.cc),
    subject,
    text,
    date,
    attachments: (m.attachments || []).slice(0, 30).map((a) => ({
      filename: (a.filename || 'ek').slice(0, 200),
      contentType: a.contentType || 'application/octet-stream',
      size: a.size || 0,
    })),
    autoSubmitted: lower(header(m.headers, 'auto-submitted')),
    precedence: lower(header(m.headers, 'precedence')),
    // mailparser List-* başlıklarını tek bir "list" nesnesinde toplar ({ id: {id,name}, unsubscribe: {url,mail} });
    // ayrı başlık adıyla okunamazlar. İkisine de bakılır.
    listId: header(m.headers, 'list-id') || listField(m.headers, 'id'),
    listUnsubscribe: Boolean(header(m.headers, 'list-unsubscribe') || listField(m.headers, 'unsubscribe')),
  };
}

// Gmail API + OAuth 2.0 (yetkilendirme kodu akışı, PKCE).
// Parola saklanmaz: Google'ın verdiği yenileme belirteci (refresh token) şifrelenerek saklanır; erişim belirteci
// yalnızca bellekte, süresi dolana kadar tutulur. İzinler en dar kapsamla istenir: okuma + gönderme.
//
// Gelen kutusu: ilk bağlantıda son 3 günün gelen kutusu mesajları, sonra history API ile yalnızca yeni mesajlar.
// Gönderim: users.messages.send (RFC 822 ham mesaj, Gmail konuşma kimliğiyle aynı konuşmaya).
import { createHash, randomBytes } from 'node:crypto';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { decryptSecret } from './mailbox.js';
import { ingestInbound } from './ingest.js';
import { parseRawEmail } from './parse.js';

export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'];
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const FIRST_SYNC_QUERY = 'in:inbox newer_than:3d -from:me';
const MAX_PER_SYNC = 50;
const MAX_HISTORY_IDS = 500; // tek eşitlemede history'den toplanacak en fazla mesaj kimliği

export class GmailError extends Error {
  constructor(message, { status = null, reconnect = false, retryable = false } = {}) {
    super(message);
    this.name = 'GmailError';
    this.status = status;
    this.reconnect = reconnect;
    this.retryable = retryable;
  }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const pkcePair = () => {
  const verifier = b64url(randomBytes(48));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
};

/**
 * @param {{ clientId: string, clientSecret: string, redirectUri: string, fetchImpl?: typeof fetch }} cfg
 */
export function createGmailClient({ clientId, clientSecret, redirectUri, fetchImpl = fetch }) {
  const tokens = new Map(); // sha256(refreshToken) → { token, expiresAt }
  const keyOf = (rt) => createHash('sha256').update(rt).digest('hex');

  async function tokenRequest(params) {
    let res;
    try {
      res = await fetchImpl(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new GmailError('Google sunucusuna ulaşılamadı.', { retryable: true });
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const reconnect = body.error === 'invalid_grant';
      throw new GmailError(
        reconnect ? 'Gmail erişimi iptal edilmiş veya süresi dolmuş. Posta kutusunu yeniden bağlayın.' : `Google yetkilendirme hatası: ${body.error_description || body.error || res.status}`,
        { status: res.status, reconnect, retryable: res.status >= 500 },
      );
    }
    return body;
  }

  async function accessToken(refreshToken, { force = false } = {}) {
    const k = keyOf(refreshToken);
    const cached = tokens.get(k);
    if (!force && cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const body = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
    tokens.set(k, { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 });
    return body.access_token;
  }

  async function api(refreshToken, path, { method = 'GET', query, body } = {}, retried = false) {
    const token = await accessToken(refreshToken, { force: retried });
    const url = `${API}${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new GmailError('Gmail API\'ye ulaşılamadı.', { retryable: true });
    }
    if (res.status === 401 && !retried) return api(refreshToken, path, { method, query, body }, true);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      // 403 hız sınırı (rateLimitExceeded / userRateLimitExceeded) bağlantı kopması değildir: yeniden denenir
      const rateLimited = res.status === 403 && (data?.error?.errors || []).some((e) => /rateLimit/i.test(e?.reason || ''));
      throw new GmailError(`Gmail API hatası: ${msg}`, { status: res.status, reconnect: res.status === 401 || (res.status === 403 && !rateLimited), retryable: rateLimited || res.status === 429 || res.status >= 500 });
    }
    return data;
  }

  return {
    configured: Boolean(clientId && clientSecret && redirectUri),
    authUrl({ state, codeChallenge, loginHint }) {
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: GMAIL_SCOPES.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'false',
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        ...(loginHint ? { login_hint: loginHint } : {}),
      });
      return `${AUTH_URL}?${q}`;
    },
    async exchangeCode({ code, codeVerifier }) {
      const body = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri });
      const granted = String(body.scope || '').split(/\s+/);
      const missing = GMAIL_SCOPES.filter((s) => !granted.includes(s));
      if (missing.length) throw new GmailError('Gmail okuma ve gönderme izinlerinin ikisi de verilmelidir. Lütfen tekrar bağlanıp tüm izinleri onaylayın.');
      if (body.refresh_token) tokens.set(keyOf(body.refresh_token), { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 });
      return { refreshToken: body.refresh_token || null, accessToken: body.access_token };
    },
    /** Yeni bağlantıda yenileme belirteci olmadan da profil okunabilsin diye erişim belirteciyle doğrudan çağrı */
    async profileWithAccessToken(accessTokenValue) {
      const res = await fetchImpl(`${API}/profile`, { headers: { Authorization: `Bearer ${accessTokenValue}` }, signal: AbortSignal.timeout(15_000) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new GmailError(`Gmail profili okunamadı: ${data?.error?.message || res.status}`, { status: res.status });
      return data;
    },
    profile: (rt) => api(rt, '/profile'),
    async listInbox(rt, { q = FIRST_SYNC_QUERY, maxResults = MAX_PER_SYNC } = {}) {
      const data = await api(rt, '/messages', { query: { q, maxResults: String(maxResults) } });
      return (data.messages || []).map((m) => m.id);
    },
    /** Yeni gelen kutusu mesajları; geçmiş çok eskiyse (404) null döner → çağıran tam listeye döner */
    async history(rt, startHistoryId) {
      try {
        const ids = [];
        let pageToken;
        let historyId = startHistoryId;
        do {
          const data = await api(rt, '/history', {
            query: { startHistoryId, historyTypes: 'messageAdded', labelId: 'INBOX', maxResults: '100', ...(pageToken ? { pageToken } : {}) },
          });
          for (const h of data.history || []) for (const a of h.messagesAdded || []) if ((a.message.labelIds || []).includes('INBOX')) ids.push(a.message.id);
          historyId = data.historyId || historyId;
          pageToken = data.nextPageToken;
        } while (pageToken && ids.length < MAX_HISTORY_IDS);
        // Tüm sayfalar okunamadıysa historyId ilerletilmez: kalan mesajlar sonraki eşitlemede yeniden listelenir
        // (zaten kaydedilmiş olanlar externalId ile atlanır), hiçbiri kaybolmaz.
        return { ids: [...new Set(ids)], historyId: pageToken ? startHistoryId : historyId };
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
    },
    async getRaw(rt, id) {
      const data = await api(rt, `/messages/${encodeURIComponent(id)}`, { query: { format: 'raw' } });
      return { id: data.id, threadId: data.threadId, raw: Buffer.from(data.raw || '', 'base64url'), labelIds: data.labelIds || [], internalDate: Number(data.internalDate) || 0 };
    },
    async send(rt, { raw, threadId }) {
      const data = await api(rt, '/messages/send', { method: 'POST', body: { raw: b64url(raw), ...(threadId ? { threadId } : {}) } });
      return { id: data.id, threadId: data.threadId };
    },
    async revoke(rt) {
      try {
        await fetchImpl(`${REVOKE_URL}?token=${encodeURIComponent(rt)}`, { method: 'POST', signal: AbortSignal.timeout(10_000) });
      } catch {
        /* iptal edilemese de kayıt silinir; kullanıcı Google hesabından da kaldırabilir */
      }
      tokens.delete(keyOf(rt));
    },
  };
}

/** RFC 822 ham mesaj (ekler dahil) — Gmail gönderimi için. @returns {Promise<Buffer>} */
export function buildRawMessage({ from, to, subject, text, html, messageId, inReplyTo, references, headers, attachments }) {
  const node = new MailComposer({ from, to, subject, text, html, messageId, inReplyTo: inReplyTo || undefined, references: references || undefined, headers, attachments }).compile();
  return new Promise((resolve, reject) => node.build((err, buf) => (err ? reject(err) : resolve(buf))));
}

/**
 * Gmail posta kutusunu eşitler.
 * @returns {Promise<{ fetched: number, created: number, duplicates: number, ignored: number }>}
 */
/** Aynı anda Gmail'den indirilen e-posta sayısı (Gmail kullanıcı başına kota: saniyede ~50 messages.get) */
const GMAIL_FETCH_CONCURRENCY = 5;

export async function syncGmailMailbox({ db, cipher, gmail }, mailbox) {
  const stats = { fetched: 0, created: 0, duplicates: 0, ignored: 0 };
  const rt = decryptSecret(cipher, mailbox);
  try {
    let ids;
    let historyId;
    const hist = mailbox.gmailHistoryId ? await gmail.history(rt, mailbox.gmailHistoryId) : null;
    if (hist) {
      ids = hist.ids;
      historyId = hist.historyId;
    } else {
      historyId = (await gmail.profile(rt)).historyId;
      ids = await gmail.listInbox(rt);
    }

    // Kayıtlı olanlar tek sorguda elenir; yeniler Gmail'den sınırlı paralellikle indirilir (yalnızca ağ, veritabanı yok)
    const known = new Set(
      ids.length
        ? (await db.emailMessage.findMany({ where: { companyId: mailbox.companyId, externalId: { in: ids } }, select: { externalId: true } })).map((m) => m.externalId)
        : [],
    );
    const fresh = [...new Set(ids)].filter((id) => !known.has(id)); // geçmişte aynı e-posta birden çok kez geçebilir
    stats.duplicates += ids.length - fresh.length;
    const fetched = [];
    for (let i = 0; i < fresh.length; i += GMAIL_FETCH_CONCURRENCY) {
      fetched.push(...(await Promise.all(fresh.slice(i, i + GMAIL_FETCH_CONCURRENCY).map((id) => gmail.getRaw(rt, id)))));
    }
    fetched.sort((a, b) => a.internalDate - b.internalDate);
    for (const m of fetched) {
      stats.fetched++;
      const parsed = await parseRawEmail(m.raw);
      const r = await ingestInbound(db, {
        companyId: mailbox.companyId,
        mailboxAddress: mailbox.emailAddress,
        parsed,
        source: 'gmail',
        external: { id: m.id, threadId: m.threadId },
      });
      stats[r.status === 'created' ? 'created' : r.status === 'duplicate' ? 'duplicates' : 'ignored']++;
    }
    await db.companyMailbox.update({
      where: { id: mailbox.id },
      data: { gmailHistoryId: String(historyId), lastSyncAt: new Date(), status: 'active', lastError: null },
    });
    return stats;
  } catch (err) {
    if (err instanceof GmailError && err.reconnect) {
      await db.companyMailbox.update({ where: { id: mailbox.id }, data: { status: 'error', lastError: err.message } });
    }
    throw err;
  }
}

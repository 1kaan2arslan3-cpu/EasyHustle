// Microsoft identity platform (OAuth 2.0 yetkilendirme kodu + PKCE) ve Microsoft Graph (OneDrive dosyaları).
// SDK yok: yerleşik fetch. İzinler en dar kapsamla (delegated): Files.ReadWrite, User.Read, offline_access.
// Files.ReadWrite.All / Sites.* istenmez. Yenileme belirteci şifreli saklanır (çağıran taraf); Microsoft her
// yenilemede YENİ yenileme belirteci verebilir — onRotate ile kalıcı kayda yazılır.
import { createHash } from 'node:crypto';

export const MS_SCOPES = ['offline_access', 'User.Read', 'Files.ReadWrite'];
const GRAPH = 'https://graph.microsoft.com/v1.0';
export const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_SIMPLE_UPLOAD = 4 * 1024 * 1024; // Graph basit yükleme sınırı

export class GraphError extends Error {
  /** @param {string} message @param {{ status?: number|null, reconnect?: boolean, retryable?: boolean, conflict?: boolean, code?: string }} [o] */
  constructor(message, { status = null, reconnect = false, retryable = false, conflict = false, code = null } = {}) {
    super(message);
    this.name = 'GraphError';
    this.status = status;
    this.reconnect = reconnect;
    this.retryable = retryable;
    this.conflict = conflict;
    this.code = code;
  }
}

/** Graph kimlikleri yola güvenle eklenebilsin diye (yol aşımı / sorgu enjeksiyonu yok). */
export const isGraphId = (s) => typeof s === 'string' && /^[A-Za-z0-9!._-]{1,200}$/.test(s);
const safeName = (s) => String(s).replace(/[\\/:*?"<>|#%\u0000-\u001f]/g, '_').trim().slice(0, 120) || 'EasyHustle';

/**
 * @param {{ clientId: string|null, clientSecret: string|null, redirectUri: string, tenant?: string, fetchImpl?: typeof fetch }} cfg
 */
export function createMicrosoftClient({ clientId, clientSecret, redirectUri, tenant = 'common', fetchImpl = fetch }) {
  const AUTH = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0`;
  const tokens = new Map(); // sha256(yenileme belirteci) → { token, expiresAt }
  const keyOf = (rt) => createHash('sha256').update(rt).digest('hex');

  async function tokenRequest(params) {
    let res;
    try {
      res = await fetchImpl(`${AUTH}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, scope: MS_SCOPES.join(' '), ...params }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new GraphError('Microsoft oturum sunucusuna ulaşılamadı.', { retryable: true });
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const reconnect = body.error === 'invalid_grant' || body.error === 'interaction_required';
      throw new GraphError(
        reconnect ? 'Microsoft erişimi iptal edilmiş veya süresi dolmuş. Hesabı yeniden bağlayın.' : `Microsoft yetkilendirme hatası: ${String(body.error_description || body.error || res.status).split('\r')[0].slice(0, 200)}`,
        { status: res.status, reconnect, retryable: res.status >= 500 },
      );
    }
    return body;
  }

  /**
   * Geçerli erişim belirteci. Microsoft yeni yenileme belirteci verirse onRotate ile bildirilir.
   * @param {string} refreshToken @param {{ force?: boolean, onRotate?: (rt: string) => Promise<void> }} [o]
   */
  async function accessToken(refreshToken, { force = false, onRotate } = {}) {
    const k = keyOf(refreshToken);
    const cached = tokens.get(k);
    if (!force && cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const body = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
    const entry = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
    tokens.set(k, entry);
    if (body.refresh_token && body.refresh_token !== refreshToken) {
      tokens.set(keyOf(body.refresh_token), entry);
      await onRotate?.(body.refresh_token);
    }
    return body.access_token;
  }

  /**
   * Graph çağrısı. 401'de belirteç bir kez yenilenip tekrar denenir.
   * @param {{ refreshToken: string, onRotate?: Function }} session
   */
  async function graph(session, path, { method = 'GET', headers = {}, body, raw = false, allowStatus = [] } = {}, retried = false) {
    const token = await accessToken(session.refreshToken, { force: retried, onRotate: session.onRotate });
    let res;
    try {
      res = await fetchImpl(path.startsWith('https://') ? path : `${GRAPH}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...headers },
        body,
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new GraphError('Microsoft Graph\'a ulaşılamadı.', { retryable: true });
    }
    if (res.status === 401 && !retried) return graph(session, path, { method, headers, body, raw, allowStatus }, true);
    if (allowStatus.includes(res.status)) return { status: res.status, res };
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const msg = String(data?.error?.message || `HTTP ${res.status}`).slice(0, 200);
      if (res.status === 412) throw new GraphError('Dosya bu arada değiştirilmiş.', { status: 412, conflict: true });
      if (res.status === 404) throw new GraphError('Dosya bulunamadı veya erişim kaldırılmış.', { status: 404, code: 'NOT_FOUND' });
      throw new GraphError(`Microsoft Graph hatası: ${msg}`, { status: res.status, reconnect: res.status === 401, retryable: res.status === 429 || res.status >= 500 });
    }
    if (raw) return res;
    if (res.status === 204) return null;
    return res.json();
  }

  const ITEM_FIELDS = 'id,name,eTag,cTag,size,file,webUrl,lastModifiedDateTime,lastModifiedBy,parentReference';
  const itemOut = (d) => ({
    driveId: d.parentReference?.driveId ?? null,
    itemId: d.id,
    name: d.name,
    eTag: d.eTag ?? null,
    size: d.size ?? 0,
    webUrl: d.webUrl ?? null,
    lastModifiedAt: d.lastModifiedDateTime ?? null,
    lastModifiedBy: d.lastModifiedBy?.user?.displayName ?? null,
    isFile: Boolean(d.file),
  });

  return {
    configured: Boolean(clientId && clientSecret && redirectUri),
    authUrl({ state, codeChallenge, loginHint }) {
      const q = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        response_mode: 'query',
        scope: MS_SCOPES.join(' '),
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        prompt: 'select_account',
        ...(loginHint ? { login_hint: loginHint } : {}),
      });
      return `${AUTH}/authorize?${q}`;
    },
    async exchangeCode({ code, codeVerifier }) {
      const body = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri });
      const granted = String(body.scope || '')
        .split(/\s+/)
        .map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase());
      if (!granted.includes('files.readwrite')) throw new GraphError('OneDrive dosyalarına erişim izni verilmedi. Lütfen tekrar bağlanıp izinleri onaylayın.', { code: 'SCOPES' });
      if (!body.refresh_token) throw new GraphError('Microsoft kalıcı erişim vermedi.', { code: 'NO_REFRESH_TOKEN' });
      tokens.set(keyOf(body.refresh_token), { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 });
      return { refreshToken: body.refresh_token, accessToken: body.access_token, scopes: granted.join(' ') };
    },
    async me(session) {
      const d = await graph(session, '/me?$select=id,displayName,mail,userPrincipalName');
      return { id: d.id, email: String(d.mail || d.userPrincipalName || '').toLowerCase(), name: d.displayName || null };
    },
    /** OneDrive'da .xlsx arama (yalnızca kullanıcının erişebildiği dosyalar). */
    async searchWorkbooks(session, q = '') {
      const term = String(q).replace(/'/g, "''").slice(0, 100) || '.xlsx';
      const d = await graph(session, `/me/drive/root/search(q='${encodeURIComponent(term)}')?$select=${ITEM_FIELDS}&$top=50`);
      return (d.value || []).filter((x) => x.file && /\.xlsx$/i.test(x.name)).map(itemOut);
    },
    async getItem(session, driveId, itemId) {
      if (!isGraphId(driveId) || !isGraphId(itemId)) throw new GraphError('Geçersiz dosya kimliği.', { code: 'BAD_ID' });
      return itemOut(await graph(session, `/drives/${driveId}/items/${itemId}?$select=${ITEM_FIELDS}`));
    },
    /** Dosya içeriği (boyut sınırlı). */
    async download(session, driveId, itemId) {
      const item = await this.getItem(session, driveId, itemId);
      if (!item.isFile) throw new GraphError('Seçilen öğe bir dosya değil.', { code: 'NOT_FILE' });
      if (item.size > MAX_DOWNLOAD_BYTES) throw new GraphError(`Dosya çok büyük (en fazla ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB).`, { code: 'FILE_TOO_LARGE' });
      const res = await graph(session, `/drives/${driveId}/items/${itemId}/content`, { raw: true });
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_DOWNLOAD_BYTES) throw new GraphError('Dosya çok büyük.', { code: 'FILE_TOO_LARGE' });
      return { item, buffer: buf };
    },
    /**
     * Mevcut dosyanın içeriğini değiştirir — yalnızca dosya bilinen sürümdeyse (If-Match). Aksi halde 412 → conflict.
     */
    async replaceContent(session, driveId, itemId, buffer, { ifMatch }) {
      if (!isGraphId(driveId) || !isGraphId(itemId)) throw new GraphError('Geçersiz dosya kimliği.', { code: 'BAD_ID' });
      if (!ifMatch) throw new GraphError('Sürüm bilgisi olmadan dosyanın üzerine yazılmaz.', { code: 'NO_ETAG' });
      if (buffer.length > MAX_SIMPLE_UPLOAD) throw new GraphError('Rapor dosyası 4 MB sınırını aşıyor.', { code: 'FILE_TOO_LARGE' });
      const d = await graph(session, `/drives/${driveId}/items/${itemId}/content`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'If-Match': ifMatch },
        body: buffer,
      });
      return itemOut(d);
    },
    /** "EasyHustle" klasöründe YENİ dosya oluşturur; aynı adda dosya varsa üzerine yazmaz (conflictBehavior=fail). */
    async createFile(session, fileName, buffer) {
      if (buffer.length > MAX_SIMPLE_UPLOAD) throw new GraphError('Rapor dosyası 4 MB sınırını aşıyor.', { code: 'FILE_TOO_LARGE' });
      const name = safeName(fileName).replace(/\.xlsx$/i, '') + '.xlsx';
      const r = await graph(session, `/me/drive/root:/EasyHustle/${encodeURIComponent(name)}:/content?@microsoft.graph.conflictBehavior=fail`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        body: buffer,
        allowStatus: [409],
      });
      if (r?.status === 409) throw new GraphError(`OneDrive'da "${name}" adında bir dosya zaten var.`, { status: 409, code: 'NAME_EXISTS' });
      return itemOut(r);
    },
    forget(refreshToken) {
      tokens.delete(keyOf(refreshToken));
    },
  };
}

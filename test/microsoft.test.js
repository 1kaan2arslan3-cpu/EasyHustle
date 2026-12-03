// Excel sistemi — 5. aşama: Microsoft OneDrive bağlantısı ve eşitleme.
// Gerçek Graph istemcisi (src/integrations/microsoft/graph.js) sahte bir Microsoft sunucusuna (fetch) karşı çalışır:
// OAuth (state + PKCE), belirteç şifreleme / dönüşümü / iptali, içe aktarma eşitlemesi ve değişiklik tespiti,
// dışa aktarma (If-Match), çakışma tespiti ve çözümü, eşzamanlılık, firma izolasyonu.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import ExcelJS from 'exceljs';

const { createApp } = await import('../src/app.js');
const { createTestDb } = await import('./helpers/db.js');
const { loadConfig } = await import('../src/config.js');
const { createEmailService } = await import('../src/email/service.js');
const { createMemoryProvider } = await import('../src/email/providers.js');
const { createMicrosoftClient, MS_SCOPES } = await import('../src/integrations/microsoft/graph.js');
const { createDataCipher, parseEncryptionKey } = await import('../src/data-crypto.js');
const { HEADER_ROW } = await import('../src/spreadsheet/workbook.js');

const NOW = new Date('2026-11-25T10:00:00Z');
const KEY = randomBytes(32).toString('base64');
const cipher = createDataCipher(parseEncryptionKey(KEY));

// ---- Sahte Microsoft (login.microsoftonline.com + graph.microsoft.com) -----------------------------------
const MS = {
  files: new Map(), // itemId → { name, buf, eTag, v, by, folder }
  validAccess: new Set(),
  revoked: new Set(),
  rotate: false,
  expireNext: false, // bir sonraki Graph isteği 401 (erişim belirteci süresi doldu)
  slowPut: 0,
  beforePut: null, // PUT'tan hemen önce çalışır (yarış senaryosu)
  tokenCalls: [],
  puts: 0,
  n: 0,
};
const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function item(id) {
  const f = MS.files.get(id);
  return { id, name: f.name, eTag: `"{${id}},${f.v}"`, cTag: `c${f.v}`, size: f.buf.length, file: { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, webUrl: `https://onedrive.example/${id}`, lastModifiedDateTime: new Date(Date.UTC(2026, 10, 25, 10, f.v)).toISOString(), lastModifiedBy: { user: { displayName: f.by } }, parentReference: { driveId: 'drv1' } };
}
export function putFile(name, buf, { by = 'Ayşe', folder = '' } = {}) {
  const id = `it${++MS.n}`;
  MS.files.set(id, { name, buf, v: 1, by, folder });
  return id;
}
function editFile(id, buf, by = 'Kullanıcı') {
  const f = MS.files.get(id);
  f.buf = buf;
  f.v++;
  f.by = by;
}
async function fakeFetch(url, init = {}) {
  const u = new URL(url);
  const method = init.method || 'GET';
  if (u.host === 'login.microsoftonline.com') {
    const p = new URLSearchParams(init.body);
    MS.tokenCalls.push(Object.fromEntries(p));
    const issue = (rt, scope = 'https://graph.microsoft.com/Files.ReadWrite https://graph.microsoft.com/User.Read openid profile') => {
      const at = `at-${++MS.n}`;
      MS.validAccess.add(at);
      return json(200, { token_type: 'Bearer', access_token: at, refresh_token: rt, expires_in: 3600, scope });
    };
    if (p.get('grant_type') === 'authorization_code') {
      if (p.get('code') === 'eksik-izin') return issue('rt-1', 'https://graph.microsoft.com/User.Read');
      if (p.get('code') !== 'iyi-kod' || !p.get('code_verifier')) return json(400, { error: 'invalid_grant' });
      return issue('rt-1');
    }
    const rt = p.get('refresh_token');
    if (MS.revoked.has(rt)) return json(400, { error: 'invalid_grant', error_description: 'AADSTS70000: token revoked' });
    return issue(MS.rotate ? `${rt}-r` : rt);
  }
  assert.equal(u.host, 'graph.microsoft.com');
  const token = String(init.headers?.Authorization || '').replace('Bearer ', '');
  if (MS.expireNext) {
    MS.expireNext = false;
    MS.validAccess.delete(token);
  }
  if (!MS.validAccess.has(token)) return json(401, { error: { code: 'InvalidAuthenticationToken' } });
  const path = decodeURIComponent(u.pathname.replace('/v1.0', ''));
  if (path === '/me') return json(200, { id: 'ms-user-1', mail: 'Ayse@Firma.onmicrosoft.com', displayName: 'Ayşe' });
  if (path.startsWith("/me/drive/root/search(q='")) return json(200, { value: [...MS.files.keys()].map(item) });
  let m = path.match(/^\/drives\/drv1\/items\/([^/]+)(\/content)?$/);
  if (m) {
    if (!MS.files.has(m[1])) return json(404, { error: { message: 'itemNotFound' } });
    if (!m[2]) return json(200, item(m[1]));
    if (method === 'GET') return new Response(MS.files.get(m[1]).buf, { status: 200 });
    if (method === 'PUT') {
      await MS.beforePut?.(m[1]);
      if (MS.slowPut) await new Promise((r) => setTimeout(r, MS.slowPut));
      if (init.headers['If-Match'] !== item(m[1]).eTag) return json(412, { error: { code: 'resourceModified' } });
      MS.puts++;
      editFile(m[1], Buffer.from(init.body), 'EasyHustle');
      return json(200, item(m[1]));
    }
  }
  m = path.match(/^\/me\/drive\/root:\/EasyHustle\/(.+):\/content$/);
  if (m && method === 'PUT') {
    if ([...MS.files.values()].some((f) => f.folder === 'EasyHustle' && f.name === m[1])) return json(409, { error: { code: 'nameAlreadyExists' } });
    MS.puts++;
    const id = putFile(m[1], Buffer.from(init.body), { by: 'EasyHustle', folder: 'EasyHustle' });
    return json(201, item(id));
  }
  return json(400, { error: { message: `beklenmeyen istek ${method} ${path}` } });
}

let testDb;
let db;
const servers = [];
async function start(ms) {
  const config = loadConfig({ NODE_ENV: 'test', APP_URL: 'http://app.test', DATA_ENCRYPTION_KEY: KEY }, process.cwd());
  const email = createEmailService({ provider: createMemoryProvider(), from: 'T <t@example.test>', appUrl: 'http://app.test', appName: 'EasyHustle' });
  const app = createApp({ db, email, config, limits: { auth: 1000, imports: 1000 }, mailDeps: { agent: null, sync: async () => ({}), now: () => NOW }, spreadsheetDeps: { ai: null, ms } });
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
let base;
let baseOff;
before(async () => {
  testDb = await createTestDb();
  db = testDb.db;
  base = await start(createMicrosoftClient({ clientId: 'cid', clientSecret: 'secret', redirectUri: 'http://app.test/api/oauth/microsoft/callback', fetchImpl: fakeFetch }));
  baseOff = await start(createMicrosoftClient({ clientId: null, clientSecret: null, redirectUri: 'x' }));
});
after(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  await testDb?.cleanup();
});

let seq = 0;
async function company(name = 'Anadolu Havlu', url = base) {
  let cookie = '';
  const c = async (p, { method = 'GET', body, raw, fileName } = {}) => {
    const headers = { ...(cookie ? { Cookie: cookie } : {}) };
    let payload;
    if (raw) {
      headers['Content-Type'] = 'application/octet-stream';
      headers['X-File-Name'] = encodeURIComponent(fileName);
      payload = raw;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(url + p, { method, headers, body: payload, redirect: 'manual' });
    const set = res.headers.getSetCookie().find((x) => x.startsWith('ita_session='));
    if (set) cookie = set.split(';')[0];
    const t = await res.text();
    let data = null;
    try {
      data = t ? JSON.parse(t) : null;
    } catch {
      data = t;
    }
    return { status: res.status, data, location: res.headers.get('location') };
  };
  const reg = await c('/api/auth/register', { method: 'POST', body: { name: 'Ayşe', email: `ms${++seq}@ornek.com`, password: 'guclu-sifre-2026' } });
  assert.equal(reg.status, 201);
  const { company: co } = (await c('/api/companies/current')).data;
  const path = `/api/companies/${co.id}`;
  await c(`${path}/profile`, { method: 'PUT', body: { name } });
  return { c, id: co.id, path, ms: `${path}/microsoft`, userId: reg.data.user.id };
}
/** OAuth akışı: bağlan → (Microsoft) → dönüş */
async function connect(co, code = 'iyi-kod') {
  const r = await co.c(`${co.ms}/connect`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const state = new URL(r.data.url).searchParams.get('state');
  return co.c(`/api/oauth/microsoft/callback?code=${code}&state=${encodeURIComponent(state)}`);
}
async function xlsx(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Ürünler');
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const tokenOf = async (companyId) => cipher.decrypt((await db.microsoftConnection.findUnique({ where: { companyId } })).encryptedToken, `microsoft:${companyId}`).rt;

describe('Microsoft OAuth bağlantısı', () => {
  test('yetkilendirme adresi: en dar izinler, PKCE S256, state; dönüşte hesap bağlanır, belirteç şifreli', async () => {
    const A = await company();
    const r = await A.c(`${A.ms}/connect`, { method: 'POST', body: {} });
    const u = new URL(r.data.url);
    assert.equal(u.host, 'login.microsoftonline.com');
    assert.equal(u.pathname, '/common/oauth2/v2.0/authorize');
    assert.deepEqual(u.searchParams.get('scope').split(' ').sort(), [...MS_SCOPES].sort());
    assert.ok(!/\.All|Sites\./.test(u.searchParams.get('scope')), 'geniş izin istenmez');
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(u.searchParams.get('state').length >= 40);
    const cb = await A.c(`/api/oauth/microsoft/callback?code=iyi-kod&state=${encodeURIComponent(u.searchParams.get('state'))}`);
    assert.equal(cb.status, 303);
    assert.equal(cb.location, '/#ms-oauth=connected');
    const row = await db.microsoftConnection.findUnique({ where: { companyId: A.id } });
    assert.equal(row.accountEmail, 'ayse@firma.onmicrosoft.com');
    assert.ok(!row.encryptedToken.includes('rt-1'), 'belirteç düz metin değil');
    assert.equal(await tokenOf(A.id), 'rt-1');
    assert.ok(MS.tokenCalls.findLast((t) => t.grant_type === 'authorization_code').code_verifier, 'PKCE doğrulayıcı gönderildi');
    const st = await A.c(A.ms);
    assert.equal(st.data.connection.accountEmail, 'ayse@firma.onmicrosoft.com');
    assert.ok(!JSON.stringify(st.data).includes('rt-1'));
    // Aynı state ikinci kez kullanılamaz
    const again = await A.c(`/api/oauth/microsoft/callback?code=iyi-kod&state=${encodeURIComponent(u.searchParams.get('state'))}`);
    assert.match(again.location, /reason=state/);
  });

  test('reddetme, eksik izin, başka kullanıcının state\'i, Gmail dönüşünde Microsoft state\'i, oturum yok', async () => {
    const A = await company();
    const B = await company('Başka');
    const r = await A.c(`${A.ms}/connect`, { method: 'POST', body: {} });
    const state = new URL(r.data.url).searchParams.get('state');
    assert.match((await B.c(`/api/oauth/microsoft/callback?code=iyi-kod&state=${encodeURIComponent(state)}`)).location, /reason=state/);
    const r2 = await A.c(`${A.ms}/connect`, { method: 'POST', body: {} });
    const s2 = new URL(r2.data.url).searchParams.get('state');
    assert.match((await A.c(`/api/oauth/google/callback?code=x&state=${encodeURIComponent(s2)}`)).location, /reason=state/, 'sağlayıcılar ayrı');
    const r3 = await A.c(`${A.ms}/connect`, { method: 'POST', body: {} });
    assert.match((await A.c(`/api/oauth/microsoft/callback?error=access_denied&state=${encodeURIComponent(new URL(r3.data.url).searchParams.get('state'))}`)).location, /reason=denied/);
    assert.match((await connect(A, 'eksik-izin')).location, /reason=scopes/);
    assert.equal(await db.microsoftConnection.count({ where: { companyId: A.id } }), 0);
    const anon = await fetch(`${base}/api/oauth/microsoft/callback?code=iyi-kod&state=x`, { redirect: 'manual' });
    assert.match(anon.headers.get('location'), /reason=session/);
  });

  test('yapılandırılmamışsa 503; durum ucu "kullanılamaz" der; yönetici olmayan bağlayamaz', async () => {
    const O = await company('Kapalı', baseOff);
    assert.equal((await O.c(`${O.ms}/connect`, { method: 'POST', body: {} })).status, 503);
    assert.equal((await O.c(O.ms)).data.available, false);
    const A = await company();
    const B = await company('Üye');
    await db.companyMember.create({ data: { companyId: A.id, userId: B.userId, role: 'member' } });
    assert.equal((await B.c(`${A.ms}/connect`, { method: 'POST', body: {} })).status, 403);
    assert.equal((await B.c(A.ms)).status, 200, 'üye durumu görebilir');
  });
});

describe('belirteç yaşam döngüsü', () => {
  test('Microsoft yeni yenileme belirteci verirse şifreli kayıt güncellenir; erişim belirteci süresi dolarsa sessizce yenilenir', async () => {
    const A = await company();
    MS.rotate = true;
    await connect(A);
    const id = putFile('rotasyon.xlsx', await xlsx([['Ürün adı'], ['Havlu']]));
    MS.validAccess.clear(); // erişim belirteci süresi doldu → yenileme → Microsoft yeni yenileme belirteci verir
    const link = await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: id } });
    assert.equal(link.status, 201, JSON.stringify(link.data));
    MS.rotate = false;
    assert.equal(await tokenOf(A.id), 'rt-1-r', 'dönüşen belirteç kaydedildi');
    MS.expireNext = true;
    const s = await A.c(`${A.ms}/workbooks/${link.data.workbook.id}/sync`, { method: 'POST' });
    assert.equal(s.status, 200, JSON.stringify(s.data));
  });

  test('erişim iptal edildiyse (invalid_grant): durum "yeniden bağlan", dosyalar beklemeye alınır; yeniden bağlanınca düzelir', async () => {
    const A = await company();
    await connect(A);
    const id = putFile('iptal.xlsx', await xlsx([['Ürün adı'], ['Havlu']]));
    const w = (await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: id } })).data.workbook;
    MS.revoked.add(await tokenOf(A.id));
    MS.validAccess.clear(); // önbellekteki erişim belirteci de geçersiz
    const s = await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    assert.equal(s.status, 409);
    assert.equal(s.data.code, 'MICROSOFT_RECONNECT');
    const st = (await A.c(A.ms)).data;
    assert.equal(st.connection.status, 'reconnect');
    assert.equal(st.workbooks[0].status, 'reconnect');
    assert.equal((await A.c(`${A.ms}/files`)).data.code, 'MICROSOFT_RECONNECT');
    MS.revoked.clear();
    await connect(A);
    const after = (await A.c(A.ms)).data;
    assert.equal(after.connection.status, 'active');
    assert.equal(after.workbooks[0].status, 'ok', 'aynı hesap: bağlı dosyalar korunur');
    assert.equal((await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' })).status, 200);
  });

  test('bağlantıyı kaldırma: belirteç ve bağlı dosyalar silinir, denetim kaydı', async () => {
    const A = await company();
    await connect(A);
    const id = putFile('sil.xlsx', await xlsx([['Ürün adı'], ['X']]));
    await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: id } });
    const d = await A.c(`${A.ms}/connection`, { method: 'DELETE' });
    assert.equal(d.status, 200);
    assert.match(d.data.note, /Microsoft hesabınızın/);
    assert.equal(await db.microsoftConnection.count({ where: { companyId: A.id } }), 0);
    assert.equal(await db.syncedWorkbook.count({ where: { companyId: A.id } }), 0);
    assert.equal((await A.c(`${A.ms}/files`)).data.code, 'MICROSOFT_NOT_CONNECTED');
    assert.deepEqual((await db.auditLog.findMany({ where: { companyId: A.id, action: { startsWith: 'microsoft.' } }, orderBy: { createdAt: 'asc' } })).map((x) => x.action), ['microsoft.connect', 'microsoft.link', 'microsoft.disconnect']);
  });
});

describe('içe aktarma eşitlemesi', () => {
  test('bağla → eşitle: önizleme oluşur (uygulanmaz); değişiklik yoksa yeni iş yok; dosya değişince yeni önizleme', async () => {
    const A = await company();
    await connect(A);
    const id = putFile('Stok.xlsx', await xlsx([['Ürün adı', 'SKU', 'Stok'], ['Havlu', 'H-1', 10]]));
    const files = (await A.c(`${A.ms}/files?q=Stok`)).data.files;
    assert.ok(files.some((f) => f.itemId === id && f.name === 'Stok.xlsx'));
    const w = (await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: id } })).data.workbook;
    const s1 = await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    assert.equal(s1.status, 200, JSON.stringify(s1.data));
    assert.equal(s1.data.changed, true);
    assert.equal(s1.data.import.source, 'onedrive');
    assert.deepEqual(s1.data.import.totals, { rows: 1, valid: 1, invalid: 0, create: 1, update: 0, unchanged: 0 });
    assert.equal((await A.c(`${A.path}/products`)).data.products.length, 0, 'eşitleme veritabanına yazmaz');
    const s2 = await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    assert.equal(s2.data.changed, false);
    assert.equal(await db.importJob.count({ where: { companyId: A.id } }), 1);
    assert.equal((await A.c(`${A.path}/imports/${s1.data.import.id}/apply`, { method: 'POST' })).status, 200);
    editFile(id, await xlsx([['Ürün adı', 'SKU', 'Stok'], ['Havlu', 'H-1', 7]]));
    const s3 = await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    assert.equal(s3.data.changed, true);
    assert.deepEqual(s3.data.import.totals, { rows: 1, valid: 1, invalid: 0, create: 0, update: 1, unchanged: 0 });
    assert.equal(s3.data.import.preview[0].changed[0].after, 7);
  });

  test('dosya doğrulaması OneDrive için de geçerli: xlsx olmayan, çok büyük, bozuk dosya; geçersiz kimlik', async () => {
    const A = await company();
    await connect(A);
    const txt = putFile('notlar.docx', Buffer.from('x'));
    assert.equal((await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: txt } })).status, 400);
    assert.equal((await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: '../../me' } })).status, 400);
    assert.equal((await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: 'yok' } })).status, 404);
    const big = putFile('Büyük.xlsx', Buffer.alloc(11 * 1024 * 1024, 1));
    const wb = (await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: big } })).data.workbook;
    assert.equal((await A.c(`${A.ms}/workbooks/${wb.id}/sync`, { method: 'POST' })).status, 413);
    const bad = putFile('Bozuk.xlsx', Buffer.from('PK\u0003\u0004bozuk'));
    const wb2 = (await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: bad } })).data.workbook;
    const s = await A.c(`${A.ms}/workbooks/${wb2.id}/sync`, { method: 'POST' });
    assert.equal(s.status, 400);
    assert.equal((await A.c(A.ms)).data.workbooks.find((x) => x.id === wb2.id).status, 'error');
  });
});

describe('dışa aktarma ve çakışmalar', () => {
  async function setup() {
    const A = await company();
    await connect(A);
    await A.c(`${A.path}/products`, { method: 'POST', body: { name: 'Havlu', sku: 'H-1', unitPrice: 3.85, currency: 'USD', stockQuantity: 3000 } });
    const r = await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'export', reportType: 'inventory', fileName: `Envanter ${seq}` } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const w = r.data.workbook;
    const row = await db.syncedWorkbook.findUnique({ where: { id: w.id } });
    return { A, w, itemId: row.itemId };
  }
  const remoteValue = async (itemId) => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(MS.files.get(itemId).buf);
    const c = wb.getWorksheet('Envanter').getCell(HEADER_ROW + 1, 7).value;
    return c && typeof c === 'object' ? c.result : c;
  };

  test('rapor OneDrive\'da yeni dosya olarak oluşur; veri değişince eşitleme yalnızca bilinen sürüme (If-Match) yazar', async () => {
    const { A, w, itemId } = await setup();
    assert.equal(MS.files.get(itemId).folder, 'EasyHustle');
    assert.equal(await remoteValue(itemId), 11550);
    const p = (await A.c(`${A.path}/products`)).data.products[0];
    await A.c(`${A.path}/products/${p.id}`, { method: 'PUT', body: { name: 'Havlu', sku: 'H-1', unitPrice: 4, currency: 'USD', stockQuantity: 3000 } });
    const s = await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    assert.equal(s.status, 200, JSON.stringify(s.data));
    assert.equal(await remoteValue(itemId), 12000);
    assert.equal((await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'export', reportType: 'inventory', fileName: `Envanter ${seq}` } })).status, 409, 'aynı adda dosya varsa üzerine yazılmaz');
  });

  test('kullanıcı dosyayı değiştirdiyse üzerine yazılmaz: çakışma bildirilir; çözülene kadar eşitleme durur', async () => {
    const { A, w, itemId } = await setup();
    const userEdit = await xlsx([['Kullanıcının notu'], ['önemli']]);
    editFile(itemId, userEdit, 'Mehmet');
    const puts = MS.puts;
    const s = await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    assert.equal(s.status, 409);
    assert.equal(s.data.code, 'SYNC_CONFLICT');
    assert.equal(s.data.conflict.remoteModifiedBy, 'Mehmet');
    assert.equal(MS.puts, puts, 'hiçbir şey yazılmadı');
    assert.ok(MS.files.get(itemId).buf.equals(userEdit), 'kullanıcının verisi duruyor');
    const again = await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    assert.equal(again.status, 409);
    assert.match(again.data.error, /çözülmemiş bir çakışma/);
    assert.equal((await A.c(A.ms)).data.workbooks.find((x) => x.id === w.id).status, 'conflict');
  });

  test('yazma anındaki yarış (If-Match 412) da çakışma olarak yakalanır', async () => {
    const { A, w, itemId } = await setup();
    MS.beforePut = async (id) => {
      if (id === itemId) editFile(itemId, await xlsx([['Aynı anda düzenlendi']]), 'Zeynep');
    };
    const s = await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    MS.beforePut = null;
    assert.equal(s.status, 409);
    assert.equal(s.data.conflict.remoteModifiedBy, 'Zeynep');
    assert.equal(MS.files.get(itemId).by, 'Zeynep', 'Zeynep\'in değişikliği korunur');
  });

  test('çakışma çözümü: kopya (orijinale dokunulmaz) / açık onayla üzerine yaz (sürüm yeniden kontrol edilir) / bırak', async () => {
    // Kopya
    let { A, w, itemId } = await setup();
    editFile(itemId, await xlsx([['kullanıcı']]), 'Mehmet');
    await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    const before = MS.files.get(itemId).buf;
    const copy = await A.c(`${A.ms}/workbooks/${w.id}/resolve`, { method: 'POST', body: { action: 'copy' } });
    assert.equal(copy.status, 200, JSON.stringify(copy.data));
    assert.match(copy.data.workbook.name, /\(EasyHustle 2026-11-25 10\.00 UTC\)\.xlsx$/);
    assert.ok(MS.files.get(itemId).buf.equals(before), 'orijinal dosya değişmedi');
    assert.equal(copy.data.workbook.status, 'ok');

    // Üzerine yaz — ama çakışmadan sonra dosya yeniden değiştiyse yine durur
    ({ A, w, itemId } = await setup());
    editFile(itemId, await xlsx([['v1']]), 'Mehmet');
    await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    editFile(itemId, await xlsx([['v2']]), 'Mehmet');
    const stale = await A.c(`${A.ms}/workbooks/${w.id}/resolve`, { method: 'POST', body: { action: 'overwrite' } });
    assert.equal(stale.status, 409);
    assert.match(stale.data.error, /yeniden değiştirildi/);
    const ow = await A.c(`${A.ms}/workbooks/${w.id}/resolve`, { method: 'POST', body: { action: 'overwrite' } });
    assert.equal(ow.status, 200, JSON.stringify(ow.data));
    assert.equal(await remoteValue(itemId), 11550);
    assert.ok(await db.auditLog.findFirst({ where: { companyId: A.id, action: 'microsoft.conflict_overwrite' } }));

    // Bırak
    ({ A, w, itemId } = await setup());
    editFile(itemId, await xlsx([['kendi dosyam']]), 'Mehmet');
    await A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' });
    const keep = await A.c(`${A.ms}/workbooks/${w.id}/resolve`, { method: 'POST', body: { action: 'keep' } });
    assert.equal(keep.status, 200);
    assert.equal((await A.c(A.ms)).data.workbooks.length, 0);
    assert.equal(MS.files.get(itemId).by, 'Mehmet');
    assert.equal((await A.c(`${A.ms}/workbooks/${w.id}/resolve`, { method: 'POST', body: { action: 'copy' } })).status, 404);
  });

  test('eşzamanlı eşitleme: aynı dosya için paralel istekler tek yazma yapar', async () => {
    const { A, w } = await setup();
    MS.slowPut = 150;
    const puts = MS.puts;
    const rs = await Promise.all([A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' }), A.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' })]);
    MS.slowPut = 0;
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
    assert.equal(rs.find((r) => r.status === 409).data.code, 'SYNC_IN_PROGRESS');
    assert.equal(MS.puts, puts + 1);
  });
});

describe('firma izolasyonu', () => {
  test('başka firma durumu, dosyaları, eşitlemeyi ve çözümü göremez / yapamaz', async () => {
    const A = await company('Firma A');
    const B = await company('Firma B');
    await connect(A);
    const id = putFile('A-gizli.xlsx', await xlsx([['Ürün adı'], ['A']]));
    const w = (await A.c(`${A.ms}/workbooks`, { method: 'POST', body: { direction: 'import', driveId: 'drv1', itemId: id } })).data.workbook;
    assert.equal((await B.c(A.ms)).status, 404);
    assert.equal((await B.c(`${A.ms}/files`)).status, 404);
    assert.equal((await B.c(`${A.ms}/workbooks/${w.id}/sync`, { method: 'POST' })).status, 404);
    await connect(B);
    assert.equal((await B.c(`${B.ms}/workbooks/${w.id}/sync`, { method: 'POST' })).status, 404, 'kendi yolundan başka firmanın kaydı');
    assert.equal((await B.c(`${B.ms}/workbooks/${w.id}`, { method: 'DELETE' })).status, 404);
    assert.equal((await B.c(B.ms)).data.workbooks.length, 0);
    // B'nin belirteci A'nınkinden ayrı şifrelenir (firma kimliği ek doğrulama verisi)
    const a = await db.microsoftConnection.findUnique({ where: { companyId: A.id } });
    assert.throws(() => cipher.decrypt(a.encryptedToken, `microsoft:${B.id}`));
  });
});

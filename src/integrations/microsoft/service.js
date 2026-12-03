// Firmanın Microsoft bağlantısı ve OneDrive çalışma kitaplarıyla eşitleme.
//
// Kurallar:
//   - EasyHustle veritabanı tek doğru kaynaktır. OneDrive'dan gelen veri normal içe aktarma akışından geçer
//     (önizleme → kullanıcı onayı → transaction). Eşitleme hiçbir zaman doğrudan veritabanına yazmaz.
//   - Dışa aktarma yalnızca EasyHustle'ın oluşturduğu rapor dosyalarına yazar (kullanıcının kendi çalışma kitaplarına değil).
//   - Dosya, EasyHustle'ın son yazdığı sürümden sonra değiştirildiyse (eTag farklı / If-Match 412) üzerine YAZILMAZ;
//     çakışma kaydedilir, kullanıcı "kopya olarak kaydet" veya açıkça "üzerine yaz" seçer.
//   - Aynı çalışma kitabı için eşzamanlı eşitleme tek işlem (koşullu durum geçişi).
//   - Belirteç şifreli; Microsoft yeni yenileme belirteci verirse kayıt güncellenir. Erişim kalkarsa durum "reconnect".
import { audit } from '../../audit.js';
import { GraphError } from './graph.js';
import { computeReport, REPORTS } from '../../spreadsheet/reports.js';
import { renderWorkbook, verifyWorkbook } from '../../spreadsheet/workbook.js';
import { readSpreadsheet, SpreadsheetError } from '../../spreadsheet/files.js';

const aad = (companyId) => `microsoft:${companyId}`;

export function connectionOut(c) {
  if (!c) return null;
  return { accountEmail: c.accountEmail, status: c.status, lastError: c.lastError, scopes: c.scopes, connectedAt: c.createdAt.toISOString() };
}
export function workbookOut(w) {
  return {
    id: w.id,
    name: w.name,
    webUrl: w.webUrl,
    direction: w.direction,
    sheetName: w.sheetName,
    reportType: w.reportType,
    status: w.status,
    lastError: w.lastError,
    conflict: w.conflict,
    lastSyncedAt: w.lastSyncedAt?.toISOString() ?? null,
  };
}

/**
 * @param {{ db: any, cipher: any, ms: ReturnType<typeof import('./graph.js').createMicrosoftClient>, importer: any, now?: () => Date }} deps
 */
export function createMicrosoftService({ db, cipher, ms, importer, now = () => new Date() }) {
  /** Firmanın bağlantısıyla Graph oturumu (yenileme belirteci dönüşümü kayda yazılır). */
  async function session(companyId) {
    const conn = await db.microsoftConnection.findUnique({ where: { companyId } });
    if (!conn) throw new GraphError('Microsoft hesabı bağlı değil.', { code: 'NOT_CONNECTED' });
    if (conn.status === 'reconnect') throw new GraphError('Microsoft erişimi sona ermiş. Hesabı yeniden bağlayın.', { reconnect: true, code: 'RECONNECT' });
    return {
      conn,
      refreshToken: cipher.decrypt(conn.encryptedToken, aad(companyId)).rt,
      onRotate: async (rt) => {
        await db.microsoftConnection.update({ where: { companyId }, data: { encryptedToken: cipher.encrypt({ rt }, aad(companyId)) } });
      },
    };
  }

  /** Graph hatası bağlantının koptuğunu gösteriyorsa kaydı "reconnect" yapar. */
  async function noteError(companyId, err) {
    if (err instanceof GraphError && err.reconnect) {
      await db.microsoftConnection.updateMany({ where: { companyId }, data: { status: 'reconnect', lastError: err.message } });
      await db.syncedWorkbook.updateMany({ where: { companyId }, data: { status: 'reconnect' } });
    }
  }
  async function guarded(companyId, fn) {
    try {
      return await fn();
    } catch (err) {
      await noteError(companyId, err);
      throw err;
    }
  }

  async function saveConnection(companyId, userId, { refreshToken, scopes, account }) {
    const data = {
      accountEmail: account.email,
      accountId: account.id,
      encryptedToken: cipher.encrypt({ rt: refreshToken }, aad(companyId)),
      scopes,
      status: 'active',
      lastError: null,
      connectedByUserId: userId,
    };
    const existing = await db.microsoftConnection.findUnique({ where: { companyId } });
    // Farklı hesaba geçilirse eski hesabın dosya bağlantıları geçersizdir
    if (existing && existing.accountId !== account.id) await db.syncedWorkbook.deleteMany({ where: { companyId } });
    else await db.syncedWorkbook.updateMany({ where: { companyId, status: 'reconnect' }, data: { status: 'ok', lastError: null } });
    await db.microsoftConnection.upsert({ where: { companyId }, create: { companyId, ...data }, update: data });
    await audit(db, { companyId, userId, action: 'microsoft.connect', detail: { account: account.email, scopes } });
  }

  async function disconnect(companyId, userId) {
    const conn = await db.microsoftConnection.findUnique({ where: { companyId } });
    if (conn) {
      try {
        ms.forget(cipher.decrypt(conn.encryptedToken, aad(companyId)).rt);
      } catch {
        /* çözülemese de kayıt silinir */
      }
    }
    await db.syncedWorkbook.deleteMany({ where: { companyId } });
    await db.microsoftConnection.deleteMany({ where: { companyId } });
    await audit(db, { companyId, userId, action: 'microsoft.disconnect' });
  }

  async function status(companyId) {
    const [conn, books] = await Promise.all([
      db.microsoftConnection.findUnique({ where: { companyId } }),
      db.syncedWorkbook.findMany({ where: { companyId }, orderBy: { createdAt: 'asc' } }),
    ]);
    return { connection: connectionOut(conn), workbooks: books.map(workbookOut) };
  }

  async function search(companyId, q) {
    return guarded(companyId, async () => ms.searchWorkbooks(await session(companyId), q));
  }

  /** İçe aktarma kaynağı olarak OneDrive çalışma kitabı bağlar (salt okunur). */
  async function linkImport(companyId, userId, { driveId, itemId, sheetName = null }) {
    return guarded(companyId, async () => {
      const s = await session(companyId);
      const item = await ms.getItem(s, driveId, itemId);
      if (!item.isFile || !/\.xlsx$/i.test(item.name)) throw new GraphError('Yalnızca .xlsx çalışma kitapları bağlanabilir.', { code: 'NOT_XLSX' });
      const data = { name: item.name, webUrl: item.webUrl, direction: 'import', sheetName, reportType: null, status: 'ok', lastError: null, conflict: undefined };
      const w = await db.syncedWorkbook.upsert({
        where: { companyId_driveId_itemId: { companyId, driveId, itemId } },
        create: { companyId, driveId, itemId, ...data },
        update: data,
      });
      await audit(db, { companyId, userId, action: 'microsoft.link', targetType: 'workbook', targetId: w.id, detail: { name: item.name, direction: 'import' } });
      return workbookOut(w);
    });
  }

  /** Raporu OneDrive'da YENİ dosya olarak oluşturur ve dışa aktarma hedefi olarak bağlar. */
  async function createExport(companyId, userId, { reportType, params = {}, fileName }) {
    if (!REPORTS[reportType]) throw new GraphError('Bilinmeyen rapor türü.', { code: 'UNKNOWN_REPORT' });
    return guarded(companyId, async () => {
      const s = await session(companyId);
      const { buf } = await buildReport(companyId, reportType, params);
      const item = await ms.createFile(s, fileName || `EasyHustle ${REPORTS[reportType].title}`, buf);
      const w = await db.syncedWorkbook.create({
        data: { companyId, driveId: item.driveId, itemId: item.itemId, name: item.name, webUrl: item.webUrl, direction: 'export', reportType, reportParams: params || {}, lastETag: item.eTag, lastSyncedAt: now(), status: 'ok' },
      });
      await audit(db, { companyId, userId, action: 'microsoft.export_create', targetType: 'workbook', targetId: w.id, detail: { name: item.name, reportType } });
      return workbookOut(w);
    });
  }

  async function buildReport(companyId, reportType, params) {
    const report = await computeReport(db, companyId, reportType, params, { now: now() });
    const company = await db.company.findUnique({ where: { id: companyId }, select: { name: true } });
    const buf = await renderWorkbook(report, { companyName: company?.name || '' });
    await verifyWorkbook(buf, report);
    return { report, buf };
  }

  /** Eşzamanlı eşitlemeye karşı sahiplenme: yalnızca bir istek "syncing" durumuna geçirebilir. */
  async function claim(companyId, id, allowed) {
    const w = await db.syncedWorkbook.findFirst({ where: { id, companyId } });
    if (!w) return { missing: true };
    const { count } = await db.syncedWorkbook.updateMany({ where: { id, companyId, status: { in: allowed } }, data: { status: 'syncing' } });
    if (!count) return { busy: true, status: w.status };
    return { w };
  }
  const release = (id, data) => db.syncedWorkbook.update({ where: { id }, data });

  /**
   * Eşitle. İçe aktarma: dosya değiştiyse indirip ÖNİZLEME oluşturur (uygulamaz). Dışa aktarma: raporu yeniden
   * üretip yalnızca dosya EasyHustle'ın son yazdığı sürümdeyse yazar; değilse çakışma.
   */
  async function sync(companyId, userId, id) {
    const c = await claim(companyId, id, ['ok', 'error']);
    if (c.missing) return null;
    if (c.busy) return { busy: true, status: c.status };
    const w = c.w;
    try {
      const s = await session(companyId);
      if (w.direction === 'import') {
        const item = await ms.getItem(s, w.driveId, w.itemId);
        if (w.lastETag && item.eTag === w.lastETag) {
          await release(w.id, { status: 'ok', lastError: null, lastSyncedAt: now() });
          return { changed: false, workbook: workbookOut({ ...w, status: 'ok', lastSyncedAt: now() }) };
        }
        const { buffer, item: fresh } = await ms.download(s, w.driveId, w.itemId);
        let table;
        try {
          table = await readSpreadsheet(buffer, fresh.name, { sheetName: w.sheetName || null });
        } catch (err) {
          if (err instanceof SpreadsheetError) throw new GraphError(err.message, { code: err.code });
          throw err;
        }
        const preview = await importer.createPreview({ companyId, userId, fileName: fresh.name, table, source: 'onedrive' });
        await release(w.id, { status: 'ok', lastError: null, lastETag: fresh.eTag, lastSyncedAt: now(), name: fresh.name });
        await audit(db, { companyId, userId, action: 'microsoft.sync_import', targetType: 'workbook', targetId: w.id, detail: { importId: preview.id, eTag: fresh.eTag } });
        return { changed: true, import: preview };
      }
      // Dışa aktarma
      const current = await ms.getItem(s, w.driveId, w.itemId);
      if (current.eTag !== w.lastETag) return await conflict(w, current, userId, 'Dosya EasyHustle\'ın son yazdığı sürümden sonra değiştirilmiş.');
      const { buf } = await buildReport(companyId, w.reportType, w.reportParams || {});
      let written;
      try {
        written = await ms.replaceContent(s, w.driveId, w.itemId, buf, { ifMatch: w.lastETag });
      } catch (err) {
        if (err instanceof GraphError && err.conflict) {
          const latest = await ms.getItem(s, w.driveId, w.itemId).catch(() => null);
          return await conflict(w, latest, userId, 'Dosya yazma sırasında başka biri tarafından değiştirildi.');
        }
        throw err;
      }
      await release(w.id, { status: 'ok', lastError: null, conflict: null, lastETag: written.eTag, lastSyncedAt: now() });
      await audit(db, { companyId, userId, action: 'microsoft.sync_export', targetType: 'workbook', targetId: w.id, detail: { eTag: written.eTag } });
      return { changed: true, workbook: workbookOut({ ...w, status: 'ok', conflict: null, lastSyncedAt: now() }) };
    } catch (err) {
      await noteError(companyId, err);
      const reconnect = err instanceof GraphError && err.reconnect;
      await release(w.id, { status: reconnect ? 'reconnect' : 'error', lastError: String(err.message || 'Eşitleme başarısız').slice(0, 300) });
      await audit(db, { companyId, userId, action: 'microsoft.sync_failed', targetType: 'workbook', targetId: w.id, detail: { error: String(err.message).slice(0, 300) } });
      throw err;
    }
  }

  async function conflict(w, remote, userId, message) {
    const info = { message, detectedAt: now().toISOString(), remoteETag: remote?.eTag ?? null, remoteModifiedAt: remote?.lastModifiedAt ?? null, remoteModifiedBy: remote?.lastModifiedBy ?? null };
    await release(w.id, { status: 'conflict', conflict: info, lastError: message });
    await audit(db, { companyId: w.companyId, userId, action: 'microsoft.conflict', targetType: 'workbook', targetId: w.id, detail: info });
    return { conflict: info, workbook: workbookOut({ ...w, status: 'conflict', conflict: info, lastError: message }) };
  }

  /**
   * Çakışmayı kullanıcının seçimiyle çözer:
   *   copy      → rapor yeni bir dosyaya yazılır, kullanıcının değiştirdiği dosyaya dokunulmaz (bağlantı yeni dosyaya geçer)
   *   overwrite → kullanıcı AÇIKÇA istedi: dosyanın ŞU ANKİ sürümü (eTag) kontrol edilerek üzerine yazılır
   *   keep      → hiçbir şey yazılmaz, bağlantı durdurulur (dosya kullanıcıda kalır)
   */
  async function resolve(companyId, userId, id, action) {
    const c = await claim(companyId, id, ['conflict']);
    if (c.missing) return null;
    if (c.busy) return { busy: true, status: c.status };
    const w = c.w;
    try {
      const s = await session(companyId);
      if (action === 'keep') {
        await db.syncedWorkbook.delete({ where: { id: w.id } });
        await audit(db, { companyId, userId, action: 'microsoft.conflict_keep', targetType: 'workbook', targetId: w.id });
        return { removed: true };
      }
      const { buf } = await buildReport(companyId, w.reportType, w.reportParams || {});
      if (action === 'copy') {
        const stamp = now().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.');
        const item = await ms.createFile(s, `${w.name.replace(/\.xlsx$/i, '')} (EasyHustle ${stamp} UTC)`, buf);
        const nw = await db.syncedWorkbook.update({
          where: { id: w.id },
          data: { driveId: item.driveId, itemId: item.itemId, name: item.name, webUrl: item.webUrl, lastETag: item.eTag, status: 'ok', conflict: null, lastError: null, lastSyncedAt: now() },
        });
        await audit(db, { companyId, userId, action: 'microsoft.conflict_copy', targetType: 'workbook', targetId: w.id, detail: { previous: w.name, copy: item.name } });
        return { workbook: workbookOut(nw) };
      }
      // overwrite: yalnızca kullanıcının gördüğü uzak sürüm hâlâ aynıysa
      const expected = w.conflict?.remoteETag;
      const current = await ms.getItem(s, w.driveId, w.itemId);
      if (!expected || current.eTag !== expected) return await conflict(w, current, userId, 'Dosya çakışma bildiriminden sonra yeniden değiştirildi; lütfen tekrar kontrol edin.');
      const written = await ms.replaceContent(s, w.driveId, w.itemId, buf, { ifMatch: expected });
      const nw = await db.syncedWorkbook.update({ where: { id: w.id }, data: { lastETag: written.eTag, status: 'ok', conflict: null, lastError: null, lastSyncedAt: now() } });
      await audit(db, { companyId, userId, action: 'microsoft.conflict_overwrite', targetType: 'workbook', targetId: w.id, detail: { overwrittenETag: expected } });
      return { workbook: workbookOut(nw) };
    } catch (err) {
      await noteError(companyId, err);
      const st = await db.syncedWorkbook.findUnique({ where: { id: w.id }, select: { status: true } });
      if (st?.status === 'syncing') await release(w.id, { status: 'conflict' }); // çözülmeden kalır; kullanıcı tekrar seçebilir
      throw err;
    }
  }

  async function unlink(companyId, userId, id) {
    const { count } = await db.syncedWorkbook.deleteMany({ where: { id, companyId } });
    if (count) await audit(db, { companyId, userId, action: 'microsoft.unlink', targetType: 'workbook', targetId: id });
    return count > 0;
  }

  return { saveConnection, disconnect, status, search, linkImport, createExport, sync, resolve, unlink, session };
}

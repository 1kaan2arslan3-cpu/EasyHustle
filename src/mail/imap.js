// IMAP ile gelen kutusundan yeni e-postaları alır.
// Kaldığı yeri UID ile hatırlar (lastUid + uidValidity); her mesajdan sonra ilerlemeyi kaydeder,
// böylece hata olursa e-posta kaybolmaz ve tekrar başlarken yalnızca kalan mesajlar alınır.
// Mesajlar "okundu" olarak işaretlenmez (BODY.PEEK) ve sunucudan silinmez.
import { ImapFlow } from 'imapflow';
import { connectionOf, describeConnectionError } from './mailbox.js';
import { ingestInbound } from './ingest.js';
import { parseRawEmail } from './parse.js';

const FIRST_SYNC_DAYS = 3; // ilk bağlantıda geçmişin tamamı değil, son 3 gün alınır
const MAX_PER_SYNC = 50;

const defaultClientFactory = (imap) => new ImapFlow({ ...imap, logger: false, socketTimeout: 60_000, greetingTimeout: 15_000 });

/** Bağlantıyı dener (kaydetmeden önce). Hata durumunda kullanıcıya gösterilebilir mesajla fırlatır. */
export async function testImap(imap, { clientFactory = defaultClientFactory } = {}) {
  const client = clientFactory(imap);
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    lock.release();
    await client.logout();
  } catch (err) {
    try {
      client.close();
    } catch {
      /* zaten kapalı */
    }
    throw new Error(describeConnectionError(err));
  }
}

/**
 * @param {{ db: import('../db.js').Db, cipher: any, clientFactory?: Function }} deps
 * @param {any} mailbox CompanyMailbox kaydı
 * @returns {Promise<{ fetched: number, created: number, duplicates: number, ignored: number }>}
 */
export async function syncMailbox({ db, cipher, clientFactory = defaultClientFactory }, mailbox) {
  const stats = { fetched: 0, created: 0, duplicates: 0, ignored: 0 };
  const { imap } = connectionOf(cipher, mailbox);
  const client = clientFactory(imap);
  try {
    await client.connect();
  } catch (err) {
    const message = describeConnectionError(err);
    await db.companyMailbox.update({ where: { id: mailbox.id }, data: { status: 'error', lastError: message } });
    throw new Error(message);
  }

  const lock = await client.getMailboxLock('INBOX');
  try {
    const uidValidity = String(client.mailbox.uidValidity);
    let lastUid = mailbox.uidValidity === uidValidity ? mailbox.lastUid : 0;
    let uids;
    if (lastUid > 0) {
      uids = await client.search({ uid: `${lastUid + 1}:*` }, { uid: true });
    } else {
      uids = await client.search({ since: new Date(Date.now() - FIRST_SYNC_DAYS * 86_400_000) }, { uid: true });
    }
    uids = (uids || []).filter((u) => u > lastUid).sort((a, b) => a - b).slice(0, MAX_PER_SYNC);

    for (const uid of uids) {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (msg?.source) {
        stats.fetched++;
        const parsed = await parseRawEmail(msg.source);
        const r = await ingestInbound(db, { companyId: mailbox.companyId, mailboxAddress: mailbox.emailAddress, parsed, source: 'imap' });
        if (r.status === 'created') stats.created++;
        else if (r.status === 'duplicate') stats.duplicates++;
        else stats.ignored++;
      }
      lastUid = uid;
      await db.companyMailbox.update({ where: { id: mailbox.id }, data: { lastUid, uidValidity } });
    }
    await db.companyMailbox.update({
      where: { id: mailbox.id },
      data: { lastSyncAt: new Date(), uidValidity, lastUid, status: 'active', lastError: null },
    });
  } finally {
    lock.release();
    await client.logout().catch(() => client.close());
  }
  return stats;
}

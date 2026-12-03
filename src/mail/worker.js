// Arka plan döngüsü: bağlı posta kutularını kontrol eder (Gmail API veya IMAP), bekleyen e-postaları işler,
// onaylı/yeniden denenecek yanıtları gönderir. Tek süreçte çalışır; bir tur bitmeden yenisi başlamaz.
import { syncMailbox } from './imap.js';
import { syncGmailMailbox } from './gmail.js';

/**
 * @param {{ db: any, cipher: any, gmail?: any, mail: any, intervalMs?: number, log?: Function, sync?: Function }} deps
 *        sync: testler için tek eşitleme fonksiyonu (verilirse sağlayıcıdan bağımsız kullanılır)
 */
export function createMailWorker({ db, cipher, gmail = null, mail, intervalMs = 60_000, log = console.log, sync = null }) {
  let timer = null;
  let running = null;

  const syncOne = (mailbox) => {
    if (sync) return sync({ db, cipher, gmail }, mailbox);
    if (mailbox.provider === 'gmail') return syncGmailMailbox({ db, cipher, gmail }, mailbox);
    return syncMailbox({ db, cipher }, mailbox);
  };

  async function syncCompany(companyId) {
    const mailbox = await db.companyMailbox.findUnique({ where: { companyId } });
    if (!mailbox || !cipher || mailbox.status === 'unverified') return { skipped: true };
    return syncOne(mailbox);
  }

  async function tick() {
    if (running) return running;
    running = (async () => {
      const result = { mailboxes: 0, created: 0, errors: 0, processed: 0, sent: 0 };
      if (cipher) {
        const mailboxes = await db.companyMailbox.findMany({ where: { status: { in: ['active', 'error'] } } });
        for (const mb of mailboxes) {
          result.mailboxes++;
          try {
            const s = await syncOne(mb);
            result.created += s.created ?? 0;
          } catch (err) {
            result.errors++;
            log(`[e-posta] Posta kutusu kontrol edilemedi (firma ${mb.companyId}): ${err.message}`);
          }
        }
      }
      const due = await mail.runDue();
      result.processed = due.processed;
      result.sent = due.sent;
      return result;
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    tick,
    syncCompany,
    start() {
      if (timer) return;
      timer = setInterval(() => tick().catch((err) => log(`[e-posta] Döngü hatası: ${err.message}`)), intervalMs);
      timer.unref?.();
      setTimeout(() => tick().catch(() => {}), 5_000).unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}

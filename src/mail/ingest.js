// Gelen e-postayı firmaya kaydeder: tekrar kontrolü, döngü/otomatik yanıt filtresi ve konuşma (thread) eşleştirme.
//
// Firma, e-postanın içeriğinden DEĞİL, alındığı posta kutusunun kaydından belirlenir (mailbox.companyId).
// E-postadaki hiçbir başlık veya metin başka bir firmayı seçemez.

const MS_DAY = 24 * 60 * 60 * 1000;

export const normalizeSubject = (s) =>
  String(s || '')
    .replace(/^\s*((re|fw|fwd|aw|wg|sv|vs|ynt|ilt|yanıt|ilet)\s*(\[\d+\])?\s*:\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/** Otomatik yanıt, toplu posta veya teslim edilemedi bildirimi mi? (Yanıtlanırsa döngü oluşur.) */
export function ignoreReason(parsed, mailboxAddress) {
  const from = parsed.from?.address || '';
  if (!from) return 'Gönderen adresi yok';
  if (from === mailboxAddress) return 'Kendi gönderdiğimiz e-posta';
  if (parsed.autoSubmitted && parsed.autoSubmitted !== 'no') return 'Otomatik gönderilmiş e-posta (Auto-Submitted)';
  if (['bulk', 'list', 'junk', 'auto_reply'].includes(parsed.precedence)) return 'Toplu / liste e-postası';
  if (parsed.listId) return 'E-posta listesi mesajı';
  // Abonelikten çıkma bağlantısı olan e-posta: bülten / kampanya (bire bir müşteri yazışmasında bulunmaz)
  if (parsed.listUnsubscribe) return 'Toplu / liste e-postası';
  if (/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounce)/i.test(from)) return 'Sistem / yanıt verilmeyen adres';
  return senderReason(from);
}

// ---- Gönderen adresine göre bülten / bildirim tespiti ----
// Başlıkları eksik gelen bültenler için. Bilerek dar tutuldu: info@, hello@, sales@, contact@ gibi gerçek müşterilerin
// de kullandığı adresler ve 2 parçalı alan adları (ör. mail.ru, gmail.com) hiçbir zaman bu kurala takılmaz.
const NO_REPLY_PART = /(^|[._+-])(no[-_]?reply|do[-_]?not[-_]?reply)([._+-]|$)/i;
const BULK_LOCAL = /^(newsletters?|news|notifications?|notify|alerts?|marketing|promos?|promotions?|campaigns?|kampanya|bulten|bülten|digest|security)([-+][a-z0-9]*)?$/i; // "ad.soyad" biçimi (security.buyer@) kişidir, eşleşmez
/** Toplu gönderim servislerinin kullandığı alt alan adları: email.etsy.com, members.netflix.com, t.brevo.com … */
const BULK_SUBDOMAINS = new Set([
  'email', 'e', 'em', 'mail', 'mailer', 'mailing', 't', 'news', 'newsletter', 'members', 'notifications', 'notification',
  'notify', 'marketing', 'promo', 'campaign', 'campaigns', 'mkt', 'bilgilendirme', 'bulten', 'kampanya',
]);

/** @param {string} from küçük harfli adres */
export function senderReason(from) {
  const at = from.lastIndexOf('@');
  if (at < 1) return null;
  const local = from.slice(0, at);
  const labels = from.slice(at + 1).split('.').filter(Boolean);
  if (NO_REPLY_PART.test(local)) return 'Sistem / yanıt verilmeyen adres';
  if (BULK_LOCAL.test(local)) return 'Bülten / bildirim adresi';
  // En az 3 parçalı alan adının ilk parçası toplu gönderim alt alanıysa (mail.ru gibi 2 parçalı adlar hariç)
  if (labels.length >= 3 && BULK_SUBDOMAINS.has(labels[0])) return 'Bülten / bildirim adresi';
  return null;
}

async function findThread(db, companyId, parsed) {
  const refs = [parsed.inReplyTo, ...parsed.references].filter(Boolean);
  if (refs.length) {
    const linked = await db.emailMessage.findFirst({
      where: { companyId, messageId: { in: refs } },
      orderBy: { createdAt: 'desc' },
      select: { threadId: true },
    });
    if (linked) return linked.threadId;
  }
  // Başlık referansı yoksa: aynı müşteri + aynı konu, son 30 gün
  const subject = normalizeSubject(parsed.subject);
  const candidates = await db.emailThread.findMany({
    where: { companyId, customerEmail: parsed.from.address, lastMessageAt: { gte: new Date(Date.now() - 30 * MS_DAY) } },
    orderBy: { lastMessageAt: 'desc' },
    take: 20,
    select: { id: true, subject: true },
  });
  return candidates.find((t) => normalizeSubject(t.subject) === subject)?.id ?? null;
}

const isUniqueViolation = (err) => err?.code === 'P2002' || /unique constraint/i.test(String(err?.message));

/**
 * @param {import('../db.js').Db} db
 * @param {{ companyId: string, mailboxAddress: string, parsed: Awaited<ReturnType<typeof import('./parse.js').parseRawEmail>>, source?: string }} input
 * @returns {Promise<{ status: 'created'|'duplicate'|'ignored', messageId?: string, threadId?: string, reason?: string }>}
 */
export async function ingestInbound(db, { companyId, mailboxAddress, parsed, source = 'imap', external = null }) {
  // Tekrar kontrolü (hızlı yol); asıl garanti veritabanındaki (companyId, messageId) tekilliği
  const existing = await db.emailMessage.findUnique({
    where: { companyId_messageId: { companyId, messageId: parsed.messageId } },
    select: { id: true },
  });
  if (existing) return { status: 'duplicate', messageId: existing.id };

  const ignored = ignoreReason(parsed, mailboxAddress);
  const recipients = [...parsed.to, ...parsed.cc].map((a) => a.address);
  const addressedToMailbox = !mailboxAddress || recipients.includes(mailboxAddress);
  const customer = parsed.from?.address || 'bilinmiyor';

  try {
    return await db.$transaction(async (tx) => {
      let threadId = parsed.from ? await findThread(tx, companyId, parsed) : null;
      if (!threadId) {
        const t = await tx.emailThread.create({
          data: {
            companyId,
            subject: parsed.subject || '(konu yok)',
            customerEmail: customer,
            customerName: parsed.from?.name ?? null,
            lastMessageAt: parsed.date,
            status: ignored ? 'completed' : 'new',
          },
        });
        threadId = t.id;
      } else if (!ignored) {
        await tx.emailThread.update({ where: { id: threadId }, data: { lastMessageAt: new Date(), status: 'new', completedAt: null } });
      }

      const msg = await tx.emailMessage.create({
        data: {
          companyId,
          threadId,
          direction: 'inbound',
          status: ignored ? 'ignored' : 'received',
          messageId: parsed.messageId,
          inReplyTo: parsed.inReplyTo,
          references: parsed.references.join(' ') || null,
          fromAddress: customer,
          fromName: parsed.from?.name ?? null,
          toAddress: recipients.join(', ').slice(0, 1000) || mailboxAddress || '',
          subject: parsed.subject || '(konu yok)',
          textBody: parsed.text,
          attachments: parsed.attachments.length ? parsed.attachments : undefined,
          receivedAt: parsed.date,
          nextAttemptAt: ignored ? null : new Date(),
          lastError: ignored,
          externalId: external?.id ?? null,
          externalThreadId: external?.threadId ?? null,
          flags: addressedToMailbox ? undefined : [{ code: 'recipient_mismatch', message: 'E-posta firmanın adresine doğrudan gönderilmemiş (BCC veya yönlendirme olabilir).' }],
        },
      });
      await tx.emailEvent.create({
        data: { companyId, threadId, messageId: msg.id, type: ignored ? 'ignored' : 'received', detail: { source, from: customer, ...(ignored ? { reason: ignored } : {}) } },
      });
      return { status: ignored ? 'ignored' : 'created', messageId: msg.id, threadId, ...(ignored ? { reason: ignored } : {}) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { status: 'duplicate' }; // eşzamanlı aynı e-posta
    throw err;
  }
}

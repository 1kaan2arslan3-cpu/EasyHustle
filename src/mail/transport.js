// Firma adına gönderim. Gönderen adres HER ZAMAN firmanın doğrulanmış posta kutusu adresidir;
// istekten veya AI çıktısından gelen bir "from" değeri kullanılmaz.
//
//   gmail    → Gmail API (OAuth ile yetkilendirilmiş hesabın kendisi; aynı Gmail konuşmasına yanıt)
//   smtp     → firmanın kendi posta sunucusu (aynı hesabın kimlik bilgileriyle; adres sahipliği girişle kanıtlanır)
//   platform → EasyHustle'ın e-posta servisi (Brevo/Resend); adres o serviste ayrıca "doğrulanmış gönderici" olmalı
// Posta kutusu bağlı / doğrulanmış değilse gönderim yapılmaz (simülasyon yok).
import nodemailer from 'nodemailer';
import { connectionOf, decryptSecret, describeConnectionError } from './mailbox.js';
import { buildRawMessage } from './gmail.js';
import { plainTextToHtml } from '../email/templates.js';

export class MailSendError extends Error {
  constructor(message, { retryable = true } = {}) {
    super(message);
    this.name = 'MailSendError';
    this.retryable = retryable;
  }
}

const defaultSmtpFactory = (smtp) => nodemailer.createTransport({ ...smtp, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000 });

export async function testSmtp(smtp, { smtpFactory = defaultSmtpFactory } = {}) {
  try {
    await smtpFactory(smtp).verify();
  } catch (err) {
    throw new Error(describeConnectionError(err));
  }
}

/**
 * @param {{ cipher: any, gmail?: any, platformProvider?: { name: string, delivers: boolean, send: Function } | null, smtpFactory?: Function }} deps
 */
export function createMailTransport({ cipher, gmail = null, platformProvider = null, smtpFactory = defaultSmtpFactory }) {
  /**
   * @param {any|null} mailbox  CompanyMailbox (status active olmalı)
   * @param {{ to: string, subject: string, text: string, messageId: string, inReplyTo?: string|null, references?: string|null,
   *           externalThreadId?: string|null, attachments?: { filename: string, content: Buffer, contentType: string }[] }} msg
   * @returns {Promise<{ mode: 'gmail'|'smtp'|'platform', providerMessageId: string|null, externalId?: string, externalThreadId?: string }>}
   */
  async function send(mailbox, msg) {
    if (!mailbox) throw new MailSendError('Firmanın posta kutusu bağlı değil; e-posta gönderilemez.', { retryable: false });
    if (mailbox.status !== 'active') throw new MailSendError('Posta kutusu bağlantısı doğrulanmadı veya hata durumunda; önce bağlantıyı düzeltin.', { retryable: false });
    const from = { name: mailbox.displayName || undefined, address: mailbox.emailAddress };
    const headers = {
      'Auto-Submitted': 'auto-replied', // karşı tarafın otomatik yanıtlayıcısı döngüye girmesin
      'X-EasyHustle': 'ai-reply',
    };
    const attachments = msg.attachments || [];

    if (mailbox.provider === 'gmail') {
      if (!gmail?.configured) throw new MailSendError('Gmail bağlantısı sunucuda yapılandırılmamış (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).', { retryable: false });
      const raw = await buildRawMessage({
        from,
        to: msg.to,
        subject: msg.subject,
        text: msg.text,
        messageId: msg.messageId,
        inReplyTo: msg.inReplyTo,
        references: msg.references,
        headers,
        attachments,
      });
      try {
        const r = await gmail.send(decryptSecret(cipher, mailbox), { raw, threadId: msg.externalThreadId || undefined });
        return { mode: 'gmail', providerMessageId: r.id, externalId: r.id, externalThreadId: r.threadId };
      } catch (err) {
        throw new MailSendError(err.message, { retryable: err.retryable ?? false });
      }
    }

    const threadHeaders = { ...headers, ...(msg.inReplyTo ? { 'In-Reply-To': msg.inReplyTo } : {}), ...(msg.references ? { References: msg.references } : {}) };

    if (mailbox.sendVia === 'platform') {
      if (!platformProvider?.delivers) throw new MailSendError('Platform e-posta servisi (Brevo/Resend) yapılandırılmamış.', { retryable: false });
      const fromHeader = from.name ? `${from.name.replace(/[<>"]/g, '')} <${from.address}>` : from.address;
      try {
        const { id } = await platformProvider.send({
          from: fromHeader,
          to: msg.to,
          subject: msg.subject,
          text: msg.text,
          html: plainTextToHtml(msg.text),
          replyTo: from.address,
          headers: threadHeaders,
          attachments,
        });
        return { mode: 'platform', providerMessageId: id ?? null };
      } catch (err) {
        throw new MailSendError(err.message, { retryable: err.retryable ?? true });
      }
    }

    const { smtp } = connectionOf(cipher, mailbox);
    if (!smtp) throw new MailSendError('SMTP sunucusu tanımlı değil.', { retryable: false });
    try {
      const info = await smtpFactory(smtp).sendMail({ from, to: msg.to, subject: msg.subject, text: msg.text, messageId: msg.messageId, headers: threadHeaders, attachments });
      return { mode: 'smtp', providerMessageId: info?.messageId ?? msg.messageId };
    } catch (err) {
      const permanent = Number(err?.responseCode) >= 500 && Number(err?.responseCode) < 600 && !/auth/i.test(String(err?.response));
      throw new MailSendError(describeConnectionError(err), { retryable: !permanent });
    }
  }

  return { send };
}

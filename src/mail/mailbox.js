// Firma posta kutusu kaydı: bağlantı bilgileri ve şifreli erişim parolası.
// Parola yalnızca bağlantı kurulurken çözülür; hiçbir API yanıtında veya günlükte yer almaz.

const aad = (companyId) => `mailbox:${companyId}`;

/** API'ye dönen güvenli biçim (parola yok). */
export function mailboxOut(m) {
  if (!m) return null;
  return {
    provider: m.provider,
    emailAddress: m.emailAddress,
    displayName: m.displayName ?? '',
    imapHost: m.imapHost,
    imapPort: m.imapPort,
    imapSecure: m.imapSecure,
    smtpHost: m.smtpHost ?? '',
    smtpPort: m.smtpPort,
    smtpSecure: m.smtpSecure,
    username: m.username,
    hasPassword: Boolean(m.encryptedSecret),
    sendVia: m.sendVia,
    status: m.status,
    lastError: m.lastError ?? null,
    verifiedAt: m.verifiedAt?.toISOString() ?? null,
    lastSyncAt: m.lastSyncAt?.toISOString() ?? null,
  };
}

export const encryptSecret = (cipher, companyId, password) => cipher.encrypt({ password }, aad(companyId));
export const decryptSecret = (cipher, mailbox) => cipher.decrypt(mailbox.encryptedSecret, aad(mailbox.companyId)).password;

/** Bağlantı bilgileri (parola çözülmüş) — yalnızca sunucu içinde kullanılır. */
export function connectionOf(cipher, mailbox) {
  const password = decryptSecret(cipher, mailbox);
  return {
    imap: { host: mailbox.imapHost, port: mailbox.imapPort, secure: mailbox.imapSecure, auth: { user: mailbox.username, pass: password } },
    smtp: mailbox.smtpHost
      ? { host: mailbox.smtpHost, port: mailbox.smtpPort ?? 465, secure: mailbox.smtpSecure, auth: { user: mailbox.username, pass: password } }
      : null,
  };
}

/** Otomasyon ayarları (kayıt yoksa varsayılan: manuel onay). */
export async function automationOf(db, companyId) {
  const s = await db.emailAutomationSettings.findUnique({ where: { companyId } });
  return {
    mode: s?.mode ?? 'manual',
    processingEnabled: s?.processingEnabled ?? true,
    autoSendMinConfidence: s?.autoSendMinConfidence ?? 0.8,
  };
}

/** Kısa hata mesajı (sunucu adresi / parola gibi ayrıntılar sızmaz). */
export function describeConnectionError(err) {
  const code = err?.code || err?.responseCode || '';
  const text = String(err?.responseText || err?.response || err?.message || '');
  if (err?.authenticationFailed || /auth|login|credential|535|534/i.test(`${code} ${text}`)) {
    return 'Kullanıcı adı veya parola kabul edilmedi. Gmail kullanıyorsanız normal şifre yerine "uygulama şifresi" girin.';
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return 'Sunucu adresi bulunamadı. IMAP/SMTP sunucu adını kontrol edin.';
  if (/ECONNREFUSED|ETIMEDOUT|ECONNRESET|ESOCKET|timeout/i.test(`${code} ${text}`)) {
    return 'Sunucuya bağlanılamadı (port kapalı veya ağ engelli). Port ve SSL ayarlarını kontrol edin.';
  }
  return `Bağlantı başarısız: ${text.slice(0, 160) || 'bilinmeyen hata'}`;
}

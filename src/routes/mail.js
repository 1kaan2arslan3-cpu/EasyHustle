// /api/companies/:companyId/mail/... — AI e-posta otomasyonu.
// Yetki company_id bazlıdır (firma üyeliği her istekte kontrol edilir). Görüntüleme: tüm üyeler.
// Posta kutusu, otomasyon ayarı, onay/red/düzenleme ve gönderim: yalnızca owner/admin.
// Posta kutusu parolası hiçbir yanıtta yer almaz.
import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { HttpError, validate } from '../http.js';
import { canManage, findMembership } from '../company/service.js';
import { automationOf, connectionOf, decryptSecret, encryptSecret, mailboxOut } from '../mail/mailbox.js';
import { ingestInbound } from '../mail/ingest.js';
import { fallbackMessageId } from '../mail/parse.js';
import { pkcePair } from '../mail/gmail.js';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const DAY = 86_400_000;

/** Zaman takibi: yalnızca e-postada açıkça yazan son tarih ve kayıtlı üretim süresiyle hesaplanır (tahmin yok). */
export function timing({ receivedAt, deadlineDate, evaluation, request }, now = new Date()) {
  const leadDays = (evaluation?.items || []).map((i) => i.checks?.leadTime?.days).filter((d) => Number.isFinite(d));
  const leadTimeDays = leadDays.length ? Math.max(...leadDays) : null;
  const daysLeft = deadlineDate ? Math.ceil((new Date(deadlineDate).getTime() - now.getTime()) / DAY) : null;
  let urgency;
  if (daysLeft !== null) {
    if (daysLeft < 0) urgency = 'overdue';
    else if (leadTimeDays !== null && daysLeft < leadTimeDays) urgency = 'critical';
    else if (daysLeft <= (leadTimeDays ?? 0) + 7) urgency = 'high';
    else urgency = 'normal';
  } else urgency = request?.urgencyStated ? 'stated' : 'unknown';
  return {
    receivedAt: receivedAt ? new Date(receivedAt).toISOString() : null,
    elapsedHours: receivedAt ? Math.max(0, Math.round((now.getTime() - new Date(receivedAt).getTime()) / 3_600_000)) : null,
    deadline: deadlineDate ? new Date(deadlineDate).toISOString().slice(0, 10) : null,
    daysLeft,
    leadTimeDays,
    urgency,
  };
}

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:)/i;
const host = (label) =>
  z
    .string({ error: `${label} zorunludur.` })
    .trim()
    .toLowerCase()
    .min(1, `${label} zorunludur.`)
    .max(253)
    .regex(/^[a-z0-9.-]+$/, `${label} geçerli bir sunucu adı olmalı (ör. imap.gmail.com).`);
const port = z.coerce.number({ error: 'Port sayı olmalı.' }).int().min(1).max(65535);

const MailboxSchema = z
  .object({
    emailAddress: z.string({ error: 'E-posta adresi zorunludur.' }).trim().toLowerCase().pipe(z.email('Geçerli bir e-posta adresi girin.')),
    displayName: z.string().trim().max(100).optional().default('').refine((s) => !/[\r\n<>"]/.test(s), 'Gönderen adı < > " veya satır sonu içeremez.'),
    imapHost: host('IMAP sunucusu'),
    imapPort: port.default(993),
    imapSecure: z.boolean().optional().default(true),
    smtpHost: z.string().trim().toLowerCase().max(253).optional().default('').refine((s) => !s || /^[a-z0-9.-]+$/.test(s), 'SMTP sunucusu geçerli bir sunucu adı olmalı.'),
    smtpPort: port.optional().default(465),
    smtpSecure: z.boolean().optional().default(true),
    username: z.string().trim().max(254).optional().default(''),
    password: z.string().max(500).optional().default(''),
    sendVia: z.enum(['smtp', 'platform']).optional().default('smtp'),
  })
  .superRefine((m, ctx) => {
    if (m.sendVia === 'smtp' && !m.smtpHost) ctx.addIssue({ code: 'custom', path: ['smtpHost'], message: 'Kendi sunucunuzdan göndermek için SMTP sunucusu gerekli.' });
  });

const AutomationSchema = z.object({
  mode: z.enum(['manual', 'auto'], { error: 'Mod "manual" veya "auto" olmalı.' }),
  processingEnabled: z.boolean().optional().default(true),
  autoSendMinConfidence: z.coerce.number().min(0.5, 'Güven eşiği en az 0,5 olmalı.').max(1).optional().default(0.8),
});

const DraftSchema = z.object({
  subject: z.string({ error: 'Konu zorunludur.' }).trim().min(1, 'Konu zorunludur.').max(500).refine((s) => !/[\r\n\u0000]/.test(s), 'Konu satır sonu içeremez.'),
  body: z.string({ error: 'İçerik zorunludur.' }).min(1, 'İçerik zorunludur.').max(20_000),
});

const SimulateSchema = z.object({
  fromAddress: z.string().trim().toLowerCase().pipe(z.email('Geçerli bir gönderen adresi girin.')),
  fromName: z.string().trim().max(100).optional().default(''),
  subject: z.string().trim().max(300).optional().default(''),
  text: z.string({ error: 'E-posta metni zorunludur.' }).trim().min(1, 'E-posta metni zorunludur.').max(20_000),
  messageId: z.string().trim().max(300).optional(),
  inReplyTo: z.string().trim().max(300).optional(),
});

export const STAGES = ['new', 'analyzed', 'auto_replied', 'proforma_sent', 'awaiting_approval', 'awaiting_customer', 'missing_info', 'not_fulfillable', 'completed', 'error'];
const THREAD_FILTERS = {
  pending: { status: { in: ['awaiting_approval', 'missing_info', 'not_fulfillable'] } },
  sent: { status: { in: ['auto_replied', 'proforma_sent', 'awaiting_customer', 'completed'] } },
  failed: { status: 'error' },
};

function messageOut(m) {
  return {
    id: m.id,
    direction: m.direction,
    status: m.status,
    fromAddress: m.fromAddress,
    fromName: m.fromName,
    toAddress: m.toAddress,
    subject: m.subject,
    textBody: m.textBody,
    attachments: m.attachments ?? [],
    receivedAt: m.receivedAt?.toISOString() ?? null,
    sentAt: m.sentAt?.toISOString() ?? null,
    createdAt: m.createdAt.toISOString(),
    ai: m.ai ?? null,
    flags: m.flags ?? [],
    attempts: m.attempts,
    lastError: m.lastError,
    deliveryMode: m.deliveryMode,
    proformaId: m.proformaId ?? null,
    approvedByUser: Boolean(m.approvedByUserId),
    approvedAt: m.approvedAt?.toISOString() ?? null,
    sourceMessageId: m.sourceMessageId,
  };
}

/** Yalnızca sunucu içi iş akışı kayıtları (eski demo kuyruğundan kalan kayıtlar); işlem geçmişinde gösterilmez. */
const INTERNAL_EVENTS = ['ai_pending', 'workbench_answered'];

/**
 * @param {{ db: any, cipher: any, mail: any, worker: any, testers: { imap: Function, smtp: Function }, gmail?: any, allowSimulation?: boolean, isProduction: boolean, platformAvailable: boolean, aiConfigured: boolean }} deps
 */

export function mailRouter({ db, cipher, mail, worker, testers, gmail = null, allowSimulation = false, isProduction, platformAvailable, aiConfigured, now = () => new Date() }) {
  const r = Router();
  const c = Router({ mergeParams: true });

  // ---- Gmail OAuth dönüşü (Google bu adrese yönlendirir; oturum çerezi ve tek kullanımlık state doğrulanır) ----
  // Her durumda kullanıcı JSON hata yerine uygulamaya (e-posta ayarlarına) geri yönlendirilir.
  r.get('/oauth/google/callback', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer'); // yetkilendirme kodu başka siteye sızmasın
    const fail = (reason) => res.redirect(303, `/#mail-oauth=error&reason=${encodeURIComponent(reason)}`);
    const { code, state, error } = req.query;
    if (!req.user) return fail('session');
    if (typeof state !== 'string' || state.length > 200) return fail('state');
    const st = await db.oAuthState.findUnique({ where: { stateHash: sha256(state) } });
    if (st) await db.oAuthState.delete({ where: { id: st.id } }).catch(() => {}); // tek kullanımlık
    if (!st || st.provider !== 'google' || st.expiresAt < new Date() || st.userId !== req.user.id) return fail('state');
    if (error) return fail(error === 'access_denied' ? 'denied' : 'google');
    if (typeof code !== 'string' || !gmail?.configured || !cipher) return fail('config');
    const m = await findMembership(db, st.companyId, req.user.id);
    if (!m || !canManage(m.role)) return fail('forbidden');
    const companyId = st.companyId;

    let tokens;
    let profile;
    try {
      const verifier = cipher.decrypt(st.codeVerifier, `oauth:${companyId}`).v;
      tokens = await gmail.exchangeCode({ code, codeVerifier: verifier });
      profile = await gmail.profileWithAccessToken(tokens.accessToken);
    } catch (err) {
      await db.emailEvent.create({ data: { companyId, type: 'mailbox_test_failed', actorUserId: req.user.id, detail: { provider: 'gmail', error: err.message } } });
      return fail(/izin/i.test(err.message) ? 'scopes' : 'exchange');
    }
    const emailAddress = String(profile.emailAddress || '').toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress)) return fail('exchange');
    // Aynı Gmail hesabı iki firmaya bağlanamaz (gelen e-postalar iki firmaya birden düşmesin)
    const usedElsewhere = await db.companyMailbox.findFirst({ where: { emailAddress, companyId: { not: companyId } }, select: { id: true } });
    // Not: belirteç iptal EDİLMEZ — aynı Google hesabı + istemci için tek bir izin vardır; iptal diğer firmanın bağlantısını da keserdi.
    if (usedElsewhere) return fail('in_use');
    const existing = await db.companyMailbox.findUnique({ where: { companyId } });
    const company = await db.company.findUnique({ where: { id: companyId }, select: { name: true } });
    const sameAccount = existing?.provider === 'gmail' && existing.emailAddress === emailAddress;
    const refreshToken = tokens.refreshToken || (sameAccount ? decryptSecret(cipher, existing) : null);
    if (!refreshToken) return fail('no_refresh_token');
    const record = {
      provider: 'gmail',
      emailAddress,
      displayName: st.displayName || existing?.displayName || company?.name || null,
      imapHost: null,
      imapPort: null,
      smtpHost: null,
      smtpPort: null,
      username: null,
      encryptedSecret: encryptSecret(cipher, companyId, refreshToken),
      sendVia: 'smtp',
      status: 'active',
      lastError: null,
      verifiedAt: new Date(),
      ...(sameAccount ? {} : { gmailHistoryId: null, lastUid: 0, uidValidity: null }),
    };
    await db.companyMailbox.upsert({ where: { companyId }, create: { companyId, ...record }, update: record });
    await db.emailEvent.create({ data: { companyId, type: 'mailbox_connected', actorUserId: req.user.id, detail: { provider: 'gmail', emailAddress } } });
    res.redirect(303, '/#mail-oauth=connected');
  });

  r.use(
    '/companies/:companyId/mail',
    requireAuth,
    async (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      const m = await findMembership(db, req.params.companyId, req.user.id);
      if (!m) throw new HttpError(404, 'Firma bulunamadı.', 'COMPANY_NOT_FOUND');
      req.company = { id: m.companyId, role: m.role };
      next();
    },
    c,
  );

  const manager = (req, _res, next) => {
    if (!canManage(req.company.role)) throw new HttpError(403, 'Bu işlem için firma yöneticisi yetkisi gerekir.', 'COMPANY_FORBIDDEN');
    next();
  };
  const needCipher = (_req, _res, next) => {
    if (!cipher) throw new HttpError(503, 'Posta kutusu bilgilerini güvenle saklamak için sunucuda DATA_ENCRYPTION_KEY tanımlı olmalı.', 'ENCRYPTION_UNAVAILABLE');
    next();
  };
  const notFound = (what = 'Kayıt') => new HttpError(404, `${what} bulunamadı.`);
  const conflict = (status) => new HttpError(409, `Bu işlem mesajın şu anki durumunda yapılamaz (${status}).`, 'INVALID_STATE');

  // ---- Genel durum ----
  c.get('/overview', async (req, res) => {
    const companyId = req.company.id;
    const [mailbox, automation, pending, failed] = await Promise.all([
      db.companyMailbox.findUnique({ where: { companyId } }),
      automationOf(db, companyId),
      db.emailMessage.count({ where: { companyId, direction: 'outbound', status: 'pending_approval' } }),
      db.emailThread.count({ where: { companyId, status: 'error' } }),
    ]);
    res.json({
      mailbox: mailboxOut(mailbox),
      automation,
      counts: { pending, failed },
      canManage: canManage(req.company.role),
      simulation: allowSimulation,
      platformAvailable,
      gmailAvailable: Boolean(gmail?.configured),
      aiConfigured,
      encryption: Boolean(cipher),
    });
  });

  // ---- Gmail bağlantısı (OAuth) ----
  c.post('/gmail/connect', manager, needCipher, async (req, res) => {
    if (!gmail?.configured) {
      // Kullanıcıya teknik ayar sorulmaz: bu, platform yöneticisinin tek seferlik sunucu yapılandırmasıdır (KURULUM.md → Gmail).
      throw new HttpError(503, 'Gmail bağlantısı şu anda kullanılamıyor. Lütfen daha sonra tekrar deneyin veya EasyHustle destek ekibine yazın.', 'GMAIL_NOT_CONFIGURED');
    }
    const body = validate(z.object({ displayName: z.string().trim().max(100).optional().default(''), loginHint: z.string().trim().max(254).optional().default('') }), req.body);
    const state = randomBytes(32).toString('base64url');
    const { verifier, challenge } = pkcePair();
    await db.oAuthState.deleteMany({ where: { OR: [{ expiresAt: { lt: new Date() } }, { userId: req.user.id, provider: 'google' }] } });
    await db.oAuthState.create({
      data: {
        stateHash: sha256(state),
        companyId: req.company.id,
        userId: req.user.id,
        codeVerifier: cipher.encrypt({ v: verifier }, `oauth:${req.company.id}`),
        displayName: body.displayName || null,
        expiresAt: new Date(Date.now() + 10 * 60_000),
      },
    });
    res.json({ url: gmail.authUrl({ state, codeChallenge: challenge, loginHint: body.loginHint || undefined }) });
  });

  // ---- Posta kutusu ----
  c.put('/mailbox', manager, needCipher, async (req, res) => {
    const companyId = req.company.id;
    const data = validate(MailboxSchema, req.body);
    if (isProduction) {
      for (const [field, value] of [['imapHost', data.imapHost], ['smtpHost', data.smtpHost]]) {
        if (value && PRIVATE_HOST.test(value)) throw new HttpError(400, 'İç ağ adreslerine bağlanılamaz.', 'VALIDATION_ERROR', { [field]: 'İç ağ adreslerine bağlanılamaz.' });
      }
    }
    const usedElsewhere = await db.companyMailbox.findFirst({ where: { emailAddress: data.emailAddress, companyId: { not: companyId } }, select: { id: true } });
    if (usedElsewhere) throw new HttpError(409, 'Bu e-posta adresi başka bir firmaya bağlı.', 'MAILBOX_IN_USE', { emailAddress: 'Bu e-posta adresi başka bir firmaya bağlı.' });
    const existing = await db.companyMailbox.findUnique({ where: { companyId } });
    const password = data.password || (existing ? decryptSecret(cipher, existing) : '');
    if (!password) throw new HttpError(400, 'Parola / uygulama şifresi zorunludur.', 'VALIDATION_ERROR', { password: 'Parola / uygulama şifresi zorunludur.' });
    const username = data.username || data.emailAddress;
    const imap = { host: data.imapHost, port: data.imapPort, secure: data.imapSecure, auth: { user: username, pass: password } };
    const smtp = data.smtpHost ? { host: data.smtpHost, port: data.smtpPort, secure: data.smtpSecure, auth: { user: username, pass: password } } : null;

    // Bağlantı testi: giriş başarılıysa adres bu firmanın kontrolündedir (gönderici yetkisi)
    try {
      await testers.imap(imap);
      if (data.sendVia === 'smtp') await testers.smtp(smtp);
    } catch (err) {
      await db.emailEvent.create({ data: { companyId, type: 'mailbox_test_failed', actorUserId: req.user.id, detail: { error: err.message } } });
      throw new HttpError(400, err.message, 'MAILBOX_TEST_FAILED');
    }

    const sameSource = existing && existing.provider === 'imap' && existing.emailAddress === data.emailAddress && existing.imapHost === data.imapHost && existing.username === username;
    if (existing?.provider === 'gmail' && gmail) await gmail.revoke(decryptSecret(cipher, existing));
    const record = {
      provider: 'imap',
      gmailHistoryId: null,
      emailAddress: data.emailAddress,
      displayName: data.displayName || null,
      imapHost: data.imapHost,
      imapPort: data.imapPort,
      imapSecure: data.imapSecure,
      smtpHost: data.smtpHost || null,
      smtpPort: data.smtpHost ? data.smtpPort : null,
      smtpSecure: data.smtpSecure,
      username,
      encryptedSecret: encryptSecret(cipher, companyId, password),
      sendVia: data.sendVia,
      status: 'active',
      lastError: null,
      verifiedAt: new Date(),
      ...(sameSource ? {} : { lastUid: 0, uidValidity: null }),
    };
    const saved = await db.companyMailbox.upsert({ where: { companyId }, create: { companyId, ...record }, update: record });
    await db.emailEvent.create({ data: { companyId, type: 'mailbox_connected', actorUserId: req.user.id, detail: { emailAddress: data.emailAddress, sendVia: data.sendVia } } });
    res.json({ mailbox: mailboxOut(saved) });
  });

  c.post('/mailbox/test', manager, needCipher, async (req, res) => {
    const mailbox = await db.companyMailbox.findUnique({ where: { companyId: req.company.id } });
    if (!mailbox) throw notFound('Posta kutusu');
    try {
      if (mailbox.provider === 'gmail') {
        if (!gmail?.configured) throw new Error('Gmail bağlantısı sunucuda yapılandırılmamış.');
        await gmail.profile(decryptSecret(cipher, mailbox));
      } else {
        const conn = connectionOf(cipher, mailbox);
        await testers.imap(conn.imap);
        if (mailbox.sendVia === 'smtp') await testers.smtp(conn.smtp);
      }
      const saved = await db.companyMailbox.update({ where: { id: mailbox.id }, data: { status: 'active', lastError: null, verifiedAt: new Date() } });
      res.json({ ok: true, mailbox: mailboxOut(saved) });
    } catch (err) {
      const saved = await db.companyMailbox.update({ where: { id: mailbox.id }, data: { status: 'error', lastError: err.message } });
      res.json({ ok: false, error: err.message, mailbox: mailboxOut(saved) });
    }
  });

  c.delete('/mailbox', manager, async (req, res) => {
    const existing = await db.companyMailbox.findUnique({ where: { companyId: req.company.id } });
    if (existing?.provider === 'gmail' && gmail && cipher) await gmail.revoke(decryptSecret(cipher, existing)); // Google tarafında da erişimi iptal et
    await db.companyMailbox.deleteMany({ where: { companyId: req.company.id } });
    await db.emailEvent.create({ data: { companyId: req.company.id, type: 'mailbox_removed', actorUserId: req.user.id } });
    res.json({ ok: true });
  });

  // ---- Otomasyon ayarları ----
  c.put('/automation', manager, async (req, res) => {
    const data = validate(AutomationSchema, req.body);
    const companyId = req.company.id;
    await db.emailAutomationSettings.upsert({ where: { companyId }, create: { companyId, ...data }, update: data });
    await db.emailEvent.create({ data: { companyId, type: 'automation_changed', actorUserId: req.user.id, detail: data } });
    res.json({ automation: await automationOf(db, companyId) });
  });

  // ---- Şimdi kontrol et ----
  c.post('/sync', manager, async (req, res) => {
    const companyId = req.company.id;
    let sync = null;
    let syncError = null;
    try {
      sync = await worker.syncCompany(companyId);
    } catch (err) {
      syncError = err.message;
    }
    const due = await mail.runDue({ companyId });
    res.json({ sync, syncError, ...due });
  });

  // ---- Konuşmalar ----
  /** Talep özeti (Yanıtlananlar tablosu): istenen ürün/miktar/ölçü, karar, zaman takibi */
  const requestSummary = (t, firstInbound) => {
    const items = (t.evaluation?.items || t.request?.items || []).map((i) => ({
      product: i.productName || null,
      requested: i.requestedText,
      quantity: i.quantity ?? null,
      unit: i.unit ?? null,
      dimensions: i.requestedDimensions ?? i.dimensions ?? null,
      packaging: i.requestedPackaging ?? i.packaging ?? null,
      inInventory: Boolean(i.productId),
      availability: i.checks?.availability ?? null,
    }));
    return {
      items,
      decision: t.decision,
      timing: timing({ receivedAt: firstInbound?.receivedAt ?? t.createdAt, deadlineDate: t.deadlineDate, evaluation: t.evaluation, request: t.request }, now()),
      deadlineText: t.deadlineText,
    };
  };

  c.get('/threads', async (req, res) => {
    const filter = req.query.status && STAGES.includes(req.query.status) ? { status: req.query.status } : (THREAD_FILTERS[req.query.filter] ?? {});
    const threads = await db.emailThread.findMany({
      where: { companyId: req.company.id, ...filter },
      orderBy: { lastMessageAt: 'desc' },
      take: 200,
      include: {
        messages: { orderBy: { createdAt: 'asc' }, select: { textBody: true, direction: true, status: true, receivedAt: true, proformaId: true, approvedByUserId: true } },
      },
    });
    res.json({
      threads: threads.map((t) => {
        const first = t.messages.find((m) => m.direction === 'inbound');
        const last = t.messages.at(-1);
        return {
          id: t.id,
          subject: t.subject,
          customerEmail: t.customerEmail,
          customerName: t.customerName,
          customerCompany: t.customerCompany,
          status: t.status,
          lastMessageAt: t.lastMessageAt.toISOString(),
          messageCount: t.messages.length,
          snippet: (last?.textBody || '').replace(/\s+/g, ' ').slice(0, 140),
          proformaSent: t.messages.some((m) => m.direction === 'outbound' && m.status === 'sent' && m.proformaId),
          ...requestSummary(t, first),
        };
      }),
    });
  });

  c.get('/threads/:threadId', async (req, res) => {
    const thread = await db.emailThread.findFirst({ where: { id: req.params.threadId, companyId: req.company.id } });
    if (!thread) throw notFound('Konuşma');
    const [messages, events, proformas] = await Promise.all([
      db.emailMessage.findMany({ where: { threadId: thread.id, companyId: req.company.id }, orderBy: { createdAt: 'asc' } }),
      db.emailEvent.findMany({ where: { threadId: thread.id, companyId: req.company.id, type: { notIn: INTERNAL_EVENTS } }, orderBy: { createdAt: 'asc' }, take: 200 }),
      db.proforma.findMany({ where: { threadId: thread.id, companyId: req.company.id }, orderBy: { createdAt: 'asc' }, select: { id: true, number: true, status: true, currency: true, total: true, createdAt: true, sentAt: true } }),
    ]);
    const first = messages.find((m) => m.direction === 'inbound');
    res.json({
      thread: {
        id: thread.id,
        subject: thread.subject,
        customerEmail: thread.customerEmail,
        customerName: thread.customerName,
        customerCompany: thread.customerCompany,
        status: thread.status,
        decision: thread.decision,
        request: thread.request,
        evaluation: thread.evaluation,
        ...requestSummary(thread, first),
      },
      messages: messages.map(messageOut),
      proformas: proformas.map((p) => ({ ...p, total: Number(p.total), createdAt: p.createdAt.toISOString(), sentAt: p.sentAt?.toISOString() ?? null })),
      events: events.map((e) => ({ type: e.type, createdAt: e.createdAt.toISOString(), detail: e.detail, actorUserId: e.actorUserId, messageId: e.messageId })),
    });
  });

  c.post('/threads/:threadId/complete', manager, async (req, res) => {
    const out = await mail.completeThread(req.company.id, req.params.threadId, req.user.id);
    if (!out) throw notFound('Konuşma');
    res.json({ ok: true });
  });

  // ---- Proforma ----
  c.get('/proformas/:id/pdf', async (req, res) => {
    const p = await db.proforma.findFirst({ where: { id: req.params.id, companyId: req.company.id }, select: { number: true, pdf: true } });
    if (!p) throw notFound('Proforma');
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="Proforma-${p.number}.pdf"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    res.send(Buffer.from(p.pdf));
  });

  c.post('/drafts/:id/proforma', manager, async (req, res) => {
    const { freight } = validate(
      z.object({ freight: z.coerce.number({ error: 'Navlun bedeli sayı olmalı.' }).min(0, 'Navlun bedeli negatif olamaz.').max(1e9).nullable().optional().default(null) }),
      req.body,
    );
    const out = await mail.createManualProforma(req.company.id, req.params.id, req.user.id, { freight });
    if (!out) throw notFound('Taslak');
    if (out.conflict) throw conflict(out.conflict);
    if (out.reasons) throw new HttpError(422, `Proforma oluşturulamadı: ${out.reasons.join('; ')}.`, 'PROFORMA_NOT_READY');
    res.status(201).json({ proforma: { id: out.proforma.id, number: out.proforma.number, total: Number(out.proforma.total), currency: out.proforma.currency } });
  });

  // ---- Taslak işlemleri ----
  c.put('/drafts/:id', manager, async (req, res) => {
    const data = validate(DraftSchema, req.body);
    const out = await mail.updateDraft(req.company.id, req.params.id, req.user.id, data);
    if (!out) throw notFound('Taslak');
    if (out.conflict) throw conflict(out.conflict);
    res.json({ draft: messageOut(out.draft) });
  });

  c.post('/drafts/:id/approve', manager, async (req, res) => {
    const out = await mail.approveDraft(req.company.id, req.params.id, req.user.id);
    if (!out) throw notFound('Taslak');
    if (out.conflict) throw conflict(out.conflict);
    const draft = await db.emailMessage.findFirst({ where: { id: req.params.id, companyId: req.company.id } });
    res.json({ result: out.send, draft: messageOut(draft) });
  });

  c.post('/drafts/:id/reject', manager, async (req, res) => {
    const out = await mail.rejectDraft(req.company.id, req.params.id, req.user.id);
    if (!out) throw notFound('Taslak');
    if (out.conflict) throw conflict(out.conflict);
    res.json({ ok: true });
  });

  c.post('/messages/:id/reprocess', manager, async (req, res) => {
    const out = await mail.reprocess(req.company.id, req.params.id, req.user.id);
    if (!out) throw notFound('E-posta');
    if (out.conflict) throw conflict(out.conflict);
    res.json(out.result);
  });

  // ---- Geliştirme: posta kutusu olmadan gelen e-posta simülasyonu ----
  c.post('/simulate', manager, async (req, res) => {
    if (!allowSimulation) throw new HttpError(404, 'İstenen API ucu bulunamadı.', 'NOT_FOUND');
    const d = validate(SimulateSchema, req.body);
    const companyId = req.company.id;
    const mailbox = await db.companyMailbox.findUnique({ where: { companyId }, select: { emailAddress: true } });
    const date = new Date();
    const parsed = {
      messageId: d.messageId || fallbackMessageId({ from: d.fromAddress, date: date.toISOString() + Math.random(), subject: d.subject, text: d.text }),
      inReplyTo: d.inReplyTo || null,
      references: d.inReplyTo ? [d.inReplyTo] : [],
      from: { address: d.fromAddress, name: d.fromName || null },
      to: mailbox ? [{ address: mailbox.emailAddress }] : [],
      cc: [],
      subject: d.subject || '(konu yok)',
      text: d.text,
      date,
      attachments: [],
      autoSubmitted: '',
      precedence: '',
      listId: '',
    };
    const ingest = await ingestInbound(db, { companyId, mailboxAddress: mailbox?.emailAddress ?? null, parsed, source: 'simulation' });
    const result = ingest.status === 'created' ? await mail.processInbound(ingest.messageId) : null;
    res.status(ingest.status === 'created' ? 201 : 200).json({ ingest, result });
  });

  return r;
}

// AI satış temsilcisi iş akışı:
//   gelen → (1) AI talebi çıkarır → (2) backend envanterle karşılaştırıp KARAR verir → (3) gerekirse proforma PDF
//         → (4) AI yalnızca doğrulanmış gerçeklerle yanıt yazar → (5) güvenlik kontrolü → onay bekler | otomatik gönderilir
//
// Güvenilirlik:
//   - Her adım koşullu durum geçişiyle "sahiplenilir": aynı e-posta iki kez işlenmez / aynı yanıt iki kez gönderilmez.
//   - Her gelen e-postaya en fazla bir taslak (sourceMessageId tekil).
//   - Hata e-postayı kaybetmez: failed / send_failed + artan bekleme ile yeniden deneme (en fazla MAX_ATTEMPTS).
//   - AI yapılandırılmamışsa e-postalar "Yeni talep" olarak bekler; uydurma / demo yanıt üretilmez.
import { randomUUID } from 'node:crypto';
import { buildCompanyAiContext } from '../company/service.js';
import { assessRequest } from './evaluate.js';
import { reviewReply } from './guardrails.js';
import { automationOf } from './mailbox.js';
import { buildProformaData, createProforma, proformaReadiness } from './proforma.js';
import { INTENTS, PAYMENT_KEYS } from './responder.js';

export const MAX_ATTEMPTS = 5;
/** Bu süreden uzun "processing" kalan gelen e-posta, süreç yarıda kesilmiş sayılır ve yeniden sıraya alınır. */
export const STUCK_PROCESSING_MS = 10 * 60_000;
const BACKOFF_MINUTES = [1, 5, 15, 60, 180];
const backoff = (attempts) => new Date(Date.now() + BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length) - 1] * 60_000);

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v, max = 10_000) => (v === null || v === undefined ? null : String(v).slice(0, max));
const numOrNull = (v) => (Number.isFinite(v) && v >= 0 ? v : null);

/** AI'ın çıkardığı talebi güvenli biçime getirir. */
export function normalizeRequest(r) {
  const confidence = Number(r?.confidence);
  return {
    language: str(r?.language, 10) || 'und',
    intent: INTENTS.includes(r?.intent) ? r.intent : 'other',
    replyNeeded: r?.replyNeeded !== false,
    summary: str(r?.summary, 1000) || '',
    customer: {
      name: str(r?.customer?.name, 200),
      company: str(r?.customer?.company, 200),
      country: str(r?.customer?.country, 100),
      address: str(r?.customer?.address, 500),
    },
    items: arr(r?.items)
      .slice(0, 30)
      .map((i) => ({
        requestedText: str(i.requestedText, 300) || '',
        productId: str(i.productId, 100),
        similarProductIds: arr(i.similarProductIds).map((s) => str(s, 100)).filter(Boolean).slice(0, 3),
        quantity: numOrNull(i.quantity),
        unit: str(i.unit, 30),
        dimensions: str(i.dimensions, 200),
        packaging: str(i.packaging, 300),
        packagingMatchesRegistered: typeof i.packagingMatchesRegistered === 'boolean' ? i.packagingMatchesRegistered : null,
      })),
    asksDimensions: Boolean(r?.asksDimensions),
    priceRequested: Boolean(r?.priceRequested),
    proformaRequested: Boolean(r?.proformaRequested),
    incoterm: str(r?.incoterm, 10),
    destination: str(r?.destination, 200),
    deliveryAddress: str(r?.deliveryAddress, 500),
    paymentRequest: str(r?.paymentRequest, 500),
    paymentMethod: PAYMENT_KEYS.includes(r?.paymentMethod) ? r.paymentMethod : null,
    deadline: { text: str(r?.deadline?.text, 200), date: str(r?.deadline?.date, 10) },
    urgencyStated: Boolean(r?.urgencyStated),
    specialNotes: arr(r?.specialNotes).slice(0, 20).map((s) => str(s, 300)),
    suspicious: Boolean(r?.suspicious),
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
  };
}

/** Konuşma durum etiketi (Yanıtlananlar ekranı). */
function pendingStage(evaluation) {
  if (evaluation.decision === 'not_fulfillable') return 'not_fulfillable';
  if (evaluation.onlyMissingInfo) return 'missing_info';
  return 'awaiting_approval';
}

/**
 * @param {{ db: any, agent: { name: string, extract: Function, writeReply: Function } | null, transport: { send: Function }, cipher?: any, log?: Function, now?: () => Date }} deps
 */
export function createMailService({ db, agent, transport, cipher = null, log = console.error, now = () => new Date(), sendInline = true }) {
  const event = (data) => db.emailEvent.create({ data });

  async function threadHistory(msg) {
    const rows = await db.emailMessage.findMany({
      where: {
        companyId: msg.companyId, // firma izolasyonu: yalnızca bu firmanın, bu konuşmadaki mesajları
        threadId: msg.threadId,
        id: { not: msg.id },
        createdAt: { lte: msg.createdAt },
        OR: [{ direction: 'inbound', status: { not: 'ignored' } }, { direction: 'outbound', status: 'sent' }],
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    return rows.reverse();
  }

  async function bankAccountsOf(companyId) {
    if (!cipher) return [];
    const rows = await db.companyBankAccount.findMany({ where: { companyId }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => cipher.decrypt(r.encryptedData, companyId));
  }

  /** Proforma oluşturur (hazırlık kontrolüyle). Hazır değilse { reasons } döner, hiçbir şey üretmez. */
  async function makeProforma({ companyId, threadId, request, evaluation, customerEmail, freight = null, userId = null }) {
    const company = await db.company.findUniqueOrThrow({ where: { id: companyId } });
    const readiness = proformaReadiness({ evaluation, request, company, salesTerms: company.salesTerms || {}, freight });
    if (!readiness.ready) return { reasons: readiness.reasons };
    const bank = await bankAccountsOf(companyId);
    const logo = company.logoData ? { data: Buffer.from(company.logoData), mime: company.logoMime } : null;
    const proforma = await createProforma(db, {
      companyId,
      threadId,
      userId,
      logo,
      now: now(),
      build: (number, date) => buildProformaData({ number, date, company, bankAccounts: bank, request, evaluation, customerEmail, freight }),
    });
    return { proforma };
  }

  // ---- 1) Gelen e-postayı işle ----
  async function processInbound(id) {
    if (!agent) return { skipped: true, reason: 'AI yapılandırılmadı (AI_PROVIDER=workbench, OPENAI_API_KEY veya ANTHROPIC_API_KEY)' };
    const claim = await db.emailMessage.updateMany({
      where: { id, direction: 'inbound', status: { in: ['received', 'failed'] }, attempts: { lt: MAX_ATTEMPTS } },
      data: { status: 'processing', attempts: { increment: 1 }, lastError: null },
    });
    if (!claim.count) return { skipped: true };
    const msg = await db.emailMessage.findUniqueOrThrow({ where: { id } });
    let createdProformaId = null; // bu denemede üretilen proforma (hata olursa iptal edilir)

    try {
      const automation = await automationOf(db, msg.companyId);
      const context = await buildCompanyAiContext(db, msg.companyId);
      const history = await threadHistory(msg);

      // (1) Talebi çıkar (AI karar vermez)
      const request = normalizeRequest(await agent.extract({ context, history, email: msg }));
      // (2) Firma ürün süzgeci + envanter kontrolü ve karar (backend; ana ekranla ortak: assessRequest)
      const evaluation = assessRequest({ request, context, email: msg, now: now() });
      const threadData = {
        request,
        evaluation,
        decision: evaluation.decision,
        deadlineDate: evaluation.deadline.date ? new Date(`${evaluation.deadline.date}T23:59:59Z`) : null,
        deadlineText: evaluation.deadline.text,
        customerCompany: request.customer.company,
        customerName: request.customer.name ?? msg.fromName ?? undefined,
      };
      const ai = { agent: agent.name, language: request.language, intent: request.intent, summary: request.summary, confidence: request.confidence, decision: evaluation.decision };

      if (!request.replyNeeded) {
        await db.$transaction([
          db.emailMessage.update({ where: { id }, data: { status: 'processed', ai, nextAttemptAt: null } }),
          db.emailThread.update({ where: { id: msg.threadId }, data: { ...threadData, status: 'analyzed' } }),
          db.emailEvent.create({ data: { companyId: msg.companyId, threadId: msg.threadId, messageId: id, type: 'analyzed', detail: { replyNeeded: false, decision: evaluation.decision } } }),
        ]);
        return { analyzedOnly: true, decision: evaluation.decision };
      }

      // (3) Proforma (yalnızca istenmişse ve tüm zorunlu bilgiler kayıtlıysa)
      const flags = [];
      let proforma = null;
      if (request.proformaRequested) {
        const existingDraft = await db.emailMessage.findUnique({ where: { sourceMessageId: msg.id }, select: { proformaId: true, status: true } });
        // Yanıt adımı kuyrukta beklerken (Claude Workbench) oluşturulmuş proforma tekrar üretilmez
        const waiting = msg.ai?.pendingProformaId
          ? await db.proforma.findFirst({ where: { id: msg.ai.pendingProformaId, companyId: msg.companyId, threadId: msg.threadId, status: 'draft' } })
          : null;
        if (existingDraft?.proformaId && !['rejected'].includes(existingDraft.status)) {
          proforma = await db.proforma.findUnique({ where: { id: existingDraft.proformaId } });
        } else if (waiting) {
          proforma = waiting;
          createdProformaId = waiting.id; // bu deneme kalıcı hatayla biterse iptal edilir
        } else {
          const r = await makeProforma({ companyId: msg.companyId, threadId: msg.threadId, request, evaluation, customerEmail: msg.fromAddress });
          if (r.proforma) {
            proforma = r.proforma;
            createdProformaId = r.proforma.id;
          } else flags.push({ code: 'proforma_missing_data', message: `Proforma oluşturulmadı: ${r.reasons.join('; ')}.` });
        }
      }

      // (4) Yanıt metni — yalnızca doğrulanmış gerçeklerle
      const facts = {
        language: request.language,
        decision: evaluation.decision,
        customer: request.customer,
        items: evaluation.items,
        quote: evaluation.quote,
        incoterm: evaluation.incoterm,
        payment: evaluation.payment,
        deadline: evaluation.deadline,
        missingFromCustomer: evaluation.missingFromCustomer,
        companyReview: evaluation.companyReview,
        blocking: evaluation.blocking,
        salesTerms: { ...evaluation.usedData.salesTerms, quoteValidityDays: context.salesTerms?.quoteValidityDays ?? null },
        proforma: { requested: request.proformaRequested, attached: Boolean(proforma), number: proforma?.number ?? null },
      };
      const text = await agent.writeReply({ context, history, email: msg, facts });
      const reply = {
        subject: String(text?.subject || `Re: ${msg.subject}`).replace(/[\r\n]+/g, ' ').trim().slice(0, 500),
        body: String(text?.body || '').slice(0, 20_000),
      };

      // (5) Güvenlik kontrolü (AI'dan bağımsız) + karar bulguları
      flags.push(
        ...reviewReply({
          result: {
            intent: request.intent,
            matchedProducts: evaluation.items.filter((i) => i.productId).map((i) => ({ productId: i.productId, requestedText: i.requestedText, quantity: i.quantity })),
            quotedPrices: (evaluation.quote?.lines || []).map((l) => ({ productId: l.productId, unitPrice: l.unitPrice, currency: l.currency })),
            mentionsDiscount: false,
            needsHuman: false,
            humanReasons: [],
            confidence: request.confidence,
            reply,
          },
          context,
          inbound: msg,
          minConfidence: automation.autoSendMinConfidence,
        }),
      );
      if (request.suspicious && !flags.some((f) => f.code === 'suspicious_instructions')) flags.push({ code: 'suspicious_instructions', message: 'AI, e-postada sistemi yönlendirmeye çalışan ifadeler tespit etti.' });
      if (evaluation.decision === 'not_fulfillable') flags.push({ code: 'not_fulfillable', message: `Talep envantere uygun değil: ${[...evaluation.blocking, ...evaluation.companyReview].join('; ')}.` });
      else if (evaluation.decision === 'partial' && !evaluation.onlyMissingInfo) flags.push({ code: 'company_review', message: `Yetkili değerlendirmesi gerekli: ${evaluation.companyReview.join('; ') || 'eksik veya bilinmeyen kayıt'}.` });
      if (proforma && reply.body && !/proforma|PI-\d{4}/i.test(reply.body)) flags.push({ code: 'proforma_not_mentioned', message: 'Proforma eklendi ama yanıtta belirtilmemiş.' });
      // Proforma yalnızca müşteri açıkça istediğinde oluşur; içeren yanıt otomasyon "otomatik" olsa bile kendiliğinden gönderilmez
      if (proforma) flags.push({ code: 'proforma_needs_approval', message: `Proforma ${proforma.number} hazırlandı; müşteriye gönderilmesi için yetkili onayı gerekir.` });
      // manualReviewOnly sağlayıcı: otomasyon "otomatik" olsa bile otomatik gönderilmez
      const autoSend = !agent.manualReviewOnly && automation.mode === 'auto' && flags.length === 0 && (evaluation.decision === 'fulfillable' || evaluation.onlyMissingInfo);
      const mailbox = await db.companyMailbox.findUnique({ where: { companyId: msg.companyId }, select: { emailAddress: true, displayName: true } });
      const draftData = {
        status: autoSend ? 'approved' : 'pending_approval',
        subject: reply.subject,
        textBody: reply.body,
        ai,
        flags,
        proformaId: proforma?.id ?? null,
        nextAttemptAt: autoSend ? new Date() : null,
        lastError: null,
      };

      const saved = await db.$transaction(async (tx) => {
        const existing = await tx.emailMessage.findUnique({ where: { sourceMessageId: msg.id } });
        let out;
        if (existing && ['sent', 'sending', 'approved'].includes(existing.status)) out = existing; // gönderilmiş / gönderimde: dokunma
        else if (existing) out = await tx.emailMessage.update({ where: { id: existing.id }, data: { ...draftData, attempts: 0 } });
        else {
          out = await tx.emailMessage.create({
            data: {
              ...draftData,
              companyId: msg.companyId,
              threadId: msg.threadId,
              direction: 'outbound',
              messageId: `<${randomUUID()}@easyhustle.mail>`,
              inReplyTo: msg.messageId,
              references: [msg.references, msg.messageId].filter(Boolean).join(' ').slice(-2000),
              fromAddress: mailbox?.emailAddress ?? '',
              fromName: mailbox?.displayName ?? null,
              toAddress: msg.fromAddress,
              sourceMessageId: msg.id,
              externalThreadId: msg.externalThreadId,
            },
          });
        }
        await tx.emailMessage.update({ where: { id: msg.id }, data: { status: 'processed', ai, nextAttemptAt: null } });
        await tx.emailThread.update({ where: { id: msg.threadId }, data: { ...threadData, status: autoSend ? 'analyzed' : pendingStage(evaluation) } });
        await tx.emailEvent.create({
          data: {
            companyId: msg.companyId,
            threadId: msg.threadId,
            messageId: out.id,
            type: 'processed',
            detail: { agent: agent.name, decision: evaluation.decision, autoSend, flags: flags.map((f) => f.code), mode: automation.mode, proforma: proforma?.number ?? null },
          },
        });
        return out;
      });

      // sendInline=false (Workbench komut satırı aracı): onaylı yanıt kuyrukta kalır, sunucunun döngüsü gönderir
      if (autoSend && saved.status === 'approved' && sendInline) return { draftId: saved.id, decision: evaluation.decision, autoSend, flags, proforma: proforma?.number ?? null, send: await sendDraft(saved.id) };
      return { draftId: saved.id, decision: evaluation.decision, autoSend, flags, proforma: proforma?.number ?? null };
    } catch (err) {
      if (err?.pending) {
        // AI adımı kuyruk tabanlı sağlayıcıda (Claude Workbench) bekliyor: hata değil. E-posta deneme hakkı harcamadan
        // "received" durumuna döner; cevap gelince kaldığı adımdan sürer. Oluşturulmuş proforma korunur.
        await db.emailMessage.update({
          where: { id },
          data: {
            status: 'received',
            attempts: Math.max(0, msg.attempts - 1),
            lastError: null,
            nextAttemptAt: new Date(Date.now() + 60_000),
            ai: { agent: agent.name, pending: err.task ?? null, jobId: err.jobId ?? null, pendingProformaId: createdProformaId ?? msg.ai?.pendingProformaId ?? null },
          },
        });
        if (err.created) await event({ companyId: msg.companyId, threadId: msg.threadId, messageId: id, type: 'ai_pending', detail: { agent: agent.name, task: err.task, jobId: err.jobId } });
        return { pending: true, task: err.task ?? null, jobId: err.jobId ?? null };
      }
      // Taslak kaydedilemediyse bu denemede üretilen proforma sahipsiz kalmasın (yeniden denemede yenisi üretilir)
      if (createdProformaId) await voidProforma(msg.companyId, createdProformaId).catch(() => {});
      const attempts = msg.attempts;
      // Kalıcı hata (ör. modelin reddetmesi, token sınırı): aynı ücretli istek tekrar denenmez
      const dead = attempts >= MAX_ATTEMPTS || err?.retryable === false;
      const message = str(err?.message || 'Bilinmeyen hata', 500);
      await db.emailMessage.update({ where: { id }, data: { status: 'failed', lastError: message, nextAttemptAt: dead ? null : backoff(attempts) } });
      await db.emailThread.update({ where: { id: msg.threadId }, data: { status: 'error' } });
      await event({ companyId: msg.companyId, threadId: msg.threadId, messageId: id, type: 'process_failed', detail: { attempts, error: message, willRetry: !dead } });
      log(`[e-posta] İşlenemedi (firma ${msg.companyId}, mesaj ${id}, deneme ${attempts}): ${message}`);
      return { error: message, willRetry: !dead };
    }
  }

  // ---- 2) Gönder ----
  async function sendDraft(id) {
    const claim = await db.emailMessage.updateMany({
      where: { id, direction: 'outbound', status: { in: ['approved', 'send_failed'] }, attempts: { lt: MAX_ATTEMPTS } },
      data: { status: 'sending', attempts: { increment: 1 } },
    });
    if (!claim.count) {
      const cur = await db.emailMessage.findUnique({ where: { id }, select: { status: true } });
      return { skipped: true, status: cur?.status };
    }
    const d = await db.emailMessage.findUniqueOrThrow({ where: { id } });
    const mailbox = await db.companyMailbox.findUnique({ where: { companyId: d.companyId } });
    const proforma = d.proformaId ? await db.proforma.findFirst({ where: { id: d.proformaId, companyId: d.companyId } }) : null;
    try {
      const attachments = proforma ? [{ filename: `Proforma-${proforma.number}.pdf`, content: Buffer.from(proforma.pdf), contentType: 'application/pdf' }] : [];
      const r = await transport.send(mailbox, {
        to: d.toAddress,
        subject: d.subject,
        text: d.textBody,
        messageId: d.messageId,
        inReplyTo: d.inReplyTo,
        references: d.references,
        externalThreadId: d.externalThreadId,
        attachments,
      });
      const thread = await db.emailThread.findUnique({ where: { id: d.threadId }, select: { decision: true } });
      const stage = proforma ? 'proforma_sent' : !d.approvedByUserId && thread?.decision === 'fulfillable' ? 'auto_replied' : 'awaiting_customer';
      await db.$transaction([
        db.emailMessage.update({
          where: { id },
          data: {
            status: 'sent',
            sentAt: new Date(),
            providerMessageId: r.providerMessageId,
            deliveryMode: r.mode,
            externalId: r.externalId ?? null,
            externalThreadId: r.externalThreadId ?? d.externalThreadId,
            fromAddress: mailbox?.emailAddress ?? d.fromAddress,
            nextAttemptAt: null,
            lastError: null,
          },
        }),
        db.emailThread.update({ where: { id: d.threadId }, data: { status: stage, lastMessageAt: new Date() } }),
        ...(proforma ? [db.proforma.update({ where: { id: proforma.id }, data: { status: 'sent', sentAt: new Date() } })] : []),
        db.emailEvent.create({ data: { companyId: d.companyId, threadId: d.threadId, messageId: id, type: 'sent', detail: { mode: r.mode, to: d.toAddress, proforma: proforma?.number ?? null, auto: !d.approvedByUserId } } }),
      ]);
      return { status: 'sent', mode: r.mode, proforma: proforma?.number ?? null };
    } catch (err) {
      const retry = err?.retryable !== false && d.attempts < MAX_ATTEMPTS;
      const message = str(err?.message || 'Gönderilemedi', 500);
      await db.$transaction([
        db.emailMessage.update({ where: { id }, data: { status: 'send_failed', lastError: message, nextAttemptAt: retry ? backoff(d.attempts) : null } }),
        db.emailThread.update({ where: { id: d.threadId }, data: { status: 'error' } }),
        db.emailEvent.create({ data: { companyId: d.companyId, threadId: d.threadId, messageId: id, type: 'send_failed', detail: { attempts: d.attempts, error: message, willRetry: retry } } }),
      ]);
      log(`[e-posta] Gönderilemedi (firma ${d.companyId}, taslak ${id}, deneme ${d.attempts}): ${message}`);
      return { status: 'send_failed', error: message, willRetry: retry };
    }
  }

  // ---- 3) Yetkili işlemleri (companyId her sorguda) ----
  const findDraft = (companyId, id) => db.emailMessage.findFirst({ where: { id, companyId, direction: 'outbound' } });
  const voidProforma = (companyId, proformaId) =>
    proformaId ? db.proforma.updateMany({ where: { id: proformaId, companyId, status: 'draft' }, data: { status: 'void' } }) : null;

  async function updateDraft(companyId, id, userId, { subject, body }) {
    const d = await findDraft(companyId, id);
    if (!d) return null;
    if (!['pending_approval', 'send_failed'].includes(d.status)) return { conflict: d.status };
    const context = await buildCompanyAiContext(db, companyId);
    const thread = await db.emailThread.findFirst({ where: { id: d.threadId, companyId } });
    const inbound = d.sourceMessageId ? await db.emailMessage.findFirst({ where: { id: d.sourceMessageId, companyId } }) : null;
    const evaluation = thread?.evaluation || {};
    const flags = reviewReply({
      result: {
        intent: thread?.request?.intent,
        matchedProducts: (evaluation.items || []).filter((i) => i.productId).map((i) => ({ productId: i.productId, requestedText: i.requestedText, quantity: i.quantity })),
        quotedPrices: (evaluation.quote?.lines || []).map((l) => ({ productId: l.productId, unitPrice: l.unitPrice, currency: l.currency })),
        needsHuman: false,
        confidence: 1,
        reply: { subject, body },
      },
      context,
      inbound: inbound ?? { subject: '', textBody: '' },
    });
    const updated = await db.emailMessage.update({ where: { id }, data: { subject, textBody: body, flags } });
    await event({ companyId, threadId: d.threadId, messageId: id, actorUserId: userId, type: 'edited', detail: { flags: flags.map((f) => f.code) } });
    return { draft: updated };
  }

  async function approveDraft(companyId, id, userId) {
    const d = await findDraft(companyId, id);
    if (!d) return null;
    const { count } = await db.emailMessage.updateMany({
      where: { id, companyId, status: { in: ['pending_approval', 'send_failed'] } },
      data: { status: 'approved', approvedByUserId: userId, approvedAt: new Date(), attempts: 0, nextAttemptAt: new Date() },
    });
    if (!count) return { conflict: d.status };
    await event({ companyId, threadId: d.threadId, messageId: id, actorUserId: userId, type: 'approved', detail: { flags: (d.flags || []).map((f) => f.code) } });
    return { send: await sendDraft(id) };
  }

  async function rejectDraft(companyId, id, userId) {
    const d = await findDraft(companyId, id);
    if (!d) return null;
    const { count } = await db.emailMessage.updateMany({ where: { id, companyId, status: { in: ['pending_approval', 'send_failed'] } }, data: { status: 'rejected', nextAttemptAt: null } });
    if (!count) return { conflict: d.status };
    await voidProforma(companyId, d.proformaId);
    await db.emailThread.update({ where: { id: d.threadId }, data: { status: 'awaiting_approval' } });
    await event({ companyId, threadId: d.threadId, messageId: id, actorUserId: userId, type: 'rejected' });
    return { ok: true };
  }

  /** Yetkili proforma oluşturur (ör. navlun bedelini girerek). Mevcut taslağa eklenir; eski taslak proforması iptal edilir. */
  async function createManualProforma(companyId, draftId, userId, { freight = null } = {}) {
    const d = await findDraft(companyId, draftId);
    if (!d) return null;
    if (!['pending_approval', 'send_failed'].includes(d.status)) return { conflict: d.status };
    const thread = await db.emailThread.findFirst({ where: { id: d.threadId, companyId } });
    if (!thread?.request || !thread?.evaluation) return { reasons: ['Talep henüz değerlendirilmemiş'] };
    const r = await makeProforma({ companyId, threadId: thread.id, request: thread.request, evaluation: thread.evaluation, customerEmail: d.toAddress, freight, userId });
    if (!r.proforma) return { reasons: r.reasons };
    await voidProforma(companyId, d.proformaId);
    const flags = (d.flags || []).filter((f) => f.code !== 'proforma_missing_data');
    await db.emailMessage.update({ where: { id: d.id }, data: { proformaId: r.proforma.id, flags } });
    await event({ companyId, threadId: thread.id, messageId: d.id, actorUserId: userId, type: 'proforma_created', detail: { number: r.proforma.number, freight } });
    return { proforma: r.proforma };
  }

  async function completeThread(companyId, threadId, userId) {
    const { count } = await db.emailThread.updateMany({ where: { id: threadId, companyId }, data: { status: 'completed', completedAt: new Date() } });
    if (!count) return null;
    await event({ companyId, threadId, actorUserId: userId, type: 'completed' });
    return { ok: true };
  }

  /** Gelen mesajı yeniden işle. Gönderilmiş yanıt varsa yapılmaz. */
  async function reprocess(companyId, inboundId, userId) {
    const msg = await db.emailMessage.findFirst({ where: { id: inboundId, companyId, direction: 'inbound' } });
    if (!msg) return null;
    if (!agent) return { conflict: 'AI yapılandırılmadı' };
    const draft = await db.emailMessage.findUnique({ where: { sourceMessageId: msg.id } });
    if (draft && ['sent', 'sending', 'approved'].includes(draft.status)) return { conflict: draft.status };
    if (draft) {
      await voidProforma(companyId, draft.proformaId);
      await db.emailMessage.delete({ where: { id: draft.id } });
    }
    if (msg.ai?.pendingProformaId) await voidProforma(companyId, msg.ai.pendingProformaId);
    await agent.forget?.(msg.id); // kuyruk tabanlı sağlayıcı: önceki cevaplar kullanılmaz, adımlar yeniden sorulur
    await db.emailMessage.update({ where: { id: msg.id }, data: { status: 'received', attempts: 0, nextAttemptAt: new Date(), lastError: null } });
    await event({ companyId, threadId: msg.threadId, messageId: msg.id, actorUserId: userId, type: 'reprocess' });
    return { result: await processInbound(msg.id) };
  }

  // ---- 4) Zamanı gelen işler (arka plan döngüsü) ----
  async function runDue({ companyId, limit = 20 } = {}) {
    const t = new Date();
    const scope = companyId ? { companyId } : {};
    const stats = { processed: 0, sent: 0 };
    if (agent) {
      // İşlenirken süreç durmuş (yeniden başlatma / çökme) e-postalar: tekrar denenmek üzere geri al
      await db.emailMessage.updateMany({
        where: { ...scope, direction: 'inbound', status: 'processing', updatedAt: { lt: new Date(t.getTime() - STUCK_PROCESSING_MS) } },
        data: { status: 'failed', lastError: 'İşlem yarıda kaldı (sunucu yeniden başlatıldı); tekrar deneniyor.', nextAttemptAt: t },
      });
      const inbound = await db.emailMessage.findMany({
        where: { ...scope, direction: 'inbound', status: { in: ['received', 'failed'] }, attempts: { lt: MAX_ATTEMPTS }, nextAttemptAt: { lte: t } },
        orderBy: { createdAt: 'asc' },
        take: limit,
        select: { id: true, companyId: true },
      });
      const enabled = new Map();
      for (const m of inbound) {
        if (!enabled.has(m.companyId)) enabled.set(m.companyId, (await automationOf(db, m.companyId)).processingEnabled);
        if (!enabled.get(m.companyId)) continue;
        await processInbound(m.id);
        stats.processed++;
      }
    }
    const outbound = await db.emailMessage.findMany({
      where: { ...scope, direction: 'outbound', status: { in: ['approved', 'send_failed'] }, attempts: { lt: MAX_ATTEMPTS }, nextAttemptAt: { lte: t } },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    for (const d of outbound) {
      const r = await sendDraft(d.id);
      if (r.status === 'sent') stats.sent++;
    }
    return stats;
  }

  return { processInbound, sendDraft, updateDraft, approveDraft, rejectDraft, createManualProforma, completeThread, reprocess, runDue, aiConfigured: Boolean(agent) };
}

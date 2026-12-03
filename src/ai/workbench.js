// ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// GEÇİCİ DEMO — Claude Workbench
//
// AI_PROVIDER=workbench iken (OpenAI / Claude API kodu yerinde kalır ama kullanılmaz) ücretli API'ye gitmeden, gerçek satış iş akışını göstermek için: AI gereken her adım (talep çıkarımı,
// yanıt metni) veritabanındaki ai_jobs kuyruğuna şifreli yazılır; geliştirici oturumundaki Claude
// `npm run workbench` komutuyla işi okur, şemaya uyan JSON'u geri verir. Akışın geri kalanı (envanter kararı,
// proforma, güvenlik kontrolü, onay) üretimdeki kodun aynısıdır.
//
// Sınırlar (bilerek):
//   - Yalnızca NODE_ENV=development + APP_URL localhost iken seçilir; canlı ortamda hiçbir koşulda devreye girmez.
//   - Gönderim, üretimdekiyle aynı kurallarla firmanın otomasyon moduna göre yapılır (manuel onay / otomatik).
//     Otomatik modda yalnızca envantere uygun ve tüm kontrollerden geçen yanıtlar gider; gerisi onaya düşer.
//   - Uygulama arayüzünde Workbench / demo bilgisi gösterilmez.
//   - Kuyruk veritabanında kalıcıdır: Workbench oturumu durursa / çökerse işler kaybolmaz, sonra kaldığı yerden sürer.
//   - Aynı e-posta + adım + istem için tek iş (tekil anahtar); bir iş yalnızca bir kez cevaplanabilir (koşullu güncelleme).
//
// Kaldırmak için: bu dosya, scripts/ai-workbench.js, test/workbench.test.js, src/ai/select.js içindeki Workbench dalı,
// package.json → workbench betiği ve AiJob modeli (+ ai_jobs tablosunu silen bir migration).
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createSalesAgent, TASK_SCHEMAS } from '../mail/responder.js';
import { STUCK_PROCESSING_MS } from '../mail/service.js';

export const WORKBENCH_AGENT = 'claude-workbench';

/** AI adımı Workbench kuyruğunda bekliyor — hata değil; e-posta "received" durumunda deneme hakkı harcamadan bekler. */
export class AiPendingError extends Error {
  constructor({ task, jobId, created }) {
    super(`AI adımı Claude Workbench kuyruğunda bekliyor (${task}).`);
    this.name = 'AiPendingError';
    this.pending = true;
    this.task = task;
    this.jobId = jobId;
    this.created = created;
  }
}

const aad = (companyId, id) => `ai-job:${companyId}:${id}`;
const flatten = (system) => (Array.isArray(system) ? system.map((b) => b.text).join('\n\n') : String(system ?? ''));
const promptHash = (task, system, user) => createHash('sha256').update(JSON.stringify({ task, system, user })).digest('hex');
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Workbench yalnızca yerel geliştirme ortamında kullanılabilir. AI_WORKBENCH=off ile kapatılabilir. */
export function workbenchAllowed({ config, env = process.env }) {
  if (!config || config.isProduction || config.env !== 'development') return false;
  if (String(env.AI_WORKBENCH ?? '').trim().toLowerCase() === 'off') return false;
  try {
    return LOCAL_HOSTS.has(new URL(config.appUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Kuyruk tabanlı satış temsilcisi.
 * @param {{ db: any, cipher: { encrypt: Function, decrypt: Function } }} deps
 */
export function createWorkbenchAgent({ db, cipher }) {
  if (!cipher) throw new Error('Claude Workbench için DATA_ENCRYPTION_KEY gerekli (kuyruk şifreli saklanır).');

  async function structured({ task, system, user, schema, ref }) {
    const { companyId, messageId } = ref || {};
    if (!companyId || !messageId) throw new Error('Workbench: iş kimliği (firma / e-posta) eksik.');
    const sys = flatten(system);
    const inputHash = promptHash(task, sys, user);

    // İstem değiştiyse (ör. ürün / koşul güncellendi) aynı adımın eski işi geçersizdir; eski cevap kullanılmaz.
    await db.aiJob.updateMany({ where: { messageId, task, status: { in: ['pending', 'done'] }, inputHash: { not: inputHash } }, data: { status: 'superseded' } });

    const job = await db.aiJob.findUnique({ where: { messageId_task_inputHash: { messageId, task, inputHash } } });
    if (job?.status === 'done') {
      const out = schema.safeParse(cipher.decrypt(job.output, aad(job.companyId, job.id)));
      if (out.success) return out.data;
      // Kayıt şemaya uymuyorsa (ör. şema değişti) yeniden sorulur — aşağıda kuyruğa geri alınır.
    }
    if (job?.status === 'pending') throw new AiPendingError({ task, jobId: job.id, created: false });
    if (job?.status === 'failed') {
      // Workbench bu adımı reddetti: e-posta "işlenemedi" olur (hata görünür), bir sonraki denemede iş yeniden kuyruğa girer.
      await db.aiJob.updateMany({ where: { id: job.id, status: 'failed' }, data: { status: 'superseded' } });
      throw new Error(`Claude Workbench bu adımı tamamlamadı: ${job.error || 'neden belirtilmedi'}`);
    }

    const payload = { system: sys, user };
    if (job) {
      // superseded (yeniden işle / yeniden deneme) veya bozuk kayıt → aynı kaydı tekrar beklemeye al
      const { count } = await db.aiJob.updateMany({
        where: { id: job.id, status: job.status },
        data: { status: 'pending', input: cipher.encrypt(payload, aad(companyId, job.id)), output: null, error: null, submitAttempts: 0, completedAt: null },
      });
      throw new AiPendingError({ task, jobId: job.id, created: count > 0 });
    }
    const id = randomUUID();
    try {
      await db.aiJob.create({ data: { id, companyId, messageId, task, inputHash, input: cipher.encrypt(payload, aad(companyId, id)) } });
    } catch (err) {
      if (err?.code === 'P2002') throw new AiPendingError({ task, jobId: null, created: false }); // aynı anda oluşturulmuş
      throw err;
    }
    throw new AiPendingError({ task, jobId: id, created: true });
  }

  /** "Yeniden işle": bu e-postanın önceki Workbench cevapları kullanılmaz, adımlar yeniden sorulur. */
  async function forget(messageId) {
    await db.aiJob.updateMany({ where: { messageId, status: { in: ['pending', 'done', 'failed'] } }, data: { status: 'superseded' } });
  }

  return createSalesAgent({ name: WORKBENCH_AGENT, structured, forget });
}

// ---- Komut satırı aracının (scripts/ai-workbench.js) kullandığı kuyruk işlemleri ----------------------------

const issuesText = (issues) =>
  issues
    .slice(0, 20)
    .map((i) => `${i.path.join('.') || '(kök)'}: ${i.message}`)
    .join('; ');

/** @param {{ db: any, cipher: any, now?: () => Date }} deps */
export function createWorkbenchQueue({ db, cipher, now = () => new Date() }) {
  const meta = (j) => ({
    id: j.id,
    task: j.task,
    status: j.status,
    createdAt: j.createdAt,
    submitAttempts: j.submitAttempts,
    error: j.error,
    company: j.company?.name || j.companyId,
    messageId: j.messageId,
    from: j.message?.fromAddress ?? null,
    subject: j.message?.subject ?? null,
  });
  const include = { company: { select: { name: true } }, message: { select: { fromAddress: true, subject: true } } };

  /** İşlenirken süreci durmuş (çökme) Workbench e-postalarını yeniden sıraya alır. */
  async function recoverStuck() {
    const { count } = await db.emailMessage.updateMany({
      where: { direction: 'inbound', status: 'processing', updatedAt: { lt: new Date(now().getTime() - STUCK_PROCESSING_MS) }, aiJobs: { some: {} } },
      data: { status: 'received', nextAttemptAt: now() },
    });
    return count;
  }

  async function stats() {
    const rows = await db.aiJob.groupBy({ by: ['status'], _count: { _all: true } });
    return Object.fromEntries(rows.map((r) => [r.status, r._count._all]));
  }

  async function list({ status = 'pending', limit = 50 } = {}) {
    const rows = await db.aiJob.findMany({ where: { status }, orderBy: { createdAt: 'asc' }, take: limit, include });
    return rows.map(meta);
  }

  /** İşin tam istemi (kurallar + firma verisi + e-posta) ve beklenen JSON şeması. */
  async function show(id) {
    const j = await db.aiJob.findUnique({ where: { id }, include });
    if (!j) return null;
    const input = cipher.decrypt(j.input, aad(j.companyId, j.id));
    return { ...meta(j), system: input.system, user: input.user, jsonSchema: z.toJSONSchema(TASK_SCHEMAS[j.task]) };
  }

  async function next() {
    const j = await db.aiJob.findFirst({ where: { status: 'pending' }, orderBy: { createdAt: 'asc' }, select: { id: true } });
    return j ? show(j.id) : null;
  }

  /**
   * Cevabı şemayla doğrular ve işi tamamlar. Yalnızca "pending" iş, yalnızca bir kez cevaplanabilir.
   * @returns {Promise<{ ok: true, messageId: string, task: string } | { ok: false, error: 'not_found'|'not_pending'|'invalid', status?: string, issues?: string }>}
   */
  async function submit(id, value) {
    const j = await db.aiJob.findUnique({ where: { id } });
    if (!j) return { ok: false, error: 'not_found' };
    if (j.status !== 'pending') return { ok: false, error: 'not_pending', status: j.status };
    const parsed = TASK_SCHEMAS[j.task].safeParse(value);
    if (!parsed.success) {
      const issues = issuesText(parsed.error.issues);
      await db.aiJob.updateMany({ where: { id, status: 'pending' }, data: { submitAttempts: { increment: 1 }, error: `Şemaya uymayan cevap reddedildi: ${issues}`.slice(0, 1000) } });
      return { ok: false, error: 'invalid', issues };
    }
    const done = await db.$transaction(async (tx) => {
      const r = await tx.aiJob.updateMany({
        where: { id, status: 'pending', inputHash: j.inputHash },
        data: { status: 'done', output: cipher.encrypt(parsed.data, aad(j.companyId, j.id)), error: null, completedAt: now() },
      });
      if (!r.count) return false;
      // E-posta bir sonraki turda (veya komut satırı aracı tarafından hemen) kaldığı adımdan sürer.
      await tx.emailMessage.updateMany({ where: { id: j.messageId, status: { in: ['received', 'failed'] } }, data: { nextAttemptAt: now() } });
      await tx.emailEvent.create({ data: { companyId: j.companyId, messageId: j.messageId, type: 'workbench_answered', detail: { task: j.task, jobId: j.id } } });
      return true;
    });
    if (!done) return { ok: false, error: 'not_pending', status: (await db.aiJob.findUnique({ where: { id }, select: { status: true } }))?.status };
    return { ok: true, messageId: j.messageId, task: j.task };
  }

  /** Workbench bu adımı tamamlayamıyorsa: e-posta "işlenemedi" olur, bekleme süresinden sonra otomatik yeniden denenir. */
  async function fail(id, reason) {
    const j = await db.aiJob.findUnique({ where: { id } });
    if (!j) return { ok: false, error: 'not_found' };
    const { count } = await db.aiJob.updateMany({ where: { id, status: 'pending' }, data: { status: 'failed', error: String(reason || 'neden belirtilmedi').slice(0, 500) } });
    if (!count) return { ok: false, error: 'not_pending', status: j.status };
    await db.emailMessage.updateMany({ where: { id: j.messageId, status: { in: ['received', 'failed'] } }, data: { nextAttemptAt: now() } });
    return { ok: true, messageId: j.messageId };
  }

  return { recoverStuck, stats, list, show, next, submit, fail };
}

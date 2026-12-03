// ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// GEÇİCİ DEMO — Claude Workbench komut satırı aracı (yalnızca yerel geliştirme; canlı ortamda çalışmaz).
//
//   npm run workbench -- status              kuyruk özeti (+ yarıda kalan e-postaları kurtarır)
//   npm run workbench -- list                bekleyen işler
//   npm run workbench -- next                sıradaki işin tam istemi + beklenen JSON şeması
//   npm run workbench -- show <işId>         belirli bir işin istemi
//   npm run workbench -- answer <işId> <dosya.json | ->
//                                            cevabı şemayla doğrular, kaydeder ve e-postayı hemen sonraki adıma taşır
//   npm run workbench -- fail <işId> "neden" adımı tamamlamadan bırakır (e-posta hata gösterir, sonra yeniden denenir)
//
// Güvenlik: API anahtarı okunmaz / yazdırılmaz. İstem yalnızca bu bilgisayarda çözülür; banka bilgisi içermez.
// Bu araç e-posta GÖNDERMEZ. Otomatik moda uygun yanıtlar "onaylandı" olarak sıraya girer ve sunucu (Gmail ile) gönderir;
// diğerleri "Onay bekliyor" durumunda kalır.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  process.loadEnvFile(path.join(rootDir, '.env'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
}

const { loadConfig } = await import('../src/config.js');
const { createDb, connectDb } = await import('../src/db.js');
const { createDataCipher } = await import('../src/data-crypto.js');
const { createMailService } = await import('../src/mail/service.js');
const { createWorkbenchAgent, createWorkbenchQueue, workbenchAllowed } = await import('../src/ai/workbench.js');

const [cmd = 'status', ...args] = process.argv.slice(2);
const fail = (msg, code = 1) => {
  console.error(msg);
  process.exitCode = code;
};

const config = loadConfig(process.env, rootDir);
if (!workbenchAllowed({ config })) {
  console.error('Claude Workbench yalnızca yerel geliştirme ortamında (NODE_ENV=development, APP_URL localhost) kullanılabilir.');
  process.exit(2);
}
if (!config.dataEncryptionKey) {
  console.error('DATA_ENCRYPTION_KEY tanımlı değil; Workbench kuyruğu şifreli olduğu için okunamaz.');
  process.exit(2);
}

const db = await createDb(config.databaseUrl);
await connectDb(db, { retries: 1 });
const cipher = createDataCipher(config.dataEncryptionKey);
const queue = createWorkbenchQueue({ db, cipher });

const fmt = (d) => new Date(d).toLocaleString('tr-TR', { dateStyle: 'short', timeStyle: 'short' });
const line = (j) => `${j.id}  ${j.task.padEnd(7)}  ${fmt(j.createdAt)}  ${j.company}  ·  ${(j.subject || '').slice(0, 60)}${j.submitAttempts ? `  (reddedilen cevap: ${j.submitAttempts})` : ''}`;

function printJob(j) {
  console.log(`=== İŞ ${j.id} ===`);
  console.log(`görev: ${j.task}   firma: ${j.company}   e-posta: ${j.messageId}   oluşturuldu: ${fmt(j.createdAt)}   durum: ${j.status}`);
  if (j.error) console.log(`son hata: ${j.error}`);
  console.log('\n=== SYSTEM ===\n' + j.system);
  console.log('\n=== USER ===\n' + j.user);
  console.log('\n=== BEKLENEN JSON ŞEMASI ===\n' + JSON.stringify(j.jsonSchema));
  console.log(`\nCevap: npm run workbench -- answer ${j.id} <dosya.json>`);
}

/** Cevaptan sonra e-postayı bu süreçte hemen sürdürür (sunucu da aynı anda denerse koşullu sahiplenme tek işlem bırakır). */
async function continueMessage(messageId) {
  const mail = createMailService({
    db,
    agent: createWorkbenchAgent({ db, cipher }),
    cipher,
    transport: {
      async send() {
        const err = new Error('Workbench aracı e-posta göndermez.');
        err.retryable = false;
        throw err;
      },
    },
    log: (m) => console.error(m),
    sendInline: false, // gönderim yalnızca sunucuda (posta kutusu bağlantısı orada)
  });
  const r = await mail.processInbound(messageId);
  if (r.pending) console.log(`→ Sıradaki adım kuyrukta: ${r.task} · iş ${r.jobId ?? '(mevcut)'}`);
  else if (r.draftId && r.autoSend) console.log(`→ Otomatik gönderime uygun: yanıt sıraya alındı, sunucu bir dakika içinde gönderir (karar: ${r.decision}${r.proforma ? `, proforma ${r.proforma}` : ''}).`);
  else if (r.draftId) console.log(`→ Taslak hazır: "Onay bekliyor" (karar: ${r.decision}${r.proforma ? `, proforma ${r.proforma}` : ''}; uyarılar: ${r.flags.map((f) => f.code).join(', ') || '-'})`);
  else if (r.analyzedOnly) console.log(`→ Yanıt gerekmiyor; yalnızca analiz edildi (karar: ${r.decision}).`);
  else if (r.error) console.log(`→ İşlenemedi: ${r.error}${r.willRetry ? ' (otomatik yeniden denenecek)' : ''}`);
  else if (r.skipped) console.log('→ E-posta şu anda sunucu tarafından işleniyor; birkaç saniye sonra `list` ile kontrol edin.');
}

try {
  switch (cmd) {
    case 'status': {
      const recovered = await queue.recoverStuck();
      const s = await queue.stats();
      console.log(`Claude Workbench kuyruğu — bekleyen: ${s.pending ?? 0}, tamamlanan: ${s.done ?? 0}, başarısız: ${s.failed ?? 0}, geçersiz kılınan: ${s.superseded ?? 0}`);
      if (recovered) console.log(`Yarıda kalan ${recovered} e-posta yeniden sıraya alındı.`);
      break;
    }
    case 'list': {
      await queue.recoverStuck();
      const rows = await queue.list({ status: args[0] || 'pending' });
      if (!rows.length) console.log('Bekleyen iş yok.');
      for (const j of rows) console.log(line(j));
      break;
    }
    case 'next': {
      await queue.recoverStuck();
      const j = await queue.next();
      if (!j) console.log('Bekleyen iş yok.');
      else printJob(j);
      break;
    }
    case 'show': {
      if (!args[0]) throw new Error('Kullanım: show <işId>');
      const j = await queue.show(args[0]);
      if (!j) fail('İş bulunamadı.');
      else printJob(j);
      break;
    }
    case 'answer': {
      const [id, file] = args;
      if (!id || !file) throw new Error('Kullanım: answer <işId> <dosya.json | ->');
      let value;
      try {
        value = JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'));
      } catch (err) {
        fail(`Cevap okunamadı / geçerli JSON değil: ${err.message}`);
        break;
      }
      const r = await queue.submit(id, value);
      if (!r.ok) {
        if (r.error === 'invalid') fail(`Cevap şemaya uymuyor; iş beklemede kaldı. Sorunlar: ${r.issues}`);
        else if (r.error === 'not_pending') fail(`İş artık beklemede değil (durum: ${r.status}). Güncel işler için: list`);
        else fail('İş bulunamadı.');
        break;
      }
      console.log(`✓ Cevap kaydedildi (${r.task}).`);
      await continueMessage(r.messageId);
      break;
    }
    case 'fail': {
      const [id, ...reason] = args;
      if (!id) throw new Error('Kullanım: fail <işId> "neden"');
      const r = await queue.fail(id, reason.join(' '));
      if (!r.ok) fail(r.error === 'not_pending' ? `İş beklemede değil (durum: ${r.status}).` : 'İş bulunamadı.');
      else {
        console.log('İş başarısız olarak işaretlendi; e-posta hata gösterecek ve beklemeden sonra yeniden denenecek.');
        await continueMessage(r.messageId);
      }
      break;
    }
    default:
      fail(`Bilinmeyen komut: ${cmd}. Komutlar: status | list | next | show <id> | answer <id> <dosya> | fail <id> "neden"`, 2);
  }
} catch (err) {
  fail(err.message);
} finally {
  await db.$disconnect().catch(() => {});
}

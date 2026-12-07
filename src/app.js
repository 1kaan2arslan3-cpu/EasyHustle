// Express uygulaması. Sunucuyu başlatma server.js'te; testler createApp'i doğrudan kullanır.
//
// Sorumluluk ayrımı:
//   public/        → frontend (statik dosyalar; derleme yok)
//   src/routes/    → API uçları (yalnızca JSON döner)
//   src/*.js       → yapılandırma, veritabanı, kimlik doğrulama, e-posta, AI servisleri
import express from 'express';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { loadUser, sessionCookie } from './auth.js';
import { cors, trustedOriginsOnly } from './cors.js';
import { errorBody, errorHandler, notFound } from './http.js';
import { aiRouter } from './routes/ai.js';
import { authRouter } from './routes/auth.js';
import { companyRouter } from './routes/company.js';
import { spreadsheetRouter } from './routes/spreadsheet.js';
import { createImporter } from './spreadsheet/importer.js';
import { reportsRouter } from './routes/reports.js';
import { createOrderService } from './orders/service.js';
import { createDataCipher } from './data-crypto.js';
import { selectSalesAgent } from './ai/select.js';
import { isAiConfigured, parseStructured } from './ai.js';
import { createSpreadsheetAI } from './ai/spreadsheet.js';
import { microsoftRouter } from './routes/microsoft.js';
import { createMicrosoftClient } from './integrations/microsoft/graph.js';
import { createMicrosoftService } from './integrations/microsoft/service.js';
import { createGmailClient } from './mail/gmail.js';
import { createMailService } from './mail/service.js';
import { createMailTransport, testSmtp } from './mail/transport.js';
import { createMailWorker } from './mail/worker.js';
import { testImap } from './mail/imap.js';
import { mailRouter } from './routes/mail.js';
import { dataRouter } from './routes/data.js';
import { healthRouter } from './routes/health.js';
import { createVerificationService } from './verification.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * @param {object} deps
 * @param {import('./db.js').Db} deps.db
 * @param {ReturnType<typeof import('./email/service.js').createEmailService>} deps.email
 * @param {ReturnType<import('./config.js').loadConfig>} deps.config
 * @param {{ auth?: number, send?: number, resend?: number, resendCooldownSeconds?: number, loginPerAccount?: number, ai?: number, imports?: number, exports?: number }} [deps.limits]
 *        auth/send: IP başına 15 dakikada; resend: kullanıcı başına saatte; resendCooldownSeconds: iki gönderim arası bekleme;
 *        loginPerAccount: hesap başına 15 dakikada başarısız giriş; ai: kullanıcı başına 15 dakikada analiz/taslak
 */
export function createApp({ db, email, config, limits = {}, mailDeps = {}, spreadsheetDeps = {} }) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1); // ters vekil (nginx, Render, Railway vb.) arkasında gerçek IP için

  // ---- Genel ara katmanlar ----
  app.use(
    helmet({
      // localhost (http) üzerinde istekleri https'e yükseltmesin
      contentSecurityPolicy: { directives: { upgradeInsecureRequests: config.isProduction ? [] : null } },
    }),
  );
  // gzip / brotli: arayüz dosyaları ~%70, API JSON yanıtları (ürün listesi vb.) benzer oranda küçülür.
  // Önceden sıkıştırılmış içerik (woff2, PDF, xlsx, görseller) türüne göre atlanır.
  app.use(compression());

  // ---- API ----
  const api = express.Router();
  api.use(cors(config.corsOrigins));
  api.use(trustedOriginsOnly(config.corsOrigins));
  api.use(express.json({ limit: '1mb' }));
  api.use(cookieParser());

  // IP başına, 15 dakikalık pencerede istek sınırı. Aşılınca 429 + Retry-After + RateLimit başlıkları.
  const limiter = (limit) =>
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: errorBody(429, 'Çok fazla deneme yapıldı. Lütfen biraz sonra tekrar deneyin.', 'RATE_LIMITED'),
    });

  // Kullanıcı başına, saatlik sınır (doğrulama e-postasını tekrar gönderme). requireAuth'tan sonra çalışır.
  const resendLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: limits.resend ?? 5,
    keyGenerator: (req) => `user:${req.user.id}`,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: errorBody(429, 'Çok fazla doğrulama e-postası istendi. Lütfen bir saat sonra tekrar deneyin.', 'RATE_LIMITED'),
  });

  // Hesap (e-posta) başına başarısız giriş sınırı: farklı IP'lerden tek hesaba dağıtık şifre denemelerini durdurur.
  // Yalnızca başarısız denemeler sayılır; doğru şifreyle girişler sayacı tüketmez.
  const loginAccountLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: limits.loginPerAccount ?? 10,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `login:${typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '-'}`,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: errorBody(429, 'Bu hesap için çok fazla başarısız giriş denemesi yapıldı. Lütfen 15 dakika sonra tekrar deneyin.', 'RATE_LIMITED'),
  });

  // AI uçları: kullanıcı başına (maliyetli çağrıların kötüye kullanımına karşı). requireAuth'tan sonra çalışır.
  const aiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: limits.ai ?? 60,
    keyGenerator: (req) => `ai:${req.user.id}`,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: errorBody(429, 'Çok fazla analiz isteği gönderildi. Lütfen biraz sonra tekrar deneyin.', 'RATE_LIMITED'),
  });

  const cookie = sessionCookie(config);
  const verification = createVerificationService({
    db,
    email,
    ttlHours: config.email.verificationTtlHours,
    cooldownSeconds: limits.resendCooldownSeconds ?? 60,
  });

  api.use(healthRouter({ db, env: config.env })); // oturum gerektirmez, veritabanına yalnızca SELECT 1
  api.use(loadUser(db, cookie.name));
  api.use('/auth', authRouter({ db, email, verification, limiter: limiter(limits.auth ?? 20), resendLimiter, loginAccountLimiter, cookie }));
  const cipher = config.dataEncryptionKey ? createDataCipher(config.dataEncryptionKey) : null;

  // ---- AI satış temsilcisi / e-posta otomasyonu (testler bağımlılıkları mailDeps ile değiştirebilir) ----
  // AI: AI_PROVIDER=workbench → GEÇİCİ Claude Workbench (yalnızca yerel); OPENAI_API_KEY → OpenAI,
  // ANTHROPIC_API_KEY → Claude; hiçbiri yoksa e-postalar işlenmeden bekler (uydurma yanıt üretilmez). Seçim: src/ai/select.js
  const allowSimulation = Boolean(mailDeps.allowSimulation); // yalnızca otomatik testler
  const agent = mailDeps.agent !== undefined ? mailDeps.agent : selectSalesAgent({ config, db, cipher });
  // Ana ekran ("Talebi analiz et") aynı satış temsilcisini kullanır; Workbench (kuyruk) modunda anlık AI yok → kural tabanlı
  const liveAgent = mailDeps.agent !== undefined ? mailDeps.agent : isAiConfigured() ? agent : null;
  api.use(aiRouter({ db, agent: liveAgent, email, verification, aiLimiter, now: mailDeps.now }));
  const gmail =
    mailDeps.gmail ??
    createGmailClient({ clientId: config.google.clientId, clientSecret: config.google.clientSecret, redirectUri: config.google.redirectUri });
  const transport = mailDeps.transport ?? createMailTransport({ cipher, gmail, platformProvider: email.provider?.delivers ? email.provider : null });
  const mail = createMailService({ db, agent, transport, cipher, log: mailDeps.log, now: mailDeps.now });
  const worker = mailDeps.worker ?? createMailWorker({ db, cipher, gmail, mail, intervalMs: config.mailPollSeconds * 1000, sync: mailDeps.sync });
  app.locals.mail = { service: mail, worker, gmail };
  api.use(
    mailRouter({
      db,
      cipher,
      mail,
      worker,
      gmail,
      testers: mailDeps.testers ?? { imap: testImap, smtp: testSmtp },
      allowSimulation,
      isProduction: config.isProduction,
      platformAvailable: Boolean(email.provider?.delivers),
      aiConfigured: Boolean(agent),
      now: mailDeps.now,
    }),
  );

  api.use(companyRouter({ db, cipher }));
  // Excel / CSV içe aktarma (veritabanı tek doğru kaynak; AI'ya bağlı değil)
  // AI tablo asistanı (isteğe bağlı; yoksa Excel özellikleri AI olmadan çalışır). Sağlayıcı: src/ai.js (OpenAI / Claude)
  const sheetAi =
    spreadsheetDeps.ai !== undefined
      ? spreadsheetDeps.ai
      : isAiConfigured()
        ? createSpreadsheetAI({ structured: ({ task, system, user, schema }) => parseStructured({ system, user, schema, name: task }) })
        : null;
  const importer = createImporter({ db });
  api.use(spreadsheetRouter({ db, importer, uploadLimit: limits.imports ?? 30, ai: sheetAi, aiLimiter }));
  // Microsoft OneDrive / Excel (isteğe bağlı; yapılandırılmamışsa uçlar 503 döner)
  const ms = spreadsheetDeps.ms ?? createMicrosoftClient({ ...config.microsoft });
  const msService = cipher ? createMicrosoftService({ db, cipher, ms, importer, now: mailDeps.now }) : null;
  api.use(microsoftRouter({ db, cipher, ms, service: msService }));
  // Dışa aktarma, şablonlar, siparişler (tüm hesaplar backend'de)
  api.use(reportsRouter({ db, orders: createOrderService({ db }), exportLimit: limits.exports ?? 120, now: mailDeps.now, ai: sheetAi, aiLimiter }));
  api.use(dataRouter({ db, email, sendLimiter: limiter(limits.send ?? 30) }));
  api.use(notFound);

  app.use('/api', api);

  // ---- Frontend (statik) ----
  // JS/CSS adları sürümsüz → ETag ile yeniden doğrulanır (yayın sonrası eski kod kalmaz). Yazı tipleri değişmez → uzun önbellek.
  app.use(
    express.static(publicDir, {
      setHeaders(res, file) {
        if (file.endsWith('.woff2')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }),
  );

  app.use(errorHandler(config));
  return app;
}

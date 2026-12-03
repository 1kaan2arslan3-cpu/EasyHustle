// AI sağlayıcı seçimi — satış temsilcisi (src/mail/responder.js) hangi modelle konuştuğunu bilmez.
//
//   AI_PROVIDER=workbench → GEÇİCİ Claude Workbench kuyruğu (yalnızca yerel geliştirme; `npm run workbench`).
//                           OpenAI / Claude API kodu yerinde kalır ama kullanılmaz; anahtar .env'de olsa da istek gitmez.
//   OPENAI_API_KEY varsa  → OpenAI (OPENAI_MODEL, varsayılan gpt-6-luna)
//   ANTHROPIC_API_KEY varsa → Claude
//   AI_PROVIDER=openai|anthropic ikisi birden tanımlıysa hangisinin kullanılacağını belirler.
//   Hiçbiri yoksa → AI yok: e-postalar işlenmeden "Yeni talep" olarak bekler (uydurma yanıt üretilmez).
//
// Başka bir model eklemek için: o sağlayıcı için structured({ task, system, user, schema }) yazılır ve burada
// createSalesAgent({ name, structured }) ile seçilir. Satış temsilcisi, envanter kararı ve kontroller değişmez.
import { resolveAiProvider, wantsWorkbench } from '../ai.js';
import { createClaudeAgent, createOpenAIAgent } from '../mail/responder.js';
import { createWorkbenchAgent, workbenchAllowed } from './workbench.js';

/**
 * @param {{ config?: any, db?: any, cipher?: any, env?: NodeJS.ProcessEnv, log?: Function }} [deps]
 */
export function selectSalesAgent({ config = null, db = null, cipher = null, env = process.env, log = console.log } = {}) {
  if (wantsWorkbench(env)) {
    if (db && cipher && workbenchAllowed({ config, env })) {
      log('AI: Claude Workbench (GEÇİCİ demo) — AI adımları `npm run workbench` ile işlenir; gönderim firmanın otomasyon moduna göre yapılır.');
      return createWorkbenchAgent({ db, cipher });
    }
    // Canlı ortamda / şifreleme anahtarı yokken Workbench açılmaz; ücretli API'ye de sessizce geçilmez.
    log('AI: AI_PROVIDER=workbench yalnızca yerel geliştirmede (NODE_ENV=development, APP_URL localhost, DATA_ENCRYPTION_KEY) çalışır; e-postalar işlenmeden bekleyecek.');
    return null;
  }
  const provider = resolveAiProvider(env);
  if (provider === 'openai') return createOpenAIAgent({ env });
  if (provider === 'anthropic') return createClaudeAgent();
  return null;
}

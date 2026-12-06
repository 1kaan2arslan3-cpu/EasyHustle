// AI satış temsilcisi kalite ölçümü — eval/ai-cases.json'daki örnek e-postalarla talep okuma (extract) ve sistem kararını
// beklenen değerlerle karşılaştırır. Talimat veya model değiştiğinde elle çalıştırılır:
//
//   npm run eval:ai                     tüm örnekler
//   npm run eval:ai -- en-proforma      yalnızca adı verilen örnek(ler)
//
// GERÇEK API çağrısı yapar (ücretli; örnek başına bir istek). E-posta göndermez, veritabanına dokunmaz; sabit örnek katalog
// kullanır (gerçek firma verisi gönderilmez). API anahtarı okunur ama yazdırılmaz.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assessRequest } from '../src/mail/evaluate.js';
import { normalizeRequest } from '../src/mail/service.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const loadCases = () => JSON.parse(readFileSync(path.join(rootDir, 'eval', 'ai-cases.json'), 'utf8'));

/** Beklenen alanları karşılaştırır; yalnızca yazılmış alanlar kontrol edilir. @returns {string[]} hatalar */
export function checkCase(expect, request, evaluation, context) {
  const errors = [];
  const eq = (field, actual, want) => {
    const ok = Array.isArray(want) ? want.includes(actual) : actual === want;
    if (!ok) errors.push(`${field}: beklenen ${JSON.stringify(want)}, gelen ${JSON.stringify(actual)}`);
  };
  for (const key of ['language', 'intent', 'replyNeeded', 'suspicious', 'proformaRequested', 'paymentMethod']) if (key in expect) eq(key, request[key], expect[key]);
  if ('incoterm' in expect) eq('incoterm', request.incoterm ? request.incoterm.toUpperCase() : null, expect.incoterm);
  if ('deadline' in expect) eq('deadline', evaluation.deadline.date, expect.deadline);
  if ('decision' in expect) eq('decision', evaluation.decision, expect.decision);
  if (expect.items) {
    const sku = new Map(context.products.map((p) => [p.id, p.sku]));
    const got = evaluation.items.map((i) => ({ sku: i.productId ? sku.get(i.productId) : null, quantity: i.quantity }));
    const key = (i) => `${i.sku}:${i.quantity}`;
    const want = expect.items.map(key).sort();
    const have = got.map(key).sort();
    if (JSON.stringify(want) !== JSON.stringify(have)) errors.push(`kalemler (sku:miktar): beklenen ${want.join(', ')}, gelen ${have.join(', ') || '-'}`);
  }
  return errors;
}

/**
 * @param {{ agent: { extract: Function }, cases: any[], context: any, log?: Function, now?: Date }} opts
 * @returns {Promise<{ passed: number, total: number, results: { id: string, errors: string[], ms: number }[] }>}
 */
export async function runEval({ agent, cases, context, log = console.log, now = new Date() }) {
  const results = [];
  for (const c of cases) {
    const email = { id: null, companyId: context.companyId, fromAddress: c.email.from, fromName: '', subject: c.email.subject, textBody: c.email.body, receivedAt: now, attachments: [] };
    const t = Date.now();
    let errors;
    try {
      const request = normalizeRequest(await agent.extract({ context, history: [], email }));
      const evaluation = assessRequest({ request, context, email, now });
      errors = checkCase(c.expect, request, evaluation, context);
    } catch (err) {
      errors = [`hata: ${err.message}`];
    }
    const ms = Date.now() - t;
    results.push({ id: c.id, errors, ms });
    log(`${errors.length ? '✖' : '✔'} ${c.id} (${ms} ms)${errors.map((e) => `\n    ${e}`).join('')}`);
  }
  const passed = results.filter((r) => !r.errors.length).length;
  return { passed, total: results.length, results };
}

async function main() {
  try {
    process.loadEnvFile(path.join(rootDir, '.env'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const { resolveAiProvider } = await import('../src/ai.js');
  const { createOpenAIAgent, createClaudeAgent } = await import('../src/mail/responder.js');
  const provider = resolveAiProvider(process.env);
  if (!provider) {
    console.error('AI sağlayıcısı yok (OPENAI_API_KEY / ANTHROPIC_API_KEY tanımlı değil, DEMO_MODE=1 veya AI_PROVIDER=workbench).');
    process.exit(2);
  }
  const agent = provider === 'openai' ? createOpenAIAgent() : createClaudeAgent();
  const { context, cases } = loadCases();
  const only = process.argv.slice(2);
  const selected = only.length ? cases.filter((c) => only.includes(c.id)) : cases;
  const { openAiConfigFromEnv } = await import('../src/ai/openai.js');
  const model = provider === 'openai' ? openAiConfigFromEnv().model : 'Claude';
  console.log(`AI kalite ölçümü: ${selected.length} örnek, sağlayıcı ${provider} (${model})\n`);
  const t = Date.now();
  const { passed, total, results } = await runEval({ agent, cases: selected, context });
  const avg = Math.round(results.reduce((s, r) => s + r.ms, 0) / Math.max(1, total));
  console.log(`\nSonuç: ${passed}/${total} örnek tam doğru · ortalama ${avg} ms · toplam ${Math.round((Date.now() - t) / 1000)} sn`);
  process.exit(passed === total ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();

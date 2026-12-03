// AI sağlayıcıları: OpenAI (OPENAI_API_KEY) veya Anthropic Claude (ANTHROPIC_API_KEY).
// Seçim: AI_PROVIDER=openai|anthropic ile zorlanabilir; yoksa önce OpenAI, sonra Anthropic anahtarı aranır.
// AI_PROVIDER=workbench: API sağlayıcıları kullanılmaz; e-postalar GEÇİCİ Claude Workbench ile işlenir (src/ai/select.js).
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { createOpenAIParser, openAiConfigFromEnv } from './ai/openai.js';

const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';
const EFFORT = process.env.CLAUDE_EFFORT || 'medium';

const client = new Anthropic();

/** AI_PROVIDER=workbench: e-posta AI adımları GEÇİCİ Claude Workbench kuyruğuyla işlenir (src/ai/workbench.js). */
export function wantsWorkbench(env = process.env) {
  return String(env.AI_PROVIDER ?? '').trim().toLowerCase() === 'workbench';
}

/**
 * Anlık (API ile) çalışan AI sağlayıcısı. AI_PROVIDER=workbench iken null döner: OpenAI / Claude API kodu yerinde
 * kalır ama hiçbir yerde çağrılmaz (anahtar .env'de olsa bile ücretli istek gitmez).
 * @returns {'openai' | 'anthropic' | null}
 */
export function resolveAiProvider(env = process.env) {
  if (env.DEMO_MODE === '1') return null;
  if (wantsWorkbench(env)) return null;
  const hasOpenAI = Boolean(String(env.OPENAI_API_KEY ?? '').trim());
  const hasAnthropic = Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
  const pref = String(env.AI_PROVIDER ?? '').trim().toLowerCase();
  if (pref === 'openai') return hasOpenAI ? 'openai' : null;
  if (pref === 'anthropic') return hasAnthropic ? 'anthropic' : null;
  if (hasOpenAI) return 'openai';
  if (hasAnthropic) return 'anthropic';
  return null;
}

/** Etkin sağlayıcı ve model (sunucu başlarken .env yüklendikten sonra okunur). */
export const AI_PROVIDER = resolveAiProvider();
export const MODEL = AI_PROVIDER === 'openai' ? openAiConfigFromEnv().model : CLAUDE_MODEL;

export function isAiConfigured() {
  return Boolean(resolveAiProvider());
}

let openAiParse = null;
/** Etkin sağlayıcıyla yapılandırılmış (zod şemalı) çağrı. */
export async function parseStructured({ system, user, schema, name }) {
  if (resolveAiProvider() === 'openai') {
    openAiParse ??= createOpenAIParser(openAiConfigFromEnv());
    return openAiParse({ system, user, schema, name });
  }
  return parseWithClaude({ system, user, schema });
}

// ---- Şemalar ---------------------------------------------------------------

const AnalysisSchema = z.object({
  customer: z.object({
    company: z.string().nullable().describe('Müşteri firma adı'),
    contactName: z.string().nullable().describe('Talebi gönderen kişinin adı'),
    email: z.string().nullable(),
    country: z.string().nullable().describe('Türkçe ülke adı'),
    city: z.string().nullable(),
  }),
  summary: z.string().describe('Talebin 1-2 cümlelik Türkçe özeti'),
  items: z.array(
    z.object({
      requestedText: z.string().describe('Müşterinin bu kalem için yazdığı ifade'),
      productCode: z.string().nullable().describe('Katalogdaki eşleşen ürün kodu; emin değilsen null'),
      quantity: z.number().nullable().describe('İstenen miktar; belirtilmemişse null'),
      unit: z.string().describe('adet, takım vb.'),
      note: z.string().nullable().describe('Eşleştirme veya kalemle ilgili kısa not'),
    }),
  ),
  incoterm: z.string().nullable().describe('EXW, FCA, FOB, CFR, CIF, DAP vb. Belirtilmemişse null'),
  destination: z.string().nullable().describe('Teslim/varış noktası'),
  paymentTerms: z.string().nullable(),
  deadline: z.string().nullable().describe('Müşterinin istediği teslim tarihi veya süre'),
  urgency: z.enum(['düşük', 'normal', 'yüksek']),
  missingInfo: z.array(z.string()).describe('Teklifi kesinleştirmek için müşteriden istenmesi gereken bilgiler'),
  salesNotes: z.array(z.string()).describe('Satış ekibine öneriler: müşterinin ek soruları, fırsatlar, riskler'),
});

const EmailSchema = z.object({
  subject: z.string(),
  body: z.string(),
});

// ---- Yardımcılar -----------------------------------------------------------

function catalogForPrompt(catalog) {
  return catalog.products
    .map((p) => `- ${p.code}: ${p.name} — ${p.description}. Birim: ${p.unit}. MOQ: ${p.moq}. Termin: ${p.leadTimeDays} gün.`)
    .join('\n');
}

/**
 * Yapılandırılmış (zod şemalı) Claude çağrısı. `system` metin veya metin blokları dizisi olabilir
 * (değişmeyen bloklara cache_control eklenerek önbellekten okunur).
 */
export async function parseWithClaude({ system, user, schema }) {
  const response = await client.beta.messages.parse({
    model: CLAUDE_MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: EFFORT, format: betaZodOutputFormat(schema) },
    system,
    messages: [{ role: 'user', content: user }],
  });

  if (response.stop_reason === 'refusal') {
    throw new Error('Model bu talebi işlemeyi reddetti.');
  }
  if (response.stop_reason === 'max_tokens') {
    throw new Error('Yanıt token sınırına takıldı.');
  }
  if (!response.parsed_output) {
    throw new Error('Model yanıtı beklenen biçimde değil.');
  }
  return response.parsed_output;
}

// ---- Genel API ------------------------------------------------------------

export async function analyzeWithAI(request, catalog) {
  const system = `Sen bir Türk tekstil ihracat firmasının satış asistanısın. Gelen müşteri e-postalarını analiz edip teklif hazırlığı için yapılandırılmış veri çıkarıyorsun.

Firma ürün kataloğu:
${catalogForPrompt(catalog)}

Kurallar:
- Her talep edilen ürünü katalogdaki en uygun ürün koduyla eşleştir. Ebat/model belirsizse veya katalogda yoksa productCode = null yap ve note alanında açıkla.
- Miktarları sayı olarak ver (ör. "12.000" → 12000). Belirtilmemişse null.
- Fiyat üretme veya tahmin etme; fiyatlar sistem tarafından hesaplanır.
- Yalnızca e-postada yazanları kullan, olmayan bilgiyi uydurma.
- missingInfo: teklifi kesinleştirmek için eksik olan bilgiler (miktar, ebat, Incoterm, ödeme koşulu, teslim tarihi gibi).
- salesNotes: müşterinin ek soruları (renk, logo, numune vb.), aciliyet, satış fırsatları.
- Tüm metinleri Türkçe yaz.`;

  const user = `Gönderen: ${request.from || '-'}
Konu: ${request.subject || '-'}

<email>
${request.body}
</email>`;

  const result = await parseStructured({ system, user, schema: AnalysisSchema, name: 'analysis' });
  // Katalogda olmayan kodları temizle
  const codes = new Set(catalog.products.map((p) => p.code));
  for (const item of result.items) {
    if (item.productCode && !codes.has(item.productCode)) item.productCode = null;
  }
  return { ...result, source: 'ai' };
}

export async function draftEmailWithAI({ request, analysis, quote, settings }) {
  const system = `Sen bir Türk ihracat firmasının deneyimli satış temsilcisisin. Müşteriye gönderilecek profesyonel, sıcak ama net bir teklif e-postası yazıyorsun.

Kurallar:
- E-posta Türkçe olsun.
- Fiyatları, miktarları ve toplamları SADECE verilen teklif verisinden al; hiçbir rakamı değiştirme veya yeni rakam ekleme.
- Teklif kalemlerini düz metin olarak okunaklı listele (e-posta istemcilerinde tablo bozulabilir).
- Teslim şekli, ödeme koşulu, termin ve teklif geçerlilik süresini belirt.
- Müşterinin ek sorularına (renk, logo vb.) kısa ve dürüst yanıt ver; bilinmeyen konularda "ayrıca bilgi paylaşacağız" de, söz verme.
- Eksik bilgileri nazikçe sor.
- Miktar belirtilmemiş kalemler MOQ üzerinden fiyatlandırıldıysa bunu belirt.
- İmzayı verilen firma bilgileriyle bitir. Yer tutucu ([...]) bırakma.`;

  const user = `Müşterinin orijinal e-postası:
<email>
Konu: ${request.subject || '-'}
${request.body}
</email>

Analiz:
${JSON.stringify(analysis, null, 2)}

Teklif verisi (fiyatlar ${quote.currency}):
${JSON.stringify(quote, null, 2)}

Firma bilgileri:
${JSON.stringify(settings, null, 2)}`;

  const result = await parseStructured({ system, user, schema: EmailSchema, name: 'email' });
  return { ...result, source: 'ai' };
}

// OpenAI sağlayıcısı — Chat Completions + Structured Outputs (response_format: json_schema, strict).
// SDK kullanılmaz (yeni bağımlılık yok): yerleşik fetch. Model yanıtı ayrıca zod şemasıyla doğrulanır.
//
// Ortam değişkenleri:
//   OPENAI_API_KEY     zorunlu (yalnızca sunucuda; asla yazdırılmaz / tarayıcıya gönderilmez)
//   OPENAI_MODEL       varsayılan: gpt-6-luna (düşük maliyetli katman)
//   OPENAI_BASE_URL    varsayılan: https://api.openai.com/v1 (OpenAI uyumlu başka bir uç için değiştirilebilir)
//   OPENAI_TIMEOUT_MS  varsayılan: 90000
import { z } from 'zod';

export const OPENAI_DEFAULT_MODEL = 'gpt-6-luna';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/** Yeniden denenebilir / denenemez ayrımı taşıyan sağlayıcı hatası. Mesajda anahtar veya istem içeriği bulunmaz. */
export class AiProviderError extends Error {
  constructor(message, { status = null, retryable = true } = {}) {
    super(message);
    this.name = 'AiProviderError';
    this.status = status;
    this.retryable = retryable;
  }
}

export function openAiConfigFromEnv(env = process.env) {
  return {
    apiKey: String(env.OPENAI_API_KEY ?? '').trim(),
    model: String(env.OPENAI_MODEL ?? '').trim() || OPENAI_DEFAULT_MODEL,
    baseUrl: (String(env.OPENAI_BASE_URL ?? '').trim() || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    timeoutMs: Number(env.OPENAI_TIMEOUT_MS) > 0 ? Number(env.OPENAI_TIMEOUT_MS) : 90_000,
  };
}

/** zod şeması → OpenAI strict JSON şeması (tüm alanlar zorunlu, ek alan yok; null için tip birleşimi). */
export function toOpenAiSchema(schema) {
  const json = z.toJSONSchema(schema);
  delete json.$schema;
  return json;
}

const flatten = (system) => (Array.isArray(system) ? system.map((b) => b.text).join('\n\n') : String(system ?? ''));
const redact = (text, secret) => (secret ? String(text).split(secret).join('***') : String(text));

/**
 * @param {{ apiKey: string, model: string, baseUrl?: string, timeoutMs?: number, maxTokens?: number, fetchImpl?: typeof fetch }} opts
 * @returns {(req: { system: any, user: string, schema: import('zod').ZodType, name?: string }) => Promise<any>}
 */
export function createOpenAIParser({ apiKey, model, baseUrl = DEFAULT_BASE_URL, timeoutMs = 90_000, maxTokens = 16_000, fetchImpl = fetch }) {
  if (!apiKey) throw new Error('OPENAI_API_KEY tanımlı değil.');

  async function call({ system, user, schema, name }) {
    const body = {
      model,
      messages: [
        { role: 'system', content: flatten(system) },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_schema', json_schema: { name: name || 'response', strict: true, schema: toOpenAiSchema(schema) } },
      max_completion_tokens: maxTokens,
    };
    let res;
    try {
      res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new AiProviderError(err?.name === 'TimeoutError' ? 'OpenAI zamanında yanıt vermedi.' : 'OpenAI hizmetine bağlanılamadı.');
    }
    if (!res.ok) {
      let detail = '';
      let code = '';
      try {
        const e = (await res.json())?.error;
        detail = e?.message || '';
        code = e?.code || e?.type || '';
      } catch {
        /* gövde yok */
      }
      detail = redact(detail, apiKey).slice(0, 300);
      // Kredi / kota bitti: geçici değil ama kredi eklenince düzelir → yeniden denenir (e-posta kaybolmaz)
      if (code === 'insufficient_quota' || /no credits remaining|exceeded your current quota/i.test(detail)) {
        throw new AiProviderError('OpenAI hesabında kullanılabilir API kredisi yok. platform.openai.com → Billing bölümünden kredi ekleyin; bekleyen e-postalar ardından otomatik yeniden denenir.', { status: res.status, retryable: true });
      }
      if (res.status === 401) // Anahtar düzeltilince e-postalar kendiliğinden işlensin diye yeniden denenir
        throw new AiProviderError('OpenAI API anahtarı geçersiz veya yetkisiz. .env dosyasındaki OPENAI_API_KEY değerini kontrol edin.', { status: 401, retryable: true });
      const retryable = res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
      throw new AiProviderError(`OpenAI isteği başarısız (HTTP ${res.status})${detail ? `: ${detail}` : ''}`, { status: res.status, retryable });
    }
    const data = await res.json();
    const choice = data?.choices?.[0];
    if (choice?.message?.refusal) throw new AiProviderError('Model bu talebi işlemeyi reddetti.', { retryable: false });
    if (choice?.finish_reason === 'length') throw new AiProviderError('Yanıt token sınırına takıldı.', { retryable: false });
    let parsed;
    try {
      parsed = JSON.parse(choice?.message?.content ?? '');
    } catch {
      throw new AiProviderError('Model yanıtı geçerli JSON değil.', { retryable: true });
    }
    const out = schema.safeParse(parsed);
    if (!out.success) throw new AiProviderError('Model yanıtı beklenen biçimde değil.', { retryable: true });
    return out.data;
  }

  // Biçim hatalarında (geçersiz JSON / şemaya uymayan yanıt) hemen bir kez daha denenir; diğer hatalar çağırana bırakılır
  // (e-posta servisi artan beklemeyle yeniden dener).
  return async function parseWithOpenAI(req) {
    try {
      return await call(req);
    } catch (err) {
      if (err instanceof AiProviderError && err.retryable && /JSON|biçimde/.test(err.message)) return call(req);
      throw err;
    }
  };
}

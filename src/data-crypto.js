// Hassas alanlar için uygulama düzeyinde şifreleme (AES-256-GCM).
// Veritabanı dosyası veya yedeği ele geçirilse bile banka hesap bilgileri okunamaz; anahtar yalnızca ortam değişkenindedir.
//
// Biçim: "v1.<iv>.<tag>.<şifreli metin>" (base64url). `aad` (ek doğrulama verisi) olarak companyId kullanılır:
// şifreli kayıt başka bir firmanın satırına kopyalanırsa çözülemez.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';

/** DATA_ENCRYPTION_KEY → 32 baytlık anahtar (base64 / base64url veya 64 karakter hex). Geçersizse null. */
export function parseEncryptionKey(value) {
  if (!value) return null;
  const v = value.trim();
  const buf = /^[0-9a-f]{64}$/i.test(v) ? Buffer.from(v, 'hex') : Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return buf.length === 32 ? buf : null;
}

export class DecryptError extends Error {
  constructor() {
    super('Şifreli veri çözülemedi (anahtar değişmiş veya veri bozulmuş olabilir).');
    this.name = 'DecryptError';
  }
}

/** @param {Buffer} key 32 bayt */
export function createDataCipher(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Şifreleme anahtarı 32 bayt olmalı.');
  return {
    /** @param {unknown} value JSON'a çevrilebilir değer  @param {string} aad */
    encrypt(value, aad) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(aad, 'utf8'));
      const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return [VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
    },
    /** @param {string} payload  @param {string} aad */
    decrypt(payload, aad) {
      const [version, iv, tag, ct] = String(payload).split('.');
      if (version !== VERSION || !iv || !tag || ct === undefined) throw new DecryptError();
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
        decipher.setAAD(Buffer.from(aad, 'utf8'));
        decipher.setAuthTag(Buffer.from(tag, 'base64url'));
        const pt = Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]);
        return JSON.parse(pt.toString('utf8'));
      } catch {
        throw new DecryptError();
      }
    },
  };
}

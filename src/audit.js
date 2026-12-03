// Denetim kaydı: firma bazlı, kim / ne / hangi kayıt. Gizli değer (belirteç, parola, anahtar) yazılmaz.
const SECRET_KEY = /(token|secret|password|parola|apikey|api_key|authorization|cookie)/i;

/** detail içindeki gizli görünen alanları maskeler (iç içe nesneler dahil). */
export function redactDetail(value, depth = 0) {
  if (depth > 5 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => redactDetail(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '***' : redactDetail(v, depth + 1);
  return out;
}

/**
 * @param {any} db  Prisma istemcisi veya transaction
 * @param {{ companyId: string, userId?: string|null, action: string, targetType?: string|null, targetId?: string|null, detail?: any }} entry
 */
export function audit(db, { companyId, userId = null, action, targetType = null, targetId = null, detail = null }) {
  return db.auditLog.create({ data: { companyId, userId, action, targetType, targetId, detail: detail === null ? undefined : redactDetail(detail) } });
}

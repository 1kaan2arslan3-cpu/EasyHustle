// Ürün / envanter içe aktarma: yükle → önizle → uygula → (gerekirse) geri al.
//
// Kurallar:
//   - Veritabanı tek doğru kaynaktır. Dosya önce önizlenir; kullanıcı onaylamadan hiçbir şey yazılmaz.
//   - Her satır uygulamanın ürün şemasından geçer (elle girişle aynı kurallar). Hatalı satır varsa uygulama yapılmaz.
//   - Uygulama TEK transaction: ya hepsi ya hiçbiri. Önizlemeden sonra değişmiş ürün varsa (eşzamanlı düzenleme) iptal.
//   - Aynı iş iki kez uygulanamaz (koşullu durum geçişi). Aynı dosya + eşleme için tekrar önizleme mevcut işi yeniler.
//   - Her değişikliğin önceki / sonraki hali saklanır; geri alma da tek transaction'dır ve arada değişen ürün varsa durur.
//   - Boş hücre mevcut değeri silmez ("değiştirme" demektir).
import { audit } from '../audit.js';
import { MAX_PRODUCTS, productData, productOut, skuKey } from '../company/service.js';
import { autoMap, mappingHash, validateMapping } from './mapping.js';
import { detectNumberLocale, finalizeProduct, readRow } from './validate.js';

export const MAX_ISSUES = 500;
const MISSING_CURRENCY = 'Fiyat girildiyse para birimini seçin.'; // ProductSchema (company/schemas.js) mesajı
export const PREVIEW_ROWS = 200;
const TX = { timeout: 120_000, maxWait: 15_000 };

/** Geri alma / karşılaştırma için izlenen alanlar (attributes hariç: içe aktarma onlara dokunmaz). */
export const TRACKED = ['name', 'sku', 'description', 'category', 'unit', 'unitPrice', 'currency', 'minOrderQty', 'leadTime', 'packaging', 'stockQuantity', 'productionCapacity', 'leadTimeDays', 'dimensions', 'isActive'];

const LABELS = {
  name: 'Ürün adı', sku: 'SKU', description: 'Açıklama', category: 'Kategori', unit: 'Birim', unitPrice: 'Birim fiyat', currency: 'Para birimi',
  minOrderQty: 'Minimum sipariş', leadTime: 'Üretim süresi (metin)', packaging: 'Paketleme', stockQuantity: 'Stok', productionCapacity: 'Üretim kapasitesi',
  leadTimeDays: 'Üretim süresi (gün)', dimensions: 'Ölçüler', isActive: 'Durum',
};

/** Ürünün izlenen alanları, karşılaştırılabilir düz biçimde (Decimal → sayı, boş → ''). */
export function snapshot(p) {
  const o = productOut(p);
  return Object.fromEntries(TRACKED.map((k) => [k, o[k] ?? null]));
}
const same = (a, b) => (a === null || a === undefined || a === '' ? '' : a) === (b === null || b === undefined || b === '' ? '' : b);
const diffFields = (before, after) => TRACKED.filter((k) => !same(before[k], after[k]));

/** Doğrulanmış ürün → Prisma güncelleme verisi (yalnızca izlenen alanlar + SKU anahtarı). */
function dbData(product) {
  const d = productData(product);
  const out = { skuKey: d.skuKey };
  for (const k of TRACKED) out[k] = d[k];
  return out;
}
/** snapshot (düz) → Prisma verisi (geri almada) */
function dbDataFromSnapshot(s) {
  const num = (v) => (v === null || v === undefined || v === '' ? null : String(v));
  const txt = (v) => (v === null || v === undefined || v === '' ? null : String(v));
  return {
    name: s.name,
    sku: txt(s.sku),
    skuKey: skuKey(s.sku),
    description: txt(s.description),
    category: txt(s.category),
    unit: txt(s.unit),
    unitPrice: num(s.unitPrice),
    currency: txt(s.currency),
    minOrderQty: num(s.minOrderQty),
    leadTime: txt(s.leadTime),
    packaging: txt(s.packaging),
    stockQuantity: num(s.stockQuantity),
    productionCapacity: num(s.productionCapacity),
    leadTimeDays: s.leadTimeDays === '' || s.leadTimeDays === undefined ? null : s.leadTimeDays,
    dimensions: txt(s.dimensions),
    isActive: s.isActive !== false,
  };
}

const nameKey = (s) => String(s ?? '').toLocaleLowerCase('tr').replace(/\s+/g, ' ').trim();

/**
 * Tablo + eşleme → uygulama planı (veritabanına yazmaz).
 * @param {{ headers: string[], rows: { line: number, cells: any[] }[] }} table
 * @param {Record<string, string|null>} mapping  doğrulanmış eşleme
 * @param {any[]} existingRows  firmanın mevcut ürünleri (Prisma satırları)
 * @param {string|null} [defaultCurrency]  dosyada para birimi yoksa fiyatlı satırlara uygulanacak kod
 */
export function buildPlan(table, mapping, existingRows, defaultCurrency = null) {
  const textCells = [];
  table.rows.forEach((r) => r.cells.forEach((c, i) => typeof c === 'string' && ['unitPrice', 'minOrderQty', 'stockQuantity', 'productionCapacity', 'leadTimeDays'].includes(mapping[table.headers[i]]) && textCells.push(c)));
  const locale = detectNumberLocale(textCells);

  const bySku = new Map();
  const byName = new Map();
  for (const p of existingRows) {
    if (p.skuKey) bySku.set(p.skuKey, p);
    const k = nameKey(p.name);
    (byName.get(k) ?? byName.set(k, []).get(k)).push(p);
  }
  const seenSku = new Map();
  const seenName = new Map();
  const seenProduct = new Map();
  const plan = [];
  const issues = [];
  const totals = { rows: table.rows.length, valid: 0, invalid: 0, create: 0, update: 0, unchanged: 0 };
  const issue = (line, message, field = null) => issues.length < MAX_ISSUES && issues.push({ line, field, message });
  let noCurrency = 0;

  for (const row of table.rows) {
    const { values, errors } = readRow(row.cells, table.headers, mapping, locale, defaultCurrency);
    const rowErrors = [...errors];
    const key = values.sku ? skuKey(values.sku) : null;
    const nk = values.name ? nameKey(values.name) : null;
    if (!key && !nk) rowErrors.push('Ürün adı veya SKU boş');

    // Dosya içi tekrar
    if (key) {
      if (seenSku.has(key)) rowErrors.push(`SKU "${values.sku}" dosyada tekrar ediyor (satır ${seenSku.get(key)})`);
      else seenSku.set(key, row.line);
    } else if (nk) {
      if (seenName.has(nk)) rowErrors.push(`"${values.name}" dosyada SKU olmadan tekrar ediyor (satır ${seenName.get(nk)})`);
      else seenName.set(nk, row.line);
    }

    // Mevcut ürünle eşleştirme: önce SKU, SKU yoksa benzersiz ürün adı
    let existing = null;
    if (key) existing = bySku.get(key) || null;
    else if (nk) {
      const matches = byName.get(nk) || [];
      if (matches.length > 1) rowErrors.push(`"${values.name}" adında ${matches.length} ürün var; hangisi olduğunu belirtmek için SKU sütunu ekleyin`);
      else existing = matches[0] || null;
    }
    if (existing) {
      if (seenProduct.has(existing.id)) rowErrors.push(`Bu ürün dosyada başka bir satırda da güncelleniyor (satır ${seenProduct.get(existing.id)})`);
      else seenProduct.set(existing.id, row.line);
    }

    // Aynı kodun farklı yazımı ("hvl-001" / "HVL-001") mevcut yazımı değiştirmez
    if (existing && key && existing.skuKey === key) values.sku = existing.sku;

    let entry = null;
    // Şema kontrolü okuma hatası olsa da çalışır: satırdaki tüm hatalar tek seferde raporlanır
    const fin = finalizeProduct(values, existing ? productOut(existing) : null);
    if (!fin.ok) for (const m of fin.errors) if (!rowErrors.includes(m) && !(m === 'Ürün adı zorunludur.' && rowErrors.includes('Ürün adı veya SKU boş'))) rowErrors.push(m);
    if (!rowErrors.length) {
      const before = existing ? snapshot(existing) : null;
      {
        const after = snapshot({ ...productData(fin.product), id: existing?.id ?? 'yeni', companyId: '', attributes: fin.product.attributes, createdAt: new Date(0), updatedAt: new Date(0) });
        const changed = before ? diffFields(before, after) : TRACKED.filter((k) => !same(after[k], null));
        entry = {
          line: row.line,
          action: !existing ? 'create' : changed.length ? 'update' : 'unchanged',
          productId: existing?.id ?? null,
          expectedUpdatedAt: existing ? existing.updatedAt.toISOString() : null,
          product: fin.product,
          before,
          after,
          changed,
        };
      }
    }
    if (rowErrors.length) {
      totals.invalid++;
      if (rowErrors.includes(MISSING_CURRENCY)) noCurrency++;
      for (const m of rowErrors) issue(row.line, m);
      continue;
    }
    totals.valid++;
    totals[entry.action]++;
    plan.push(entry);
  }
  // Para birimi eksikliği genelde tüm dosyadadır: satır satır hatanın yanında tek, yol gösteren bir not (listenin başında)
  if (noCurrency) {
    issues.unshift({ line: null, field: 'currency', message: `${noCurrency} satırda fiyat var ama para birimi yok. Aşağıdan tüm satırlar için para birimi seçin, dosyaya "Para birimi" sütunu ekleyin (USD, EUR, TRY) ya da fiyat başlığına yazın, ör. "Birim Fiyat (USD)".` });
  }
  if (existingRows.length + totals.create > MAX_PRODUCTS) {
    issue(null, `Bu içe aktarmayla ürün sayısı ${existingRows.length + totals.create} olur; bir firma en fazla ${MAX_PRODUCTS} ürün kaydedebilir.`);
    totals.overLimit = true;
  }
  return { plan, issues, totals, locale };
}

const jobOut = (j, { withPreview = false, offset = 0 } = {}) => {
  const data = j.rows || {};
  const plan = data.plan || [];
  return {
    id: j.id,
    source: j.source,
    fileName: j.fileName,
    fileType: j.fileType,
    sheetName: j.sheetName,
    sheets: data.sheets || [],
    status: j.status,
    totals: j.totals,
    error: j.error,
    createdAt: j.createdAt.toISOString(),
    appliedAt: j.appliedAt?.toISOString() ?? null,
    rolledBackAt: j.rolledBackAt?.toISOString() ?? null,
    ...(withPreview
      ? {
          headers: data.table?.headers || [],
          samples: (data.table?.rows || []).slice(0, 3).map((r) => r.cells.map((c) => (c === null || c === undefined ? null : String(c instanceof Date ? c.toISOString().slice(0, 10) : c).slice(0, 60)))),
          mapping: j.mapping,
          defaultCurrency: data.defaultCurrency || null,
          confidence: data.confidence || {},
          warnings: data.warnings || [],
          issues: j.issues || [],
          canApply: j.status === 'preview' && (j.totals?.invalid ?? 0) === 0 && !j.totals?.overLimit && (j.totals?.create || 0) + (j.totals?.update || 0) > 0,
          previouslyApplied: data.previouslyApplied || null,
          preview: plan.slice(offset, offset + PREVIEW_ROWS).map((e) => ({
            line: e.line,
            action: e.action,
            productId: e.productId,
            changed: e.changed.map((k) => ({ field: k, label: LABELS[k], before: e.before?.[k] ?? null, after: e.after[k] ?? null })),
            name: e.after.name,
            sku: e.after.sku,
          })),
        }
      : {}),
  };
};

/**
 * @param {{ db: any, now?: () => Date }} deps
 */
export function createImporter({ db, now = () => new Date() }) {
  const loadProducts = (companyId, tx = db) => tx.product.findMany({ where: { companyId } });

  async function previouslyApplied(companyId, fileHash, excludeId) {
    const prev = await db.importJob.findFirst({ where: { companyId, fileHash, status: 'applied', id: { not: excludeId } }, orderBy: { appliedAt: 'desc' }, select: { id: true, appliedAt: true } });
    return prev ? { id: prev.id, appliedAt: prev.appliedAt?.toISOString() ?? null } : null;
  }

  /**
   * Okunmuş tablodan önizleme oluşturur. Aynı dosya + sayfa için bekleyen önizleme varsa onu yeniler (tekrar iş yok).
   * @param {{ companyId: string, userId: string, fileName: string, table: any, source?: string, mapping?: Record<string,string|null>|null }} input
   */
  async function createPreview({ companyId, userId, fileName, table, source = 'upload', mapping = null }) {
    const auto = autoMap(table.headers);
    const chosen = mapping ? validateMapping(mapping, table.headers) : validateMapping(auto.mapping, table.headers);
    const effective = chosen.ok ? chosen.mapping : auto.mapping;
    const result = chosen.ok ? buildPlan(table, effective, await loadProducts(companyId)) : { plan: [], issues: chosen.errors.map((m) => ({ line: null, field: null, message: m })), totals: { rows: table.rows.length, valid: 0, invalid: 0, create: 0, update: 0, unchanged: 0, mappingInvalid: true } };
    const data = { table: { headers: table.headers, rows: table.rows }, plan: result.plan, sheets: table.sheets, confidence: auto.confidence, warnings: table.warnings || [] };
    const fields = {
      userId,
      fileName: String(fileName).slice(0, 255),
      fileType: table.type,
      sheetName: table.sheetName,
      mapping: effective,
      mappingHash: mappingHash(effective),
      status: 'preview',
      totals: result.totals,
      issues: result.issues,
      rows: data,
      error: null,
    };
    const existing = await db.importJob.findFirst({ where: { companyId, fileHash: table.hash, sheetName: table.sheetName, status: 'preview' }, select: { id: true } });
    const job = existing
      ? await db.importJob.update({ where: { id: existing.id }, data: fields })
      : await db.importJob.create({ data: { companyId, source, fileHash: table.hash, ...fields } });
    data.previouslyApplied = await previouslyApplied(companyId, table.hash, job.id);
    if (data.previouslyApplied) await db.importJob.update({ where: { id: job.id }, data: { rows: data } });
    await audit(db, { companyId, userId, action: 'import.preview', targetType: 'import', targetId: job.id, detail: { fileName: job.fileName, totals: result.totals, reused: Boolean(existing) } });
    return jobOut({ ...job, rows: data }, { withPreview: true });
  }

  /**
   * Eşlemeyi (ve isteğe bağlı varsayılan para birimini) değiştirip önizlemeyi yeniden hesaplar.
   * @param {string|null} [defaultCurrency]  undefined = önceki seçim korunur (ör. AI eşleme); null / '' = kaldırılır
   */
  async function remap(companyId, jobId, userId, mapping, defaultCurrency) {
    const job = await db.importJob.findFirst({ where: { id: jobId, companyId } });
    if (!job) return null;
    if (job.status !== 'preview') return { conflict: job.status };
    const table = job.rows?.table;
    const v = validateMapping(mapping, table.headers);
    if (!v.ok) return { invalid: v.errors };
    const currency = defaultCurrency === undefined ? (job.rows?.defaultCurrency ?? null) : defaultCurrency || null;
    const result = buildPlan(table, v.mapping, await loadProducts(companyId), currency);
    const data = { ...job.rows, plan: result.plan, defaultCurrency: currency };
    const updated = await db.importJob.update({ where: { id: job.id }, data: { mapping: v.mapping, mappingHash: mappingHash(v.mapping), totals: result.totals, issues: result.issues, rows: data } });
    await audit(db, { companyId, userId, action: 'import.remap', targetType: 'import', targetId: job.id, detail: { totals: result.totals } });
    return { job: jobOut(updated, { withPreview: true }) };
  }

  async function get(companyId, jobId, { offset = 0 } = {}) {
    const job = await db.importJob.findFirst({ where: { id: jobId, companyId } });
    return job ? jobOut(job, { withPreview: true, offset }) : null;
  }

  async function history(companyId, { limit = 50 } = {}) {
    const rows = await db.importJob.findMany({
      where: { companyId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, source: true, fileName: true, fileType: true, sheetName: true, status: true, totals: true, error: true, createdAt: true, appliedAt: true, rolledBackAt: true },
    });
    return rows.map((j) => jobOut(j));
  }

  async function discard(companyId, jobId, userId) {
    const { count } = await db.importJob.updateMany({ where: { id: jobId, companyId, status: 'preview' }, data: { status: 'discarded', rows: { plan: [] } } });
    if (!count) {
      const j = await db.importJob.findFirst({ where: { id: jobId, companyId }, select: { status: true } });
      return j ? { conflict: j.status } : null;
    }
    await audit(db, { companyId, userId, action: 'import.discard', targetType: 'import', targetId: jobId });
    return { ok: true };
  }

  /**
   * Önizlenmiş işi uygular. Tek transaction; çift tıklama / eşzamanlı istek tek uygulama.
   * @returns {Promise<null | { conflict: string } | { error: string, code: string, details?: any } | { job: any }>}
   */
  async function apply(companyId, jobId, userId) {
    const job = await db.importJob.findFirst({ where: { id: jobId, companyId } });
    if (!job) return null;
    if (job.status !== 'preview') return { conflict: job.status };
    if ((job.totals?.invalid ?? 0) > 0 || job.totals?.mappingInvalid) return { error: 'Dosyada hatalı satırlar var; önce düzeltip yeniden yükleyin.', code: 'IMPORT_HAS_ERRORS' };
    if (job.totals?.overLimit) return { error: `Ürün sınırı (${MAX_PRODUCTS}) aşılıyor.`, code: 'LIMIT_REACHED' };
    // Sahiplen: yalnızca bir istek "applying" durumuna geçirebilir
    const claim = await db.importJob.updateMany({ where: { id: jobId, companyId, status: 'preview' }, data: { status: 'applying' } });
    if (!claim.count) return { conflict: 'applying' };

    const plan = (job.rows?.plan || []).filter((e) => e.action !== 'unchanged');
    try {
      await db.$transaction(async (tx) => {
        const count = await tx.product.count({ where: { companyId } });
        const creates = plan.filter((e) => e.action === 'create').length;
        if (count + creates > MAX_PRODUCTS) throw Object.assign(new Error(`Ürün sınırı (${MAX_PRODUCTS}) aşılıyor.`), { code: 'LIMIT_REACHED' });
        const stale = [];
        for (const e of plan) {
          if (e.action === 'update') {
            const cur = await tx.product.findFirst({ where: { id: e.productId, companyId } });
            if (!cur) stale.push({ line: e.line, message: 'Ürün önizlemeden sonra silinmiş' });
            else if (cur.updatedAt.toISOString() !== e.expectedUpdatedAt) stale.push({ line: e.line, message: 'Ürün önizlemeden sonra değiştirilmiş' });
            if (stale.length) continue;
            const updated = await tx.product.update({ where: { id: cur.id }, data: dbData(e.product) });
            await tx.importChange.create({ data: { jobId, companyId, productId: cur.id, action: 'update', before: snapshot(cur), after: snapshot(updated) } });
          } else {
            if (stale.length) continue;
            const created = await tx.product.create({ data: { ...productData(e.product), companyId } });
            await tx.importChange.create({ data: { jobId, companyId, productId: created.id, action: 'create', before: undefined, after: snapshot(created) } });
          }
        }
        if (stale.length) throw Object.assign(new Error('Önizlemeden sonra değişen ürünler var; dosyayı yeniden önizleyin.'), { code: 'STALE_PREVIEW', details: stale.slice(0, 50) });
        await tx.importJob.update({ where: { id: jobId }, data: { status: 'applied', appliedAt: now(), rows: { ...job.rows, plan: [], table: { headers: job.rows.table.headers, rows: [] } } } });
        await audit(tx, { companyId, userId, action: 'import.apply', targetType: 'import', targetId: jobId, detail: { fileName: job.fileName, totals: job.totals } });
      }, TX);
    } catch (err) {
      const code = err?.code === 'P2002' ? 'SKU_TAKEN' : err?.code || 'IMPORT_FAILED';
      const message = code === 'SKU_TAKEN' ? 'Önizlemeden sonra aynı SKU ile başka bir ürün eklenmiş; dosyayı yeniden önizleyin.' : err?.code ? err.message : 'İçe aktarma uygulanamadı; hiçbir değişiklik yapılmadı.';
      // Hiçbir şey yazılmadı (transaction geri alındı); iş yeniden önizlenebilir kalsın mı? Eski önizleme bayatladı → failed
      await db.importJob.update({ where: { id: jobId }, data: { status: 'failed', error: message } });
      await audit(db, { companyId, userId, action: 'import.apply_failed', targetType: 'import', targetId: jobId, detail: { code, message } });
      return { error: message, code, details: err?.details };
    }
    return { job: jobOut(await db.importJob.findUnique({ where: { id: jobId } })) };
  }

  /**
   * Uygulanmış içe aktarmayı geri alır. Arada değişen / silinen ürün varsa hiçbir şey yapılmaz.
   */
  async function rollback(companyId, jobId, userId) {
    const job = await db.importJob.findFirst({ where: { id: jobId, companyId } });
    if (!job) return null;
    if (job.status !== 'applied') return { conflict: job.status };
    const claim = await db.importJob.updateMany({ where: { id: jobId, companyId, status: 'applied' }, data: { status: 'rolling_back' } });
    if (!claim.count) return { conflict: 'rolling_back' };
    try {
      await db.$transaction(async (tx) => {
        const changes = await tx.importChange.findMany({ where: { jobId, companyId }, orderBy: { createdAt: 'desc' } });
        const conflicts = [];
        for (const c of changes) {
          const cur = await tx.product.findFirst({ where: { id: c.productId, companyId } });
          if (!cur) {
            if (c.action === 'update') conflicts.push({ productId: c.productId, message: 'Ürün içe aktarmadan sonra silinmiş' });
            continue; // oluşturulan ürün zaten silinmiş
          }
          const changedSince = diffFields(c.after, snapshot(cur));
          if (changedSince.length) {
            conflicts.push({ productId: c.productId, name: cur.name, message: `İçe aktarmadan sonra değiştirilmiş: ${changedSince.map((k) => LABELS[k]).join(', ')}` });
            continue;
          }
          if (conflicts.length) continue;
          if (c.action === 'create') await tx.product.delete({ where: { id: cur.id } });
          else await tx.product.update({ where: { id: cur.id }, data: dbDataFromSnapshot(c.before) });
        }
        if (conflicts.length) throw Object.assign(new Error('Bazı ürünler içe aktarmadan sonra değiştirildiği için geri alma yapılmadı.'), { code: 'ROLLBACK_CONFLICT', details: conflicts.slice(0, 50) });
        await tx.importJob.update({ where: { id: jobId }, data: { status: 'rolled_back', rolledBackAt: now() } });
        await audit(tx, { companyId, userId, action: 'import.rollback', targetType: 'import', targetId: jobId, detail: { changes: changes.length } });
      }, TX);
    } catch (err) {
      await db.importJob.update({ where: { id: jobId }, data: { status: 'applied' } });
      const code = err?.code === 'P2002' ? 'SKU_TAKEN' : err?.code || 'ROLLBACK_FAILED';
      const message = code === 'SKU_TAKEN' ? 'Geri alınan SKU şu anda başka bir üründe kullanılıyor; geri alma yapılmadı.' : err?.code ? err.message : 'Geri alma yapılamadı; hiçbir değişiklik yapılmadı.';
      await audit(db, { companyId, userId, action: 'import.rollback_failed', targetType: 'import', targetId: jobId, detail: { code, message } });
      return { error: message, code, details: err?.details };
    }
    return { job: jobOut(await db.importJob.findUnique({ where: { id: jobId } })) };
  }

  /** Önizlemedeki işin başlıkları ve satırları (AI eşleme önerisi için). */
  async function tableOf(companyId, jobId) {
    const job = await db.importJob.findFirst({ where: { id: jobId, companyId }, select: { status: true, rows: true } });
    if (!job) return null;
    return { status: job.status, table: job.rows?.table || { headers: [], rows: [] } };
  }

  return { createPreview, remap, get, history, discard, apply, rollback, tableOf };
}

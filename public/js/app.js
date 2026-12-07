import { analyzeRequestDemo, demoCatalogProducts, draftEmailTemplate } from './demo-analyzer.js';
import { calculateQuote, createQuoteLines, formatMoney, formatNumber } from './quote.js';
import { createCompanyPanel, settingsFromCompany } from './company.js';
import { createMailPanel } from './mail.js';
import { createExcelPanel } from './excel.js';

// ---- Durum -----------------------------------------------------------------

const DEFAULT_SETTINGS = {
  companyName: 'Anadolu Tekstil San. ve Tic. A.Ş.',
  contactName: 'İhracat Satış Ekibi',
  email: 'export@anadolutekstil.example',
  phone: '+90 212 000 00 00',
  validityDays: 30,
  defaultPaymentTerms: '%30 peşin, bakiye yükleme öncesi',
};

const INCOTERMS = ['EXW', 'FCA', 'FAS', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP'];

const state = {
  mode: 'static', // 'ai' | 'demo' | 'static' (sunucusuz, ör. GitHub Pages)
  model: null,
  demoProducts: [], // YALNIZCA sunucusuz statik demo: örnek katalog (uygulama firmanın ürünlerini analiz yanıtından alır)
  samples: [],
  activeId: null,
  request: null,
  analysis: null,
  quoteInput: null,
  quote: null,
  email: null,
  // Hesap (yalnızca sunucu modunda; statik demoda auth = false ve veriler localStorage'da kalır)
  auth: false,
  mailDelivery: false,
  user: null,
  saved: [],
  serverSettings: null,
  resetToken: null,
  verifyNotice: null, // doğrulama uyarısında gösterilecek özel mesaj (ör. geçersiz bağlantı)
  verificationTtlHours: null,
  resendCooldownSeconds: 0,
  resendReadyAt: 0,
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function storageGet(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}
function storageSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* depolama kapalı olabilir */
  }
}
function storageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* depolama kapalı olabilir */
  }
}
const EMPTY_SETTINGS = { companyName: '', contactName: '', email: '', phone: '', validityDays: 30, defaultPaymentTerms: '' };
// Hesapta yalnızca firmanın kendi bilgileri kullanılır: boş alan boş kalır (demo varsayılanı gerçek teklife / imzaya girmez).
// DEFAULT_SETTINGS (örnek firma) yalnızca sunucusuz statik demo içindir.
const getSettings = () => {
  if (!state.auth) return { ...DEFAULT_SETTINGS, ...storageGet('ita.settings', {}) };
  const s = state.serverSettings || {};
  return Object.fromEntries(Object.entries(EMPTY_SETTINGS).map(([k, v]) => [k, s[k] ?? v]));
};
const getSaved = () => (state.auth ? state.saved : storageGet('ita.savedQuotes', []));

/** API hatası: sunucunun standart gövdesi { error, code, fields } + HTTP durumu ve Retry-After. */
class ApiError extends Error {
  constructor(message, { status = 0, code = 'NETWORK_ERROR', fields = null, retryAfter = 0 } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.retryAfter = retryAfter;
  }
}

/**
 * Sunucu API çağrısı. Oturum çerezi (HttpOnly) her istekte gönderilir: credentials 'include'
 * (aynı adreste 'same-origin' ile aynıdır; frontend ayrı bir adresten sunulursa da çalışır — sunucuda CORS_ORIGINS gerekir).
 * Hata durumunda ApiError fırlatır; oturum düşmüşse (401) giriş penceresini açar.
 */
async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`api/${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'include',
    });
  } catch {
    throw new ApiError('Sunucuya ulaşılamıyor. İnternet bağlantınızı kontrol edip tekrar deneyin.');
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* boş yanıt */
  }
  if (res.status === 401 && state.user && !path.startsWith('auth/')) {
    onSignedOut({ message: 'Oturumunuzun süresi doldu. Lütfen tekrar giriş yapın.' });
  }
  if (!res.ok) {
    throw new ApiError(data.error || `İstek başarısız (${res.status}).`, {
      status: res.status,
      code: data.code || 'ERROR',
      fields: data.fields || null,
      retryAfter: Number(res.headers.get('Retry-After')) || 0,
    });
  }
  return data;
}

// Bildirim türü verilmezse metinden çıkarılır: "…kaydedilemedi" hata, "…kaydedildi" başarı, gerisi bilgi.
const TOAST_ERROR = /(yüklenemedi|kaydedilemedi|silinemedi|kaldırılamadı|açılamadı|okunamadı|işleyemedi|gönderilemedi|bağlanamadı)/i;
const TOAST_SUCCESS = /(kaydedildi|gönderildi|güncellendi|eklendi|silindi|uygulandı|geri alındı|oluşturuldu|doğrulandı|aktarıldı|kopyalandı|işaretlendi|kaldırıldı|hoş geldiniz|giriş yapıldı)/i;

/** @param {'success'|'error'|'info'} [kind] */
function toast(msg, ms = 2600, kind) {
  kind ??= TOAST_ERROR.test(msg) ? 'error' : TOAST_SUCCESS.test(msg) ? 'success' : 'info';
  if (kind === 'error') ms = Math.max(ms, 5000); // hatayı okumaya zaman kalsın
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = msg;
  // Açık bir modal pencere varsa bildirimi onun içine koy (modal üst katmanda olduğu için body'dekiler arkada kalır)
  const host = [...document.querySelectorAll('dialog[open]')].pop() || document.body;
  host.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

/** Butonu yükleniyor durumuna alır; geri döndürmek için dönen fonksiyonu çağırın. */
function setBusy(btn, busy, label) {
  if (busy) {
    btn.dataset.idleLabel ??= btn.textContent;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true'); // CSS dönen göstergeyi buna bağlar
    btn.textContent = label || btn.dataset.loading || btn.textContent;
  } else {
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    if (btn.dataset.idleLabel) btn.textContent = btn.dataset.idleLabel;
  }
}

const waitText = (s) => (s >= 90 ? `${Math.ceil(s / 60)} dakika` : `${s} saniye`);

function formatDate(iso) {
  try {
    return new Date(iso).toLocaleString('tr-TR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

// ---- Başlangıç ---------------------------------------------------------------

async function init() {
  try {
    const res = await fetch('api/status');
    if (!res.ok) throw new Error();
    const status = await res.json();
    state.mode = status.mode;
    state.model = status.model;
    state.auth = Boolean(status.auth);
    state.mailDelivery = Boolean(status.mailDelivery);
    state.verificationTtlHours = status.verificationTtlHours || null;
    state.resendCooldownSeconds = status.resendCooldownSeconds || 0;
  } catch {
    state.mode = 'static';
  }
  // Örnek katalog ve örnek talepler yalnızca sunucusuz statik demoda yüklenir; uygulama firmanın kayıtlı ürünleriyle çalışır
  if (state.mode === 'static') {
    const [catalog, samples] = await Promise.all([
      fetch('data/catalog.json').then((r) => r.json()),
      fetch('data/sample-requests.json').then((r) => r.json()),
    ]);
    state.demoProducts = demoCatalogProducts(catalog);
    state.samples = samples;
  }
  renderModeBadge();
  if (state.auth) {
    try {
      state.user = (await api('auth/me')).user;
    } catch {
      state.user = null;
    }
  }

  $('pricingNote').textContent =
    state.mode === 'static'
      ? 'Statik demo: örnek katalog fiyatları. Uygulamada firmanızın kayıtlı ürün fiyatları kullanılır.'
      : 'Fiyatlar firmanızın kayıtlı birim fiyatlarıdır (Firma bilgileri → Ürünler). Teslim şekli fiyatı değiştirmez; ek indirim yalnızca sizin girdiğiniz orandır.';

  renderInbox();
  renderSaved();
  bindEvents();
  if (state.samples[0] && !state.auth) selectSample(state.samples[0].id);

  if (state.auth) {
    renderUser();
    if (state.user) await loadUserData();
    await handleAuthLink();
    if (!state.user && !$('authDialog').open) openAuth('login');
  }
}

function renderModeBadge() {
  const b = $('modeBadge');
  b.className = 'badge ' + (state.mode === 'ai' ? 'ai' : 'demo');
  b.textContent =
    state.mode === 'ai' ? `AI aktif · ${state.model}` : state.mode === 'demo' ? 'Demo modu (kural tabanlı)' : 'Statik demo (kural tabanlı)';
  b.title =
    state.mode === 'ai'
      ? 'Analiz ve e-posta taslakları AI ile üretiliyor.'
      : 'AI anahtarı tanımlı değil; analiz kural tabanlı motorla yapılıyor. Kurulum için README dosyasına bakın.';
}

// ---- Gelen kutusu ----------------------------------------------------------

function renderInbox() {
  // Hesap modunda gelen kutusu yalnızca gerçek e-postalardır; örnek (demo) talepler yalnızca sunucusuz statik demoda görünür
  if (state.auth) {
    $('inboxList').innerHTML = '';
    return;
  }
  $('inboxList').innerHTML = state.samples
    .map(
      (s) => `<li><button class="inbox-item ${s.id === state.activeId ? 'active' : ''}" data-sample="${esc(s.id)}" type="button">
        <span class="from">${esc(s.from.replace(/<.*>/, '').trim() || s.from)}</span>
        <span class="subj">${esc(s.subject)}</span>
        <span class="meta"><span>${esc(formatDate(s.receivedAt))}</span><span>Örnek</span></span>
      </button></li>`,
    )
    .join('');
}

function renderSaved() {
  const saved = getSaved();
  $('savedList').innerHTML = saved.length
    ? saved
        .map(
          (s) => `<li><button class="inbox-item ${s.id === state.activeId ? 'active' : ''}" data-saved="${esc(s.id)}" type="button">
            <span class="from">${esc(s.analysis.customer?.company || s.request.from || 'Müşteri')}</span>
            <span class="subj">${esc(s.email?.subject || s.request.subject)}</span>
            <span class="meta"><span>${esc(formatDate(s.savedAt))}</span><span>${esc(formatMoney(s.total, s.currency))}</span></span>
          </button></li>`,
        )
        .join('')
    : '<li class="empty"><strong>Henüz kayıtlı teklif yok</strong><span>Bir talebi analiz edip teklifi kaydettiğinizde burada görünür.</span></li>';
}

function resetDownstream() {
  state.analysis = state.quoteInput = state.quote = state.email = null;
  ['analysisCard', 'quoteCard', 'emailCard'].forEach((id) => $(id).classList.add('hidden'));
  $('analyzeStatus').textContent = '';
}

function selectSample(id) {
  const s = state.samples.find((x) => x.id === id);
  if (!s) return;
  mailPanel.closeView();
  state.activeId = id;
  $('reqFrom').value = s.from;
  $('reqSubject').value = s.subject;
  $('reqBody').value = s.body;
  resetDownstream();
  renderInbox();
  renderSaved();
}

function loadSaved(id) {
  const s = getSaved().find((x) => x.id === id);
  if (!s) return;
  mailPanel.closeView();
  state.activeId = id;
  state.request = s.request;
  state.analysis = s.analysis;
  state.quoteInput = s.quoteInput;
  state.email = s.email;
  $('reqFrom').value = s.request.from;
  $('reqSubject').value = s.request.subject;
  $('reqBody').value = s.request.body;
  renderAnalysis();
  renderQuote();
  renderEmail();
  renderInbox();
  renderSaved();
}

function newRequest() {
  mailPanel.closeView();
  state.activeId = null;
  $('reqFrom').value = '';
  $('reqSubject').value = '';
  $('reqBody').value = '';
  resetDownstream();
  renderInbox();
  renderSaved();
  $('reqBody').focus();
}

// ---- Adım 2: analiz ---------------------------------------------------------

async function analyze() {
  const request = { from: $('reqFrom').value.trim(), subject: $('reqSubject').value.trim(), body: $('reqBody').value.trim() };
  if (!request.body) {
    $('analyzeStatus').textContent = 'Lütfen e-posta içeriğini girin.';
    return;
  }
  const btn = $('analyzeBtn');
  btn.disabled = true;
  $('analyzeStatus').textContent = state.mode === 'ai' ? 'AI talebi analiz ediyor…' : 'Analiz ediliyor…';
  try {
    let analysis;
    if (state.mode === 'static') {
      analysis = { ...analyzeRequestDemo(request, { products: state.demoProducts }), products: state.demoProducts };
    } else {
      // Sunucu: firmanın kayıtlı ürünleri + e-posta otomasyonuyla ortak envanter değerlendirmesi
      analysis = await api('analyze', { method: 'POST', body: request });
    }
    state.request = request;
    state.analysis = analysis;
    state.email = null;
    state.quoteInput = {
      lines: createQuoteLines(analysis, analysis.products),
      incoterm: String(analysis.incoterm || '').toUpperCase(),
      extraDiscountPercent: 0,
    };
    $('analyzeStatus').textContent = '';
    renderAnalysis();
    renderQuote();
    $('emailCard').classList.add('hidden');
    $('analysisCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    $('analyzeStatus').textContent = `Hata: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

function renderAnalysis() {
  const a = state.analysis;
  const c = a.customer || {};
  $('analysisCard').classList.remove('hidden');
  const decision = { fulfillable: 'Karşılanabilir', partial: 'Kısmen / kontrol gerekli', not_fulfillable: 'Karşılanamaz' }[a.decision];
  $('analysisSource').textContent = (a.source === 'ai' ? 'AI analizi' : 'Kural tabanlı analiz') + (decision ? ` · Envanter: ${decision}` : '');
  $('analysisSummary').textContent = a.summary;
  $('analysisWarning').classList.toggle('hidden', !a.warning);
  $('analysisWarning').textContent = a.warning || '';

  const fact = (label, value, cls = '') =>
    `<div><dt>${label}</dt><dd class="${value ? esc(cls) : 'missing'}">${value ? esc(value) : 'Belirtilmemiş'}</dd></div>`;
  $('analysisFacts').innerHTML = [
    fact('Firma', c.company),
    fact('Yetkili', c.contactName),
    fact('E-posta', c.email),
    fact('Ülke / şehir', [c.country, c.city].filter(Boolean).join(' / ')),
    fact('Teslim şekli', a.incoterm ? `${a.incoterm}${a.destination ? ' ' + a.destination : ''}` : null),
    fact('Ödeme', a.paymentTerms),
    fact('İstenen termin', a.deadline),
    fact('Aciliyet', a.urgency, `urgency-${a.urgency}`),
  ].join('');

  $('itemsBody').innerHTML = a.items.length
    ? a.items
        .map((it) => {
          const p = it.productCode && (a.products || []).find((x) => x.id === it.productCode);
          return `<tr>
            <td>${esc(it.requestedText)}</td>
            <td>${p ? `${esc(p.name)}${p.sku ? ` <span class="code">${esc(p.sku)}</span>` : ''}` : '<span class="unmatched">Eşleşme yok</span>'}</td>
            <td class="num">${it.quantity ? `${formatNumber(it.quantity)} ${esc(it.unit)}` : '<span class="unmatched">—</span>'}</td>
            <td>${esc(it.note || '')}</td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="4" class="muted">Ürün kalemi tespit edilemedi.</td></tr>';

  const li = (arr, empty) => (arr.length ? arr.map((x) => `<li>${esc(x)}</li>`).join('') : `<li class="none">${empty}</li>`);
  $('missingList').innerHTML = li(a.missingInfo, 'Eksik bilgi yok 👍');
  $('notesList').innerHTML = li(a.salesNotes, 'Not yok.');
}

// ---- Adım 3: teklif -----------------------------------------------------------

function renderQuote() {
  const input = state.quoteInput;
  const products = state.analysis?.products || [];
  state.quote = calculateQuote(input, products);
  const q = state.quote;
  $('quoteCard').classList.remove('hidden');
  $('extraDiscount').value = input.extraDiscountPercent;

  // Teslim şekli: firmanın kabul ettikleri (kayıtlı değilse tüm Incoterms 2020); fiyatı değiştirmez
  const terms = state.analysis?.incoterms?.length ? state.analysis.incoterms : INCOTERMS;
  const termOptions = [...new Set([...terms, ...(q.incoterm ? [q.incoterm] : [])])];
  $('incotermSelect').innerHTML = `<option value="">— belirtilmedi —</option>${termOptions.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}`;
  $('incotermSelect').value = q.incoterm;

  const productOptions = (selected) =>
    products.map((p) => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)}${p.sku ? ` (${esc(p.sku)})` : ''}</option>`).join('');
  const meta = (l) =>
    [
      l.sku,
      l.moq != null ? `MOQ ${formatNumber(l.moq)}` : null,
      l.leadTimeDays != null ? `${l.leadTimeDays} gün` : 'termin kayıtlı değil',
      l.stockQuantity != null ? `stok ${formatNumber(l.stockQuantity)}` : null,
      l.quantityAssumed ? 'miktar varsayıldı (MOQ)' : null,
    ]
      .filter(Boolean)
      .join(' · ');

  $('quoteBody').innerHTML = q.lines.length
    ? q.lines
        .map(
          (l, i) => `<tr>
          <td><select data-line="${i}" data-field="code" aria-label="Ürün">${productOptions(l.code)}</select>
            <div class="code">${esc(meta(l))}</div></td>
          <td class="num"><input type="number" min="0" step="any" value="${l.quantity}" data-line="${i}" data-field="quantity" aria-label="Miktar"> <span class="code">${esc(l.unit)}</span></td>
          <td class="num">${l.listPrice != null ? formatMoney(l.listPrice, l.currency) : '<span class="unmatched">kayıtlı değil</span>'}</td>
          <td class="num"><input type="number" min="0" step="0.01" value="${l.unitPrice.toFixed(2)}" data-line="${i}" data-field="price"
              class="${l.priceOverridden ? 'override' : ''}" title="${l.priceOverridden ? `Elle girildi. Kayıtlı: ${l.listPrice != null ? l.listPrice.toFixed(2) : '—'}` : 'Kayıtlı fiyat — değiştirebilirsiniz'}" aria-label="Birim fiyat"></td>
          <td class="num">${formatMoney(l.total, l.currency || q.currency)}</td>
          <td><button class="icon-btn" data-remove="${i}" type="button" title="Kalemi sil" aria-label="Kalemi sil">×</button></td>
        </tr>`,
        )
        .join('')
    : `<tr><td colspan="6" class="muted">${products.length ? 'Kayıtlı ürünlerinizle eşleşen kalem yok. "+ Kalem ekle" ile ekleyebilirsiniz.' : 'Firmanızda kayıtlı aktif ürün yok. Firma bilgileri → Ürünler bölümünden ekleyin.'}</td></tr>`;

  const termLabel = q.incoterm ? ` (${esc(q.incoterm)})` : ''; // müşteri e-postasından (AI) gelebilir
  $('quoteFoot').innerHTML = q.mixedCurrency
    ? '<tr class="grand"><td colspan="4" class="num">Genel toplam</td><td class="num">Farklı para birimleri</td><td></td></tr>'
    : `
    ${q.extraDiscountPercent ? `<tr><td colspan="4" class="num">Ara toplam</td><td class="num">${formatMoney(q.subtotal, q.currency)}</td><td></td></tr>
    <tr><td colspan="4" class="num">Ek indirim (%${q.extraDiscountPercent})</td><td class="num">-${formatMoney(q.extraDiscountAmount, q.currency)}</td><td></td></tr>` : ''}
    <tr class="grand"><td colspan="4" class="num">Genel toplam${termLabel}</td><td class="num">${formatMoney(q.total, q.currency)}</td><td></td></tr>`;

  $('quoteWarnings').innerHTML = q.warnings.map((w) => `<li>${esc(w)}</li>`).join('');
}

function onQuoteChange(e) {
  const t = e.target;
  if (t.id === 'incotermSelect') state.quoteInput.incoterm = t.value;
  else if (t.id === 'extraDiscount') state.quoteInput.extraDiscountPercent = Number(t.value) || 0;
  else if (t.dataset.line !== undefined) {
    const line = state.quoteInput.lines[Number(t.dataset.line)];
    if (t.dataset.field === 'code') {
      line.code = t.value;
      line.priceOverride = null;
    } else if (t.dataset.field === 'quantity') {
      line.quantity = Number(t.value) || 0;
      line.quantityAssumed = false;
    } else if (t.dataset.field === 'price') {
      const listed = state.quote.lines[Number(t.dataset.line)].listPrice;
      line.priceOverride = t.value === '' || Number(t.value) === listed ? null : Number(t.value);
    }
  } else return;
  renderQuote();
}

// ---- Adım 4: e-posta ---------------------------------------------------------

async function draftEmail() {
  if (!state.quote.lines.length && !state.analysis.missingInfo.length) {
    $('draftStatus').textContent = 'Önce teklif kalemi ekleyin.';
    return;
  }
  if (state.quote.mixedCurrency) {
    $('draftStatus').textContent = 'Teklif tek para biriminde olmalı; farklı para birimindeki kalemleri ayrı teklife alın.';
    return;
  }
  // Ürün listesi yalnızca teklif ekranı içindir; taslak isteğine gönderilmez
  const payload = { request: state.request, analysis: { ...state.analysis, products: undefined }, quote: state.quote, settings: getSettings() };
  const btn = $('draftBtn');
  btn.disabled = true;
  $('draftStatus').textContent = state.mode === 'ai' ? 'AI e-posta taslağını yazıyor…' : 'Taslak hazırlanıyor…';
  try {
    if (state.mode === 'static') {
      state.email = draftEmailTemplate(payload);
    } else {
      state.email = await api('draft-email', { method: 'POST', body: payload });
    }
    state.email.to = state.analysis.customer?.email || '';
    $('draftStatus').textContent = '';
    renderEmail();
    $('emailCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    $('draftStatus').textContent = `Hata: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

function renderEmail() {
  const e = state.email;
  if (!e) {
    $('emailCard').classList.add('hidden');
    return;
  }
  $('emailCard').classList.remove('hidden');
  $('emailSource').textContent = e.source === 'ai' ? 'AI taslağı' : 'Şablon taslağı';
  $('emailWarning').classList.toggle('hidden', !e.warning);
  $('emailWarning').textContent = e.warning || '';
  $('emailTo').value = e.to || '';
  $('emailSubject').value = e.subject;
  $('emailBody').value = e.body;
  updateMailto();
}

function syncEmailFromForm() {
  if (!state.email) return;
  state.email.to = $('emailTo').value;
  state.email.subject = $('emailSubject').value;
  state.email.body = $('emailBody').value;
  updateMailto();
}

function updateMailto() {
  const e = state.email;
  $('mailtoBtn').href = `mailto:${encodeURIComponent(e.to || '')}?subject=${encodeURIComponent(e.subject)}&body=${encodeURIComponent(e.body)}`;
}

async function copyEmail() {
  syncEmailFromForm();
  const text = `Konu: ${state.email.subject}\n\n${state.email.body}`;
  try {
    await navigator.clipboard.writeText(text);
    toast('E-posta panoya kopyalandı');
  } catch {
    $('emailBody').select();
    toast('Kopyalamak için Ctrl+C kullanın');
  }
}

async function sendEmail() {
  syncEmailFromForm();
  const btn = $('sendBtn');
  btn.disabled = true;
  $('emailStatus').textContent = 'Gönderiliyor…';
  try {
    const quoteId = state.saved.some((s) => s.id === state.activeId) ? state.activeId : null;
    const r = await api('email/send', {
      method: 'POST',
      body: { to: state.email.to, subject: state.email.subject, body: state.email.body, quoteId },
    });
    $('emailStatus').textContent = '';
    if (r.delivered) {
      toast('E-posta gönderildi');
      if (quoteId) await refreshSaved();
    } else {
      toast('E-posta servisi tanımlı olmadığı için e-posta gönderilmedi (geliştirme ortamında sunucu konsoluna yazılır)');
    }
  } catch (err) {
    $('emailStatus').textContent = `Hata: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

async function saveQuote() {
  syncEmailFromForm();
  if (state.auth) return saveQuoteToServer();
  const saved = getSaved();
  const existing = saved.find((s) => s.id === state.activeId && s.id.startsWith('teklif-'));
  const id = existing ? existing.id : `teklif-${Date.now()}`;
  const record = {
    id,
    savedAt: new Date().toISOString(),
    request: state.request,
    analysis: state.analysis,
    quoteInput: state.quoteInput,
    email: state.email,
    total: state.quote.total,
    currency: state.quote.currency,
  };
  const next = [record, ...saved.filter((s) => s.id !== id)].slice(0, 50);
  storageSet('ita.savedQuotes', next);
  state.activeId = id;
  renderSaved();
  renderInbox();
  toast('Teklif kaydedildi');
}

async function saveQuoteToServer() {
  const payload = {
    request: state.request,
    analysis: state.analysis,
    quoteInput: state.quoteInput,
    email: state.email,
    total: state.quote.total,
    currency: state.quote.currency,
  };
  const exists = state.saved.some((s) => s.id === state.activeId);
  const btn = $('saveBtn');
  btn.disabled = true;
  try {
    const { quote } = exists
      ? await api(`quotes/${encodeURIComponent(state.activeId)}`, { method: 'PUT', body: payload })
      : await api('quotes', { method: 'POST', body: payload });
    state.activeId = quote.id;
    state.saved = [quote, ...state.saved.filter((s) => s.id !== quote.id)];
    renderSaved();
    renderInbox();
    toast('Teklif kaydedildi');
  } catch (err) {
    $('emailStatus').textContent = `Hata: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

// ---- Ayarlar -----------------------------------------------------------------

// Hesapla giriş yapılmışken: bölümlere ayrılmış Firma Bilgileri paneli (veriler sunucuda, firma bazında)
const companyPanel = createCompanyPanel({
  api,
  toast,
  onCompanyChange: (company) => {
    state.serverSettings = settingsFromCompany(company);
  },
});

// Excel ve raporlar: içe aktarma, raporlar, siparişler, OneDrive (giriş yapılmışken)
const excelPanel = createExcelPanel({ api, toast });

// Firmanın posta kutusundan gelen e-postalar ve AI yanıtları (giriş yapılmışken)
const mailPanel = createMailPanel({
  api,
  toast,
  onOpen: () => {
    state.activeId = null; // örnek/kayıtlı talep vurgusunu kaldır
    renderInbox();
    renderSaved();
  },
});

function openSettings() {
  if (state.auth) {
    if (state.user) companyPanel.open();
    else openAuth('login');
    return;
  }
  // Sunucusuz statik demo: basit form, tarayıcıda saklanır
  const form = $('settingsForm');
  const s = getSettings();
  for (const [k, v] of Object.entries(s)) if (form.elements[k]) form.elements[k].value = v;
  $('settingsHint').textContent = state.auth
    ? 'Bu bilgiler e-posta imzasında ve teklif koşullarında kullanılır. Hesabınızda saklanır.'
    : 'Bu bilgiler e-posta imzasında ve teklif koşullarında kullanılır. Tarayıcınızda saklanır.';
  $('settingsDialog').showModal();
}

async function onSettingsClose() {
  if ($('settingsDialog').returnValue !== 'save') return;
  const form = $('settingsForm');
  const data = Object.fromEntries(new FormData(form).entries());
  data.validityDays = Number(data.validityDays) || DEFAULT_SETTINGS.validityDays;
  if (!state.auth) {
    storageSet('ita.settings', data);
    toast('Ayarlar kaydedildi');
    return;
  }
  try {
    state.serverSettings = (await api('settings', { method: 'PUT', body: data })).settings;
    toast('Ayarlar kaydedildi');
  } catch (err) {
    toast(`Ayarlar kaydedilemedi: ${err.message}`);
  }
}

// ---- Hesap ---------------------------------------------------------------------

function renderUser() {
  const u = state.user;
  $('userChip').classList.toggle('hidden', !u);
  $('userChip').textContent = u ? u.name : '';
  $('userChip').title = u ? `${u.email}${u.emailVerified ? '' : ' (doğrulanmadı)'}` : '';
  $('logoutBtn').classList.toggle('hidden', !u);
  $('excelBtn').classList.toggle('hidden', !u);

  // Doğrulanmamış hesap: kalıcı ve net uyarı
  const unverified = Boolean(u && !u.emailVerified);
  $('verifyBanner').classList.toggle('hidden', !unverified);
  if (unverified) {
    $('verifyBannerText').textContent =
      state.verifyNotice ||
      `E-posta adresiniz (${u.email}) henüz doğrulanmadı. Teklif e-postası gönderebilmek için gelen kutunuzdaki doğrulama bağlantısını açın.`;
  }
  $('sendBtn').classList.toggle('hidden', !u);
  $('sendBtn').title = state.mailDelivery
    ? 'E-postayı sunucu üzerinden gönder'
    : 'E-posta servisi tanımlı değil: e-posta gönderilmez (geliştirme ortamında sunucu konsoluna yazılır)';
}

async function refreshSaved() {
  state.saved = (await api('quotes')).quotes;
  renderSaved();
}

/** Girişten sonra: ayarları ve teklifleri yükle, tarayıcıda kalmış eski verileri hesaba aktar. */
async function loadUserData() {
  try {
    state.serverSettings = (await api('settings')).settings;

    const localSettings = storageGet('ita.settings', null);
    if (localSettings && !state.serverSettings) {
      try {
        state.serverSettings = (await api('settings', { method: 'PUT', body: { ...EMPTY_SETTINGS, ...localSettings } })).settings;
      } catch {
        /* geçersiz eski ayarlar — varsayılanlarla devam */
      }
    }
    storageRemove('ita.settings');

    const localQuotes = storageGet('ita.savedQuotes', []);
    if (Array.isArray(localQuotes) && localQuotes.length) {
      const { imported } = await api('quotes/import', { method: 'POST', body: { quotes: localQuotes.slice(0, 50) } });
      storageRemove('ita.savedQuotes');
      toast(`Tarayıcıdaki ${imported} teklif hesabınıza aktarıldı`);
    }
    await refreshSaved();
  } catch (err) {
    toast(`Veriler yüklenemedi: ${err.message}`);
  }
  try {
    const { company } = await api('companies/current');
    await mailPanel.start(company.id);
  } catch (err) {
    toast(`E-posta kutusu yüklenemedi: ${err.message}`);
  }
  excelPanel.handleOAuthReturn().catch((err) => toast(err.message, undefined, 'error'));
}

/** Oturum açıldı (giriş, kayıt veya şifre sıfırlama sonrası). Pencereyi çağıran taraf kapatır. */
function onSignedIn(user) {
  state.user = user;
  state.verifyNotice = null;
  renderUser();
  return loadUserData();
}

/** Oturum kapandı (çıkış veya süresi dolmuş oturum): verileri temizle, giriş penceresini mesajla aç. */
function onSignedOut({ message, success } = {}) {
  state.user = null;
  state.saved = [];
  state.serverSettings = null;
  state.verifyNotice = null;
  companyPanel.reset();
  mailPanel.reset();
  if (String(state.activeId).startsWith('teklif-')) state.activeId = null;
  renderUser();
  renderSaved();
  renderInbox();
  openAuth('login', { error: message, success });
}

async function logout() {
  const btn = $('logoutBtn');
  setBusy(btn, true, 'Çıkış yapılıyor…');
  try {
    await api('auth/logout', { method: 'POST' });
  } catch {
    /* sunucuya ulaşılamasa da yerelde çıkış yap */
  } finally {
    setBusy(btn, false);
  }
  if (state.samples[0] && !state.auth) selectSample(state.samples[0].id);
  else newRequest();
  onSignedOut({ success: 'Çıkış yaptınız.' });
}

// ---- Hesap penceresi: görünümler, alan hataları, mesajlar ----

const FIELD_INPUT = { username: 'name' }; // API alan adı → formdaki input adı

function clearFieldErrors(form) {
  form.querySelectorAll('.field-error').forEach((el) => el.remove());
  form.querySelectorAll('[aria-invalid]').forEach((el) => {
    el.removeAttribute('aria-invalid');
    el.removeAttribute('aria-describedby');
  });
}

/** Sunucunun alan bazlı hatalarını ilgili inputların altında gösterir; gösterilen hata sayısını döner. */
function showFieldErrors(form, fields) {
  let shown = 0;
  for (const [key, message] of Object.entries(fields || {})) {
    const input = form.elements[FIELD_INPUT[key] || key];
    if (!input || input.getAttribute('aria-invalid') === 'true') continue;
    const note = document.createElement('small');
    note.className = 'field-error';
    note.id = `${form.dataset.view}-${input.name}-error`;
    // Arayüzde alanın adı "Ad soyad"; API mesajındaki "Kullanıcı adı" ifadesini etiketle eşleştir
    note.textContent = key === 'username' ? message.replace('Kullanıcı adı', 'Ad soyad') : message;
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', note.id);
    input.closest('label').appendChild(note);
    if (!shown) input.focus();
    shown++;
  }
  return shown;
}

function setAlert(el, html) {
  if (!el) return;
  el.innerHTML = html || '';
  el.classList.toggle('hidden', !html);
}

function showFormError(form, err) {
  const errorEl = form.querySelector('[data-error]');
  const fieldCount = showFieldErrors(form, err.fields);

  if (err.code === 'EMAIL_TAKEN') {
    const email = form.elements.email?.value || '';
    setAlert(
      errorEl,
      `${esc(err.message)} <button class="link-btn" type="button" data-goto="login" data-prefill="${esc(email)}">Bu e-postayla giriş yapın</button>`,
    );
    return;
  }
  if (err.code === 'INVALID_CREDENTIALS' && form.elements.password) {
    form.elements.password.value = '';
    form.elements.password.focus();
  }
  if (err.code === 'VALIDATION_ERROR' && fieldCount > 0) return; // mesajlar alanların altında
  const message = err.code === 'RATE_LIMITED' && err.retryAfter ? `Çok fazla deneme yapıldı. Yaklaşık ${waitText(err.retryAfter)} sonra tekrar deneyin.` : err.message;
  setAlert(errorEl, esc(message));
}

/**
 * Hesap penceresini bir görünümle açar.
 * @param {'login'|'register'|'forgot'|'reset'|'verify-notice'} view
 * @param {{ error?: string, success?: string, prefill?: string }} [opts]
 */
function openAuth(view, { error, success, prefill } = {}) {
  const dlg = $('authDialog');
  let target;
  dlg.querySelectorAll('.auth-view').forEach((f) => {
    const active = f.dataset.view === view;
    f.classList.toggle('hidden', !active);
    clearFieldErrors(f);
    setAlert(f.querySelector('[data-error]'), '');
    setAlert(f.querySelector('[data-success]'), '');
    if (active) target = f;
  });
  setAlert(target.querySelector('[data-error]'), error ? esc(error) : '');
  setAlert(target.querySelector('[data-success]'), success ? esc(success) : '');
  if (prefill && target.elements.email) target.elements.email.value = prefill;
  if (!dlg.open) dlg.showModal();
  const firstEmpty = [...target.querySelectorAll('input')].find((i) => !i.value);
  (firstEmpty || target.querySelector('input') || target.querySelector('[type="submit"]'))?.focus();
}

/** Kayıttan hemen sonra: doğrulama e-postasının gerçek durumunu anlatan görünüm. */
function showVerifyNotice(user, ve) {
  openAuth('verify-notice');
  const email = `<strong>${esc(user.email)}</strong>`;
  const ttl = state.verificationTtlHours ? ` Bağlantı ${state.verificationTtlHours} saat geçerlidir.` : '';
  let html;
  if (ve?.sent) {
    html = `Hesabınız oluşturuldu. ${email} adresine bir doğrulama bağlantısı gönderdik; hesabınızı etkinleştirmek için e-postadaki butona tıklayın.${ttl}`;
  } else if (ve?.delivery === 'console') {
    // Canlıda sağlayıcı yoksa bağlantı konsola da yazılmaz (redact) → "konsola yazıldı" denmez
    html = `Hesabınız oluşturuldu, ancak e-posta servisi tanımlı olmadığı için ${email} adresine doğrulama e-postası <strong>gönderilmedi</strong>. (Geliştirme ortamında bağlantı sunucu konsoluna yazılır.)`;
  } else {
    html = `Hesabınız oluşturuldu, ancak doğrulama e-postası şu anda <strong>gönderilemedi</strong>. Birazdan aşağıdaki bağlantıyla yeniden deneyin.`;
  }
  $('verifyNoticeText').innerHTML = html;
  $('verifyNoticeHint').textContent =
    (ve?.sent ? 'E-posta birkaç dakika içinde gelmezse spam / gereksiz klasörünü kontrol edin. ' : '') +
    'Doğrulamadan da uygulamayı kullanabilirsiniz; yalnızca teklif e-postası gönderme doğrulama gerektirir.';
  startResendCooldown(state.resendCooldownSeconds); // sunucu da kayıttan sonra aynı süreyi bekletir
}

async function onAuthSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const view = form.dataset.view;
  if (view === 'verify-notice') {
    $('authDialog').close();
    return;
  }
  const submit = form.querySelector('[type="submit"]');
  clearFieldErrors(form);
  setAlert(form.querySelector('[data-error]'), '');
  setAlert(form.querySelector('[data-success]'), '');
  const data = Object.fromEntries(new FormData(form).entries());
  setBusy(submit, true);
  form.setAttribute('aria-busy', 'true');
  try {
    if (view === 'login') {
      const { user } = await api('auth/login', { method: 'POST', body: data });
      form.reset();
      await onSignedIn(user);
      $('authDialog').close();
      toast(`Hoş geldiniz, ${user.name}`);
    } else if (view === 'register') {
      const { user, verificationEmail } = await api('auth/register', { method: 'POST', body: data });
      form.reset();
      await onSignedIn(user);
      showVerifyNotice(user, verificationEmail);
    } else if (view === 'forgot') {
      await api('auth/forgot-password', { method: 'POST', body: data });
      // Güvenlik gereği hesabın var olup olmadığı söylenmez
      setAlert(
        form.querySelector('[data-success]'),
        state.mailDelivery
          ? // Gönderim sonucu bilerek bildirilmez (hesabın varlığı belli olmasın); bu yüzden "gönderildi" denmez
            'İsteğiniz alındı. Bu adresle kayıtlı bir hesap varsa şifre sıfırlama bağlantısı e-postayla gönderilecek. Birkaç dakika içinde gelmezse spam klasörünü kontrol edin veya tekrar deneyin.'
          : 'E-posta servisi tanımlı olmadığı için şifre sıfırlama e-postası gönderilmez. (Geliştirme ortamında, bu adresle kayıtlı bir hesap varsa bağlantı sunucu konsoluna yazılır.)',
      );
    } else if (view === 'reset') {
      const { user } = await api('auth/reset-password', { method: 'POST', body: { token: state.resetToken, password: data.password } });
      state.resetToken = null;
      form.reset();
      await onSignedIn(user);
      $('authDialog').close();
      toast('Şifreniz güncellendi, giriş yapıldı');
    }
  } catch (err) {
    showFormError(form, err);
  } finally {
    setBusy(submit, false);
    form.removeAttribute('aria-busy');
  }
}

/** E-postadaki bağlantılar: #verify=TOKEN ve #reset=TOKEN */
async function handleAuthLink() {
  const m = location.hash.match(/^#(verify|reset)=([\w-]+)$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (!state.auth) return; // statik demo: sunucu yok
  const [, kind, token] = m;
  if (kind === 'reset') {
    state.resetToken = token;
    openAuth('reset');
    return;
  }
  try {
    const { user } = await api('auth/verify-email', { method: 'POST', body: { token } });
    if (state.user && state.user.id === user.id) {
      state.user = user;
      state.verifyNotice = null;
      renderUser();
      if ($('authDialog').open) $('authDialog').close();
    }
    if (state.user) toast('E-posta adresiniz doğrulandı. Teşekkürler!', 4000);
    else openAuth('login', { success: 'E-posta adresiniz doğrulandı. Şimdi giriş yapabilirsiniz.', prefill: user.email });
  } catch (err) {
    const message = err.code === 'INVALID_TOKEN' ? 'Bu doğrulama bağlantısı geçersiz, süresi dolmuş veya daha önce kullanılmış.' : err.message;
    if (state.user && !state.user.emailVerified) {
      state.verifyNotice = `${message} Yeni bir bağlantı isteyin:`;
      renderUser();
    } else if (state.user) {
      toast(message, 4000);
    } else {
      openAuth('login', { error: `${message} Giriş yaptıktan sonra yeni bir bağlantı isteyebilirsiniz.` });
    }
  }
}

// ---- Doğrulama e-postasını tekrar gönder (uyarı satırı ve kayıt sonrası görünüm) ----

const RESEND_LABEL = 'Doğrulama e-postasını tekrar gönder';
let cooldownTimer = null;

/** İki "tekrar gönder" butonunu da geri sayımla devre dışı bırakır (sunucudaki bekleme süresiyle aynı). */
function startResendCooldown(seconds) {
  if (!seconds) return;
  state.resendReadyAt = Date.now() + seconds * 1000;
  clearInterval(cooldownTimer);
  const tick = () => {
    const left = Math.ceil((state.resendReadyAt - Date.now()) / 1000);
    for (const btn of [$('resendVerifyBtn'), $('verifyNoticeResend')]) {
      delete btn.dataset.idleLabel;
      btn.disabled = left > 0;
      btn.textContent = left > 0 ? `Tekrar gönder (${left} sn)` : RESEND_LABEL;
    }
    if (left <= 0) clearInterval(cooldownTimer);
  };
  tick();
  cooldownTimer = setInterval(tick, 1000);
}

async function resendVerification(e) {
  const btn = e.currentTarget;
  const noticeForm = btn.closest('.auth-view');
  // Sonuç: kayıt sonrası görünümdeyse pencerede, değilse bildirim olarak
  const feedback = (message, ok) => {
    if (noticeForm) {
      setAlert(noticeForm.querySelector('[data-success]'), ok ? esc(message) : '');
      setAlert(noticeForm.querySelector('[data-error]'), ok ? '' : esc(message));
    } else {
      toast(message, 4000);
    }
  };
  setBusy(btn, true, 'Gönderiliyor…');
  try {
    const r = await api('auth/resend-verification', { method: 'POST' });
    if (r.alreadyVerified) {
      state.user = { ...state.user, emailVerified: true };
      renderUser();
      feedback('E-posta adresiniz zaten doğrulanmış.', true);
      return;
    }
    state.verifyNotice = null;
    renderUser();
    feedback(
      r.sent
        ? `Yeni doğrulama bağlantısı ${state.user.email} adresine gönderildi. Önceki bağlantı artık geçersiz.`
        : 'E-posta servisi tanımlı olmadığı için doğrulama e-postası gönderilmedi. (Geliştirme ortamında bağlantı sunucu konsoluna yazılır.)',
      true,
    );
    startResendCooldown(state.resendCooldownSeconds);
  } catch (err) {
    if (err.code === 'RATE_LIMITED' && err.retryAfter) {
      startResendCooldown(Math.min(err.retryAfter, 3600));
      feedback(`Yeni doğrulama e-postası için ${waitText(err.retryAfter)} bekleyin.`, false);
    } else {
      feedback(err.message, false);
    }
  } finally {
    if (!(state.resendReadyAt > Date.now())) setBusy(btn, false);
  }
}

// ---- Olaylar -----------------------------------------------------------------

function bindEvents() {
  $('inboxList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sample]');
    if (b) selectSample(b.dataset.sample);
  });
  $('savedList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-saved]');
    if (b) loadSaved(b.dataset.saved);
  });
  $('newRequestBtn').addEventListener('click', newRequest);
  $('analyzeBtn').addEventListener('click', analyze);
  $('reqBody').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) analyze();
  });

  $('quoteCard').addEventListener('change', onQuoteChange);
  $('quoteBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-remove]');
    if (!b) return;
    state.quoteInput.lines.splice(Number(b.dataset.remove), 1);
    renderQuote();
  });
  $('addLineBtn').addEventListener('click', () => {
    const p = (state.analysis?.products || [])[0];
    if (!p) return toast('Firmanızda kayıtlı aktif ürün yok. Firma bilgileri → Ürünler bölümünden ekleyin.');
    state.quoteInput.lines.push({ code: p.id, quantity: p.minOrderQty > 0 ? p.minOrderQty : 1, quantityAssumed: false, priceOverride: null });
    renderQuote();
  });
  $('draftBtn').addEventListener('click', draftEmail);

  ['emailTo', 'emailSubject', 'emailBody'].forEach((id) => $(id).addEventListener('input', syncEmailFromForm));
  $('copyBtn').addEventListener('click', copyEmail);
  $('saveBtn').addEventListener('click', saveQuote);
  $('sendBtn').addEventListener('click', sendEmail);

  $('settingsBtn').addEventListener('click', openSettings);
  $('excelBtn').addEventListener('click', () => excelPanel.open().catch((err) => toast(err.message, undefined, 'error')));
  $('settingsDialog').addEventListener('close', onSettingsClose);

  // Hesap
  const authDlg = $('authDialog');
  authDlg.querySelectorAll('form').forEach((f) => f.addEventListener('submit', onAuthSubmit));
  authDlg.addEventListener('click', (e) => {
    const b = e.target.closest('[data-goto]');
    if (!b) return;
    // Formdaki e-postayı diğer görünüme taşı (ör. "Bu e-postayla giriş yapın", "Şifremi unuttum")
    const currentEmail = b.closest('.auth-view')?.elements?.email?.value;
    openAuth(b.dataset.goto, { prefill: b.dataset.prefill || currentEmail || undefined });
  });
  // Kullanıcı alanı düzeltmeye başlayınca o alanın hatasını kaldır
  authDlg.addEventListener('input', (e) => {
    const input = e.target;
    if (input.getAttribute?.('aria-invalid') !== 'true') return;
    input.removeAttribute('aria-invalid');
    document.getElementById(input.getAttribute('aria-describedby'))?.remove();
    input.removeAttribute('aria-describedby');
  });
  $('verifyNoticeResend').addEventListener('click', resendVerification);
  // Giriş yapılmadan pencere Esc ile kapatılamasın (sunucu modunda uygulama giriş gerektirir)
  authDlg.addEventListener('cancel', (e) => {
    if (!state.user) e.preventDefault();
  });
  $('logoutBtn').addEventListener('click', logout);
  $('resendVerifyBtn').addEventListener('click', resendVerification);
  // Uygulama açıkken aynı sekmede doğrulama / sıfırlama bağlantısı açılırsa
  if (state.auth) window.addEventListener('hashchange', handleAuthLink);
}

init().catch((err) => {
  console.error(err);
  document.querySelector('.workspace').insertAdjacentHTML('afterbegin', `<div class="alert warn">Uygulama yüklenemedi: ${esc(err.message)}</div>`);
});

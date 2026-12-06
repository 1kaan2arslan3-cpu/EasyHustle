// Firma Bilgileri paneli: temel bilgiler, ürünler, satış koşulları, paketleme/lojistik ve banka hesapları.
// Her bölüm ayrı kaydedilir; veriler /api/companies/:companyId uçlarından gelir (company_id bazlı yetki sunucuda).
import { askConfirm } from './confirm-dialog.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtNum = (n) => new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 4 }).format(n);
function fmtMoney(n, currency) {
  if (!currency) return fmtNum(n);
  try {
    return new Intl.NumberFormat('tr-TR', { style: 'currency', currency, maximumFractionDigits: 4 }).format(n);
  } catch {
    return `${fmtNum(n)} ${currency}`;
  }
}
const timeNow = () => new Date().toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });

const SECTION_PATHS = { profile: 'profile', sales: 'sales-terms', logistics: 'logistics' };
const SECTION_LABELS = { profile: 'Temel bilgiler', sales: 'Satış koşulları', logistics: 'Paketleme ve lojistik', product: 'Ürün', bank: 'Banka hesabı' };
const MAX_LOGO_BYTES = 256 * 1024;

// ---- Form yardımcıları ----------------------------------------------------------------

function fillForm(form, data) {
  for (const el of form.elements) {
    if (!el.name || el.type === 'file') continue;
    const v = data?.[el.name];
    if (el.type === 'checkbox') {
      el.checked = el.closest('[data-chips]') ? Array.isArray(v) && v.includes(el.value) : v !== false;
    } else {
      el.value = v ?? '';
    }
  }
}

function readForm(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name || el.type === 'file') continue;
    if (el.type === 'checkbox') {
      if (el.closest('[data-chips]')) {
        out[el.name] ??= [];
        if (el.checked) out[el.name].push(el.value);
      } else {
        out[el.name] = el.checked;
      }
    } else {
      out[el.name] = el.value;
    }
  }
  return out;
}

function renderChips(container, name, options) {
  container.innerHTML = options
    .map((o) => `<label class="chip"><input type="checkbox" name="${esc(name)}" value="${esc(o.value)}"><span>${esc(o.label)}</span></label>`)
    .join('');
}

function clearErrors(form) {
  form.querySelectorAll('.field-error.dyn').forEach((e) => e.remove());
  form.querySelectorAll('[aria-invalid]').forEach((el) => {
    el.removeAttribute('aria-invalid');
    el.removeAttribute('aria-describedby');
  });
  form.querySelectorAll('[data-error-for]').forEach((e) => {
    e.textContent = '';
    e.classList.add('hidden');
  });
  const general = form.querySelector('[data-error]');
  if (general) {
    general.textContent = '';
    general.classList.add('hidden');
  }
}

let errSeq = 0;
/** Alan hatalarını ilgili alanın altında gösterir; eşleşmeyenleri genel mesaja yazar. Gösterilemeyen mesaj varsa döner. */
function showErrors(form, err) {
  const fields = err.fields || {};
  const unmatched = [];
  let first = null;
  for (const [key, message] of Object.entries(fields)) {
    const top = key.split('.')[0];
    const slot = form.querySelector(`[data-error-for="${top}"]`);
    if (slot) {
      slot.textContent = message;
      slot.classList.remove('hidden');
      first ??= slot;
      continue;
    }
    const el = form.elements[key] ?? form.elements[top];
    if (el instanceof HTMLElement && el.closest('label')) {
      if (el.getAttribute('aria-invalid') === 'true') continue;
      const note = document.createElement('small');
      note.className = 'field-error dyn';
      note.id = `cerr-${++errSeq}`;
      note.textContent = message;
      el.setAttribute('aria-invalid', 'true');
      el.setAttribute('aria-describedby', note.id);
      el.closest('label').appendChild(note);
      first ??= el;
      continue;
    }
    unmatched.push(message);
  }
  const general = unmatched.length ? unmatched.join(' ') : Object.keys(fields).length ? '' : err.message;
  first?.focus?.();
  if (first && !(first instanceof HTMLInputElement || first instanceof HTMLTextAreaElement || first instanceof HTMLSelectElement)) {
    first.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  return general;
}

/** Alanın görünen adı: etiketteki metin (zorunlu/isteğe bağlı işaretleri hariç). */
function fieldLabel(el) {
  const label = el.closest('label');
  const node = label?.querySelector('.lbl') ?? label?.firstChild;
  const text = node?.cloneNode(true);
  text?.querySelectorAll?.('.req, .opt').forEach((x) => x.remove());
  return text?.textContent?.trim() || 'Bu alan';
}

/** Tarayıcı tarafında hızlı kontrol (sunucu yine doğrular): zorunlu alanlar, e-posta ve sayı biçimi. */
function clientCheck(form) {
  const fields = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    const label = fieldLabel(el);
    if (el.required && !el.value.trim()) fields[el.name] = `${label} zorunludur.`;
    else if (el.validity?.typeMismatch && el.type === 'email') fields[el.name] = 'Geçerli bir e-posta adresi girin.';
    else if (el.validity?.badInput) fields[el.name] = `${label} için geçerli bir sayı girin.`;
    else if (el.type === 'number' && el.value !== '' && (el.validity?.rangeUnderflow || el.validity?.rangeOverflow)) {
      fields[el.name] = `${label}: ${el.min || 0}–${el.max || '∞'} aralığında bir değer girin.`;
    }
  }
  return Object.keys(fields).length ? fields : null;
}

function setBusy(btn, busy) {
  if (!btn) return;
  if (busy) {
    btn.dataset.idleLabel ??= btn.textContent;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.textContent = btn.dataset.loading || btn.textContent;
  } else {
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    if (btn.dataset.idleLabel) btn.textContent = btn.dataset.idleLabel;
  }
}

const readAsDataUrl = (file) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error('Dosya okunamadı.'));
    r.readAsDataURL(file);
  });
const loadImage = (src) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Görsel açılamadı. Dosya bozuk olabilir.'));
    img.src = src;
  });
const dataUrlBytes = (u) => Math.floor(((u.length - u.indexOf(',') - 1) * 3) / 4);

/** Logoyu en fazla 512 piksele küçültür ve 256 KB sınırına sığdırır. */
async function prepareLogo(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error('Logo PNG, JPEG veya WebP olmalı.');
  if (file.size > 10 * 1024 * 1024) throw new Error('Dosya çok büyük (en fazla 10 MB).');
  const original = await readAsDataUrl(file);
  const img = await loadImage(original);
  const scale = Math.min(1, 512 / Math.max(img.naturalWidth, img.naturalHeight));
  if (scale === 1 && file.size <= MAX_LOGO_BYTES) return original;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  // Saydamlık korunur (PNG); JPEG kaynak JPEG kalır. Sığmazsa JPEG kalitesi düşürülür.
  let out = canvas.toDataURL(file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.9);
  for (const q of [0.85, 0.7]) {
    if (dataUrlBytes(out) <= MAX_LOGO_BYTES) break;
    out = canvas.toDataURL('image/jpeg', q);
  }
  if (dataUrlBytes(out) > MAX_LOGO_BYTES) throw new Error('Logo 256 KB sınırına sığdırılamadı. Daha sade bir görsel deneyin.');
  return out;
}

// ---- Panel --------------------------------------------------------------------------------

/**
 * @param {{ api: (path: string, opts?: object) => Promise<any>, toast: (msg: string, ms?: number) => void, onCompanyChange?: (company: any) => void }} deps
 */
export function createCompanyPanel({ api, toast, onCompanyChange = () => {} }) {
  const $ = (id) => document.getElementById(id);
  const dlg = $('companyDialog');
  const forms = { profile: $('panel-profile'), sales: $('panel-sales'), logistics: $('panel-logistics') };
  const productForm = $('productForm');
  const bankForm = $('bankForm');

  let st = freshState();
  let bound = false;

  function freshState() {
    return { schema: null, company: null, products: null, bank: null, tab: 'profile', dirty: new Set(), productId: null, productOriginal: null, bankId: null };
  }
  const base = () => `companies/${encodeURIComponent(st.company.id)}`;
  const sectorOf = (key) => st.schema.sectors.find((s) => s.key === key) ?? st.schema.sectors[0];

  // ---- Açma / kapama ----
  async function open(tab = 'profile') {
    bind();
    if (!dlg.open) dlg.showModal();
    switchTab(tab);
    if (st.company) return;
    setLoadError('');
    dlg.setAttribute('aria-busy', 'true');
    try {
      const [schema, { company }] = await Promise.all([st.schema ?? api('company-schema'), api('companies/current')]);
      st.schema = schema;
      setupOptions();
      applyCompany(company, { refill: true });
      await loadProducts();
    } catch (err) {
      setLoadError(`Firma bilgileri yüklenemedi: ${err.message}`);
    } finally {
      dlg.removeAttribute('aria-busy');
    }
  }

  async function requestClose() {
    if (st.dirty.size) {
      const names = [...st.dirty].map((s) => SECTION_LABELS[s] || s).join(', ');
      if (!await askConfirm(`Kaydedilmemiş değişiklikler var (${names}). Kaydetmeden kapatmak istiyor musunuz?`)) return;
    }
    dlg.close();
    // Kaydedilmemiş değişiklikleri at: bir sonraki açılışta kayıtlı değerler görünür
    if (st.dirty.size && st.company) {
      for (const s of Object.keys(forms)) fillSection(s);
      showProductList();
      showBankList();
      st.dirty.clear();
      renderDirty();
    }
  }

  /** Oturum kapanınca: önbelleği temizle (başka kullanıcı aynı tarayıcıda giriş yapabilir). */
  function reset() {
    if (dlg.open) dlg.close();
    st = { ...freshState(), schema: st.schema };
    Object.values(forms).forEach((f) => {
      f.reset();
      clearErrors(f);
    });
    $('productList').innerHTML = '';
    $('bankList').innerHTML = '';
    $('productCount').textContent = '';
    renderLogo();
    renderDirty();
  }

  function setLoadError(msg) {
    $('companyLoadError').textContent = msg;
    $('companyLoadError').classList.toggle('hidden', !msg);
  }

  // ---- Sekmeler ----
  function switchTab(tab) {
    st.tab = tab;
    for (const btn of $('companyTabs').querySelectorAll('[role="tab"]')) {
      const active = btn.dataset.tab === tab;
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
    for (const panel of dlg.querySelectorAll('.company-panel')) panel.classList.toggle('hidden', panel.dataset.section !== tab);
    if (tab === 'bank' && st.company) loadBank();
  }

  function setDirty(section, dirty) {
    if (dirty) st.dirty.add(section);
    else st.dirty.delete(section);
    renderDirty();
  }
  function renderDirty() {
    const tabOf = { profile: 'profile', sales: 'sales', logistics: 'logistics', product: 'products', bank: 'bank' };
    const dirtyTabs = new Set([...st.dirty].map((s) => tabOf[s]));
    for (const btn of $('companyTabs').querySelectorAll('[role="tab"]')) btn.classList.toggle('dirty', dirtyTabs.has(btn.dataset.tab));
  }

  // ---- Firma verisi ----
  function setupOptions() {
    const s = st.schema;
    $('sectorSelect').innerHTML = s.sectors.map((x) => `<option value="${esc(x.key)}">${esc(x.label)}</option>`).join('');
    renderChips(forms.sales.querySelector('[data-chips="paymentMethods"]'), 'paymentMethods', s.paymentMethods.map((p) => ({ value: p.key, label: p.label })));
    renderChips(forms.sales.querySelector('[data-chips="incoterms"]'), 'incoterms', s.incoterms.map((t) => ({ value: t, label: t })));
    renderChips(bankForm.querySelector('[data-chips="bankCurrencies"]'), 'currencies', s.currencies.map((c) => ({ value: c, label: c })));
    $('unitOptions').innerHTML = s.units.map((u) => `<option value="${esc(u)}">`).join('');
  }

  function sectionData(section) {
    const c = st.company;
    if (section === 'profile') return c;
    if (section === 'sales') return { ...c.salesTerms, validityDays: c.validityDays };
    return c.logistics;
  }
  function fillSection(section) {
    fillForm(forms[section], sectionData(section));
    clearErrors(forms[section]);
  }

  function applyCompany(company, { refill = false, section = null } = {}) {
    st.company = company;
    if (refill) for (const s of Object.keys(forms)) fillSection(s);
    else if (section) fillSection(section);
    $('companyTitle').textContent = company.name || 'Firma bilgileri';
    $('companySubtitle').textContent = company.name
      ? `${sectorOf(company.sector).label}${company.city || company.country ? ` · ${[company.city, company.country].filter(Boolean).join(', ')}` : ''}`
      : 'Firmanızı tanıtın: teklifler ve ileride otomatik e-posta yanıtları bu bilgilerle hazırlanır.';
    renderLogo();
    applyPermissions();
    onCompanyChange(company);
  }

  function applyPermissions() {
    const manage = Boolean(st.company?.canManage);
    dlg.classList.toggle('read-only', !manage);
    $('companyReadOnly').classList.toggle('hidden', manage);
    for (const f of [...Object.values(forms), productForm, bankForm]) {
      for (const el of f.elements) {
        if (!el.matches('[data-product-cancel],[data-bank-cancel]')) el.disabled = !manage;
      }
    }
    for (const id of ['logoInput', 'addProductBtn', 'addBankBtn']) $(id).disabled = !manage;
  }

  function renderLogo() {
    const c = st.company;
    const box = $('logoPreview');
    const avatar = $('companyAvatar');
    if (c?.logo) {
      const src = `api/${base()}/logo?v=${c.logo.version}`;
      box.innerHTML = `<img src="${esc(src)}" alt="${esc(c.name || 'Firma')} logosu">`;
      avatar.innerHTML = `<img src="${esc(src)}" alt="">`;
      avatar.classList.add('has-logo');
    } else {
      const initials = (c?.name || '').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toLocaleUpperCase('tr');
      box.innerHTML = `<span>${esc(initials || 'Logo')}</span>`;
      avatar.textContent = initials || '▲';
      avatar.classList.remove('has-logo');
    }
    $('logoRemoveBtn').classList.toggle('hidden', !c?.logo || !c.canManage);
  }

  async function saveSection(form) {
    const section = form.dataset.section;
    const stateEl = form.querySelector('[data-save-state]');
    clearErrors(form);
    stateEl.className = 'save-state muted';
    const local = clientCheck(form);
    if (local) {
      stateEl.textContent = showErrors(form, { fields: local }) || 'Lütfen işaretli alanları düzeltin.';
      stateEl.classList.add('error');
      return;
    }
    const btn = form.querySelector('[type="submit"]');
    setBusy(btn, true);
    stateEl.textContent = '';
    try {
      const { company } = await api(`${base()}/${SECTION_PATHS[section]}`, { method: 'PUT', body: readForm(form) });
      applyCompany(company, { section });
      setDirty(section, false);
      stateEl.textContent = `Kaydedildi · ${timeNow()}`;
      stateEl.classList.add('ok');
      toast(`${SECTION_LABELS[section]} kaydedildi`);
    } catch (err) {
      stateEl.textContent = showErrors(form, err) || 'Lütfen işaretli alanları düzeltin.';
      stateEl.classList.add('error');
    } finally {
      setBusy(btn, false);
    }
  }

  async function onLogoSelected(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const errEl = $('logoError');
    errEl.classList.add('hidden');
    const label = e.target.closest('label');
    label.classList.add('busy');
    try {
      const dataUrl = await prepareLogo(file);
      const { company } = await api(`${base()}/logo`, { method: 'PUT', body: { dataUrl } });
      st.company = { ...st.company, logo: company.logo };
      renderLogo();
      toast('Logo güncellendi');
    } catch (err) {
      errEl.textContent = err.fields?.logo || err.message;
      errEl.classList.remove('hidden');
    } finally {
      label.classList.remove('busy');
    }
  }

  async function removeLogo() {
    if (!await askConfirm('Firma logosu kaldırılsın mı?', { ok: 'Kaldır', danger: true })) return;
    try {
      const { company } = await api(`${base()}/logo`, { method: 'DELETE' });
      st.company = { ...st.company, logo: company.logo };
      renderLogo();
      toast('Logo kaldırıldı');
    } catch (err) {
      toast(`Logo kaldırılamadı: ${err.message}`);
    }
  }

  // ---- Ürünler ----
  async function loadProducts() {
    st.products = (await api(`${base()}/products`)).products;
    renderProducts();
  }

  function renderProducts() {
    const list = $('productList');
    const all = st.products || [];
    $('productCount').textContent = all.length ? String(all.length) : '';
    const categories = [...new Set(all.map((p) => p.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'tr'));
    $('categoryOptions').innerHTML = categories.map((c) => `<option value="${esc(c)}">`).join('');
    const q = $('productSearch').value.trim().toLocaleLowerCase('tr');
    const items = q ? all.filter((p) => [p.name, p.sku, p.category].some((s) => s.toLocaleLowerCase('tr').includes(q))) : all;
    const manage = st.company?.canManage;

    if (!all.length) {
      list.innerHTML = `<li class="empty-state">
        <strong>Henüz ürün eklenmedi</strong>
        <span class="muted">Sattığınız veya ürettiğiniz ürünleri ekleyin; teklifler ve otomatik yanıtlar bu bilgilerle hazırlanır.
        Yalnızca ürün adı zorunludur, diğer alanları ihtiyacınıza göre doldurabilirsiniz.</span>
        ${manage ? '<button type="button" class="btn primary small" data-add-product>+ İlk ürünü ekle</button>' : ''}
      </li>`;
      return;
    }
    if (!items.length) {
      list.innerHTML = '<li class="empty-state"><span class="muted">Aramanızla eşleşen ürün yok.</span></li>';
      return;
    }
    list.innerHTML = items
      .map((p) => {
        const price = p.unitPrice !== null ? `${fmtMoney(p.unitPrice, p.currency)}${p.unit ? ` / ${esc(p.unit)}` : ''}` : '<span class="muted">Fiyat yok</span>';
        const moq = [
          p.minOrderQty !== null ? `Min. ${fmtNum(p.minOrderQty)} ${esc(p.unit || '')}` : '',
          p.stockQuantity !== null ? `Stok: ${fmtNum(p.stockQuantity)}` : 'Stok: bilinmiyor',
        ]
          .filter(Boolean)
          .join(' · ');
        const meta = [p.sku, p.category, p.leadTime].filter(Boolean).map(esc).join(' · ');
        return `<li class="item-card${p.isActive ? '' : ' inactive'}">
          <div class="item-main">
            <div class="item-title">${esc(p.name)}${p.isActive ? '' : ' <span class="pill pill-muted">Pasif</span>'}</div>
            ${meta ? `<div class="item-meta">${meta}</div>` : ''}
          </div>
          <div class="item-figures"><span class="item-price">${price}</span>${moq ? `<span class="muted small-text">${moq}</span>` : ''}</div>
          ${
            manage
              ? `<div class="item-actions">
            <button type="button" class="btn small ghost" data-edit-product="${esc(p.id)}" aria-label="${esc(p.name)} ürününü düzenle">Düzenle</button>
            <button type="button" class="btn small ghost danger" data-delete-product="${esc(p.id)}" aria-label="${esc(p.name)} ürününü sil">Sil</button>
          </div>`
              : ''
          }
        </li>`;
      })
      .join('');
  }

  function currencyOptions(selected) {
    const list = [...st.schema.currencies];
    if (selected && !list.includes(selected)) list.push(selected);
    return `<option value="">—</option>${list.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}`;
  }

  function renderSectorFields(values) {
    const sectorKey = forms.profile.elements.sector.value || st.company.sector;
    const sector = sectorOf(sectorKey);
    $('sectorFieldsHint').textContent = sector.productFields.length
      ? `${sector.label} sektörüne özel alanlar. Hepsi isteğe bağlıdır.`
      : 'Sektörünüzü "Temel bilgiler" bölümünden seçerseniz size özel ürün alanları burada görünür. Dilediğiniz özelliği aşağıdan da ekleyebilirsiniz.';
    $('sectorFields').innerHTML = sector.productFields
      .map(
        (f) => `<label><span class="lbl">${esc(f.label)}${f.unit ? ` <span class="opt">(${esc(f.unit)})</span>` : ''}</span>
          <input data-attr="${esc(f.key)}" ${f.type === 'number' ? 'type="number" step="any" min="0" inputmode="decimal"' : 'maxlength="500"'} placeholder="${esc(f.placeholder || '')}" value="${esc(values[f.key] ?? '')}">
        </label>`,
      )
      .join('');
  }

  function addCustomRow(label = '', value = '') {
    const wrap = $('customAttrs');
    if (wrap.children.length >= 30) {
      toast('En fazla 30 ek özellik eklenebilir');
      return;
    }
    const row = document.createElement('div');
    row.className = 'attr-row';
    row.innerHTML = `<input data-custom="label" maxlength="80" placeholder="Özellik (ör. Renk)" aria-label="Özellik adı" value="${esc(label)}">
      <input data-custom="value" maxlength="500" placeholder="Değer (ör. Lacivert)" aria-label="Özellik değeri" value="${esc(value)}">
      <button type="button" class="icon-btn" data-remove-attr aria-label="Özelliği kaldır">×</button>`;
    wrap.appendChild(row);
    return row;
  }

  function openProductEditor(product = null) {
    st.productId = product?.id ?? null;
    st.productOriginal = product;
    clearErrors(productForm);
    $('productFormTitle').textContent = product ? `Ürünü düzenle: ${product.name}` : 'Yeni ürün';
    $('productCurrency').innerHTML = currencyOptions(product?.currency);
    fillForm(productForm, product ?? { isActive: true, currency: st.company.salesTerms?.currency || '' });
    renderSectorFields(product?.attributes.fields ?? {});
    $('customAttrs').innerHTML = '';
    for (const a of product?.attributes.custom ?? []) addCustomRow(a.label, a.value);
    $('productListView').classList.add('hidden');
    productForm.classList.remove('hidden');
    setDirty('product', false);
    productForm.elements.name.focus();
  }

  function showProductList() {
    productForm.classList.add('hidden');
    $('productListView').classList.remove('hidden');
    st.productId = null;
    st.productOriginal = null;
    setDirty('product', false);
  }

  async function cancelProduct() {
    if (st.dirty.has('product') && !await askConfirm('Ürün değişiklikleri kaydedilmedi. Vazgeçmek istiyor musunuz?')) return;
    showProductList();
  }

  function readProduct() {
    const d = readForm(productForm);
    const toNum = (v) => (v === '' ? null : Number(v));
    // Başka bir sektörün alanlarında kayıtlı değerler korunur (sektör değiştirilmiş olabilir)
    const fields = { ...(st.productOriginal?.attributes.fields ?? {}) };
    for (const input of $('sectorFields').querySelectorAll('[data-attr]')) fields[input.dataset.attr] = input.value.trim();
    const custom = [...$('customAttrs').querySelectorAll('.attr-row')]
      .map((row) => ({ label: row.querySelector('[data-custom="label"]').value.trim(), value: row.querySelector('[data-custom="value"]').value.trim() }))
      .filter((a) => a.label || a.value);
    return {
      ...d,
      unitPrice: toNum(d.unitPrice),
      minOrderQty: toNum(d.minOrderQty),
      stockQuantity: toNum(d.stockQuantity),
      productionCapacity: toNum(d.productionCapacity),
      leadTimeDays: toNum(d.leadTimeDays),
      attributes: { fields, custom },
    };
  }

  async function saveProduct(e) {
    e.preventDefault();
    clearErrors(productForm);
    const general = productForm.querySelector('[data-error]');
    const local = clientCheck(productForm);
    const showGeneral = (msg) => {
      general.textContent = msg;
      general.classList.toggle('hidden', !msg);
    };
    if (local) return showGeneral(showErrors(productForm, { fields: local }));
    const body = readProduct();
    if (body.unitPrice !== null && !body.currency) {
      return showGeneral(showErrors(productForm, { fields: { currency: 'Fiyat girildiyse para birimini seçin.' } }));
    }
    const btn = productForm.querySelector('[type="submit"]');
    setBusy(btn, true);
    try {
      const editing = st.productId;
      const { product } = editing
        ? await api(`${base()}/products/${encodeURIComponent(editing)}`, { method: 'PUT', body })
        : await api(`${base()}/products`, { method: 'POST', body });
      st.products = [product, ...st.products.filter((p) => p.id !== product.id)].sort(
        (a, b) => Number(b.isActive) - Number(a.isActive) || a.name.localeCompare(b.name, 'tr'),
      );
      showProductList();
      renderProducts();
      toast(editing ? 'Ürün güncellendi' : 'Ürün eklendi');
    } catch (err) {
      showGeneral(showErrors(productForm, err));
    } finally {
      setBusy(btn, false);
    }
  }

  async function deleteProduct(id) {
    const p = st.products.find((x) => x.id === id);
    if (!p || !await askConfirm(`"${p.name}" ürünü silinsin mi? Bu işlem geri alınamaz.`, { ok: 'Sil', danger: true })) return;
    try {
      await api(`${base()}/products/${encodeURIComponent(id)}`, { method: 'DELETE' });
      st.products = st.products.filter((x) => x.id !== id);
      renderProducts();
      toast('Ürün silindi');
    } catch (err) {
      toast(`Ürün silinemedi: ${err.message}`, 4000);
    }
  }

  // ---- Banka hesapları ----
  function setBankUnavailable(msg) {
    $('bankUnavailable').textContent = msg;
    $('bankUnavailable').classList.toggle('hidden', !msg);
    $('bankListView').classList.toggle('hidden', Boolean(msg));
  }

  async function loadBank() {
    if (!st.company.canManage) {
      setBankUnavailable('Banka bilgilerini yalnızca firma yöneticileri görüntüleyebilir.');
      return;
    }
    if (st.bank) return;
    try {
      st.bank = (await api(`${base()}/bank-accounts`)).bankAccounts;
      setBankUnavailable('');
      renderBank();
    } catch (err) {
      setBankUnavailable(err.message);
    }
  }

  function renderBank() {
    const list = $('bankList');
    if (!st.bank.length) {
      list.innerHTML = `<li class="empty-state"><strong>Kayıtlı banka hesabı yok</strong>
        <span class="muted">Ödeme alacağınız hesapları ekleyin. İleride proforma ve ödeme talimatlarında kullanılabilir.</span></li>`;
      return;
    }
    list.innerHTML = st.bank
      .map(
        (b) => `<li class="item-card">
          <div class="item-main">
            <div class="item-title">${esc(b.bankName)}${b.branchName ? ` <span class="muted">· ${esc(b.branchName)}</span>` : ''}</div>
            <div class="item-meta">${esc(b.accountHolder)}</div>
            <div class="item-meta mono">
              ${b.iban ? `<span data-iban="${esc(b.id)}">${esc(b.ibanMasked)}</span> <button type="button" class="link-btn" data-reveal="${esc(b.id)}">Göster</button>` : ''}
              ${!b.iban && b.accountNumber ? `Hesap no: ${esc(b.accountNumber)}` : ''}
              ${b.swiftBic ? ` · SWIFT ${esc(b.swiftBic)}` : ''}
            </div>
            ${b.currencies.length ? `<div class="pill-row">${b.currencies.map((c) => `<span class="pill">${esc(c)}</span>`).join('')}</div>` : ''}
          </div>
          <div class="item-actions">
            <button type="button" class="btn small ghost" data-edit-bank="${esc(b.id)}">Düzenle</button>
            <button type="button" class="btn small ghost danger" data-delete-bank="${esc(b.id)}">Sil</button>
          </div>
        </li>`,
      )
      .join('');
  }

  function openBankEditor(account = null) {
    st.bankId = account?.id ?? null;
    clearErrors(bankForm);
    $('bankFormTitle').textContent = account ? 'Banka hesabını düzenle' : 'Yeni banka hesabı';
    fillForm(bankForm, account ?? { currencies: [] });
    $('bankListView').classList.add('hidden');
    bankForm.classList.remove('hidden');
    setDirty('bank', false);
    bankForm.elements.bankName.focus();
  }

  function showBankList() {
    bankForm.classList.add('hidden');
    bankForm.reset();
    if (!$('bankUnavailable').textContent) $('bankListView').classList.remove('hidden');
    st.bankId = null;
    setDirty('bank', false);
  }

  async function cancelBank() {
    if (st.dirty.has('bank') && !await askConfirm('Banka hesabı değişiklikleri kaydedilmedi. Vazgeçmek istiyor musunuz?')) return;
    showBankList();
  }

  async function saveBank(e) {
    e.preventDefault();
    clearErrors(bankForm);
    const general = bankForm.querySelector('[data-error]');
    const showGeneral = (msg) => {
      general.textContent = msg;
      general.classList.toggle('hidden', !msg);
    };
    const local = clientCheck(bankForm);
    if (local) return showGeneral(showErrors(bankForm, { fields: local }));
    const body = readForm(bankForm);
    if (!body.iban.trim() && !body.accountNumber.trim()) {
      return showGeneral(showErrors(bankForm, { fields: { iban: 'IBAN veya hesap numarasından en az birini girin.' } }));
    }
    const btn = bankForm.querySelector('[type="submit"]');
    setBusy(btn, true);
    try {
      const editing = st.bankId;
      const { bankAccount } = editing
        ? await api(`${base()}/bank-accounts/${encodeURIComponent(editing)}`, { method: 'PUT', body })
        : await api(`${base()}/bank-accounts`, { method: 'POST', body });
      st.bank = editing ? st.bank.map((b) => (b.id === editing ? bankAccount : b)) : [...st.bank, bankAccount];
      showBankList();
      renderBank();
      toast(editing ? 'Banka hesabı güncellendi' : 'Banka hesabı eklendi');
    } catch (err) {
      showGeneral(showErrors(bankForm, err));
    } finally {
      setBusy(btn, false);
    }
  }

  async function deleteBank(id) {
    const b = st.bank.find((x) => x.id === id);
    if (!b || !await askConfirm(`${b.bankName} hesabı (${b.ibanMasked || b.accountNumber}) silinsin mi? Bu işlem geri alınamaz.`, { ok: 'Sil', danger: true })) return;
    try {
      await api(`${base()}/bank-accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      st.bank = st.bank.filter((x) => x.id !== id);
      renderBank();
      toast('Banka hesabı silindi');
    } catch (err) {
      toast(`Silinemedi: ${err.message}`, 4000);
    }
  }

  // ---- Olaylar ----
  function bind() {
    if (bound) return;
    bound = true;

    $('companyCloseBtn').addEventListener('click', requestClose);
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      requestClose();
    });

    const tabs = $('companyTabs');
    tabs.addEventListener('click', (e) => {
      const b = e.target.closest('[role="tab"]');
      if (b) switchTab(b.dataset.tab);
    });
    tabs.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const all = [...tabs.querySelectorAll('[role="tab"]')];
      const i = all.findIndex((b) => b.dataset.tab === st.tab);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + all.length) % all.length;
      e.preventDefault();
      switchTab(all[next].dataset.tab);
      all[next].focus();
    });

    for (const form of Object.values(forms)) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        saveSection(form);
      });
      form.addEventListener('input', () => {
        setDirty(form.dataset.section, true);
        const s = form.querySelector('[data-save-state]');
        s.textContent = 'Kaydedilmemiş değişiklikler';
        s.className = 'save-state muted';
      });
    }
    // Alan düzeltilmeye başlanınca hatasını kaldır
    dlg.addEventListener('input', (e) => {
      const el = e.target;
      if (el.getAttribute?.('aria-invalid') !== 'true') return;
      el.removeAttribute('aria-invalid');
      document.getElementById(el.getAttribute('aria-describedby'))?.remove();
      el.removeAttribute('aria-describedby');
    });

    $('logoInput').addEventListener('change', onLogoSelected);
    $('logoRemoveBtn').addEventListener('click', removeLogo);

    // Ürünler
    $('addProductBtn').addEventListener('click', () => openProductEditor());
    $('productSearch').addEventListener('input', renderProducts);
    $('productList').addEventListener('click', (e) => {
      if (e.target.closest('[data-add-product]')) return openProductEditor();
      const edit = e.target.closest('[data-edit-product]');
      if (edit) return openProductEditor(st.products.find((p) => p.id === edit.dataset.editProduct));
      const del = e.target.closest('[data-delete-product]');
      if (del) deleteProduct(del.dataset.deleteProduct);
    });
    productForm.addEventListener('submit', saveProduct);
    productForm.addEventListener('input', () => setDirty('product', true));
    productForm.querySelectorAll('[data-product-cancel]').forEach((b) => b.addEventListener('click', cancelProduct));
    $('addAttrBtn').addEventListener('click', () => addCustomRow()?.querySelector('input').focus());
    $('customAttrs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-remove-attr]');
      if (!b) return;
      b.closest('.attr-row').remove();
      setDirty('product', true);
    });

    // Banka
    $('addBankBtn').addEventListener('click', () => openBankEditor());
    $('bankList').addEventListener('click', (e) => {
      const reveal = e.target.closest('[data-reveal]');
      if (reveal) {
        const b = st.bank.find((x) => x.id === reveal.dataset.reveal);
        const span = $('bankList').querySelector(`[data-iban="${CSS.escape(b.id)}"]`);
        const shown = reveal.textContent === 'Gizle';
        span.textContent = shown ? b.ibanMasked : b.iban.replace(/(.{4})/g, '$1 ').trim();
        reveal.textContent = shown ? 'Göster' : 'Gizle';
        return;
      }
      const edit = e.target.closest('[data-edit-bank]');
      if (edit) return openBankEditor(st.bank.find((b) => b.id === edit.dataset.editBank));
      const del = e.target.closest('[data-delete-bank]');
      if (del) deleteBank(del.dataset.deleteBank);
    });
    bankForm.addEventListener('submit', saveBank);
    bankForm.addEventListener('input', () => setDirty('bank', true));
    bankForm.querySelectorAll('[data-bank-cancel]').forEach((b) => b.addEventListener('click', cancelBank));
  }

  return { open, reset };
}

/** Firma → e-posta taslağı / imza için kullanılan kısa ayar biçimi (eski "Firma ayarları" alanları). */
export function settingsFromCompany(c) {
  if (!c?.name) return null;
  return {
    companyName: c.name,
    contactName: c.contactName,
    email: c.email,
    phone: c.phone,
    validityDays: c.validityDays,
    defaultPaymentTerms: c.salesTerms?.paymentTerms || '',
  };
}

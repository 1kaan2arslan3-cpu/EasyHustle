// Excel ve raporlar paneli: içe aktarma (önizle → uygula → geri al), raporlar ve AI rapor asistanı, siparişler, OneDrive.
// Sunucu her şeyi doğrular ve hesaplar; bu dosya yalnızca gösterir ve kullanıcının onayını alır.
import { askConfirm } from './confirm-dialog.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const $ = (id) => document.getElementById(id);
const fmtNum = (n, d = 2) => (n === null || n === undefined || n === '' ? '—' : Number(n).toLocaleString('tr-TR', { maximumFractionDigits: d }));
const fmtMoney = (n, cur) => (n === null || n === undefined ? '—' : `${Number(n).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur || ''}`.trim());
const fmtDate = (s) => (s ? new Date(s).toLocaleString('tr-TR', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const fmtVal = (v) => (v === null || v === undefined || v === '' ? '—' : typeof v === 'number' ? fmtNum(v, 4) : typeof v === 'boolean' ? (v ? 'aktif' : 'pasif') : String(v));

const IMPORT_STATUS = { preview: ['Önizleme', ''], applying: ['Uygulanıyor', ''], applied: ['Uygulandı', 'ok'], failed: ['Uygulanamadı', 'danger'], rolled_back: ['Geri alındı', 'pill-muted'], rolling_back: ['Geri alınıyor', ''], discarded: ['Vazgeçildi', 'pill-muted'] };
const ACTION = { create: ['Yeni', 'ok'], update: ['Güncelle', ''], unchanged: ['Değişmez', 'pill-muted'] };
const ORDER_STATUS = { confirmed: 'Onaylandı', delivered: 'Teslim edildi', cancelled: 'İptal' };
const WB_STATUS = { ok: ['Güncel', 'ok'], syncing: ['Eşitleniyor', ''], conflict: ['Çakışma', 'warn'], error: ['Hata', 'danger'], reconnect: ['Yeniden bağlanın', 'warn'] };
const MS_ERRORS = {
  denied: 'Microsoft hesabınıza erişim izni verilmedi. Bağlanmak için butona tekrar basıp izin ekranında onaylayın.',
  scopes: 'OneDrive dosyalarına erişim izni gerekli. Tekrar bağlanıp izinleri onaylayın.',
  state: 'Bağlantı isteğinin süresi doldu veya geçersiz. Lütfen butona tekrar basın.',
  session: 'Oturumunuz sona ermiş. Giriş yaptıktan sonra tekrar deneyin.',
  exchange: 'Microsoft ile bağlantı tamamlanamadı. Lütfen birkaç dakika sonra tekrar deneyin.',
  no_refresh_token: 'Microsoft kalıcı erişim vermedi. Lütfen tekrar bağlanın.',
  forbidden: 'Microsoft hesabını yalnızca firma sahibi veya yöneticisi bağlayabilir.',
  config: 'OneDrive bağlantısı şu anda kullanılamıyor.',
  microsoft: 'Microsoft bağlantıyı tamamlayamadı. Lütfen tekrar deneyin.',
};
// Rapor parametre alanları (sunucu ayrıca doğrular)
const PARAM_FIELDS = {
  priceList: [{ key: 'category', label: 'Kategori', type: 'text' }],
  inventory: [{ key: 'lowStockThreshold', label: 'Düşük stok eşiği', type: 'number' }],
  lowStock: [{ key: 'threshold', label: 'Stok eşiği', type: 'number' }],
  orders: [
    { key: 'from', label: 'Başlangıç', type: 'date' },
    { key: 'to', label: 'Bitiş', type: 'date' },
    { key: 'customer', label: 'Müşteri', type: 'text' },
  ],
  monthlySales: [
    { key: 'from', label: 'Başlangıç ayı', type: 'month' },
    { key: 'to', label: 'Bitiş ayı', type: 'month' },
  ],
  proformas: [
    { key: 'from', label: 'Başlangıç', type: 'date' },
    { key: 'to', label: 'Bitiş', type: 'date' },
  ],
  businessSummary: [{ key: 'year', label: 'Yıl', type: 'number' }],
};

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
const show = (el, on) => el.classList.toggle('hidden', !on);
const showError = (el, msg) => {
  el.textContent = msg || '';
  show(el, Boolean(msg));
};

/** @param {{ api: Function, toast: Function }} deps */
export function createExcelPanel({ api, toast }) {
  const dlg = $('excelDialog');
  let st = { companyId: null, canManage: false, fields: [], reports: [], job: null, offset: 0, mapping: {}, source: {}, ms: null };
  let bound = false;
  const base = () => `companies/${encodeURIComponent(st.companyId)}`;
  const url = (p) => `api/${base()}/${p}`;

  // ---- Genel ----
  async function open(tab = 'import') {
    bind();
    const { company } = await api('companies/current');
    st.companyId = company.id;
    st.canManage = ['owner', 'admin'].includes(company.role);
    dlg.classList.toggle('read-only', !st.canManage);
    show($('excelReadOnly'), !st.canManage);
    $('templateLink').href = url('templates/products');
    if (!dlg.open) dlg.showModal();
    switchTab(tab);
    await Promise.all([loadFields(), loadHistory(), loadReports()]).catch((e) => toast(e.message, undefined, 'error'));
  }

  function switchTab(tab) {
    for (const b of $('excelTabs').querySelectorAll('[role="tab"]')) {
      const on = b.dataset.xtab === tab;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      show($(`xpanel-${b.dataset.xtab}`), on);
    }
    if (tab === 'orders') loadOrders().catch((e) => toast(e.message, undefined, 'error'));
    if (tab === 'onedrive') loadMicrosoft().catch((e) => toast(e.message, undefined, 'error'));
  }

  async function loadFields() {
    if (st.fields.length) return;
    st.fields = (await api(`${base()}/imports/fields`)).fields;
  }

  // ---- İçe aktarma ----
  async function upload(file) {
    showError($('importError'), '');
    if (!file) return;
    const btn = $('importPickBtn');
    btn.classList.add('busy');
    try {
      const res = await fetch(url('imports'), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file, credentials: 'include' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Yüklenemedi (${res.status}).`);
      setJob(data.import);
      await loadHistory();
    } catch (err) {
      showError($('importError'), err.message);
    } finally {
      btn.classList.remove('busy');
      $('importFile').value = '';
    }
  }

  function setJob(job, { source = null } = {}) {
    st.job = job;
    st.offset = 0;
    st.mapping = { ...(job.mapping || {}) };
    st.source = source || Object.fromEntries(Object.entries(job.mapping || {}).map(([h, f]) => [h, f ? 'dictionary' : null]));
    renderJob();
  }

  function renderJob() {
    const j = st.job;
    show($('importPreview'), Boolean(j));
    if (!j) return;
    $('importFileName').textContent = `${j.fileName}${j.sheetName ? ` · ${j.sheetName}` : ''}${j.source === 'onedrive' ? ' · OneDrive' : ''}`;
    const t = j.totals || {};
    $('importTotals').innerHTML = [
      ['Satır', t.rows, ''],
      ['Yeni', t.create, t.create ? 'ok' : ''],
      ['Güncellenecek', t.update, ''],
      ['Değişmeyen', t.unchanged, ''],
      ['Hatalı', t.invalid, t.invalid ? 'warn' : ''],
    ]
      .map(([l, n, c]) => `<span class="stat-chip ${c}">${esc(l)}: <b>${fmtNum(n || 0, 0)}</b></span>`)
      .join('');
    const [label, cls] = IMPORT_STATUS[j.status] || [j.status, ''];
    $('importStatus').textContent = label;
    $('importStatus').className = `pill ${cls}`;
    const notices = [...(j.warnings || [])];
    if (j.previouslyApplied) notices.push(`Bu dosya daha önce uygulandı (${fmtDate(j.previouslyApplied.appliedAt)}). Değişmeyen satırlar atlanır.`);
    if (j.status === 'failed' && j.error) notices.push(j.error);
    $('importNotice').textContent = notices.join(' ');
    show($('importNotice'), notices.length > 0);

    // Eşleme
    const options = (sel) => [`<option value="">— kullanma —</option>`, ...st.fields.map((f) => `<option value="${esc(f.key)}"${f.key === sel ? ' selected' : ''}>${esc(f.label)}</option>`)].join('');
    const editable = st.canManage && j.status === 'preview';
    $('mappingBody').innerHTML = (j.headers || [])
      .map((h, i) => {
        const sample = (j.samples || []).map((r) => r[i]).filter((v) => v !== null && v !== '').slice(0, 2).join(' · ');
        const src = st.source[h] === 'ai' ? '<span class="src-tag">AI</span>' : '';
        return `<tr><td>${esc(h)}${src}</td><td class="sample">${esc(sample)}</td><td><select data-map-col="${i}" ${editable ? '' : 'disabled'} aria-label="${esc(h)} sütununun alanı">${options(st.mapping[h])}</select></td></tr>`;
      })
      .join('');
    for (const b of [$('mappingSaveBtn'), $('mappingAiBtn'), $('importCurrency')]) b.disabled = !editable;
    $('importCurrency').value = j.defaultCurrency || '';
    $('mappingNote').textContent = '';

    // Hatalar
    const issues = j.issues || [];
    show($('issuesBox'), issues.length > 0);
    $('issueList').innerHTML = issues
      .slice(0, 200)
      .map((i) => `<li>${i.line ? `<span class="line">Satır ${i.line}</span>` : ''}${esc(i.message)}</li>`)
      .join('') + (issues.length > 200 ? `<li>… ve ${issues.length - 200} hata daha</li>` : '');

    // Önizleme
    renderPreviewRows(j.preview || [], false);
    $('importApplyBtn').disabled = !j.canApply;
    const changes = (t.create || 0) + (t.update || 0);
    $('importState').textContent = j.status !== 'preview' ? '' : t.invalid ? 'Hatalı satırları düzeltip dosyayı yeniden yükleyin.' : t.mappingInvalid ? 'Sütun eşlemesini tamamlayın.' : changes ? `${changes} ürün değişecek.` : 'Uygulanacak değişiklik yok.';
    show($('importDiscardBtn'), j.status === 'preview');
    show($('importApplyBtn'), j.status === 'preview');
  }

  function renderPreviewRows(rows, append) {
    const html = rows
      .map((r) => {
        const [label, cls] = ACTION[r.action] || [r.action, ''];
        const changes =
          r.action === 'update'
            ? r.changed.map((c) => `<b>${esc(c.label)}:</b> ${esc(fmtVal(c.before))} → ${esc(fmtVal(c.after))}`).join(' · ')
            : r.action === 'create'
              ? r.changed.filter((c) => !['name', 'sku', 'isActive'].includes(c.field)).map((c) => `<b>${esc(c.label)}:</b> ${esc(fmtVal(c.after))}`).join(' · ')
              : '';
        return `<tr><td class="num">${r.line}</td><td><span class="pill ${cls}">${label}</span></td><td>${esc(r.name)}</td><td class="mono">${esc(r.sku || '')}</td><td class="changes">${changes}</td></tr>`;
      })
      .join('');
    if (append) $('previewBody').insertAdjacentHTML('beforeend', html);
    else $('previewBody').innerHTML = html || '<tr><td colspan="5" class="muted">Uygulanabilir satır yok.</td></tr>';
    const total = (st.job.totals?.valid || 0);
    show($('previewMoreBtn'), st.offset + 200 < total);
  }

  async function morePreview() {
    st.offset += 200;
    const { import: j } = await api(`${base()}/imports/${st.job.id}?offset=${st.offset}`);
    renderPreviewRows(j.preview || [], true);
  }

  function readMapping() {
    const m = {};
    for (const sel of $('mappingBody').querySelectorAll('select[data-map-col]')) m[st.job.headers[Number(sel.dataset.mapCol)]] = sel.value || null;
    return m;
  }

  async function saveMapping() {
    const btn = $('mappingSaveBtn');
    setBusy(btn, true);
    try {
      const { import: j } = await api(`${base()}/imports/${st.job.id}/mapping`, { method: 'PUT', body: { mapping: readMapping(), defaultCurrency: $('importCurrency').value || null } });
      setJob(j);
    } catch (err) {
      $('mappingNote').textContent = err.message;
    } finally {
      setBusy(btn, false);
    }
  }

  async function aiMapping() {
    const btn = $('mappingAiBtn');
    setBusy(btn, true);
    try {
      const r = await api(`${base()}/imports/${st.job.id}/ai-mapping`, { method: 'POST', body: {} });
      setJob(r.import, { source: r.mappingSource });
      const n = Object.values(r.mappingSource || {}).filter((s) => s === 'ai').length;
      $('mappingNote').textContent = n ? `AI ${n} sütunu eşledi. Kontrol edip uygulayın.` : 'AI ek bir eşleme önermedi.';
    } catch (err) {
      $('mappingNote').textContent = err.message;
    } finally {
      setBusy(btn, false);
    }
  }

  async function applyImport() {
    const t = st.job.totals || {};
    if (!(await askConfirm(`${t.create || 0} yeni ürün eklenecek, ${t.update || 0} ürün güncellenecek. Uygulansın mı?\n\nGerekirse içe aktarma geçmişinden geri alabilirsiniz.`, { ok: 'Uygula' }))) return;
    const btn = $('importApplyBtn');
    setBusy(btn, true);
    try {
      await api(`${base()}/imports/${st.job.id}/apply`, { method: 'POST' });
      toast('İçe aktarma uygulandı');
      st.job = null;
      renderJob();
    } catch (err) {
      const details = err.fields ? ` ${Object.entries(err.fields).slice(0, 5).map(([k, v]) => `${k}: ${v}`).join('; ')}` : '';
      $('importState').textContent = `${err.message}${details}`;
    } finally {
      setBusy(btn, false);
      await loadHistory();
    }
  }

  async function discardImport() {
    try {
      await api(`${base()}/imports/${st.job.id}`, { method: 'DELETE' });
    } catch {
      /* zaten uygulanmış / iptal edilmiş olabilir */
    }
    st.job = null;
    renderJob();
    await loadHistory();
  }

  async function loadHistory() {
    const { imports } = await api(`${base()}/imports`);
    $('importHistory').innerHTML = imports.length
      ? imports
          .slice(0, 30)
          .map((j) => {
            const [label, cls] = IMPORT_STATUS[j.status] || [j.status, ''];
            const t = j.totals || {};
            const summary = `${fmtNum(t.create || 0, 0)} yeni · ${fmtNum(t.update || 0, 0)} güncelleme${t.invalid ? ` · ${fmtNum(t.invalid, 0)} hatalı` : ''}`;
            const actions = [
              j.status === 'preview' ? `<button type="button" class="btn small" data-open-import="${esc(j.id)}">Önizlemeyi aç</button>` : '',
              j.status === 'applied' && st.canManage ? `<button type="button" class="btn small ghost danger" data-rollback="${esc(j.id)}">Geri al</button>` : '',
            ].join('');
            return `<li><div class="meta"><strong>${esc(j.fileName)}</strong><span class="muted small-text">${fmtDate(j.appliedAt || j.createdAt)} · ${summary}${j.source === 'onedrive' ? ' · OneDrive' : ''}</span></div><div class="row-actions"><span class="pill ${cls}">${label}</span>${actions}</div></li>`;
          })
          .join('')
      : '<li class="muted small-text">Henüz içe aktarma yok.</li>';
  }

  async function rollback(id) {
    if (!(await askConfirm('Bu içe aktarma geri alınsın mı? Eklenen ürünler silinir, güncellenenler eski değerlerine döner. İçe aktarmadan sonra elle değiştirdiğiniz bir ürün varsa geri alma yapılmaz.', { ok: 'Geri al', danger: true }))) return;
    try {
      await api(`${base()}/imports/${id}/rollback`, { method: 'POST' });
      toast('İçe aktarma geri alındı');
    } catch (err) {
      const details = err.fields ? `\n\n${Object.values(err.fields).slice(0, 5).join('\n')}` : '';
      toast(`${err.message}${details}`, 6000, 'error');
    }
    await loadHistory();
  }

  // ---- Raporlar ----
  async function loadReports() {
    if (st.reports.length) return;
    st.reports = (await api(`${base()}/exports`)).reports;
    $('reportList').innerHTML = st.reports
      .map(
        (r) => `<div class="report-card" data-report="${esc(r.type)}">
          <h4>${esc(r.title)}</h4>
          <p class="muted small-text">${esc(r.description)}</p>
          ${(PARAM_FIELDS[r.type] || []).length ? `<div class="params">${PARAM_FIELDS[r.type].map((f) => `<label>${esc(f.label)}<input type="${f.type}" name="${f.key}" ${f.type === 'number' ? 'min="0" step="any"' : ''}></label>`).join('')}</div>` : ''}
          <div class="actions"><button type="button" class="btn small primary" data-download="xlsx">Excel indir</button><button type="button" class="btn small ghost" data-download="csv">CSV</button></div>
        </div>`,
      )
      .join('');
    $('msReportSelect').innerHTML = st.reports.map((r) => `<option value="${esc(r.type)}">${esc(r.title)}</option>`).join('');
  }

  function download(type, format, params = {}) {
    const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '' && v !== null && v !== undefined)), ...(format === 'csv' ? { format: 'csv' } : {}) });
    const a = document.createElement('a');
    a.href = url(`exports/${encodeURIComponent(type)}${q.toString() ? `?${q}` : ''}`);
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function assistant(e) {
    e.preventDefault();
    const input = $('assistantInput');
    const btn = e.submitter || $('assistantForm').querySelector('button');
    showError($('assistantError'), '');
    show($('assistantResult'), false);
    if (input.value.trim().length < 3) return showError($('assistantError'), 'Hangi raporu istediğinizi yazın.');
    setBusy(btn, true);
    try {
      const { report } = await api(`${base()}/reports/assistant`, { method: 'POST', body: { request: input.value.trim() } });
      renderAssistant(report);
    } catch (err) {
      showError($('assistantError'), err.message);
    } finally {
      setBusy(btn, false);
    }
  }

  function renderAssistant(r) {
    const sh = r.sheets[0];
    const cols = sh.columns.slice(0, 7);
    const cell = (c, row) => {
      const v = row[c.key];
      if (c.type === 'money') return `<td class="num">${esc(fmtMoney(v, row.currency))}</td>`;
      if (['number', 'int'].includes(c.type)) return `<td class="num">${esc(fmtNum(v))}</td>`;
      if (c.type === 'percent') return `<td class="num">${v === null || v === undefined ? '—' : `${fmtNum(v * 100, 1)}%`}</td>`;
      if (c.type === 'date') return `<td>${v ? esc(new Date(v).toLocaleDateString('tr-TR')) : ''}</td>`;
      return `<td>${esc(v)}</td>`;
    };
    const money = (o) => (o && Object.keys(o).length ? Object.entries(o).map(([c, v]) => fmtMoney(v, c)).join(' · ') : null);
    const s = r.summary || {};
    const facts = [
      s.inventoryValue && money(s.inventoryValue) && ['Envanter değeri', money(s.inventoryValue)],
      s.totals && money(s.totals) && ['Toplam', money(s.totals)],
      s.sales && money(s.sales) && ['Satış', money(s.sales)],
      s.products !== undefined && ['Ürün', fmtNum(s.products, 0)],
      s.orders !== undefined && ['Sipariş', fmtNum(s.orders, 0)],
      s.lowStock !== undefined && ['Düşük stok', fmtNum(s.lowStock, 0)],
    ].filter(Boolean);
    $('assistantResult').innerHTML = `
      <div class="import-head"><div><h3 class="import-file">${esc(r.description)}</h3><div class="stat-chips">${facts.map(([l, v]) => `<span class="stat-chip">${esc(l)}: <b>${esc(v)}</b></span>`).join('')}</div></div>
      <a class="btn primary small" href="${esc(r.downloadUrl)}" download>Excel indir</a></div>
      <div class="table-wrap"><table class="table"><thead><tr>${cols.map((c) => `<th${['money', 'number', 'int', 'percent'].includes(c.type) ? ' class="num"' : ''}>${esc(c.header)}</th>`).join('')}</tr></thead>
      <tbody>${sh.rows.slice(0, 20).map((row) => `<tr>${cols.map((c) => cell(c, row)).join('')}</tr>`).join('') || `<tr><td colspan="${cols.length}" class="muted">Kayıt yok.</td></tr>`}</tbody></table></div>
      ${sh.rowCount > 20 ? `<p class="muted small-text">İlk 20 satır gösteriliyor (toplam ${fmtNum(sh.rowCount, 0)}). Tamamı Excel dosyasında.</p>` : ''}`;
    show($('assistantResult'), true);
  }

  // ---- Siparişler ----
  async function loadOrders() {
    const { orders } = await api(`${base()}/orders`);
    $('orderList').innerHTML = orders.length
      ? orders
          .map(
            (o) => `<tr><td class="mono">${esc(o.number)}</td><td>${esc(new Date(o.orderDate).toLocaleDateString('tr-TR'))}</td><td>${esc(o.customerCompany || o.customerName || '—')}</td>
            <td><span class="pill ${o.status === 'cancelled' ? 'pill-muted' : 'ok'}">${ORDER_STATUS[o.status] || o.status}</span></td><td class="num">${esc(fmtMoney(o.total, o.currency))}</td>
            <td>${st.canManage && o.status !== 'cancelled' ? `<button type="button" class="link-btn small-text" data-cancel-order="${esc(o.id)}">İptal et</button>` : ''}</td></tr>`,
          )
          .join('')
      : '<tr><td colspan="6" class="muted">Henüz sipariş yok.</td></tr>';
  }

  function addLine(line = {}) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><input name="name" maxlength="300" value="${esc(line.name || '')}" placeholder="Ürün adı" aria-label="Kalem adı"></td>
      <td class="num"><input name="quantity" inputmode="decimal" value="${esc(line.quantity ?? '')}" aria-label="Miktar"></td>
      <td class="num"><input name="unitPrice" inputmode="decimal" value="${esc(line.unitPrice ?? '')}" aria-label="Birim fiyat"></td>
      <td class="num" data-line-total>—</td><td><button type="button" class="icon-btn" data-remove-line aria-label="Kalemi sil">×</button></td>`;
    $('orderLines').appendChild(tr);
    updateOrderTotal();
  }
  const parseNum = (s) => {
    const t = String(s || '').trim().replace(/\s/g, '');
    if (!t) return NaN;
    return Number(t.includes(',') && !t.includes('.') ? t.replace(',', '.') : t.replace(/,/g, ''));
  };
  function updateOrderTotal() {
    // Yalnızca gösterim; kayıtta tutarları sunucu hesaplar
    let total = 0;
    for (const tr of $('orderLines').querySelectorAll('tr')) {
      const q = parseNum(tr.querySelector('[name="quantity"]').value);
      const p = parseNum(tr.querySelector('[name="unitPrice"]').value);
      const line = Number.isFinite(q) && Number.isFinite(p) ? Math.round(q * p * 100) / 100 : null;
      tr.querySelector('[data-line-total]').textContent = line === null ? '—' : fmtNum(line);
      if (line !== null) total += line;
    }
    $('orderTotal').textContent = `Toplam (tahmini): ${fmtNum(Math.round(total * 100) / 100)} ${$('orderForm').elements.currency.value.toUpperCase()}`;
  }
  function openOrderForm() {
    const f = $('orderForm');
    f.reset();
    f.elements.orderDate.value = new Date().toISOString().slice(0, 10);
    $('orderLines').innerHTML = '';
    addLine();
    showError(f.querySelector('[data-error]'), '');
    show(f, true);
  }
  async function saveOrder(e) {
    e.preventDefault();
    const f = $('orderForm');
    const btn = e.submitter;
    const lines = [...$('orderLines').querySelectorAll('tr')]
      .map((tr) => ({ name: tr.querySelector('[name="name"]').value.trim(), quantity: parseNum(tr.querySelector('[name="quantity"]').value), unitPrice: parseNum(tr.querySelector('[name="unitPrice"]').value) }))
      .filter((l) => l.name || Number.isFinite(l.quantity) || Number.isFinite(l.unitPrice));
    setBusy(btn, true);
    try {
      await api(`${base()}/orders`, {
        method: 'POST',
        body: { orderDate: f.elements.orderDate.value, customerCompany: f.elements.customerCompany.value, customerEmail: f.elements.customerEmail.value, currency: f.elements.currency.value, lines: lines.map((l) => ({ ...l, quantity: Number.isFinite(l.quantity) ? l.quantity : 'x', unitPrice: Number.isFinite(l.unitPrice) ? l.unitPrice : 'x' })) },
      });
      toast('Sipariş kaydedildi');
      show(f, false);
      await loadOrders();
    } catch (err) {
      const details = err.fields ? ` ${Object.values(err.fields).slice(0, 3).join(' ')}` : '';
      showError(f.querySelector('[data-error]'), `${err.message}${details}`);
    } finally {
      setBusy(btn, false);
    }
  }
  async function cancelOrder(id) {
    if (!(await askConfirm('Sipariş iptal edilsin mi? İptal edilen siparişler satış raporlarına girmez.', { ok: 'İptal et', danger: true }))) return;
    try {
      await api(`${base()}/orders/${id}/cancel`, { method: 'POST', body: {} });
      await loadOrders();
    } catch (err) {
      toast(err.message, undefined, 'error');
    }
  }

  // ---- OneDrive ----
  async function loadMicrosoft() {
    const ms = await api(`${base()}/microsoft`);
    st.ms = ms;
    const c = ms.connection;
    $('msCard').classList.toggle('is-connected', Boolean(c && c.status === 'active'));
    if (!ms.available && !c) {
      $('msTitle').textContent = 'OneDrive bağlantısı şu anda kullanılamıyor';
      $('msStatusText').textContent = 'Bu özellik henüz etkinleştirilmedi. Excel dosyalarını yükleme / indirme ile kullanmaya devam edebilirsiniz.';
    } else if (!c) {
      $('msTitle').textContent = 'OneDrive bağlı değil';
      $('msStatusText').textContent = 'Microsoft hesabınızı bağlayın: Excel dosyalarınızı OneDrive\'dan içe aktarın, raporları OneDrive\'a kaydedin.';
    } else if (c.status === 'reconnect') {
      $('msTitle').textContent = `⚠ ${c.accountEmail}`;
      $('msStatusText').textContent = c.lastError || 'Microsoft erişimi sona erdi. Hesabı yeniden bağlayın.';
    } else {
      $('msTitle').textContent = `✓ ${c.accountEmail}`;
      $('msStatusText').textContent = `Bağlandı: ${fmtDate(c.connectedAt)}`;
    }
    $('msConnectBtn').textContent = c ? (c.status === 'reconnect' ? 'Yeniden bağla' : 'Başka hesap bağla') : 'Microsoft hesabını bağla';
    delete $('msConnectBtn').dataset.idleLabel;
    $('msConnectBtn').disabled = !ms.available;
    show($('msDisconnectBtn'), Boolean(c));
    show($('msConnected'), Boolean(c));
    $('msWorkbooks').innerHTML = ms.workbooks.length
      ? ms.workbooks.map(workbookItem).join('')
      : '<li class="muted small-text">Henüz bağlı dosya yok.</li>';
  }

  function workbookItem(w) {
    const [label, cls] = WB_STATUS[w.status] || [w.status, ''];
    const kind = w.direction === 'import' ? 'İçe aktarma kaynağı' : `Rapor: ${st.reports.find((r) => r.type === w.reportType)?.title || w.reportType}`;
    const conflict =
      w.status === 'conflict' && w.conflict
        ? `<div class="conflict-box"><span><b>Dosya EasyHustle dışında değiştirilmiş.</b> ${esc(w.conflict.remoteModifiedBy || 'Bir kullanıcı')} · ${fmtDate(w.conflict.remoteModifiedAt)}. Verileriniz korunuyor; nasıl devam edilsin?</span>
           ${st.canManage ? `<div class="row-actions"><button type="button" class="btn small primary" data-resolve="copy" data-wb="${esc(w.id)}">Raporu yeni dosyaya kaydet</button><button type="button" class="btn small ghost danger" data-resolve="overwrite" data-wb="${esc(w.id)}">Üzerine yaz</button><button type="button" class="btn small ghost" data-resolve="keep" data-wb="${esc(w.id)}">Dosyayı bırak</button></div>` : ''}</div>`
        : '';
    return `<li><div class="meta"><strong>${w.webUrl ? `<a href="${esc(w.webUrl)}" target="_blank" rel="noopener">${esc(w.name)}</a>` : esc(w.name)}</strong>
      <span class="muted small-text">${esc(kind)}${w.lastSyncedAt ? ` · son eşitleme ${fmtDate(w.lastSyncedAt)}` : ''}${w.status === 'error' && w.lastError ? ` · ${esc(w.lastError)}` : ''}</span></div>
      <div class="row-actions"><span class="pill ${cls}">${label}</span>${st.canManage && w.status !== 'conflict' ? `<button type="button" class="btn small" data-sync="${esc(w.id)}" data-loading="Eşitleniyor…">Eşitle</button><button type="button" class="link-btn small-text" data-unlink="${esc(w.id)}">Kaldır</button>` : ''}</div>${conflict}</li>`;
  }

  async function msConnect() {
    const btn = $('msConnectBtn');
    setBusy(btn, true);
    try {
      const { url: to } = await api(`${base()}/microsoft/connect`, { method: 'POST', body: {} });
      location.assign(to);
    } catch (err) {
      showError($('msError'), err.message);
      setBusy(btn, false);
    }
  }
  async function msDisconnect() {
    if (!(await askConfirm('Microsoft bağlantısı kaldırılsın mı? Bağlı dosya listesi silinir; OneDrive\'daki dosyalarınıza dokunulmaz.', { ok: 'Bağlantıyı kaldır', danger: true }))) return;
    try {
      const r = await api(`${base()}/microsoft/connection`, { method: 'DELETE' });
      toast(r.note || 'Bağlantı kaldırıldı', 5000);
      await loadMicrosoft();
    } catch (err) {
      showError($('msError'), err.message);
    }
  }
  async function msSearch(e) {
    e.preventDefault();
    const btn = e.submitter;
    setBusy(btn, true);
    try {
      const { files } = await api(`${base()}/microsoft/files?q=${encodeURIComponent($('msSearchInput').value.trim())}`);
      const linked = new Set((st.ms?.workbooks || []).map((w) => w.name));
      $('msFiles').innerHTML = files.length
        ? files
            .map(
              (f) => `<li><div class="meta"><strong>${esc(f.name)}</strong><span class="muted small-text">${fmtDate(f.lastModifiedAt)}${f.lastModifiedBy ? ` · ${esc(f.lastModifiedBy)}` : ''}</span></div>
              <div class="row-actions">${linked.has(f.name) ? '<span class="pill pill-muted">Bağlı</span>' : `<button type="button" class="btn small" data-link-drive="${esc(f.driveId)}" data-link-item="${esc(f.itemId)}">İçe aktarma için bağla</button>`}</div></li>`,
            )
            .join('')
        : '<li class="muted small-text">Excel dosyası bulunamadı.</li>';
    } catch (err) {
      showError($('msError'), err.message);
    } finally {
      setBusy(btn, false);
    }
  }
  async function msLink(driveId, itemId, btn) {
    setBusy(btn, true);
    try {
      const { workbook } = await api(`${base()}/microsoft/workbooks`, { method: 'POST', body: { direction: 'import', driveId, itemId } });
      await loadMicrosoft();
      await msSync(workbook.id);
    } catch (err) {
      showError($('msError'), err.message);
      setBusy(btn, false);
    }
  }
  async function msSync(id, btn) {
    showError($('msError'), '');
    setBusy(btn, true);
    try {
      const r = await api(`${base()}/microsoft/workbooks/${id}/sync`, { method: 'POST' });
      if (r.import) {
        toast('Dosya değişmiş: önizleme hazır');
        switchTab('import');
        setJob(r.import);
        await loadHistory();
        return;
      }
      toast(r.changed ? 'Rapor OneDrive\'da güncellendi' : 'Dosyada değişiklik yok');
    } catch (err) {
      if (err.code !== 'SYNC_CONFLICT') showError($('msError'), err.message);
      else toast('Dosya EasyHustle dışında değiştirilmiş; üzerine yazılmadı', 5000);
    } finally {
      setBusy(btn, false);
    }
    await loadMicrosoft();
  }
  async function msResolve(id, action) {
    if (action === 'overwrite' && !(await askConfirm('Dosyadaki değişiklikler silinecek ve güncel raporla değiştirilecek. Emin misiniz?', { ok: 'Üzerine yaz', danger: true }))) return;
    if (action === 'keep' && !(await askConfirm('Dosya EasyHustle bağlantısından çıkarılsın mı? Dosyanız olduğu gibi kalır.', { ok: 'Bırak' }))) return;
    try {
      await api(`${base()}/microsoft/workbooks/${id}/resolve`, { method: 'POST', body: { action } });
      toast(action === 'copy' ? 'Rapor yeni dosyaya kaydedildi' : action === 'overwrite' ? 'Dosya güncellendi' : 'Dosya bağlantıdan çıkarıldı');
    } catch (err) {
      showError($('msError'), err.message);
    }
    await loadMicrosoft();
  }
  async function msExport(e) {
    e.preventDefault();
    const f = $('msExportForm');
    const btn = e.submitter;
    setBusy(btn, true);
    try {
      await api(`${base()}/microsoft/workbooks`, { method: 'POST', body: { direction: 'export', reportType: f.elements.reportType.value, ...(f.elements.fileName.value.trim() ? { fileName: f.elements.fileName.value.trim() } : {}) } });
      toast('Rapor OneDrive\'a kaydedildi');
      f.elements.fileName.value = '';
      await loadMicrosoft();
    } catch (err) {
      showError($('msError'), err.message);
    } finally {
      setBusy(btn, false);
    }
  }
  async function msUnlink(id) {
    if (!(await askConfirm('Dosya bağlantıdan çıkarılsın mı? OneDrive\'daki dosyaya dokunulmaz.', { ok: 'Kaldır' }))) return;
    await api(`${base()}/microsoft/workbooks/${id}`, { method: 'DELETE' }).catch((err) => showError($('msError'), err.message));
    await loadMicrosoft();
  }

  /** Microsoft yetkilendirmesinden dönüş (#ms-oauth=connected / error&reason=…) */
  async function handleOAuthReturn() {
    const m = location.hash.match(/^#ms-oauth=(connected|error)(?:&reason=([\w-]+))?/);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    await open('onedrive');
    if (m[1] === 'connected') {
      showError($('msError'), '');
      $('msSuccess').textContent = 'Microsoft hesabınız bağlandı. Excel dosyalarınızı aşağıdan arayıp bağlayabilirsiniz.';
      show($('msSuccess'), true);
    } else showError($('msError'), `Microsoft hesabı bağlanamadı. ${MS_ERRORS[m[2]] || MS_ERRORS.microsoft}`);
  }

  // ---- Olaylar ----
  function bind() {
    if (bound) return;
    bound = true;
    $('excelCloseBtn').addEventListener('click', () => dlg.close());
    $('excelTabs').addEventListener('click', (e) => {
      const b = e.target.closest('[role="tab"]');
      if (b) switchTab(b.dataset.xtab);
    });
    $('importFile').addEventListener('change', (e) => upload(e.target.files[0]));
    $('mappingSaveBtn').addEventListener('click', saveMapping);
    $('importCurrency').addEventListener('change', saveMapping); // seçim hemen önizlemeye yansır
    $('mappingAiBtn').addEventListener('click', aiMapping);
    $('importApplyBtn').addEventListener('click', applyImport);
    $('importDiscardBtn').addEventListener('click', discardImport);
    $('previewMoreBtn').addEventListener('click', () => morePreview().catch((e) => toast(e.message, undefined, 'error')));
    $('importHistory').addEventListener('click', async (e) => {
      const rb = e.target.closest('[data-rollback]');
      if (rb) return rollback(rb.dataset.rollback);
      const op = e.target.closest('[data-open-import]');
      if (op) setJob((await api(`${base()}/imports/${op.dataset.openImport}`)).import);
    });
    $('reportList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-download]');
      if (!b) return;
      const card = b.closest('[data-report]');
      const params = Object.fromEntries([...card.querySelectorAll('input[name]')].map((i) => [i.name, i.value.trim()]));
      download(card.dataset.report, b.dataset.download, params);
    });
    $('assistantForm').addEventListener('submit', assistant);
    $('orderNewBtn').addEventListener('click', openOrderForm);
    $('orderCancelForm').addEventListener('click', () => show($('orderForm'), false));
    $('orderAddLine').addEventListener('click', () => addLine());
    $('orderLines').addEventListener('input', updateOrderTotal);
    $('orderForm').elements.currency.addEventListener('input', updateOrderTotal);
    $('orderLines').addEventListener('click', (e) => {
      if (e.target.closest('[data-remove-line]') && $('orderLines').children.length > 1) {
        e.target.closest('tr').remove();
        updateOrderTotal();
      }
    });
    $('orderForm').addEventListener('submit', saveOrder);
    $('orderList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-cancel-order]');
      if (b) cancelOrder(b.dataset.cancelOrder);
    });
    $('msConnectBtn').addEventListener('click', msConnect);
    $('msDisconnectBtn').addEventListener('click', msDisconnect);
    $('msSearchForm').addEventListener('submit', msSearch);
    $('msExportForm').addEventListener('submit', msExport);
    $('msFiles').addEventListener('click', (e) => {
      const b = e.target.closest('[data-link-item]');
      if (b) msLink(b.dataset.linkDrive, b.dataset.linkItem, b);
    });
    $('msWorkbooks').addEventListener('click', (e) => {
      const s = e.target.closest('[data-sync]');
      if (s) return msSync(s.dataset.sync, s);
      const r = e.target.closest('[data-resolve]');
      if (r) return msResolve(r.dataset.wb, r.dataset.resolve);
      const u = e.target.closest('[data-unlink]');
      if (u) return msUnlink(u.dataset.unlink);
    });
  }

  return { open, handleOAuthReturn };
}

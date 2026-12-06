// AI satış temsilcisi arayüzü:
//   - Sol panel "Gelen talepler": firmanın posta kutusuna gelen gerçek e-postalar (filtreli)
//   - Üst bar "Yanıtlananlar": tüm taleplerin takip tablosu (müşteri, talep, uygunluk, kalan gün, durum)
//   - Konuşma görünümü: yazışma geçmişi, talep + envanter değerlendirmesi, zaman takibi, proforma, AI yanıtı (onay/düzenleme)
//   - ⚙ ayarlar: tek tıkla Gmail bağlantısı (Google OAuth), gönderim modu
// Ekrandaki her bilgi sunucudan gelir; demo / sahte sonuç yoktur.
import { askConfirm } from './confirm-dialog.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtDate = (iso, withYear = false) => {
  if (!iso) return '';
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString('tr-TR', today && !withYear ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: 'short', ...(withYear ? { year: 'numeric' } : {}), hour: '2-digit', minute: '2-digit' });
};
const fmtNum = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('tr-TR', { maximumFractionDigits: 4 }));
const fmtMoney = (n, cur) => (n === null || n === undefined ? '—' : `${cur || ''} ${Number(n).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`.trim());
const elapsed = (h) => (h === null || h === undefined ? '—' : h < 1 ? '1 saatten az' : h < 48 ? `${h} saat` : `${Math.floor(h / 24)} gün`);

export const STAGES = {
  new: ['Yeni talep', ''],
  analyzed: ['AI tarafından analiz edildi', ''],
  auto_replied: ['Otomatik cevaplandı', 'ok'],
  proforma_sent: ['Proforma gönderildi', 'ok'],
  awaiting_approval: ['Firma onayı bekliyor', 'warn'],
  awaiting_customer: ['Müşteri cevabı bekleniyor', ''],
  missing_info: ['Bilgi eksik', 'warn'],
  not_fulfillable: ['Envantere uygun değil', 'danger'],
  completed: ['Tamamlandı', 'ok'],
  error: ['Hata oluştu', 'danger'],
};
const DECISION = { fulfillable: ['Karşılanabilir', 'ok'], partial: ['Kısmen / değerlendirme gerekli', 'warn'], not_fulfillable: ['Karşılanamaz', 'danger'] };
const URGENCY = { overdue: ['Süresi geçti', 'danger'], critical: ['Kritik — üretim süresi yetmiyor', 'danger'], high: ['Yüksek', 'warn'], normal: ['Normal', ''], stated: ['Müşteri acil belirtti (tarih yok)', 'warn'], unknown: ['Bilinmiyor (tarih yok)', 'pill-muted'] };
const MSG_STATUS = {
  received: 'Alındı',
  processing: 'İşleniyor',
  processed: 'İşlendi',
  failed: 'İşlenemedi',
  ignored: 'Yok sayıldı',
  pending_approval: 'Onay bekliyor',
  approved: 'Onaylandı',
  sending: 'Gönderiliyor',
  sent: 'Gönderildi',
  send_failed: 'Gönderilemedi',
  rejected: 'Reddedildi',
};
const LANG = { tr: 'Türkçe', en: 'İngilizce', de: 'Almanca', ru: 'Rusça', fr: 'Fransızca', es: 'İspanyolca', ar: 'Arapça', it: 'İtalyanca', az: 'Azerice' };
const INTENT = { quote_request: 'Fiyat talebi', proforma_request: 'Proforma talebi', order: 'Sipariş', product_question: 'Ürün sorusu', complaint: 'Şikâyet', legal: 'Hukuki', contract: 'Sözleşme', payment: 'Ödeme', other: 'Diğer' };
const EVENT = {
  received: 'E-posta alındı',
  ignored: 'Otomatik / sistem e-postası (yanıtlanmadı)',
  processed: 'AI talebi analiz etti, envanter kontrolü yapıldı, yanıt hazırlandı',
  analyzed: 'AI analiz etti (yanıt gerekmiyor)',
  process_failed: 'AI işleyemedi',
  edited: 'Taslak düzenlendi',
  approved: 'Yetkili onayladı',
  rejected: 'Taslak reddedildi',
  sent: 'Gönderildi',
  send_failed: 'Gönderim başarısız',
  reprocess: 'Yeniden işlendi',
  proforma_created: 'Yetkili proforma oluşturdu',
  completed: 'Tamamlandı olarak işaretlendi',
};
const MODE = { gmail: 'Gmail API', smtp: 'firmanın posta sunucusu (SMTP)', platform: 'EasyHustle e-posta servisi' };
// Google dönüşündeki hata kodları → kullanıcıya anlaşılır açıklama
const OAUTH_ERRORS = {
  denied: 'Google hesabınıza erişim izni verilmedi. Bağlanmak için butona tekrar basıp izin ekranında "İzin ver"i seçin.',
  scopes: 'E-postalarınızı okuma ve yanıt gönderme izinlerinin ikisi de gereklidir. Tekrar bağlanıp izin ekranındaki tüm kutuları işaretleyin.',
  state: 'Bağlantı isteğinin süresi doldu veya geçersiz. Lütfen butona tekrar basın.',
  session: 'Oturumunuz sona ermiş. Giriş yaptıktan sonra butona tekrar basın.',
  exchange: 'Google ile bağlantı tamamlanamadı. Lütfen birkaç dakika sonra tekrar deneyin.',
  no_refresh_token: 'Google kalıcı erişim vermedi. Google hesabınızın "Üçüncü taraf erişimi" sayfasından EasyHustle\'ı kaldırıp tekrar bağlanın.',
  in_use: 'Bu Gmail hesabı başka bir firmaya bağlı. Farklı bir hesap seçin.',
  forbidden: 'E-posta hesabını yalnızca firma sahibi veya yöneticisi bağlayabilir.',
  config: 'Gmail bağlantısı şu anda kullanılamıyor. Lütfen daha sonra tekrar deneyin.',
  google: 'Google isteği tamamlayamadı. Lütfen tekrar deneyin.',
};
const EDITABLE = ['pending_approval', 'send_failed'];

const pill = ([label, tone]) => `<span class="pill ${tone || 'pill-muted'}">${esc(label)}</span>`;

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

function clearErrors(form) {
  form.querySelectorAll('.field-error.dyn').forEach((e) => e.remove());
  form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
  const g = form.querySelector('[data-error]');
  if (g) g.classList.add('hidden');
}

function showErrors(form, err) {
  let rest = '';
  const fields = err.fields || {};
  for (const [k, msg] of Object.entries(fields)) {
    const el = form.elements[k];
    if (el instanceof HTMLElement && el.closest('label')) {
      el.setAttribute('aria-invalid', 'true');
      const n = document.createElement('small');
      n.className = 'field-error dyn';
      n.textContent = msg;
      el.closest('label').appendChild(n);
    } else rest += `${msg} `;
  }
  return rest.trim() || (Object.keys(fields).length ? '' : err.message);
}

/**
 * @param {{ api: Function, toast: Function, onOpen: () => void }} deps
 */
export function createMailPanel({ api, toast, onOpen }) {
  const $ = (id) => document.getElementById(id);
  let st = fresh();
  let bound = false;
  let pollTimer = null;

  function fresh() {
    return { companyId: null, overview: null, filter: 'all', threads: [], all: [], trackerStage: '', activeId: null, detail: null, draft: null, dirty: false, view: null };
  }
  const base = () => `companies/${encodeURIComponent(st.companyId)}/mail`;
  const workspace = () => document.querySelector('.workspace');

  // ---- Başlat / sıfırla ----
  async function start(companyId) {
    bind();
    st.companyId = companyId;
    $('mailInbox').classList.remove('hidden');
    $('mailSettingsBtn').classList.remove('hidden');
    $('trackerBtn').classList.remove('hidden');
    await refresh();
    handleOAuthReturn();
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh({ quiet: true }).catch(() => {});
    }, 30_000);
  }

  function reset() {
    clearInterval(pollTimer);
    pollTimer = null;
    closeView();
    if ($('mailDialog').open) $('mailDialog').close();
    st = fresh();
    for (const id of ['mailInbox', 'mailSettingsBtn', 'trackerBtn']) $(id).classList.add('hidden');
    $('mailThreadList').innerHTML = '';
  }

  function handleOAuthReturn() {
    const m = location.hash.match(/^#mail-oauth=(connected|error)(?:&reason=([\w-]+))?/);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    // Google'dan dönüşte kullanıcı doğrudan e-posta ayarlarına getirilir
    openSettings().then(() => {
      if (m[1] === 'connected') {
        $('mailDialogSuccess').textContent = 'E-posta hesabınız başarıyla bağlandı. Gelen kutunuz birkaç saniye içinde kontrol edilecek.';
        $('mailDialogSuccess').classList.remove('hidden');
        syncNow()
          .then(() => openSettings({ keepMessages: true }))
          .catch(() => {});
      } else {
        $('mailDialogError').textContent = `Gmail hesabı bağlanamadı. ${OAUTH_ERRORS[m[2]] || OAUTH_ERRORS.google}`;
        $('mailDialogError').classList.remove('hidden');
      }
    });
  }

  async function refresh({ quiet = false } = {}) {
    if (!st.companyId) return;
    try {
      const [overview, { threads }] = await Promise.all([api(`${base()}/overview`), api(`${base()}/threads`)]);
      st.overview = overview;
      st.all = threads;
      renderStatus();
      renderThreads();
      if (st.view === 'tracker') renderTracker();
      if (st.activeId && !st.dirty && quiet) {
        const t = threads.find((x) => x.id === st.activeId);
        if (t && st.detail && (t.messageCount !== st.detail.messages.length || t.status !== st.detail.thread.status)) openThread(st.activeId, { keepScroll: true });
      }
    } catch (err) {
      if (!quiet) $('mailStatusLine').textContent = `E-postalar yüklenemedi: ${err.message}`;
    }
  }

  // ---- Sol liste ----
  const FILTERS = {
    all: () => true,
    pending: (t) => ['awaiting_approval', 'missing_info', 'not_fulfillable'].includes(t.status),
    sent: (t) => ['auto_replied', 'proforma_sent', 'awaiting_customer', 'completed'].includes(t.status),
    failed: (t) => t.status === 'error',
  };

  function renderStatus() {
    const o = st.overview;
    const pending = st.all.filter(FILTERS.pending).length;
    $('mailPendingCount').textContent = pending ? String(pending) : '';
    $('mailFailedCount').textContent = o.counts.failed ? String(o.counts.failed) : '';
    $('trackerCount').textContent = pending ? String(pending) : '';
    const mode = o.automation.mode === 'auto' ? 'Otomatik gönderim' : 'Manuel onay';
    let line;
    if (!o.mailbox) {
      line = o.canManage ? 'Posta kutusu bağlı değil. <button type="button" class="link-btn" data-open-mail-settings>Bağla</button>' : 'Firmanın posta kutusu henüz bağlanmadı.';
    } else if (o.mailbox.status === 'error') {
      // Hata durumu: ne oldu + nasıl düzelir (yönetici için "Yeniden bağla")
      line = `<span class="status-error"><strong>Posta kutusuna erişilemiyor.</strong> ${esc(o.mailbox.emailAddress)}: ${esc(o.mailbox.lastError || 'bağlantı hatası')}${
        o.canManage ? ' <button type="button" class="link-btn" data-open-mail-settings>Yeniden bağla</button>' : ''
      }</span>`;
    } else {
      line = `${o.mailbox.provider === 'gmail' ? 'Gmail · ' : ''}${esc(o.mailbox.emailAddress)} · ${mode}${o.mailbox.lastSyncAt ? ` · son eşitleme ${fmtDate(o.mailbox.lastSyncAt)}` : ' · henüz eşitlenmedi'}`;
    }
    if (!o.aiConfigured) line += '<br><span class="text-warn">⚠ AI yapılandırılmadı: e-postalar işlenmeden bekliyor.</span>';
    $('mailStatusLine').innerHTML = line;
    $('mailSyncBtn').classList.toggle('hidden', !o.canManage || !o.mailbox);
  }

  function renderThreads() {
    const list = $('mailThreadList');
    st.threads = st.all.filter(FILTERS[st.filter]);
    if (!st.threads.length) {
      // Boş durum: ne olduğunu ve sırada ne olacağını söyler
      const empty = {
        all: ['Henüz e-posta yok', 'Posta kutusuna gelen talepler burada listelenir.'],
        pending: ['Onayınızı bekleyen talep yok', 'AI\'ın tek başına yanıtlayamadığı talepler buraya düşer.'],
        sent: ['Henüz gönderilen yanıt yok', 'Onayladığınız ve otomatik gönderilen yanıtlar burada görünür.'],
        failed: ['Hatalı işlem yok', 'Gönderilemeyen yanıtlar burada toplanır.'],
      }[st.filter];
      list.innerHTML = `<li class="empty"><strong>${empty[0]}</strong><span>${empty[1]}</span></li>`;
      return;
    }
    list.innerHTML = st.threads
      .map((t) => {
        const [label, tone] = STAGES[t.status] || [t.status, ''];
        return `<li><button class="inbox-item ${t.id === st.activeId ? 'active' : ''}" data-thread="${esc(t.id)}" type="button">
          <span class="from">${esc(t.customerName || t.customerEmail)}${t.customerCompany ? ` · ${esc(t.customerCompany)}` : ''}</span>
          <span class="subj">${esc(t.subject)}</span>
          <span class="meta"><span>${esc(fmtDate(t.lastMessageAt))}</span><span class="status-dot ${tone}">${esc(label)}</span></span>
        </button></li>`;
      })
      .join('');
  }

  // ---- Yanıtlananlar (takip tablosu) ----
  async function openTracker() {
    if (st.dirty && !await askConfirm('Taslakta kaydedilmemiş değişiklikler var. Devam edilsin mi?')) return;
    st.activeId = null;
    st.detail = null;
    st.dirty = false;
    st.view = 'tracker';
    onOpen();
    $('mailView').classList.add('hidden');
    $('trackerView').classList.remove('hidden');
    workspace().classList.add('mail-mode');
    renderTracker();
    renderThreads();
    refresh({ quiet: true });
  }

  function renderTracker() {
    const counts = {};
    for (const t of st.all) counts[t.status] = (counts[t.status] || 0) + 1;
    $('trackerFilters').innerHTML = [['', 'Tümü', st.all.length], ...Object.entries(STAGES).map(([k, [l]]) => [k, l, counts[k] || 0])]
      .filter(([k, , n]) => !k || n)
      .map(([k, l, n]) => `<button type="button" role="tab" data-stage="${k}" aria-selected="${st.trackerStage === k}">${esc(l)} <span class="tab-count">${n}</span></button>`)
      .join('');
    const rows = st.all.filter((t) => !st.trackerStage || t.status === st.trackerStage);
    if (!rows.length) {
      $('trackerBody').innerHTML = `<tr><td colspan="5" class="muted">${st.overview?.mailbox ? 'Bu durumda talep yok.' : 'Posta kutusu bağlanınca gelen talepler burada listelenir.'}</td></tr>`;
      return;
    }
    $('trackerBody').innerHTML = rows
      .map((t) => {
        const items = t.items.length
          ? t.items
              .map(
                (i) =>
                  `<div>${esc(i.product || i.requested)}${i.inInventory ? '' : ' <span class="pill danger">kayıtsız</span>'}${i.quantity != null ? ` · <strong>${fmtNum(i.quantity)}</strong> ${esc(i.unit || '')}` : ' · <span class="muted">miktar yok</span>'}${i.dimensions ? ` · ${esc(i.dimensions)}` : ''}</div>`,
              )
              .join('')
          : '<span class="muted">Ürün belirtilmemiş</span>';
        const tm = t.timing;
        const timeCol = `<div>Geçen: ${esc(elapsed(tm.elapsedHours))}</div>
          <div>Son tarih: ${tm.deadline ? `${esc(tm.deadline)} (${tm.daysLeft >= 0 ? `${tm.daysLeft} gün kaldı` : `${-tm.daysLeft} gün geçti`})` : '<span class="muted">belirtilmemiş</span>'}</div>
          <div>Üretim: ${tm.leadTimeDays != null ? `${tm.leadTimeDays} gün` : '<span class="muted">kayıtlı değil</span>'}</div>
          <div>${pill(URGENCY[tm.urgency] || [tm.urgency, ''])}</div>`;
        return `<tr data-thread="${esc(t.id)}" tabindex="0">
          <td><strong>${esc(t.customerName || '—')}</strong><div class="muted small-text">${esc(t.customerEmail)}</div>${t.customerCompany ? `<div class="small-text">${esc(t.customerCompany)}</div>` : ''}<div class="small-text">${esc(t.subject)}</div><div class="muted small-text">${esc(fmtDate(tm.receivedAt, true))}</div></td>
          <td>${items}</td>
          <td>${t.decision ? pill(DECISION[t.decision]) : '<span class="muted">—</span>'}${t.proformaSent ? '<div class="small-text">📎 Proforma gönderildi</div>' : ''}</td>
          <td class="small-text">${timeCol}</td>
          <td>${pill(STAGES[t.status] || [t.status, ''])}</td>
        </tr>`;
      })
      .join('');
  }

  function closeTracker() {
    $('trackerView').classList.add('hidden');
    if (st.view === 'tracker') st.view = null;
  }

  // ---- Konuşma görünümü ----
  async function openThread(id, { keepScroll = false } = {}) {
    if (st.dirty && st.activeId !== id && !await askConfirm('Taslakta kaydedilmemiş değişiklikler var. Başka konuşmaya geçilsin mi?')) return;
    try {
      const detail = await api(`${base()}/threads/${encodeURIComponent(id)}`);
      st.activeId = id;
      st.detail = detail;
      st.dirty = false;
      st.view = 'thread';
      onOpen();
      closeTracker();
      $('mailView').classList.remove('hidden');
      workspace().classList.add('mail-mode');
      renderThread();
      renderThreads();
      if (!keepScroll) $('mailView').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      toast(`Konuşma açılamadı: ${err.message}`, 4000);
    }
  }

  function closeView() {
    st.activeId = null;
    st.detail = null;
    st.dirty = false;
    st.view = null;
    $('mailView').classList.add('hidden');
    $('trackerView').classList.add('hidden');
    workspace().classList.remove('mail-mode');
    renderThreads();
  }

  function renderThread() {
    const { thread, messages, events } = st.detail;
    $('mailThreadTitle').textContent = thread.subject;
    $('mailThreadStatus').outerHTML = `<span id="mailThreadStatus" class="pill ${(STAGES[thread.status] || [])[1] || 'pill-muted'}">${esc((STAGES[thread.status] || [thread.status])[0])}</span>`;
    $('mailThreadMeta').textContent = `${thread.customerName ? `${thread.customerName} · ` : ''}${thread.customerCompany ? `${thread.customerCompany} · ` : ''}${thread.customerEmail} · ${messages.length} mesaj`;
    $('mailCompleteBtn').classList.toggle('hidden', !st.overview?.canManage || thread.status === 'completed');

    $('mailMessages').innerHTML = messages
      .map((m) => {
        const outbound = m.direction === 'outbound';
        const when = m.sentAt || m.receivedAt || m.createdAt;
        const attachments = (m.attachments || []).map((a) => `<span class="pill pill-muted">📎 ${esc(a.filename)}</span>`).join(' ');
        const proforma = m.proformaId ? (st.detail.proformas || []).find((p) => p.id === m.proformaId) : null;
        return `<li class="mail-msg ${outbound ? 'outbound' : 'inbound'} status-${esc(m.status)}">
          <div class="mail-msg-head">
            <strong>${outbound ? 'Yanıtımız' : esc(m.fromName || m.fromAddress)}</strong>
            <span class="muted small-text">${outbound ? `→ ${esc(m.toAddress)}` : esc(m.fromAddress)} · ${esc(fmtDate(when, true))}</span>
            <span class="pill ${m.status === 'sent' ? 'ok' : ['failed', 'send_failed'].includes(m.status) ? 'danger' : m.status === 'pending_approval' ? 'warn' : 'pill-muted'}">${esc(MSG_STATUS[m.status] || m.status)}</span>
          </div>
          <div class="mail-msg-body">${esc(m.textBody)}</div>
          ${attachments ? `<div class="pill-row">${attachments}</div>` : ''}
          ${proforma ? `<div class="small-text">📎 <a href="api/${base()}/proformas/${esc(proforma.id)}/pdf" target="_blank" rel="noopener">Proforma ${esc(proforma.number)}.pdf</a></div>` : ''}
          ${m.deliveryMode ? `<div class="muted small-text">Gönderim: ${esc(MODE[m.deliveryMode] || m.deliveryMode)}${m.approvedByUser ? ' · yetkili onaylı' : ' · otomatik'}</div>` : ''}
          ${m.lastError && ['failed', 'send_failed', 'ignored'].includes(m.status) ? `<div class="small-text text-warn">${esc(m.lastError)}</div>` : ''}
        </li>`;
      })
      .join('');

    $('mailEvents').innerHTML = events.length
      ? events
          .map((e) => {
            const d = e.detail || {};
            let extra = '';
            if (e.type === 'sent') extra = ` (${MODE[d.mode] || d.mode}${d.proforma ? `, proforma ${d.proforma}` : ''}${d.auto ? ', otomatik' : ''})`;
            else if (e.type === 'processed') extra = ` — karar: ${(DECISION[d.decision] || [d.decision])[0]}${d.autoSend ? ', otomatik gönderime uygun' : d.flags?.length ? `, ${d.flags.length} kontrol bulgusu` : ''}${d.proforma ? `, proforma ${d.proforma}` : ''}`;
            else if (d.error) extra = ` — ${d.error}`;
            else if (d.reason) extra = ` — ${d.reason}`;
            else if (d.number) extra = ` — ${d.number}`;
            return `<li><span class="muted small-text">${esc(fmtDate(e.createdAt, true))}</span> ${esc(EVENT[e.type] || e.type)}${esc(extra)}</li>`;
          })
          .join('')
      : '<li class="muted small-text">Kayıt yok.</li>';

    renderRequest();
    renderDraft();
  }

  function renderRequest() {
    const { thread, proformas } = st.detail;
    const card = $('mailRequestCard');
    const r = thread.request;
    const ev = thread.evaluation;
    if (!r || !ev) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    $('mailDecision').outerHTML = `<span id="mailDecision" class="pill ${(DECISION[ev.decision] || [])[1] || ''}">${esc((DECISION[ev.decision] || [ev.decision])[0])}</span>`;
    const kv = (rows) => rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v === null || v === undefined || v === '' ? '<span class="muted">—</span>' : v}</dd></div>`).join('');
    $('mailCustomer').innerHTML = kv([
      ['Ad', esc(r.customer?.name || thread.customerName)],
      ['E-posta', esc(thread.customerEmail)],
      ['Firma', esc(r.customer?.company)],
      ['Ülke', esc(r.customer?.country)],
      ['Adres', esc(r.customer?.address || r.deliveryAddress)],
      ['Dil / tür', `${esc(LANG[r.language] || r.language)} · ${esc(INTENT[r.intent] || r.intent)}`],
    ]);
    const tm = thread.timing;
    $('mailTiming').innerHTML = kv([
      ['Geliş', esc(fmtDate(tm.receivedAt, true))],
      ['Geçen süre', esc(elapsed(tm.elapsedHours))],
      ['Müşterinin son tarihi', tm.deadline ? `${esc(tm.deadline)}${thread.deadlineText ? ` <span class="muted">(“${esc(thread.deadlineText)}”)</span>` : ''}` : '<span class="muted">E-postada belirtilmemiş</span>'],
      ['Kalan gün', tm.daysLeft != null ? esc(String(tm.daysLeft)) : '<span class="muted">Bilinmiyor (tahmin edilmez)</span>'],
      ['Kayıtlı üretim süresi', tm.leadTimeDays != null ? `${tm.leadTimeDays} gün` : '<span class="muted">Kayıtlı değil</span>'],
      ['Aciliyet', pill(URGENCY[tm.urgency] || [tm.urgency, ''])],
    ]);
    const check = (c, okText) => (!c ? '<span class="muted">—</span>' : c.ok === true ? `<span class="text-ok">✓ ${esc(okText ?? '')}</span>` : c.ok === false ? `<span class="text-danger">✗ ${esc(c.note || '')}</span>` : `<span class="text-warn">? ${esc(c.note || 'bilinmiyor')}</span>`);
    $('mailItems').innerHTML = ev.items.length
      ? ev.items
          .map((i) => {
            const av = i.checks.availability;
            const avText = av?.ok === true ? (av.source === 'stock' ? `stokta (${fmtNum(av.stock)})` : `stok ${fmtNum(av.stock ?? 0)} + üretim ${fmtNum(av.fromProduction)}`) : undefined;
            return `<tr>
              <td>${esc(i.requestedText)}</td>
              <td>${i.productId ? `${esc(i.productName)}${i.sku ? ` <span class="muted">${esc(i.sku)}</span>` : ''}` : check(i.checks.product)}</td>
              <td class="num">${i.quantity != null ? `${fmtNum(i.quantity)} ${esc(i.unit || '')}` : '<span class="text-warn">belirtilmemiş</span>'}${i.checks.moq?.ok === false ? `<div class="small-text text-danger">${esc(i.checks.moq.note)}</div>` : ''}</td>
              <td>${i.requestedDimensions ? `${esc(i.requestedDimensions)}<div class="small-text">${check(i.checks.dimensions, 'kayıtlı ölçüyle aynı')}</div>` : i.checks.dimensions ? check(i.checks.dimensions, i.checks.dimensions.registered) : '<span class="muted">—</span>'}</td>
              <td>${i.requestedPackaging ? `${esc(i.requestedPackaging)}<div class="small-text">${check(i.checks.packaging, 'kayıtlı paketlemeyle uyumlu')}</div>` : '<span class="muted">—</span>'}</td>
              <td>${i.productId ? check(av, avText) : '—'}</td>
              <td>${i.productId ? (i.checks.price?.ok ? esc(fmtMoney(i.checks.price.unitPrice, i.checks.price.currency)) : check(i.checks.price)) : '—'}</td>
            </tr>`;
          })
          .join('')
      : '<tr><td colspan="7" class="muted">E-postada ürün belirtilmemiş.</td></tr>';
    $('mailTerms').innerHTML = kv([
      ['İstenen teslim şekli', r.incoterm ? `${esc(r.incoterm)}${r.destination ? ` · ${esc(r.destination)}` : ''} ${check(ev.incoterm, 'kabul ediliyor')}` : '<span class="muted">Belirtilmemiş</span>'],
      ['Ödeme talebi', r.paymentRequest || r.paymentMethod ? `${esc(r.paymentRequest || r.paymentMethod)} ${check(ev.payment, 'kabul ediliyor')}` : '<span class="muted">Belirtilmemiş</span>'],
      ['Teklif tutarı', ev.quote ? `<strong>${esc(fmtMoney(ev.quote.subtotal, ev.quote.currency))}</strong> <span class="muted">(kayıtlı fiyat × miktar)</span>` : '<span class="muted">Hesaplanmadı (eksik/uygunsuz kalem var)</span>'],
      ['Özel istekler', (r.specialNotes || []).length ? esc(r.specialNotes.join('; ')) : null],
    ]);
    const li = (arr, none) => (arr.length ? arr.map((x) => `<li>${esc(x)}</li>`).join('') : `<li class="none">${none}</li>`);
    $('mailMissing').innerHTML = li(ev.missingFromCustomer, 'Müşteriden istenecek eksik bilgi yok.');
    $('mailReview').innerHTML = li([...ev.blocking, ...ev.companyReview], 'Engel veya yetkili değerlendirmesi gerektiren konu yok.');
    $('mailProformas').innerHTML = proformas.length
      ? proformas
          .map((p) => `<li><a href="api/${base()}/proformas/${esc(p.id)}/pdf" target="_blank" rel="noopener">${esc(p.number)}</a> · ${esc(fmtMoney(p.total, p.currency))} · ${p.status === 'sent' ? `gönderildi ${esc(fmtDate(p.sentAt, true))}` : p.status === 'void' ? 'iptal' : 'taslağa ekli, gönderilmedi'}</li>`)
          .join('')
      : `<li class="none">${r.proformaRequested ? 'Proforma istendi ama oluşturulmadı (bkz. AI yanıtı uyarıları).' : 'Proforma istenmedi.'}</li>`;
    $('mailUsedData').textContent = JSON.stringify(ev.usedData, null, 2);
  }

  function renderDraft() {
    const { messages, proformas } = st.detail;
    const card = $('mailDraftCard');
    const draft = [...messages].reverse().find((m) => m.direction === 'outbound');
    const lastInbound = [...messages].reverse().find((m) => m.direction === 'inbound');
    const failedInbound = lastInbound && ['failed', 'received'].includes(lastInbound.status) && (!draft || new Date(draft.createdAt) < new Date(lastInbound.createdAt));
    st.draft = draft && !failedInbound ? draft : null;
    const form = $('mailDraftForm');
    clearErrors(form);
    const manage = st.overview?.canManage;
    const show = (action, on) => form.querySelector(`[data-draft-action="${action}"]`).classList.toggle('hidden', !on);
    $('mailFreightRow').classList.add('hidden');
    $('mailDraftAttachment').textContent = '';

    if (!st.draft && !failedInbound) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');

    if (failedInbound) {
      const waiting = lastInbound.status === 'received';
      $('mailDraftStatus').textContent = waiting ? 'Bekliyor' : 'İşlenemedi';
      $('mailDraftStatus').className = `pill ${waiting ? 'pill-muted' : 'danger'}`;
      $('mailDraftSummary').textContent = waiting
        ? st.overview?.aiConfigured
          ? 'E-posta alındı; AI kısa süre içinde işleyecek.'
          : 'AI yapılandırılmadığı için bu e-posta işlenmeyi bekliyor (sunucuya AI API anahtarı eklenmeli).'
        : `AI bu e-postayı işleyemedi: ${lastInbound.lastError || 'bilinmeyen hata'}. Sistem birkaç kez otomatik tekrar dener.`;
      $('mailDraftFacts').innerHTML = '';
      $('mailDraftFlags').innerHTML = '';
      form.classList.add('hidden-fields');
      for (const a of ['approve', 'save', 'reject']) show(a, false);
      show('regenerate', manage && !waiting && st.overview?.aiConfigured);
      $('mailDraftNote').textContent = '';
      form.dataset.inbound = lastInbound.id;
      return;
    }

    form.classList.remove('hidden-fields');
    const d = st.draft;
    const ai = d.ai || {};
    $('mailDraftStatus').textContent = MSG_STATUS[d.status] || d.status;
    $('mailDraftStatus').className = `pill ${d.status === 'sent' ? 'ok' : d.status === 'pending_approval' ? 'warn' : d.status === 'send_failed' ? 'danger' : 'pill-muted'}`;
    $('mailDraftSummary').textContent = ai.summary || '';
    $('mailDraftFacts').innerHTML = [
      ['Karar', (DECISION[ai.decision] || ['—'])[0]],
      ['Dil', LANG[ai.language] || ai.language || '—'],
      ['Talep türü', INTENT[ai.intent] || '—'],
      ['AI güveni (talebi anlama)', ai.confidence != null ? `%${Math.round(ai.confidence * 100)}` : '—'],
    ]
      .map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`)
      .join('');
    const flags = d.flags || [];
    $('mailDraftFlags').innerHTML = flags.length
      ? flags.map((f) => `<li>⚠ ${esc(f.message)}</li>`).join('')
      : EDITABLE.includes(d.status)
        ? '<li class="none">✓ Envanter kontrolü ve güvenlik kontrollerinden geçti.</li>'
        : '';

    form.elements.to.value = d.toAddress;
    form.elements.subject.value = d.subject;
    form.elements.body.value = d.textBody;
    const editable = manage && EDITABLE.includes(d.status);
    form.elements.subject.readOnly = !editable;
    form.elements.body.readOnly = !editable;
    const proforma = d.proformaId ? proformas.find((p) => p.id === d.proformaId) : null;
    $('mailDraftAttachment').innerHTML = proforma ? `📎 Ek: <a href="api/${base()}/proformas/${esc(proforma.id)}/pdf" target="_blank" rel="noopener">Proforma ${esc(proforma.number)}.pdf</a> (${esc(fmtMoney(proforma.total, proforma.currency))})` : '';
    $('mailFreightRow').classList.toggle('hidden', !(editable && flags.some((f) => f.code === 'proforma_missing_data') && st.detail.thread.decision === 'fulfillable'));
    show('approve', editable);
    show('save', editable);
    show('reject', editable);
    show('proforma', true);
    show('regenerate', manage && st.overview?.aiConfigured && ['pending_approval', 'send_failed', 'rejected'].includes(d.status));
    const approve = form.querySelector('[data-draft-action="approve"]');
    approve.textContent = d.status === 'send_failed' ? 'Tekrar gönder' : flags.length ? 'Kontrol ettim, onayla ve gönder' : 'Onayla ve gönder';
    delete approve.dataset.idleLabel;
    form.dataset.inbound = d.sourceMessageId || '';
    $('mailDraftNote').textContent =
      d.status === 'sent'
        ? `Gönderildi · ${fmtDate(d.sentAt, true)}`
        : d.status === 'send_failed'
          ? `Gönderilemedi: ${d.lastError || ''}`
          : d.status === 'rejected'
            ? 'Bu taslak reddedildi; yeniden oluşturabilirsiniz.'
            : !manage
              ? 'Onay ve gönderim yalnızca firma yöneticilerine açık.'
              : st.overview?.mailbox
                ? `Gönderen: ${st.overview.mailbox.emailAddress}`
                : 'Göndermek için önce posta kutusunu bağlayın.';
  }

  async function draftAction(action, btn) {
    const form = $('mailDraftForm');
    clearErrors(form);
    const general = form.querySelector('[data-error]');
    const fail = (err) => {
      const msg = showErrors(form, err);
      general.textContent = msg;
      general.classList.toggle('hidden', !msg);
    };
    const d = st.draft;
    const body = { subject: form.elements.subject.value, body: form.elements.body.value };
    try {
      setBusy(btn, true);
      if (action === 'proforma') {
        const freight = form.elements.freight.value === '' ? null : Number(form.elements.freight.value);
        if (freight === null) return fail({ fields: { freight: 'Navlun bedelini girin.' } });
        const r = await api(`${base()}/drafts/${encodeURIComponent(d.id)}/proforma`, { method: 'POST', body: { freight } });
        toast(`Proforma ${r.proforma.number} oluşturuldu ve taslağa eklendi. Yanıt metninde proformadan bahsedildiğini kontrol edin.`, 5000);
        return openThread(st.activeId, { keepScroll: true });
      }
      if (action === 'save' || (action === 'approve' && st.dirty)) {
        const r = await api(`${base()}/drafts/${encodeURIComponent(d.id)}`, { method: 'PUT', body });
        st.dirty = false;
        if (action === 'save') {
          toast(r.draft.flags.length ? 'Kaydedildi — kontrol bulguları güncellendi' : 'Taslak kaydedildi');
          return openThread(st.activeId, { keepScroll: true });
        }
        if (r.draft.flags.length && !await askConfirm(`Düzenlenen yanıtta ${r.draft.flags.length} kontrol bulgusu var:\n\n• ${r.draft.flags.map((f) => f.message).join('\n• ')}\n\nYine de gönderilsin mi?`, { ok: 'Gönder' })) {
          return openThread(st.activeId, { keepScroll: true });
        }
      } else if (action === 'approve' && d.flags?.length && !await askConfirm(`Bu yanıtta ${d.flags.length} kontrol bulgusu var:\n\n• ${d.flags.map((f) => f.message).join('\n• ')}\n\nKontrol ettiyseniz müşteriye gönderilsin mi?`, { ok: 'Gönder' })) {
        return;
      }
      if (action === 'approve') {
        const r = await api(`${base()}/drafts/${encodeURIComponent(d.id)}/approve`, { method: 'POST' });
        const res = r.result || {};
        toast(res.status === 'sent' ? `Yanıt gönderildi${res.proforma ? ` (proforma ${res.proforma} ekli)` : ''}` : `Gönderilemedi: ${res.error || ''}${res.willRetry ? ' — otomatik tekrar denenecek' : ''}`, 4500);
      } else if (action === 'reject') {
        if (!await askConfirm('Bu AI taslağı reddedilsin mi? Müşteriye gönderilmez.', { ok: 'Reddet', danger: true })) return;
        await api(`${base()}/drafts/${encodeURIComponent(d.id)}/reject`, { method: 'POST' });
        toast('Taslak reddedildi');
      } else if (action === 'regenerate') {
        if (st.dirty && !await askConfirm('Düzenlemeleriniz silinecek. Yeni taslak oluşturulsun mu?')) return;
        const r = await api(`${base()}/messages/${encodeURIComponent(form.dataset.inbound)}/reprocess`, { method: 'POST' });
        toast(r.error ? `AI işleyemedi: ${r.error}` : 'Talep yeniden değerlendirildi, yeni taslak hazır');
      }
      st.dirty = false;
      await refresh({ quiet: true });
      await openThread(st.activeId, { keepScroll: true });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(btn, false);
    }
  }

  async function completeThread() {
    if (!await askConfirm('Bu talep tamamlandı olarak işaretlensin mi?')) return;
    try {
      await api(`${base()}/threads/${encodeURIComponent(st.activeId)}/complete`, { method: 'POST' });
      toast('Tamamlandı olarak işaretlendi');
      await refresh({ quiet: true });
      await openThread(st.activeId, { keepScroll: true });
    } catch (err) {
      toast(err.message, 4000, 'error');
    }
  }

  // ---- Ayarlar penceresi ----
  async function openSettings({ keepMessages = false } = {}) {
    const dlg = $('mailDialog');
    if (!dlg.open) dlg.showModal();
    if (!keepMessages) for (const id of ['mailDialogError', 'mailDialogSuccess']) $(id).classList.add('hidden');
    try {
      st.overview = await api(`${base()}/overview`);
    } catch (err) {
      $('mailDialogError').textContent = err.message;
      $('mailDialogError').classList.remove('hidden');
      return;
    }
    const o = st.overview;
    $('mailEngineLine').textContent = o.aiConfigured
      ? 'AI satış temsilcisi etkin. Kararlar firmanızın kayıtlı envanterine göre verilir.'
      : 'AI satış temsilcisi henüz etkin değil.';
    $('mailAiWarning').classList.toggle('hidden', o.aiConfigured);

    // Tek buton: bağlı değilse "Bağla", bağlantı koptuysa "Yeniden bağla". Teknik ayar (IMAP/SMTP/port/anahtar) sorulmaz.
    const m = o.mailbox;
    const connected = m?.status === 'active';
    const broken = Boolean(m) && !connected;
    $('gmailCard').classList.toggle('is-connected', connected);
    $('mailboxTitle').textContent = connected ? 'E-posta hesabınız bağlı' : broken ? 'E-posta bağlantısı yenilenmeli' : 'Gmail hesabınızı bağlayın';
    $('mailboxStatus').innerHTML = connected
      ? `<span class="text-ok">✓ ${esc(m.emailAddress)}</span> <span class="muted">· ${m.lastSyncAt ? `son kontrol ${esc(fmtDate(m.lastSyncAt, true))}` : 'gelen kutusu henüz kontrol edilmedi'}</span>`
      : broken
        ? `<span class="text-warn">⚠ ${esc(m.emailAddress)}: Google erişimi sona ermiş veya kaldırılmış. Yeniden bağlamak için butona basın.</span>`
        : '';
    $('mailboxHelp').classList.toggle('hidden', connected);
    const btn = $('gmailConnectBtn');
    btn.textContent = connected || broken ? 'Gmail Hesabını Yeniden Bağla' : 'Gmail Hesabını Bağla';
    btn.className = `btn ${connected ? '' : 'primary'}`;
    delete btn.dataset.idleLabel;
    const unavailable = !o.gmailAvailable || !o.encryption;
    btn.disabled = unavailable || !o.canManage;
    $('gmailConfigNote').textContent = unavailable
      ? 'Gmail bağlantısı şu anda kullanılamıyor. Lütfen daha sonra tekrar deneyin.'
      : !o.canManage
        ? 'E-posta hesabını firma sahibi veya yöneticisi bağlayabilir.'
        : '';
    $('mailboxRemoveBtn').classList.toggle('hidden', !m || !o.canManage);

    const af = $('automationForm');
    af.elements.mode.value = o.automation.mode;
    af.elements.processingEnabled.checked = o.automation.processingEnabled;
    af.elements.autoSendMinConfidence.value = String(o.automation.autoSendMinConfidence);
    for (const el of af.elements) el.disabled = !o.canManage;
  }

  async function connectGmail(e) {
    const btn = e.currentTarget;
    setBusy(btn, true);
    for (const id of ['mailDialogError', 'mailDialogSuccess']) $(id).classList.add('hidden');
    try {
      // Backend OAuth akışını başlatır (state + PKCE); kullanıcı Google'ın hesap seçme / izin ekranına gider
      const { url } = await api(`${base()}/gmail/connect`, { method: 'POST', body: {} });
      location.assign(url);
    } catch (err) {
      $('mailDialogError').textContent = err.message;
      $('mailDialogError').classList.remove('hidden');
      setBusy(btn, false);
    }
  }

  async function removeMailbox() {
    if (!await askConfirm('E-posta hesabı bağlantısı kaldırılsın mı? EasyHustle\'ın Gmail erişimi Google tarafında da iptal edilir; mevcut yazışmalar korunur.', { ok: 'Bağlantıyı kaldır', danger: true })) return;
    try {
      await api(`${base()}/mailbox`, { method: 'DELETE' });
      toast('Bağlantı kaldırıldı');
      await openSettings();
      await refresh({ quiet: true });
    } catch (err) {
      toast(err.message, 4000, 'error');
    }
  }

  async function saveAutomation(e) {
    e.preventDefault();
    const f = e.target;
    const btn = f.querySelector('[type="submit"]');
    const mode = f.elements.mode.value;
    if (mode === 'auto' && st.overview.automation.mode !== 'auto' && !await askConfirm('Otomatik gönderim açılsın mı? Envantere tam uygun ve tüm kontrollerden geçen yanıtlar onayınız olmadan müşteriye gönderilecek. Diğer her şey onayınıza düşer.')) return;
    setBusy(btn, true);
    try {
      await api(`${base()}/automation`, { method: 'PUT', body: { mode, processingEnabled: f.elements.processingEnabled.checked, autoSendMinConfidence: Number(f.elements.autoSendMinConfidence.value) } });
      toast(mode === 'auto' ? 'Otomatik gönderim açık' : 'Manuel onay modu açık');
      await refresh({ quiet: true });
    } catch (err) {
      toast(err.message, 4000, 'error');
    } finally {
      setBusy(btn, false);
    }
  }

  async function syncNow(e) {
    const btn = e?.currentTarget;
    setBusy(btn, true);
    try {
      const r = await api(`${base()}/sync`, { method: 'POST' });
      toast(r.syncError ? `Posta kutusu okunamadı: ${r.syncError}` : `${r.sync?.created ?? 0} yeni e-posta · ${r.processed} işlendi · ${r.sent} gönderildi`, 4000);
      await refresh();
    } catch (err) {
      toast(err.message, 4000, 'error');
    } finally {
      setBusy(btn, false);
    }
  }

  function bind() {
    if (bound) return;
    bound = true;
    $('mailThreadList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-thread]');
      if (b) openThread(b.dataset.thread);
    });
    document.querySelector('.mail-filters').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mail-filter]');
      if (!b) return;
      st.filter = b.dataset.mailFilter;
      for (const x of document.querySelectorAll('[data-mail-filter]')) x.setAttribute('aria-selected', String(x === b));
      renderThreads();
    });
    $('mailStatusLine').addEventListener('click', (e) => {
      if (e.target.closest('[data-open-mail-settings]')) openSettings();
    });
    $('trackerBtn').addEventListener('click', openTracker);
    $('trackerClose').addEventListener('click', closeView);
    $('mailBackToTracker').addEventListener('click', openTracker);
    $('trackerFilters').addEventListener('click', (e) => {
      const b = e.target.closest('[data-stage]');
      if (!b) return;
      st.trackerStage = b.dataset.stage;
      renderTracker();
    });
    $('trackerBody').addEventListener('click', (e) => {
      const row = e.target.closest('[data-thread]');
      if (row) openThread(row.dataset.thread);
    });
    $('trackerBody').addEventListener('keydown', (e) => {
      const row = e.target.closest('[data-thread]');
      if (row && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        openThread(row.dataset.thread);
      }
    });
    $('mailCompleteBtn').addEventListener('click', completeThread);
    $('mailSettingsBtn').addEventListener('click', openSettings);
    $('mailSyncBtn').addEventListener('click', syncNow);
    $('mailDraftForm').addEventListener('click', (e) => {
      const b = e.target.closest('[data-draft-action]');
      if (b) draftAction(b.dataset.draftAction, b);
    });
    $('mailDraftForm').addEventListener('input', (e) => {
      if (e.target.name !== 'freight') st.dirty = true;
    });
    $('mailDraftForm').addEventListener('submit', (e) => e.preventDefault());
    $('mailDialogClose').addEventListener('click', () => $('mailDialog').close());
    $('gmailConnectBtn').addEventListener('click', connectGmail);
    $('mailboxRemoveBtn').addEventListener('click', removeMailbox);
    $('automationForm').addEventListener('submit', saveAutomation);
  }

  return { start, reset, closeView, refresh };
}

// Paneller arasında ortak arayüz yardımcıları.

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** HTML'e basılan her değişken metin için (metin ve öznitelik içinde güvenli). */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/**
 * Butonu yükleniyor durumuna alır / geri döndürür. Etiket: verilen `label`, yoksa `data-loading`, yoksa mevcut metin.
 * aria-busy: CSS dönen göstergeyi buna bağlar, ekran okuyucular da durumu duyurur.
 */
export function setBusy(btn, busy, label) {
  if (!btn) return;
  if (busy) {
    btn.dataset.idleLabel ??= btn.textContent;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.textContent = label || btn.dataset.loading || btn.textContent;
  } else {
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    if (btn.dataset.idleLabel) btn.textContent = btn.dataset.idleLabel;
  }
}

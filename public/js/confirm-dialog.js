// Uygulama içi onay penceresi.
// Tarayıcının yerleşik confirm() penceresi bazı gömülü tarayıcılarda / önizlemelerde hiç açılmadan "iptal" döner;
// bu durumda "Onayla ve gönder" gibi işlemler sessizce durur. Bu yüzden tüm onaylar bu pencereyle sorulur.
let dlg = null;
let settle = null; // açık sorunun sonucunu bildiren fonksiyon

function build() {
  dlg = document.createElement('dialog');
  dlg.className = 'confirm-dialog';
  dlg.setAttribute('aria-labelledby', 'confirmDialogText');
  dlg.innerHTML = `
    <form method="dialog" class="dialog-body">
      <p id="confirmDialogText" class="confirm-text"></p>
      <div class="actions end">
        <button value="cancel" class="btn ghost" data-confirm-cancel>Vazgeç</button>
        <button value="ok" class="btn primary" data-confirm-ok>Evet</button>
      </div>
    </form>`;
  dlg.addEventListener('close', () => {
    const done = settle;
    settle = null;
    done?.(dlg.returnValue === 'ok');
  });
  document.body.appendChild(dlg);
}

/**
 * @param {string} message
 * @param {{ ok?: string, cancel?: string, danger?: boolean }} [opts]
 * @returns {Promise<boolean>} true yalnızca kullanıcı onay düğmesine bastığında
 */
export function askConfirm(message, { ok = 'Evet', cancel = 'Vazgeç', danger = false } = {}) {
  if (!dlg) build();
  if (settle) {
    // Önceki soru hâlâ açıksa "Vazgeç" sayılır; kapanış olayı yeni soruya karışmaz
    const prev = settle;
    settle = null;
    prev(false);
  }
  dlg.querySelector('#confirmDialogText').textContent = message;
  const okBtn = dlg.querySelector('[data-confirm-ok]');
  const cancelBtn = dlg.querySelector('[data-confirm-cancel]');
  okBtn.textContent = ok;
  okBtn.classList.toggle('is-danger', danger);
  cancelBtn.textContent = cancel;
  dlg.returnValue = '';
  return new Promise((resolve) => {
    settle = resolve;
    if (!dlg.open) dlg.showModal();
    (danger ? cancelBtn : okBtn).focus(); // geri alınamaz işlemlerde varsayılan odak "Vazgeç"
  });
}

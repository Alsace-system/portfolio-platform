// Progressive enhancement: confirm dialogs, copy, block editor, autosave.
document.addEventListener('click', (event) => {
  const confirmBtn = event.target.closest('[data-confirm]');
  if (confirmBtn && !window.confirm(confirmBtn.dataset.confirm)) {
    event.preventDefault();
    return;
  }
  const copyBtn = event.target.closest('[data-copy]');
  if (copyBtn) {
    navigator.clipboard?.writeText(copyBtn.dataset.copy).then(() => {
      copyBtn.textContent = 'コピーしました';
      setTimeout(() => { copyBtn.textContent = 'コピー'; }, 2000);
    });
  }
  const addBtn = event.target.closest('[data-block-add]');
  if (addBtn) {
    const container = document.querySelector('[data-blocks]');
    const template = container.querySelector('.block-row');
    const clone = template.cloneNode(true);
    clone.querySelectorAll('textarea, input').forEach((el) => { el.value = ''; });
    clone.querySelector('select').value = 'paragraph';
    container.appendChild(clone);
    clone.querySelector('textarea').focus();
  }
  const removeBtn = event.target.closest('[data-block-remove]');
  if (removeBtn) {
    const container = document.querySelector('[data-blocks]');
    if (container.querySelectorAll('.block-row').length > 1) {
      removeBtn.closest('.block-row').remove();
    } else {
      removeBtn.closest('.block-row').querySelectorAll('textarea, input')
        .forEach((el) => { el.value = ''; });
    }
  }
  const moveBtn = event.target.closest('[data-block-move]');
  if (moveBtn) {
    const row = moveBtn.closest('.block-row');
    if (moveBtn.dataset.blockMove === 'up' && row.previousElementSibling) {
      row.parentNode.insertBefore(row, row.previousElementSibling);
    }
    if (moveBtn.dataset.blockMove === 'down' && row.nextElementSibling) {
      row.parentNode.insertBefore(row.nextElementSibling, row);
    }
  }
});

// Autosave for profile / work edit forms (explicit save button still works).
document.querySelectorAll('form[data-autosave]').forEach((form) => {
  const status = form.querySelector('[data-save-status]');
  let timer = null;
  let saving = false;
  form.addEventListener('input', () => {
    if (status) status.textContent = '未保存の変更があります…';
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (saving) return;
      saving = true;
      try {
        const res = await fetch(form.action, {
          method: 'POST',
          body: new URLSearchParams(new FormData(form)),
          headers: { 'x-autosave': '1' },
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.ok) {
          const versionInput = form.querySelector('input[name="version"]');
          if (versionInput && data.version) versionInput.value = data.version;
          const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
          if (status) status.textContent = `保存済み ${time}`;
          document.querySelectorAll('[data-preview-frame]').forEach((frame) => {
            frame.src = frame.src; // reload draft preview
          });
        } else if (status) {
          status.textContent = '自動保存に失敗しました。「保存する」ボタンを押してください。';
        }
      } catch {
        if (status) status.textContent = '自動保存に失敗しました。「保存する」ボタンを押してください。';
      } finally {
        saving = false;
      }
    }, 1500);
  });
});

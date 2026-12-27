// The Copy buttons. Everything reads without this file.
const said = document.getElementById('said');
for (const button of document.querySelectorAll('[data-copy]')) button.onclick = async () => {
  const text = document.getElementById(button.dataset.copy);
  let ok = true;
  try { await navigator.clipboard.writeText(text.textContent); }
  catch { text.closest('details')?.setAttribute('open', ''); getSelection().selectAllChildren(text); ok = document.execCommand('copy'); } // no clipboard permission, for example from disk
  button.textContent = ok ? 'Copied' : 'Selected';
  said.textContent = ok ? 'Copied to the clipboard' : 'Selected: copy it with the keyboard';
  setTimeout(() => { button.textContent = 'Copy'; said.textContent = ''; }, 2000);
};

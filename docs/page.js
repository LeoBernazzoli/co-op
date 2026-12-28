// The steps of the session follow the scroll: office.src.js does that.
// The Copy buttons. The prompts stay the text they are: only their numbers hang, and what to run or to change stands out.
const said = document.getElementById('said');
for (const button of document.querySelectorAll('[data-copy]')) {
  const text = document.getElementById(button.dataset.copy);
  const el = (tag, ...kids) => { const e = document.createElement(tag); e.append(...kids); return e; };
  const whole = (part) => part.split(/(--\w+|co-op(?![-/]))/).filter(Boolean).map((word) => (/^(--|co-op)/.test(word) ? Object.assign(el('u', word), { className: 'nb' }) : word)); // no line ends inside these
  text.replaceChildren(...text.textContent.split('\n').flatMap((line, i) => {
    const parts = line.split(/(`[^`]+`|\bmaya\b|github\.com\/acme\/shop)/).filter(Boolean);
    const span = el('span', ...parts.flatMap((part) => (part[0] === '`' ? el('b', ...whole(part)) : /^(maya|github\.com\/acme\/shop)$/.test(part) ? el('i', part) : whole(part))));
    return i ? ['\n', span] : [span];
  }));
  let timer = 0;
  button.hidden = false;
  button.onclick = async () => {
    let ok = true;
    try { await navigator.clipboard.writeText(text.textContent); }
    catch { getSelection().selectAllChildren(text); ok = document.execCommand('copy'); } // no clipboard permission, for example from disk
    clearTimeout(timer);
    button.textContent = ok ? 'Copied' : 'Selected'; button.classList.toggle('done', ok);
    said.textContent = ok ? 'Copied to the clipboard' : 'Selected: copy it with the keyboard';
    timer = setTimeout(() => { button.textContent = 'Copy'; button.classList.remove('done'); said.textContent = ''; }, 2000);
  };
}

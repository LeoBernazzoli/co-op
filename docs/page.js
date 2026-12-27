// Plays the session once, each step when it is in view, and again on request. Without this file the whole session shows, and the steps still work.
const scene = document.querySelector('.scene'), steps = [...scene.querySelectorAll('input')], button = scene.querySelector('.again');
const log = scene.querySelector('.log'), shows = [[log, 0], [log, 120], [log, 230], [log, 230], [scene.querySelector('.file'), 90]], waits = [700, 1000, 6500, 3200]; // what each step shows, and how many pixels of it have to be in view
const last = steps.length - 1;
let timer = 0;
const inView = ([el, part]) => { const { top, bottom } = el.getBoundingClientRect(); return top + part < innerHeight && bottom > 0; };
const stop = () => { clearTimeout(timer); timer = 0; button.textContent = steps[last].checked ? 'Play again' : 'Play'; };
const play = (i) => {
  steps[i].checked = true;
  if (i === last) return stop();
  button.textContent = 'Pause';
  timer = setTimeout(function next() { if (inView(shows[i + 1])) play(i + 1); else timer = setTimeout(next, 250); }, waits[i]);
};
button.onclick = () => (timer ? stop() : play(steps[last].checked ? 0 : steps.findIndex((s) => s.checked)));
for (const step of steps) step.addEventListener('change', stop); // the visitor chose a step: stay there
button.hidden = false;
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) play(0);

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

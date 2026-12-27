// Copy, the blue half of the line (drag it, or press it), and long texts folded on a phone. Everything reads and moves without this file.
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

const narrow = matchMedia('(max-width: 1000px)');
const fold = () => { for (const long of document.querySelectorAll('.fold')) long.open = !narrow.matches; };
narrow.onchange = fold; fold();

const pic = document.getElementById('pic'), mine = document.getElementById('mine'), up = document.getElementById('up');
const pupils = pic.querySelectorAll('.pupil'), burst = pic.querySelector('.burst');
let from = null, start = 0, dy = 0, way = 0;
const place = (y) => { // y: how far the blue half is above the green one, in pixels
  dy = y;
  mine.style.transform = `translateY(${-y}px)`;
  burst.style.opacity = y < mine.offsetHeight * .8 ? 1 : 0;
  const seam = mine.getBoundingClientRect();
  for (const pupil of pupils) {
    const word = pupil.ownerSVGElement, eye = word.getBoundingClientRect(), unit = eye.width / word.viewBox.baseVal.width;
    const x = seam.left - (eye.left + pupil.cx.baseVal.value * unit), down = seam.top + seam.height / 2 - (eye.top + 50 * unit), far = Math.hypot(x, down) / 11.5;
    pupil.style.transform = `translate(${x / far}px, ${down / far}px)`;
  }
};
mine.onpointerdown = (e) => {
  if (from !== null) return;
  mine.setPointerCapture(e.pointerId); pic.classList.add('held');
  way = pic.querySelector('.back').offsetTop - pic.querySelector('.to').offsetTop; // two lines of the file
  start = up.checked ? way : 0; from = e.clientY + start; place(start);
};
mine.onpointermove = (e) => { if (from !== null) place(Math.max(-6, Math.min(way + 6, from - e.clientY))); };
mine.onpointerup = mine.onpointercancel = (e) => {
  if (from === null) return;
  from = null; pic.classList.remove('held');
  up.checked = Math.abs(dy - start) < 4 && e.type === 'pointerup' ? !up.checked : dy > way / 2; // a press without a drag moves it too
  for (const el of [mine, burst, ...pupils]) el.removeAttribute('style');
};
up.onkeydown = (e) => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { up.checked = e.key === 'ArrowUp'; e.preventDefault(); } };
// Out of sight, the line goes back: whoever scrolls up again sees the stop, and nobody hears it further down.
new IntersectionObserver(([{ isIntersecting }]) => { pic.querySelector('.says').ariaLive = isIntersecting ? 'polite' : 'off'; if (!isIntersecting) up.checked = false; }).observe(pic);

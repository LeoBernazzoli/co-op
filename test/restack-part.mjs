// What restack-part.test.mjs and restack-part-2.test.mjs share: two files, so that no CI machine waits for all of it.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './helpers.mjs';
import { A, all, MAIN as PLAIN, swap, world } from './restack-keeps.mjs';

// Blank lines around the functions, as in a program: there git takes two additions of one function for two places, and has it twice.
export const MAIN = all(swap('m10()\n', 'm10()\n\n\n'), swap('m20()\n', 'm20()\n\n\n'))(PLAIN);
export const FN = 'remove(items) {\naudit(None)\nitems.remove()\nreturn_items()\n';
/** Bob's import, far from his function. */
export const THEIRS = all(swap('m1()\n', 'm1()\nimport_logging()\n'), swap('m11()\n', `${FN}\n\nm11()\n`));
export const WITHOUT = swap('import_logging()\n', '');
export const ABOVE = swap('m10()', 'm10(200)');
export const THIRD = swap('m18()', 'third()');
export const OTHER = all(swap('m4()\n', 'm4()\nthird1()\nthird2()\nthird3()\nthird4()\n'), swap('m11()\n', ''));
export const MORE = swap('m21()\n', 'm21()\nlater(1)\nlater(2)\n');
/** Most of his work, so that what is on main without it is the smaller part. */
export const MOST = swap('m21()\n', `m21()\n${Array.from({ length: 6 }, (_, i) => `later(${i})\n`).join('')}`);
export const MISSING = [{ path: A, user: 'bob' }];

export async function onMain(w, file, how) {
  writeFileSync(join(w.seed, file), how(await w.onMain(file)));
  await git(w.seed, 'commit', '-qam', 'somebody');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const dev of [w.alice, w.bob, w.carol]) await git(dev.clone, 'fetch', '-q');
}

export async function start(t) {
  const w = await world(t);
  await onMain(w, A, () => MAIN);
  for (const dev of [w.alice, w.bob, w.carol]) await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
  return w;
}

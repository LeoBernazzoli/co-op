// What `coop restack` keeps (#200, #212): the files and the changes of the restack-keeps*.test.mjs files.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './helpers.mjs';
import { setup } from './three.mjs';

export const lines = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `m${from + i}()`);
export const text = (list) => list.map((line) => `${line}\n`).join('');
export const MAIN = text(lines(1, 24));
export const swap = (from, to) => (file) => {
  assert.ok(file.includes(from), `${from} is there`);
  return file.replace(from, to);
};
export const all = (...changes) => (file) => changes.reduce((now, change) => change(now), file);
export const V1 = swap('m3()\nm4()\nm5()\nm6()', 'a3()\na4()\na5()\nm6()\na6x()');
export const ADDS = swap('m10()\n', 'm10()\na10new()\n');
export const REWRITES = swap('m10()\n', 'a10w()\n');
export const BOB = swap('m15()', 'b15()');
export const LATER = swap('m20()', 'b20()');
export const [A, R, N] = ['src/adds.ts', 'src/rewrites.ts', 'src/new.ts'];

/** Files on main, and what each change makes of them for one developer. */
export async function world(t) {
  const w = await setup(t);
  for (const file of [A, R]) writeFileSync(join(w.seed, file), MAIN);
  await git(w.seed, 'add', '-A');
  await git(w.seed, 'commit', '-qm', 'files');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const dev of [w.alice, w.bob, w.carol]) {
    await git(dev.clone, 'fetch', '-q');
    await git(dev.clone, 'merge', '-q', '--ff-only', 'origin/main');
    await git(dev.clone, 'branch', '-f', 'main', 'origin/main');
  }
  const change = async (dev, file, how, from = w.read(dev, file)) => w.write(dev, file, how(from));
  return { ...w, change, lands: async (dev, other) => { await w.commit(dev).catch(() => {}); await w.land(dev); await w.commit(other).catch(() => {}); } };
}
export const named = (result, kept) => result.undone.filter((file) => file.kept === kept).map((file) => file.path).sort();

export const squash = async (dev, how) => {
  if (how === 'amended') await git(dev.clone, 'commit', '-qa', '--amend', '--no-edit');
  if (how !== 'squashed') return;
  await git(dev.clone, 'commit', '-qam', 'decided');
  await git(dev.clone, 'reset', '-q', '--soft', 'origin/main');
  await git(dev.clone, 'commit', '-qm', 'all');
};
export const MINE = all(BOB, LATER);
/** Main comes into this checkout, is seen there, and is given up again. */
export const givesUp = {
  merge: async (dev, between = async () => {}) => {
    const before = (await git(dev.clone, 'rev-parse', 'HEAD')).trim();
    await git(dev.clone, 'merge', '-q', '--no-edit', 'origin/main');
    await dev.who();
    await between();
    await git(dev.clone, 'reset', '-q', '--hard', before);
    await dev.who();
  },
  rebase: async (dev, between = async () => {}) => {
    const before = (await git(dev.clone, 'rev-parse', 'HEAD')).trim();
    await git(dev.clone, 'rebase', '-q', 'origin/main');
    await dev.who();
    await between();
    await git(dev.clone, 'reset', '-q', '--hard', before);
    await dev.who();
  },
};

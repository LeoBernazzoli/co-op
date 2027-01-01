import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Stack, snapshotHash } from '../packages/daemon/src/stack.ts';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';
import { FILES, FRESH, LIST, NEW, NOTE, TWO, setup as setup3 } from './three.mjs';

const flow = 'start()\nvalidate()\nprocessData()\nfinish()\n';
const local = flow.replace('start()', 'localStart()');
const extra = 'original()\n';
const added = 'new/sub/task.ts';
const files = ['flow.ts', added, 'extra.ts'];
/**
 * A file's permission bits. Windows keeps only one of them, read-only or not, and
 * reports 0o444 or 0o666: there an expected mode is compared that way.
 */
const mode = (path) => statSync(path).mode & 0o777;
const WINDOWS = process.platform === 'win32';
const asWindows = (bits) => (bits & 0o200 ? 0o666 : 0o444);

async function setup(t) {
  const world = await makeWorld({ 'flow.ts': flow, 'extra.ts': extra }, ['alice', 'bob']);
  const token = 'adoption-rollback';
  const relay = await startRelay(world.dir, token);
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, token, { COOP_SHARE_CODE: 'true' }));
  t.after(async () => {
    await Promise.allSettled([alice.stop(), bob.stop()]);
    await relay.stop();
    world.cleanup();
  });
  const path = (...parts) => join(alice.clone, ...parts);
  writeFileSync(path('flow.ts'), local);
  chmodSync(path('flow.ts'), 0o751);
  await Promise.all([alice.hook('SessionStart'), bob.hook('SessionStart')]);
  mkdirSync(join(bob.clone, 'new/sub'), { recursive: true });
  writeFileSync(join(bob.clone, 'flow.ts'), flow + 'logResult()\n');
  writeFileSync(join(bob.clone, added), 'task()\n');
  writeFileSync(join(bob.clone, 'extra.ts'), 'updated()\n');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await waitFor(async () => (await alice.who()).peers.some((p) => p.user === 'bob' && files.every((file) => p.lights.some((l) => l.path === file && l.kind === 'edit'))));
  const take = (...paths) => alice.coop('adopt', ...paths, '--from', 'bob');
  const stack = async () => JSON.parse((await alice.coop('stack', '--json')).stdout).builtOn;
  const head = await git(alice.clone, 'rev-parse', 'HEAD');
  const checkGit = async () => {
    assert.equal(await git(alice.clone, 'rev-parse', 'HEAD'), head);
    assert.equal(await git(alice.clone, 'diff', '--cached', '--name-only'), '');
  };
  return { alice, path, take, stack, checkGit };
}

test('adopt rolls back a local merge and a new subdirectory when a later file is read-only', async (t) => {
  const { path, take, stack, checkGit } = await setup(t);
  chmodSync(path('extra.ts'), 0o444);
  const before = readdirSync(path());
  const failed = await take(...files);
  assert.equal(failed.code, 1);
  assert.equal(readFileSync(path('flow.ts'), 'utf8'), local);
  assert.equal(mode(path('flow.ts')), WINDOWS ? asWindows(0o751) : 0o751);
  assert.equal(readFileSync(path('extra.ts'), 'utf8'), extra);
  assert.equal(mode(path('extra.ts')), WINDOWS ? asWindows(0o444) : 0o444);
  assert.deepEqual(readdirSync(path()), before);
  assert.equal(await stack(), null);
  assert.match(failed.stderr, /extra\.ts/);
  await checkGit();

  chmodSync(path('extra.ts'), 0o644);
  const retry = await take(...files);
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(readFileSync(path('flow.ts'), 'utf8'), local + 'logResult()\n');
  assert.equal(mode(path('flow.ts')), WINDOWS ? asWindows(0o751) : 0o751);
  assert.equal(readFileSync(path(added), 'utf8'), 'task()\n');
  assert.equal(readFileSync(path('extra.ts'), 'utf8'), 'updated()\n');
  assert.equal((await stack()).files.length, files.length);
  await checkGit();
});

test('a failed stack save preserves the previous adoption in memory and on disk', async (t) => {
  const { alice, path, take, stack, checkGit } = await setup(t);
  const first = await take('extra.ts');
  assert.equal(first.code, 0, first.stderr);
  const before = (await stack()).files;
  const state = path('.git/coop/stack.json');
  const snapshots = path('.git/coop/snapshots');
  const saved = readFileSync(state);
  const names = readdirSync(snapshots);
  chmodSync(state, 0o400);
  const failed = await take(...files, '--json');
  assert.equal(failed.code, 1, failed.stdout);
  const result = JSON.parse(failed.stdout);
  assert.equal(result.ok, false);
  assert.match(result.error, /stack\.json/);
  assert.deepEqual(result.files, []);
  assert.equal(readFileSync(path('flow.ts'), 'utf8'), local);
  assert.equal(mode(path('flow.ts')), WINDOWS ? asWindows(0o751) : 0o751);
  assert.equal(existsSync(path('new')), false);
  assert.equal(readFileSync(path('extra.ts'), 'utf8'), 'updated()\n');
  assert.deepEqual((await stack()).files, before);
  assert.deepEqual(readFileSync(state), saved);
  assert.equal(mode(state), WINDOWS ? asWindows(0o400) : 0o400);
  assert.deepEqual(readdirSync(snapshots), names);
  assert.equal(readFileSync(join(snapshots, before[0].hash), 'utf8'), 'updated()\n');
  await checkGit();
  chmodSync(state, 0o600);
  await alice.stop();
  await alice.hook('SessionStart');
  assert.deepEqual((await stack()).files, before);
});

test('a snapshot write failure leaves no unrecorded edits or new snapshots', async (t) => {
  const { path, take, stack, checkGit } = await setup(t);
  const snapshots = path('.git/coop/snapshots');
  const blocked = snapshotHash('task()\n');
  mkdirSync(join(snapshots, blocked), { recursive: true });
  const failed = await take('flow.ts', added);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /snapshots/);
  assert.equal(readFileSync(path('flow.ts'), 'utf8'), local);
  assert.equal(existsSync(path('new')), false);
  assert.deepEqual(readdirSync(snapshots), [blocked]);
  assert.equal(await stack(), null);
  await checkGit();
});

const BOTH = '  extra,\n  another,\n';
const gone = (path, lines) => new RegExp(`had written too, and not committed, are gone here.*\\n(?:.*\\n)?  ${path} +${lines} lines?, in the file as you had it: git show ([0-9a-f]+)`);

test('lines that both wrote and only she takes out again go as in git, and adopt says where the file with them is', async (t) => {
  const w = await setup3(t);
  const { alice, bob, carol } = w;
  const also = FILES[LIST].replace('  third,\n', `  third,\n${BOTH}`);
  for (const dev of [bob, carol]) await w.write(dev, LIST, also.replace('  fifth,\n', '  fifth,\n  mine,\n'));
  await w.write(alice, LIST, also.replace('  first,\n', '  firstOfAll,\n'));
  for (const dev of [bob, carol]) assert.doesNotMatch(await w.adopt(dev, LIST, '--from', 'alice'), /gone here/);
  // She goes on with lines of her own: nothing to say.
  await w.write(alice, LIST, also.replace('  first,\n', '  firstNow,\n'));
  for (const dev of [bob, carol]) assert.doesNotMatch(await w.adopt(dev, LIST, '--from', 'alice'), /gone here/);
  const had = w.read(bob, LIST);
  assert.match(had, /firstNow,[^]*extra,\n {2}another,[^]*mine,/);
  await w.commit(carol);
  await w.write(alice, LIST, FILES[LIST].replace('  first,\n', '  firstNow,\n'));
  const told = gone(LIST, 2).exec(await w.adopt(bob, LIST, '--from', 'alice'));
  assert.ok(told);
  assert.equal(w.read(bob, LIST), had.replace(BOTH, ''));
  assert.equal(await git(bob.clone, 'show', told[1]), had);
  assert.doesNotMatch(await w.adopt(carol, LIST, '--from', 'alice'), /gone here/, 'her last commit has them');
  // Put back, they are his own change on top of hers.
  await w.write(bob, LIST, had);
  await w.write(alice, LIST, FILES[LIST].replace('  first,\n', '  firstAgain,\n'));
  assert.doesNotMatch(await w.adopt(bob, LIST, '--from', 'alice'), /gone here/);
  assert.equal(w.read(bob, LIST), had.replace('firstNow', 'firstAgain'));
});

for (const main of ['', '// main\n']) test(`the whole file put back from the copy: the next version of hers brings what the one before had brought, and his lines stay${main && ', also when main came in between'}`, async (t) => {
  const w = await setup3(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const also = FILES[LIST].replace('  third,\n', `  third,\n${BOTH}`);
  await w.write(bob, LIST, also.replace('  fifth,\n', '  fifth,\n  mine,\n'));
  await w.write(alice, LIST, also.replace('  first,\n', '  firstOfAll,\n'));
  await w.adopt(bob, LIST, '--from', 'alice');
  // Taken once more with the lines still there: they are his as well all the same.
  await w.write(alice, LIST, also.replace('  first,\n', '  firstNow,\n'));
  await w.adopt(bob, LIST, '--from', 'alice');
  if (main) {
    writeFileSync(join(w.seed, LIST), main + FILES[LIST]);
    await git(w.seed, 'commit', '-qam', 'main');
    await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
    for (const args of [['fetch', '-q'], ['stash', '-q'], ['merge', '-q', 'origin/main'], ['stash', 'pop', '-q']]) await git(bob.clone, ...args);
    await bob.who();
  }
  const had = w.read(bob, LIST);
  const hers = FILES[LIST].replace('  first,\n', '  zero,\n  firstNow,\n  oneMore,\n');
  await w.write(alice, LIST, hers);
  const told = gone(LIST, 2).exec(await w.adopt(bob, LIST, '--from', 'alice'));
  assert.ok(told);
  await w.write(bob, LIST, await git(bob.clone, 'show', told[1]));
  assert.equal(w.read(bob, LIST), had);
  await bob.stop();
  const next = `${hers}// more\n`;
  await w.write(alice, LIST, next);
  assert.doesNotMatch(await w.adopt(bob, LIST, '--from', 'alice'), /gone here/);
  const both = main + next.replace('  third,\n', `  third,\n${BOTH}`).replace('  fifth,\n', '  fifth,\n  mine,\n');
  assert.equal(w.read(bob, LIST), both);
  await w.commit(bob);
  await w.commit(alice);
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.equal(w.read(bob, LIST), both);
});

test('two files put back whole and committed at once take no line of hers out of main: one where both wrote more since, and a new one that both wrote', async (t) => {
  const w = await setup3(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const also = FILES[LIST].replace('  third,\n', `  third,\n${BOTH}`);
  const more = (text) => text.replace('  fifth,\n', '  fifth,\n  more,\n');
  for (const dev of [bob, alice]) {
    await w.write(dev, LIST, also);
    await w.write(dev, NEW, FRESH);
  }
  await w.adopt(bob, '--all', '--from', 'alice');
  await w.write(bob, LIST, more(also));
  await w.write(alice, LIST, more(FILES[LIST]).replace('  first,\n', '  zero,\n  first,\n'));
  await w.write(alice, NEW, `// hers\n${FRESH.replace('  second()\n', '')}`);
  const out = await w.adopt(bob, '--all', '--from', 'alice');
  for (const [path, lines] of [[LIST, 2], [NEW, 1]]) writeFileSync(join(bob.clone, path), await git(bob.clone, 'show', gone(path, lines).exec(out)[1]));
  await w.commit(bob);
  await w.commit(alice);
  await w.land(alice);
  assert.equal((await w.restack(bob)).status, 'done');
  assert.equal(w.read(bob, LIST), more(also).replace('  first,\n', '  zero,\n  first,\n'));
  assert.match(w.read(bob, NEW), /^\/\/ hers\n/);
});

test('a line that each wrote for itself, such as the end of a test, is not said to go when only hers does', async (t) => {
  const w = await setup3(t);
  const { alice, bob } = w;
  const add = (after, name) => (text) => text.replace(`  ${after},\n`, `  ${after},\n  ...[\n    ${name},\n  ],\n`);
  const [his, hers] = [add('first', 'his'), add('fifth', 'hers')];
  await w.write(bob, LIST, his(FILES[LIST]));
  // Taken twice: her copy of the line is in his file by the second time.
  for (const more of ['', '  // more\n']) {
    await w.write(alice, LIST, hers(FILES[LIST]) + more);
    assert.doesNotMatch(await w.adopt(bob, LIST, '--from', 'alice'), /gone here/);
  }
  await w.write(alice, LIST, FILES[LIST].replace('  fifth,\n', '  fifthNow,\n'));
  assert.doesNotMatch(await w.adopt(bob, LIST, '--from', 'alice'), /gone here/);
  assert.equal(w.read(bob, LIST), his(FILES[LIST]).replace('  fifth,\n', '  fifthNow,\n'));
});

test('a version that is the file as it is here, and then one without what was written here, or no file: adopt says where the file is', async (t) => {
  const w = await setup3(t);
  const { alice, bob } = w;
  const [list, note] = [FILES[LIST].replace('  third,\n', `  third,\n${BOTH}`), `${FILES[NOTE]}export const more = 2\n`];
  for (const dev of [bob, alice]) {
    await w.write(dev, LIST, list);
    await w.write(dev, NOTE, note);
  }
  assert.doesNotMatch(await w.adopt(bob, '--all', '--from', 'alice'), /gone here/);
  await w.write(alice, LIST, FILES[LIST].replace('  first,\n', '  firstOfAll,\n'));
  await git(alice.clone, 'rm', '-qf', NOTE);
  await alice.who();
  const out = await w.adopt(bob, '--all', '--from', 'alice');
  assert.equal(existsSync(join(bob.clone, NOTE)), false);
  for (const [path, lines, text] of [[LIST, 2, list], [NOTE, 1, note]]) {
    const told = gone(path, lines).exec(out);
    assert.ok(told, out);
    assert.equal(await git(bob.clone, 'show', told[1]), text);
  }
});

test('a file she moved with the lines both wrote is not said to have lost them', async (t) => {
  const w = await setup3(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const both = FILES[LIST].replace('  third,\n', `  third,\n${BOTH}`);
  for (const dev of [bob, alice]) await w.write(dev, LIST, both);
  await w.adopt(bob, LIST, '--from', 'alice');
  await git(alice.clone, 'mv', LIST, 'src/moved.ts');
  await alice.who();
  assert.doesNotMatch(await w.adopt(bob, '--all', '--from', 'alice'), /gone here/);
  assert.equal(existsSync(join(bob.clone, LIST)), false);
  assert.equal(w.read(bob, 'src/moved.ts'), both);
});

test('a file she moved since co-op looked at her files comes with adopt --all under its new name, on main before or not (#627)', async (t) => {
  const w = await setup3(t, ['alice', 'bob']);
  const { alice, bob } = w;
  await w.write(alice, LIST, TWO);
  // Nothing has looked at her files when bob's command starts: his board has the old name only.
  await git(alice.clone, 'mv', LIST, 'src/moved.ts');
  await w.adopt(bob, '--all', '--from', 'alice');
  assert.equal(existsSync(join(bob.clone, LIST)), false);
  assert.equal(w.read(bob, 'src/moved.ts'), TWO);
  renameSync(join(alice.clone, 'src/moved.ts'), join(alice.clone, 'src/again.ts'));
  await w.adopt(bob, '--all', '--from', 'alice');
  assert.equal(w.read(bob, 'src/again.ts'), TWO);
});

test('failure to discard an unused snapshot does not undo a saved adoption', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-stack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = { root, gitDir: join(root, '.git') };
  const log = [];
  const stack = new Stack(repo, (message) => log.push(message));
  mkdirSync(stack.snapshotPath(snapshotHash('unused')), { recursive: true });
  stack.adopt('main', 'client-bob', 'bob', '', [{ path: 'flow.ts', text: flow, snapshot: flow, onFork: flow, added: true }]);
  assert.match(log.join('\n'), /could not remove old snapshots/);
  assert.equal(readFileSync(join(root, 'flow.ts'), 'utf8'), flow);
  assert.equal(stack.adopted('main')[0].hash, snapshotHash(flow));
  assert.equal(mode(stack.snapshotPath(snapshotHash(flow))), WINDOWS ? asWindows(0o600) : 0o600);
  assert.equal(mode(join(repo.gitDir, 'coop/stack.json')), WINDOWS ? asWindows(0o600) : 0o600);
});

test('failure to save the snapshot aligned to main restores both previous versions and the local edit', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-stack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = { root, gitDir: join(root, '.git') };
  const stack = new Stack(repo, () => {});
  const first = { path: 'flow.ts', snapshot: 'peer', onFork: 'peer + upstream', text: 'peer + upstream + local', added: false };
  stack.adopt('main', 'client-bob', 'bob', 'first', [first]);
  const before = structuredClone(stack.adopted('main'));

  const next = { ...first, snapshot: 'new', onFork: 'new + upstream', text: 'new + upstream + local' };
  mkdirSync(stack.snapshotPath(snapshotHash(next.onFork)));
  assert.throws(() => stack.adopt('main', 'client-bob', 'bob', 'second', [next]), /snapshots/);
  assert.equal(readFileSync(join(root, first.path), 'utf8'), first.text);
  assert.equal(existsSync(stack.snapshotPath(snapshotHash(next.snapshot))), false);
  assert.deepEqual(stack.adopted('main'), before);

  const restarted = new Stack(repo, () => {});
  assert.deepEqual(restarted.adopted('main'), before);
  assert.equal(restarted.snapshot(before[0].hash), first.snapshot);
  assert.equal(restarted.snapshot(before[0].baseHash), first.onFork);
});

test('a file that git took out again counts as built on from the moment it is taken once more, before the next look at the files (#639)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-stack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stack = new Stack({ root, gitDir: join(root, '.git') }, () => {});
  const take = (path) => stack.adopt('main', 'client-bob', 'bob', '', [{ path, text: flow, snapshot: flow, onFork: flow, added: true }]);
  const told = () => stack.told('main').map((item) => item.path);
  take('flow.ts');
  take('other.ts');
  stack.setUndone('main', new Set(['flow.ts', 'other.ts']), new Map(), new Set(), new Set());
  assert.deepEqual(told(), []);
  take('flow.ts');
  assert.deepEqual(told(), ['flow.ts']);
});

test('a snapshot cut short on disk is no version at all, and is written again when it is taken again', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-stack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stack = new Stack({ root, gitDir: join(root, '.git') }, () => {});
  const take = () => stack.adopt('main', 'client-bob', 'bob', '', [{ path: 'flow.ts', text: flow, snapshot: flow, onFork: flow, added: true }]);
  take();
  const hash = snapshotHash(flow);
  writeFileSync(stack.snapshotPath(hash), flow.slice(0, -5));
  assert.equal(stack.snapshot(hash), null);
  take();
  assert.equal(stack.snapshot(hash), flow);
});

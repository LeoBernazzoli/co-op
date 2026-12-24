import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Stack, snapshotHash } from '../packages/daemon/src/stack.ts';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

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

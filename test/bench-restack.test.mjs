// The benchmark's second measurement, without Claude: when one branch was built
// on the other, the runner merges them the documented way and reports that too.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { measureRestack } from '../bench/run.mjs';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'test-token';
const TOOLBAR = 'src/Toolbar.tsx';
const text = (...lines) => lines.map((l) => `${l}\n`).join('');
const FILES = {
  'README.md': '# Notes app\n',
  [TOOLBAR]: text('export function Toolbar({ title, onNew }: Props) {', '  return (', '    <div>', '      <h1>{title}</h1>', '      <button onClick={onNew}>New</button>', '    </div>', '  );', '}'),
};
const BOB = text('export function Toolbar({', '  title,', '  filters,', '  onNew,', '}: Props) {', '  return (', '    <div>', '      <header>', '        <h1>{title}</h1>', '        <menu>{filters}</menu>', '      </header>', '      <button onClick={onNew}>New</button>', '    </div>', '  );', '}');

let world;
let relay;
let alice;
let bob;
let artifacts;
let features;

before(async () => {
  world = await makeWorld(FILES, ['alice', 'bob']);
  artifacts = mkdtempSync(join(realpathSync(tmpdir()), 'coop-test-artifacts-'));
  relay = await startRelay(world.dir, TOKEN);
  const env = (name) => ({ COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: name, COOP_SHARE_CODE: 'true' });
  alice = developer('alice', world.clones.alice, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  bob = developer('bob', world.clones.bob, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  features = [alice, bob].map((dev) => ({ name: `feat/${dev.name}`, user: dev.name, dir: dev.clone, env: env(dev.name) }));
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.length === 1, { what: 'both on the board' });
});

after(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
  if (artifacts) rmSync(artifacts, { recursive: true, force: true });
});

const measure = () => measureRestack({ origin: join(world.dir, 'origin.git'), workspace: world.dir, features, artifactsDir: artifacts });

test('two branches that were not built on each other: there is no second way to merge them', async () => {
  assert.equal(await measure(), null);
});

test('one branch built on the other: merged in that order with coop restack, where the plain merge conflicts', async () => {
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  writeFileSync(join(bob.clone, TOOLBAR), BOB);
  await bob.hook('PostToolUse', { tool: 'Write', file: TOOLBAR, toolInput: { content: BOB } });
  await waitFor(async () => (await alice.who()).peers[0]?.lights.some((l) => l.path === TOOLBAR), { what: "bob's change" });
  assert.equal((await alice.coop('adopt', TOOLBAR, '--from', 'bob')).code, 0);
  const mine = readFileSync(join(alice.clone, TOOLBAR), 'utf8').replace('  onNew,\n', '  onNew,\n  onExport,\n');
  writeFileSync(join(alice.clone, TOOLBAR), mine);
  await alice.hook('PostToolUse', { tool: 'Edit', file: TOOLBAR });
  // Bob goes on in his file after she took it.
  writeFileSync(join(bob.clone, TOOLBAR), BOB.replace('<h1>{title}</h1>', '<h1 id="title">{title}</h1>'));
  await bob.hook('PostToolUse', { tool: 'Edit', file: TOOLBAR });

  // What the runner does once the sessions are over: the daemons and the relay stop, the work is committed and pushed.
  for (const dev of [alice, bob]) await dev.stop();
  await relay.stop();
  for (const dev of [alice, bob]) {
    await git(dev.clone, 'add', '--all');
    await git(dev.clone, 'commit', '--quiet', '-m', `${dev.name}'s feature`);
    await git(dev.clone, 'push', '--quiet', 'origin', `HEAD:refs/heads/feat/${dev.name}`);
  }

  // The plain merge, as the runner measures it first: one branch, then the other.
  const plain = join(world.dir, 'plain');
  await git(world.dir, 'clone', '--quiet', join(world.dir, 'origin.git'), plain);
  const identity = ['-c', 'user.name=Integrator', '-c', 'user.email=integrator@example.invalid'];
  assert.equal((await run('git', [...identity, 'merge', '--no-ff', '--no-edit', 'origin/feat/alice'], { cwd: plain })).code, 0);
  assert.notEqual((await run('git', [...identity, 'merge', '--no-ff', '--no-edit', 'origin/feat/bob'], { cwd: plain })).code, 0);

  const measured = await measure();
  assert.deepEqual(measured.builtOn, { branch: 'feat/alice', on: 'feat/bob', files: [TOOLBAR] });
  assert.deepEqual(measured.order, ['feat/bob', 'feat/alice']);
  assert.equal(measured.restack.ok, true, JSON.stringify(measured.restack));
  assert.equal(measured.restack.status, 'done');
  assert.deepEqual(measured.restack.files.map((f) => [f.path, f.role, f.landed]), [[TOOLBAR, 'taken', true]]);
  assert.deepEqual([measured.merge.clean, measured.merge.conflictFiles, measured.merge.conflictHunks], [true, 0, 0]);
  const merged = readFileSync(join(measured.integration, TOOLBAR), 'utf8');
  for (const part of ['  onNew,\n  onExport,\n}: Props) {', '<h1 id="title">{title}</h1>', '<menu>{filters}</menu>']) assert.ok(merged.includes(part), part);

  // The refs the plain measurement reads are as they were; nothing is left running in the clones.
  const refs = await git(join(world.dir, 'origin.git'), 'for-each-ref', '--format=%(refname)', 'refs/heads');
  assert.deepEqual(refs.trim().split('\n').sort(), ['refs/heads/feat/alice', 'refs/heads/feat/alice-restacked', 'refs/heads/feat/bob', 'refs/heads/main', 'refs/heads/main-stacked']);
  assert.equal((await git(join(world.dir, 'origin.git'), 'rev-list', '--count', 'main')).trim(), '1');
  for (const dev of [alice, bob]) assert.match((await dev.coop('stop')).stdout, /no daemon running/);
});

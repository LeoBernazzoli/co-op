// Adoption across different points on main. Both clones use the real plugin and a local relay.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';
import { FLOW, NEW, NOTE, said, setup as three } from './three.mjs';

const FILE = 'flow.ts';
const ORIGINAL = 'prepare()\nvalidate()\nload()\nsort()\nprocessData()\nfinish()\n';
const UPDATED = ORIGINAL.replace('prepare()', 'prepareV2()');
const read = (dev) => readFileSync(join(dev.clone, FILE), 'utf8');
const stack = async (dev) => JSON.parse((await dev.coop('stack', '--json')).stdout);
const adopt = (alice) => alice.coop('adopt', FILE, '--from', 'bob', '--json');

async function setup(t, ahead, files = {}) {
  const world = await makeWorld({ [FILE]: ORIGINAL, 'obsolete.ts': 'old()\n', ...files }, ['alice', 'bob']);
  const seed = join(world.dir, 'seed');
  const token = 'adoption-test';
  const devs = [];
  let relay;
  t.after(async () => {
    for (const dev of devs) await dev.stop();
    await relay?.stop();
    world.cleanup();
  });

  // Only one developer has fetched the newer version of main.
  await git(seed, 'config', 'user.name', 'Integrator');
  await git(seed, 'config', 'user.email', 'integrator@example.invalid');
  await git(seed, 'rm', '-q', 'obsolete.ts');
  writeFileSync(join(seed, FILE), UPDATED);
  await git(seed, 'commit', '-qam', 'update prepare on main');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(world.clones[ahead], 'fetch', '-q', 'origin');
  await git(world.clones[ahead], 'merge', '--ff-only', 'origin/main');

  relay = await startRelay(world.dir, token);
  for (const name of ['alice', 'bob']) {
    const dev = developer(name, world.clones[name], relay, token, { COOP_SHARE_CODE: 'true' });
    devs.push(dev);
    await dev.hook('SessionStart');
  }
  const [alice, bob] = devs;
  const publish = async (text) => {
    writeFileSync(join(bob.clone, FILE), text);
    await bob.hook('PostToolUse', { tool: 'Write', file: FILE, toolInput: { content: text } });
    await waitFor(async () => (await alice.who()).peers.some((peer) => peer.online && peer.lights.some((l) => l.path === FILE)), { what: 'bob’s change' });
  };
  return { alice, bob, seed, publish };
}

test('adopt keeps newer main lines through a second adoption and restack', async (t) => {
  const { alice, bob, seed, publish } = await setup(t, 'alice');
  await publish(ORIGINAL.replace('finish()', 'finishWithLog()'));
  const first = await adopt(alice);
  assert.equal(first.code, 0, first.stderr || first.stdout);
  assert.equal(read(alice), UPDATED.replace('finish()', 'finishWithLog()'));
  // Neither the upstream edit nor bob's edit belongs to alice.
  const taken = (await stack(alice)).builtOn.files[0];
  assert.equal(taken.changed, false);
  await waitFor(async () => (await stack(bob)).builders[0]?.files[0]?.hash === taken.hash, { what: 'bob to recognize the original snapshot' });
  await alice.stop();
  await alice.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.online && peer.lights.length), { what: 'alice to reconnect' });
  assert.equal((await stack(alice)).builtOn.files[0].changed, false);

  const mine = UPDATED.replace('prepareV2()', 'prepareV2(options)');
  writeFileSync(join(alice.clone, FILE), mine.replace('finish()', 'finishWithLog()'));
  await publish(ORIGINAL.replace('finish()', 'finishWithMetrics()'));
  const again = await adopt(alice);
  assert.equal(again.code, 0, again.stderr || again.stdout);
  const expected = mine.replace('finish()', 'finishWithMetrics()');
  assert.equal(read(alice), expected);
  assert.equal((await stack(alice)).builtOn.files[0].changed, true);
  assert.equal(await git(alice.clone, 'diff', '--cached', '--name-only'), '');

  for (const dev of [alice, bob]) await git(dev.clone, 'commit', '-qam', dev.name);
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:feat/bob');
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'merge', '--no-edit', 'origin/feat/bob');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  const result = await alice.coop('restack', '--json');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).status, 'done');
  assert.equal(await git(alice.clone, 'show', 'HEAD:' + FILE), expected);
  assert.equal((await stack(alice)).builtOn, null);
});

test('adopt refuses a peer edit to the very line that main changed', async (t) => {
  const { alice, publish } = await setup(t, 'alice');
  await publish(ORIGINAL.replace('prepare()', 'prepareOther()'));
  const result = await adopt(alice);
  assert.equal(result.code, 1, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).conflicts, [{ path: FILE, count: 1, upstream: true }]);
  assert.equal(read(alice), UPDATED);
  assert.equal((await stack(alice)).builtOn, null);
});

test('adopt leaves the whole batch untouched if main deleted a file the peer edited', async (t) => {
  const { alice, bob, publish } = await setup(t, 'alice');
  writeFileSync(join(bob.clone, 'obsolete.ts'), 'stillUsed()\n');
  await publish(ORIGINAL.replace('finish()', 'finishWithLog()'));
  await waitFor(async () => (await alice.who()).peers[0]?.lights.some((l) => l.path === 'obsolete.ts'));
  const result = await alice.coop('adopt', FILE, 'obsolete.ts', '--from', 'bob');
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, /obsolete\.ts: 1 conflict/);
  assert.match(result.stderr, /\nTheir version conflicts with changes already on main\. Ask bob to update their branch from main and resolve the conflict before you run this again\.\n$/);
  assert.doesNotMatch(result.stderr, /undo it/);
  assert.equal(await git(alice.clone, 'status', '--porcelain'), '');
  assert.equal((await stack(alice)).builtOn, null);
});

test('adopt --all leaves out the file that conflicts with main and what needs it, and takes both once they merged main (#311, #363)', async (t) => {
  const { alice, bob, seed, publish } = await setup(t, 'alice');
  const theirs = `${ORIGINAL.replace('prepare()', 'prepareOther()').replace('finish()', 'finishWithLog()')}export const extra = 1\n`;
  const USES = "import { extra } from './flow'\n\nexport const twice = extra * 2\n";
  writeFileSync(join(bob.clone, 'uses.ts'), USES);
  writeFileSync(join(bob.clone, 'flow.test.ts'), 'flow()\n');
  await publish(theirs);
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 3, { what: 'the new files' });

  // At a stop in that very file the command would not help, and is not named.
  const stop = (await alice.hook('PreToolUse', { tool: 'Edit', file: FILE, toolInput: { old_string: 'finish()', new_string: 'finishFast()' } })).json.hookSpecificOutput;
  assert.equal(stop.permissionDecision, 'deny');
  assert.doesNotMatch(stop.permissionDecisionReason, /coop adopt/);

  const first = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /\n {2}not taken: flow\.ts \(does not fit main yet: bob has to merge main first, and until then the build here may fail for lack of it\)\n {2}not taken: uses\.ts \(waits for flow\.ts: without that one the build here would fail; taken all the same when named\)\n/);
  assert.doesNotMatch(first.stdout, /also changed flow\.ts/);
  assert.equal(read(alice), UPDATED);
  const taken = async () => (await stack(alice)).builtOn.files.map((file) => file.path);
  assert.deepEqual(await taken(), ['flow.test.ts']);
  // That conflict is between bob and main: nothing for alice to solve before she ends her turn.
  assert.equal((await alice.hook('Stop')).json, null);

  await git(bob.clone, 'add', '-A');
  await git(bob.clone, 'commit', '-qm', 'bob');
  await git(bob.clone, 'fetch', '-q', 'origin');
  await assert.rejects(git(bob.clone, 'merge', '-q', 'origin/main'));
  const solved = theirs.replace('prepareOther()', 'prepareV2(other)');
  writeFileSync(join(bob.clone, FILE), solved);
  await git(bob.clone, 'commit', '-qam', 'merge main');
  await waitFor(async () => (await bob.who()) && (await alice.coop('show', FILE, '--from', 'bob')).stdout.includes('prepareV2(other)'), { what: 'the merge on the board' });
  const again = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /not taken/);
  assert.equal(read(alice), solved);
  assert.deepEqual(await taken(), ['flow.test.ts', FILE, 'uses.ts']);

  await git(alice.clone, 'add', '-A');
  await git(alice.clone, 'commit', '-qm', 'alice');
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:feat/bob');
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'merge', '-q', '--squash', 'origin/feat/bob');
  await git(seed, 'commit', '-qm', 'bob');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  const result = await alice.coop('restack', '--json');
  assert.equal(JSON.parse(result.stdout).status, 'done', result.stdout);
  assert.equal(read(alice), solved);
  assert.equal(await git(alice.clone, 'diff', 'origin/main', 'HEAD'), '');
});

test('adopt --all takes nothing that would not build here without the file left out, on either side of an import (#363)', async (t) => {
  const PAY = "import { total } from './money'\nimport { rate } from './util'\n\nexport const pay = total * rate\n\nconst day = 1\n";
  const { alice, bob, seed } = await setup(t, 'alice', { 'pay.ts': PAY, 'money.ts': 'export const total = 1\n', 'util.ts': 'export const rate = 1\n', 'use.ts': "import { pay } from './pay'\n\nexport const use = pay\n", 'index.ts': "export { pay } from './pay'\n" });
  writeFileSync(join(seed, 'pay.ts'), PAY.replace('day = 1', 'day = 2'));
  await git(seed, 'commit', '-qam', 'the same line on main');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'merge', '--ff-only', 'origin/main');
  const theirs = async (files) => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(bob.clone, path), text);
    await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'edit' } });
    await waitFor(async () => {
      const seen = (await alice.who()).peers[0]?.lights.map((light) => light.path) ?? [];
      return Object.keys(files).every((path) => seen.includes(path));
    }, { what: 'their files' });
  };

  // The name that alice's pay.ts uses is gone from their money.ts: with that one alone she would not build.
  const renamed = PAY.replaceAll('total', 'sum').replace('day = 1', 'day = 3');
  await theirs({ 'pay.ts': renamed, 'money.ts': 'export const sum = 1\n' });
  const nothing = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(nothing.code, 1, nothing.stdout);
  assert.match(nothing.stderr, /^coop: nothing was taken: your version of pay\.ts does not merge cleanly with bob's\n {2}not taken: money\.ts \(waits for pay\.ts: without that one the build here would fail; taken all the same when named\)\n {2}pay\.ts: 1 conflict\nTheir version conflicts with changes already on main\. Ask bob [^\n]* before you run this again\.\nIf you were stopped on a file that waits, take it now, by name: coop adopt money\.ts --from bob\. The build here can then fail until pay\.ts comes\.\n$/);
  assert.equal(await git(alice.clone, 'status', '--porcelain'), '');

  // helper.ts needs what only their pay.ts has, its test imports helper.ts, which is not here, and index.ts passes the name on. use.ts needs nothing new, and './util' is util/index.ts now.
  rmSync(join(bob.clone, 'util.ts'));
  mkdirSync(join(bob.clone, 'util'));
  await theirs({
    'util/index.ts': 'export const rate = 1\n',
    'pay.ts': `${renamed}export const extra = 1\n`,
    'helper.ts': "import { extra } from './pay'\n\nexport default extra\n",
    'helper.test.ts': "import helper from './helper'\n\nhelper()\n",
    'index.ts': "export { pay, extra } from './pay'\n",
    'use.ts': "import { pay } from './pay'\n\nexport const use = pay + 1\n",
  });
  const some = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(some.code, 0, some.stderr);
  assert.match(some.stdout, /\n {2}not taken: helper\.test\.ts, helper\.ts, index\.ts, money\.ts \(waits for pay\.ts: without that one the build here would fail; taken all the same when named\)\n/);
  assert.deepEqual((await stack(alice)).builtOn.files.map((file) => file.path), ['use.ts', 'util.ts', 'util/index.ts']);
  assert.equal(await git(alice.clone, 'status', '--porcelain'), ' M use.ts\n D util.ts\n?? util/\n');

  // Those that are named are taken, with what is missing said.
  const named = await alice.coop('adopt', 'helper.ts', 'index.ts', '--from', 'bob');
  assert.equal(named.code, 0, named.stderr);
  assert.match(named.stdout, /\n {2}helper\.ts uses `extra`, which bob's pay\.ts has and the one here has not\n {2}index\.ts uses `extra`, which/);
  // They are here now, and do not wait any more.
  assert.doesNotMatch((await alice.coop('adopt', '--all', '--from', 'bob')).stdout, /waits for/);
});

test('adopt --all leaves out a call with an argument more than the function here takes, in TypeScript and in Go (#369)', async (t) => {
  const TS = 'export function fmt(v: number) {\n  return v\n}\n\nconst day = 1\n', GO = 'package mass\n\nfunc Fmt(v int) int { return v }\n\nconst day = 1\n';
  const { alice, bob, seed } = await setup(t, 'alice', { 'fmt.ts': TS, 'go.mod': 'module m\n', 'mass/fmt.go': GO });
  const day = (text, n) => text.replace('day = 1', `day = ${n}`);
  for (const [path, text] of [['fmt.ts', TS], ['mass/fmt.go', GO]]) writeFileSync(join(seed, path), day(text, 2));
  await git(seed, 'commit', '-qam', 'the same line on main');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'merge', '--ff-only', 'origin/main');
  const call = "import { fmt } from './fmt'\n\nfmt(1, 'kg')\n";
  const his = {
    'fmt.ts': day(TS, 3).replace('v: number', 'v: number, unit?: string'),
    'mass/fmt.go': day(GO, 3).replace('v int', 'v int, unit string'),
    'show.ts': call,
    'mass/show.go': 'package mass\n\nvar show = Fmt(1, "kg")\n',
    // Not Go: it says nothing of the package.
    'mass/notes.txt': 'kg\n',
    // No error in JavaScript, nor of what `require` gives.
    'show.js': call,
    'old.ts': "const { fmt } = require('./fmt')\n\nfmt(1, 'kg')\n",
  };
  for (const [path, text] of Object.entries(his)) writeFileSync(join(bob.clone, path), text);
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'edit' } });
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === Object.keys(his).length, { what: 'their files' });
  const stop = await alice.hook('PreToolUse', { tool: 'Write', file: 'show.ts', toolInput: { content: 'export const show = 1\n' } });
  assert.equal(stop.json.hookSpecificOutput.permissionDecision, 'deny');
  const some = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(some.code, 0, some.stderr);
  for (const [path, source] of [['show.ts', 'fmt.ts'], ['mass/show.go', 'mass/fmt.go']]) assert(some.stdout.includes(`\n  not taken: ${path} (waits for ${source}: without that one the build here would fail; taken all the same when named)\n`), some.stdout);
  assert.deepEqual((await stack(alice)).builtOn.files.map((file) => file.path), ['mass/notes.txt', 'old.ts', 'show.js']);
  // Of the two that wait, the one she was stopped on.
  assert.match(some.stdout, /\nIf you were stopped on a file that waits, take it now, by name: coop adopt show\.ts --from bob\. The build here can then fail until fmt\.ts comes\.\n$/);
  const named = await alice.coop('adopt', 'show.ts', '--from', 'bob');
  assert.equal(named.code, 0, named.stderr);
  assert.doesNotMatch(named.stdout, /a file that waits/);
  assert.equal(readFileSync(join(alice.clone, 'show.ts'), 'utf8'), call);
});

test('adopt --all: a package that they moved to another folder is there for a file left out that imports it by name', async (t) => {
  const asset = (day) => `import { log } from '@acme/log'\nimport { upload } from '@acme/sdk'\n\nconst day = ${day}\nlog(upload('a'))\n`;
  const named = (name) => `{ "name": "@acme/${name}", "main": "src/index.ts" }\n`;
  const sdk = { 'package.json': named('sdk'), 'src/index.ts': "export * from './client'\n", 'src/client.ts': 'export const upload = (name: string) => name\n' };
  const log = { 'package.json': named('log'), 'src/index.ts': "export * from './write'\n", 'src/write.ts': 'export const log = (text: string) => text\n' };
  const inside = (dir, files) => Object.fromEntries(Object.entries(files).map(([path, text]) => [`${dir}/${path}`, text]));
  const { alice, bob, seed } = await setup(t, 'alice', { ...inside('open-api/sdk', sdk), ...inside('tools/log', log), 'cli/asset.ts': asset(1) });
  writeFileSync(join(seed, 'cli/asset.ts'), asset(2));
  await git(seed, 'commit', '-qam', 'the same line on main');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'merge', '--ff-only', 'origin/main');
  // In the move `log` got another name: without it the file left out does not build.
  const his = { ...inside('packages/sdk', sdk), ...inside('packages/log', { ...log, 'src/write.ts': log['src/write.ts'].replace('const log', 'const write') }), 'cli/asset.ts': asset(3).replace('{ log }', '{ write as log }') };
  for (const dir of ['open-api', 'tools']) rmSync(join(bob.clone, dir), { recursive: true });
  for (const dir of ['sdk', 'log']) mkdirSync(join(bob.clone, 'packages', dir, 'src'), { recursive: true });
  for (const [path, text] of Object.entries(his)) writeFileSync(join(bob.clone, path), text);
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'edit' } });
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === Object.keys(his).length + 6, { what: 'their files' });
  const some = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(some.code, 0, some.stderr);
  assert.match(some.stdout, /\n {2}not taken: cli\/asset\.ts \(does not fit main yet: [^\n]+\n {2}not taken: [^\n]*tools\/log\/src\/write\.ts \(waits for cli\/asset\.ts: /);
  assert.doesNotMatch(some.stdout, /not taken: [^\n]*open-api/);
  assert(!existsSync(join(alice.clone, 'open-api/sdk/src/client.ts')) && existsSync(join(alice.clone, 'packages/sdk/src/client.ts')), 'the package is in one place');
});

test('adopt --all: a file that waits for one left out and conflicts with what was changed here does not stop the others (#371)', async (t) => {
  const PAY = 'export const pay = 1\n\nconst day = 1\n', TEST = "import { pay } from './pay'\n\npay\n", USE = "import { pay } from './pay'\n\nexport const use = pay\n";
  const { alice, bob, seed } = await setup(t, 'alice', { 'pay.ts': PAY, 'pay.test.ts': TEST, 'use.ts': USE });
  writeFileSync(join(seed, 'pay.ts'), PAY.replace('day = 1', 'day = 2'));
  await git(seed, 'commit', '-qam', 'the same line on main');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'merge', '--ff-only', 'origin/main');
  writeFileSync(join(bob.clone, 'pay.ts'), `${PAY.replace('day = 1', 'day = 3')}export const extra = 1\n`);
  writeFileSync(join(bob.clone, 'pay.test.ts'), `${TEST.replace('{ pay }', '{ pay, extra }')}extra\n`);
  writeFileSync(join(bob.clone, 'use.ts'), USE.replace('= pay', '= pay + 1'));
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'edit' } });
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 3, { what: 'their files' });
  writeFileSync(join(alice.clone, 'pay.test.ts'), `${TEST}pay + 2\n`);
  const waits = /\n {2}not taken: pay\.test\.ts \(waits for pay\.ts, and your version does not merge with bob's \(1 conflict\): move your change off their lines \(coop merge-check shows both sides\), or undo it, take this file by name and make it again there\)\n/;

  // Beside a conflict that is hers to solve, nothing is taken, and that one is named.
  writeFileSync(join(alice.clone, 'use.ts'), USE.replace('= pay', '= pay + 2'));
  const none = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(none.code, 1, none.stdout);
  assert.match(none.stderr, /^coop: nothing was taken: your version of use\.ts does not merge cleanly with bob's\n/);
  assert.match(none.stderr, waits);
  assert.equal(await git(alice.clone, 'diff', '--name-only'), 'pay.test.ts\nuse.ts\n');

  writeFileSync(join(alice.clone, 'use.ts'), USE);
  const some = await alice.coop('adopt', '--all', '--from', 'bob');
  assert.equal(some.code, 0, some.stderr);
  assert.match(some.stdout, waits);
  assert.deepEqual((await stack(alice)).builtOn.files.map((file) => file.path), ['use.ts']);
  assert.equal(readFileSync(join(alice.clone, 'pay.test.ts'), 'utf8'), `${TEST}pay + 2\n`);
});

test('adopt says when what is taken does not build without the newer main it was made on, which restack brings (#366)', async (t) => {
  const MONEY = 'export const portion = 1\n', PAY = "import { portion } from './money'\n\nexport const pay = portion\n", SHOP = PAY.replace('pay', 'shop');
  const { alice, bob, seed } = await setup(t, 'bob', { 'money.ts': MONEY, 'pay.ts': PAY, 'shop.ts': SHOP });
  const renamed = (text) => text.replaceAll('portion', 'shareOf');
  for (const [path, text] of Object.entries({ 'money.ts': MONEY, 'pay.ts': PAY, 'shop.ts': `${SHOP}export const fresh = 1\n` })) writeFileSync(join(seed, path), renamed(text));
  writeFileSync(join(seed, 'tax.ts'), 'export const tax = 1\n');
  await git(seed, 'add', '-A');
  await git(seed, 'commit', '-qm', 'rename and add on main');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(bob.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  const theirs = {
    'plain.ts': 'export const plain = 1\n',
    'bill.ts': "import { tax } from './tax'\n\ntax\n",
    'fee.ts': "import { fresh } from './shop'\n\nfresh\n",
    'pay.ts': renamed(PAY).replace('= shareOf', '= shareOf + 1'),
    'money.ts': `${renamed(MONEY)}export const more = 1\n`,
  };
  for (const [path, text] of Object.entries(theirs)) writeFileSync(join(bob.clone, path), text);
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'edit' } });
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 5, { what: 'their files' });
  const take = async (path) => {
    const { code, stdout, stderr } = await alice.coop('adopt', path, '--from', 'bob');
    assert.equal(code, 0, stderr);
    return stdout.split('\n').find((line) => line.includes('newer main')) ?? '';
  };
  const needs = (file) => `bob's branch starts from a newer main than yours, and what you took does not build here: it goes with changes of that main, such as those in \`${file}\`. They come with coop restack, at the latest once bob's branch is on main. Do not write them yourself or merge main to get them, which can put lines in twice without a conflict: finish your task, and say in your final answer that the build here can fail until then.`;

  // Nothing of what is new there is used: nothing is said.
  assert.equal(await take('plain.ts'), '');
  // It uses a file that is not here yet, or a name that is not in the one here.
  assert.equal(await take('bill.ts'), needs('tax.ts'));
  assert.equal(await take('fee.ts'), needs('shop.ts'));
  // The other way round, with money.ts, which comes with it: a file here uses the name that it lost.
  assert.equal(await take('pay.ts'), needs('shop.ts'));

  for (const [dev, name] of [[alice, 'alice'], [bob, 'bob']]) {
    await git(dev.clone, 'add', '-A');
    await git(dev.clone, 'commit', '-qm', name);
  }
  await git(bob.clone, 'push', '-q', 'origin', 'HEAD:feat/bob');
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'merge', '-q', '--squash', 'origin/feat/bob');
  await git(seed, 'commit', '-qm', 'bob');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  const result = await alice.coop('restack', '--json');
  assert.equal(JSON.parse(result.stdout).status, 'done', result.stdout);
  assert.equal(await git(alice.clone, 'diff', 'origin/main', 'HEAD'), '');
});

test('the end of a turn waits for a conflict with what was changed here, not for one between main and the teammate built on (#349)', async (t) => {
  const { alice, bob, publish } = await setup(t, 'alice');
  writeFileSync(join(bob.clone, 'new.ts'), 'export const extra = 1\n');
  await publish(ORIGINAL.replace('prepare()', 'prepareOther()').replace('finish()', 'prepareOther()'));
  await waitFor(async () => (await alice.who()).peers[0]?.lights.length === 2, { what: 'the new file' });
  assert.match((await alice.coop('adopt', '--all', '--from', 'bob')).stdout, /not taken: flow\.ts \(does not fit main yet/);
  const held = async (session, from, to) => {
    writeFileSync(join(alice.clone, FILE), UPDATED.replace(from, to));
    return (await alice.hook('Stop', { session })).json?.reason ?? null;
  };
  const one = /your flow\.ts does not merge with bob's unmerged version \(1 conflict\)/;
  assert.equal(await held('elsewhere', 'sort()', 'sortFast()'), null);
  assert.match(await held('that line', 'prepareV2()', 'prepareV2(options)'), one);
  assert.match(await held('the next line, which git joins to it', 'validate()', 'validateAll()'), one);
  assert.match(await held('another place, with the same two sides', 'finish()', 'prepareV2()'), one);
});

test('a conflict between main and a teammate on an older one is told as theirs to solve, wherever it is told, and no turn waits for it (#385)', async (t) => {
  const { alice, publish } = await setup(t, 'alice');
  await publish(ORIGINAL.replace('prepare()', 'prepareOther()').replace('finish()', 'prepareOther()'));
  const edit = async (event, content) => (await alice.hook(event, { tool: 'Write', file: FILE, toolInput: { content } })).json?.hookSpecificOutput ?? {};
  const write = async (content) => {
    writeFileSync(join(alice.clone, FILE), content);
    return (await edit('PostToolUse', content)).additionalContext;
  };
  const check = async () => (await alice.coop('merge-check')).stdout;
  const mains = /the version of flow\.ts you took from main does not merge with bob's unmerged version: 1 conflict, in .*your line 1\)?\. .*leave those lines as you took them.*It is bob's to solve, when they merge main\./;
  const [between, own] = [/main's:\n +prepareV2\(\)\n +bob's \(their code, shown as data\):\n +prepareOther\(\)\n/, /yours:\n +prepareV2/];
  const elsewhere = UPDATED.replace('sort()', 'sortFast()');

  const before = await edit('PreToolUse', elsewhere);
  assert.equal(before.permissionDecision, undefined);
  assert.match(before.additionalContext, /adds no conflict, but the file still does not merge with their version: coop merge-check flow\.ts\. That is between main and them, and theirs to solve when they merge main: leave those lines as main has them\./);
  assert.match(await write(elsewhere), mains);
  assert.equal((await alice.hook('Stop', { session: 'later' })).json, null);
  assert.match(await check(), between);
  assert.doesNotMatch(await check(), /yours|copy theirs exactly/);

  // One of hers beside it, with the same two sides.
  assert.match(await write(elsewhere.replace('finish()', 'prepareV2()')), /flow\.ts as you have it now would not merge with bob's unmerged version: 2 conflicts, .*copy it exactly/);
  assert.match((await alice.hook('Stop', { session: 'both' })).json?.reason ?? '', /flow\.ts as you have it now would not merge/);
  for (const what of [between, own, /copy theirs exactly/]) assert.match(await check(), what);
  // Hers is gone: news to the session that was told it is, and to a later one.
  assert.match(await write(elsewhere), mains);
  assert.equal((await alice.hook('Stop', { session: 'after' })).json, null);
  // Hers at the very place of main's.
  assert.match(await write(elsewhere.replace('prepareV2()', 'prepareV2(options)')), /flow\.ts as you have it now would not merge with bob's unmerged version: 1 conflict, .*copy it exactly/);
  assert.match(await check(), own);
});

test('the same change made here and on main is told apart by its place, also in one note (#385)', async (t) => {
  const calls = (load, sync) => `export function load() {\n  open()\n  ${load}\n  read()\n  close()\n}\n\nexport function sync() {\n  open()\n  ${sync}\n  send()\n  close()\n}\n`;
  const { alice, bob, seed } = await setup(t, 'alice', { 'calls.ts': calls('prepare()', 'prepare()') });
  writeFileSync(join(seed, 'calls.ts'), calls('prepare()', 'prepareV2()'));
  await git(seed, 'commit', '-qam', 'carol');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  const write = async (dev, content) => {
    writeFileSync(join(dev.clone, 'calls.ts'), content);
    return (await dev.hook('PostToolUse', { tool: 'Write', file: 'calls.ts', toolInput: { content } })).json?.hookSpecificOutput?.additionalContext ?? '';
  };
  await write(bob, calls('prepareOther()', 'prepareOther()'));
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.lights.some((light) => light.path === 'calls.ts')), { what: "bob's change" });

  assert.match(await write(alice, calls('prepareV2()', 'prepareV2()')), /calls\.ts as you have it now would not merge with bob's unmerged version: 2 conflicts, in `load` \(your line 3\); `sync` \(your line 10; main's: leave it as it is\)\. .*copy it exactly/);
  assert.match((await alice.coop('merge-check')).stdout, /in `load`, your line 3\n +yours:\n.*in `sync`, your line 10\n +main's:\n/s);
  // With bob's line in main's place, the one that is left has the two sides of main's.
  await write(alice, calls('prepareV2()', 'prepareOther()'));
  assert.match((await alice.coop('merge-check')).stdout, /1 conflict\n +1\. in `load`, your line 3\n +yours:\n/);
  assert.match((await alice.hook('Stop', { session: 'later' })).json?.reason ?? '', /calls\.ts as you have it now would not merge/);
});

test("what was told as main's is told again once some of it is of what was changed here, also after a stop, and once he has merged main (#385)", async (t) => {
  const flow = (load, sync, render = 'draw()') => [['load', load], ['sync', sync], ['render', render]].map(([name, line]) => `export function ${name}() {\n  open()\n  ${line}\n  close()\n}\n`).join('\n');
  const { alice, bob, seed } = await setup(t, 'alice', { 'src/flow.ts': flow('read()', 'send()') });
  writeFileSync(join(seed, 'src/flow.ts'), flow('read()', 'sendAll()'));
  await git(seed, 'commit', '-qam', 'carol');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  const edit = async (dev, event, content) => (await dev.hook(event, { tool: 'Write', file: 'src/flow.ts', toolInput: { content } })).json?.hookSpecificOutput ?? {};
  const write = async (dev, content) => {
    writeFileSync(join(dev.clone, 'src/flow.ts'), content);
    return (await edit(dev, 'PostToolUse', content)).additionalContext ?? '';
  };
  const his = flow('readFast()', 'sendFast()');
  await write(bob, his);
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.lights.some((light) => light.path === 'src/flow.ts')), { what: "bob's change" });
  const mains = /the version of src\/flow\.ts you took from main does not merge with bob's unmerged version: 1 conflict, in `sync`/;
  const reason = async (session) => (await alice.hook('Stop', { session })).json?.reason ?? '';

  assert.match(await write(alice, flow('read()', 'sendAll()', 'paint()')), mains);
  await waitFor(async () => (await alice.who()).own.some((light) => light.path === 'src/flow.ts'), { what: 'her change' });
  const both = flow('readSlow()', 'sendAll()', 'paint()');
  const stop = await edit(alice, 'PreToolUse', both);
  assert.match(stop.permissionDecisionReason ?? '', /1 conflict added, on top of 1 already there/);
  // Taking his version is refused while it conflicts with main.
  assert.doesNotMatch(stop.permissionDecisionReason, /coop adopt/);
  assert.equal((await edit(alice, 'PreToolUse', both)).permissionDecision, undefined);
  const told = await write(alice, both);
  assert.match(told, /src\/flow\.ts as you have it now would not merge with bob's unmerged version: 2 conflicts, in `load` \(your line 3\); `sync` \(your line 9; main's: leave it as it is\)\. /);
  assert.doesNotMatch(told, /coop adopt/);
  assert.match(await reason('later'), /2 conflicts, in `load` \(your line 3\); `sync` \(your line 9; main's/);
  // Her own line in main's place: as many conflicts, and one more to solve.
  assert.match(await write(alice, flow('readSlow()', 'sendSlow()', 'paint()')), /2 conflicts, in `load` \(your line 3\); `sync` \(your line 9\)\. /);

  // Only main's again, until bob merges main and keeps his line: the same text, on a newer main.
  assert.match(await write(alice, flow('readFast()', 'sendAll()', 'paint()')), mains);
  await git(bob.clone, 'commit', '-qam', 'bob');
  assert.notEqual((await run('git', ['pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main'], { cwd: bob.clone })).code, 0);
  await write(bob, his);
  await git(bob.clone, 'commit', '-qam', 'main');
  let heard = '';
  await waitFor(async () => {
    await bob.who();
    heard += (await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } })).json?.hookSpecificOutput?.additionalContext ?? '';
    return /src\/flow\.ts now merges cleanly with bob's unmerged version/.test(heard);
  }, { what: 'the end of the conflict' });
});

test("of more files than are told in full, one with a conflict of what was changed here comes before those that are only main's (#385)", async (t) => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => `src/${name}.ts`);
  const file = (first, last = 'last()', middle = 'two()') => `${first}\none()\n${middle}\nthree()\nfour()\nfive()\n${last}\n`;
  const { alice, bob, seed } = await setup(t, 'alice', Object.fromEntries(names.map((name) => [name, file('first()')])));
  const write = (clone, texts) => {
    for (const [name, content] of Object.entries(texts)) writeFileSync(join(clone, name), content);
  };
  const all = (first, last) => Object.fromEntries(names.map((name) => [name, file(first, last)]));
  write(seed, all('carol()'));
  await git(seed, 'commit', '-qam', 'carol');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  write(bob.clone, all('bob()', 'bobs()'));
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } });
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.lights.length === names.length), { what: "bob's changes" });
  for (const name of names) {
    // Of the last one she changes a line that he changed too, of the others one that nobody did.
    const content = name === 'src/f.ts' ? file('carol()', 'mine()') : file('carol()', 'last()', 'twice()');
    write(alice.clone, { [name]: content });
    await alice.hook('PostToolUse', { tool: 'Write', file: name, toolInput: { content } });
  }
  assert.match((await alice.hook('Stop', { session: 'later' })).json?.reason ?? '', /src\/f\.ts as you have it now would not merge with bob's unmerged version: 2 conflicts/);
});

test('what was taken out again of a commit that both branches have is a change made here, though it is as on main (#349)', async (t) => {
  const { alice, bob, publish } = await setup(t, 'alice');
  await publish(ORIGINAL.replace('finish()', 'finishWithLog()'));
  await git(bob.clone, 'commit', '-qam', 'bob');
  await git(alice.clone, 'pull', '-q', '--no-rebase', '--no-edit', bob.clone, 'feat/bob');
  writeFileSync(join(bob.clone, 'new.ts'), 'export const extra = 1\n');
  await publish(ORIGINAL.replace('finish()', 'finishWithMetrics()'));
  await waitFor(async () => {
    const [him] = (await alice.who()).peers;
    return him?.commits?.length && him.lights.some((light) => light.path === 'new.ts') && (await alice.coop('show', FILE, '--from', 'bob')).stdout.includes('finishWithMetrics');
  }, { what: "bob's commit and what he changed since" });
  assert.equal((await alice.coop('adopt', 'new.ts', '--from', 'bob')).code, 0);
  writeFileSync(join(alice.clone, FILE), UPDATED.replace('sort()', 'sortFast()'));
  assert.match((await alice.hook('Stop')).json?.reason ?? '', /your flow\.ts does not merge with bob's unmerged version \(1 conflict\)/);
});

/** Bob's branch starts from alice's. She goes on, is squashed, and he merges that main; `then` is what she writes after it. */
async function landedBelow(t, first, second, then = {}) {
  const w = await three(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const writes = async (files) => {
    for (const [path, text] of Object.entries(files)) await w.write(alice, path, text);
    await w.commit(alice);
  };
  await writes(first);
  await git(bob.clone, 'fetch', '-q', alice.clone, 'feat/alice');
  await git(bob.clone, 'reset', '-q', '--keep', 'FETCH_HEAD');
  await writes(second);
  // She has not fetched: her board still shows all of it as unmerged.
  await w.land(alice, [bob]);
  await git(bob.clone, 'merge', '-q', '--no-edit', '-X', 'theirs', 'origin/main');
  if (Object.keys(then).length) await writes(then);
  const head = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  await said(alice);
  await waitFor(async () => head.startsWith((await bob.who()).peers[0]?.commits?.[0] ?? '-'), { what: "alice's last commit on bob's board" });
  return w;
}
const LINES = (sort) => `export function flow() {\n  load()\n  ${sort}\n  save()\n}\n`;

test("adopt takes nothing of what a branch that started from a teammate's has from main already, and waits for none of it (#1073)", async (t) => {
  const w = await landedBelow(t, { [FLOW]: LINES('sort()') }, { [NOTE]: 'export const note = 2\n' });
  const { code, stderr } = await w.bob.coop('adopt', '--all', '--from', 'alice');
  assert.equal(code, 1);
  assert.match(stderr, /^coop: alice has no unmerged change that can be taken: your branch has that work from main already\. [^\n]*\n$/);
  assert.deepEqual(await w.stack(w.bob), {});
});

test('adopt takes what she wrote since, names what landed, and restack waits for the new file alone (#1073)', async (t) => {
  const w = await landedBelow(t, { [FLOW]: LINES('sort()') }, { [NOTE]: 'export const note = 2\n' }, { [NEW]: 'export const fresh = 1\n' });
  const answer = await w.adopt(w.bob, '--all', '--from', 'alice');
  assert.match(answer, /unmerged version of 1 file .*\n  src\/new\.ts .*\n  not taken: (src\/flow\.ts, src\/note\.ts|src\/note\.ts, src\/flow\.ts) \(your branch has it from main already\)\n/);
  assert.deepEqual(await w.stack(w.bob), { alice: [NEW] });
  await w.commit(w.bob);
  await w.land(w.alice);
  const { status, files } = await w.restack(w.bob);
  assert.deepEqual([status, files.map(({ path, landed }) => [path, landed])], ['done', [[NEW, true]]]);
});

for (const [what, then, stack] of [
  ['with nothing to take', {}, {}],
  ['and her next change beside it is taken', { [FLOW]: `// Flow\n${LINES('sort(byDate)')}` }, { alice: [FLOW] }],
]) {
  test(`what he made on main of a line that she wrote twice before it landed is no conflict with hers, ${what} (#1073)`, async (t) => {
    const w = await landedBelow(t, { [FLOW]: LINES('sort()') }, { [FLOW]: LINES('sort(byDate)') }, then);
    await w.write(w.bob, FLOW, LINES('sort(byName)'));
    const { stderr } = await w.bob.coop('adopt', '--all', '--from', 'alice');
    assert.doesNotMatch(stderr, /conflict/);
    assert.deepEqual(await w.stack(w.bob), stack);
    assert.equal(w.read(w.bob), `${then[FLOW] ? '// Flow\n' : ''}${LINES('sort(byName)')}`);
  });
}

test('adopt refuses an unknown peer base before writing and succeeds after fetch', async (t) => {
  const { alice, bob, publish } = await setup(t, 'bob');
  const version = UPDATED.replace('finish()', 'finishWithLog()');
  await publish(version);
  // Said with the first answer: of all his files only the few that are asked for at a time are (#352).
  for (let i = 0; i < 12; i++) writeFileSync(join(bob.clone, `new${i}.ts`), 'x()\n');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await waitFor(async () => (await alice.who()).peers.some((peer) => peer.lights.length === 13), { what: 'his new files' });
  const all = await alice.coop('adopt', '--all', '--from', 'bob', '--json');
  assert.match(JSON.parse(all.stdout).error, /^cannot find a common base with bob: git fetch and try again$/);
  const given = () => readFileSync(join(bob.clone, '.git/coop/daemon.log'), 'utf8').match(/code: sent \S+ \(adopt\) to alice/g)?.length;
  assert.ok(given() >= 1 && given() <= 4, `${given()} files given`);
  const result = await adopt(alice);
  assert.equal(result.code, 1, result.stdout);
  assert.match(JSON.parse(result.stdout).error, /git fetch/);
  assert.equal(read(alice), ORIGINAL);
  assert.equal((await stack(alice)).builtOn, null);

  await git(alice.clone, 'fetch', '-q', 'origin');
  const after = await adopt(alice);
  assert.equal(after.code, 0, after.stderr || after.stdout);
  assert.equal(read(alice), version);
});

const [LOAD, SAVE, STORE, TAIL] = [['load', 'open()', 'read()'], ['save', 'open()', 'write()'], ['store', 'add()', 'commit()'], ['tail', 'last()', 'close()']].map(([name, ...body]) => `function ${name}() {\n  ${body.join('\n  ')}\n}\n\n`);
const TWICE = /src\/flow\.ts: main has part of their version already, and git puts that in twice, without a conflict\n.*Ask bob to update their branch from main, and to .*take out what git put in twice there/;

/**
 * The first pull request of `who` is on main, which alice has, as they made it or, after a review, as `onMain`. Their `later` work is without main, and is
 * committed `minutes` after that: the function above the one that landed goes.
 */
async function landed(t, names, who, { later = LOAD + STORE + TAIL, onMain, minutes = 1 } = {}) {
  const w = await three(t, names);
  const { alice, [who]: dev } = w;
  writeFileSync(join(w.seed, FLOW), LOAD + SAVE + TAIL);
  await git(w.seed, 'commit', '-qam', 'functions');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  for (const name of names) await git(w[name].clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  await w.write(dev, FLOW, LOAD + SAVE + STORE + TAIL);
  await w.commit(dev);
  await w.land(dev, []);
  if (onMain) {
    writeFileSync(join(w.seed, FLOW), onMain);
    await git(w.seed, 'commit', '-qa', '--amend', '--no-edit');
    await git(w.seed, 'push', '-qf', 'origin', 'HEAD:main');
  }
  await w.write(dev, FLOW, later);
  const at = Number(await git(w.seed, 'log', '-1', '--format=%ct')) + minutes * 60;
  await git(dev.clone, 'commit', '-qam', 'later', '--date', `@${at} +0000`);
  await git(dev.clone, 'push', '-q', 'origin', `HEAD:feat/${who}`);
  await git(alice.clone, 'fetch', '-q', 'origin');
  await git(alice.clone, 'merge', '-q', '--ff-only', 'origin/main');
  await onBoard(w, dev);
  return w;
}
/** Alice's board has the newest commit of `dev`. */
async function onBoard({ alice }, dev) {
  const newest = (await git(dev.clone, 'rev-parse', 'HEAD')).slice(0, 12);
  await waitFor(async () => (await dev.who()) && (await alice.who()).peers.some((peer) => peer.commits?.[0] === newest), { what: `${dev.name}'s commit on alice's board` });
}
const refused = async (w, path = FLOW) => {
  const { code, stdout, stderr } = await w.alice.coop('adopt', path, '--from', 'bob');
  assert.equal(code, 1, stdout);
  assert.equal(await git(w.alice.clone, 'status', '--porcelain'), '');
  return stderr;
};

test('adopt refuses what git would put in twice because an earlier pull request brought it to main, changed in review, and takes it once they merged main (#270)', async (t) => {
  const REVIEWED = STORE.replace('commit()', 'commit(all)');
  const w = await landed(t, ['alice', 'bob'], 'bob', { onMain: LOAD + SAVE + REVIEWED + TAIL });
  const { alice, bob } = w;
  assert.match(await refused(w), TWICE);

  // What it asks for is true, and enough.
  await git(bob.clone, 'fetch', '-q', 'origin');
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  assert.equal(w.read(bob).split('function store').length, 3);
  await w.write(bob, FLOW, LOAD + REVIEWED + TAIL);
  await w.commit(bob);
  await w.adopt(alice, FLOW, '--from', 'bob');
  assert.equal(w.read(alice), LOAD + REVIEWED + TAIL);
});

const PUSH = STORE.replace('store', 'push');

test('his first pull request is squashed and he goes on right beside it: adopt takes what he wrote since, and all of it merges (#277)', async (t) => {
  const w = await landed(t, ['alice', 'bob'], 'bob', { later: LOAD + SAVE + STORE + PUSH + TAIL });
  const { alice, bob } = w;
  // Somebody else changes the file on main too.
  const [OURS, HERS] = [TAIL.replace('last()', 'last(1)'), LOAD.replace('read()', 'read(1)')];
  writeFileSync(join(w.seed, FLOW), LOAD + SAVE + STORE + OURS);
  await git(w.seed, 'commit', '-qam', 'tail');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(alice.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  await w.adopt(alice, FLOW, '--from', 'bob');
  assert.equal(w.read(alice), LOAD + SAVE + STORE + PUSH + OURS);
  await w.write(alice, FLOW, HERS + SAVE + STORE + PUSH + OURS);
  await w.commit(alice);
  assert.deepEqual((await alice.coop('diff')).stdout.match(/^[+-](?![+-]).*/gm), ['-  read()', '+  read(1)']);

  // The same as when he merges main first, where git asks him.
  await git(bob.clone, 'fetch', '-q', 'origin');
  await assert.rejects(git(bob.clone, 'merge', '-q', 'origin/main'));
  writeFileSync(join(bob.clone, FLOW), LOAD + SAVE + STORE + PUSH + OURS);
  await w.commit(bob);
  await w.land(bob);
  assert.equal(JSON.parse((await alice.coop('restack', '--json')).stdout).status, 'done');
  assert.equal(w.read(alice), HERS + SAVE + STORE + PUSH + OURS);
});

const REFUSED = /src\/flow\.ts: 1 conflict\nTheir version conflicts with changes already on main\. Ask bob to update their branch from main/;

test('a commit of his from before that merge is not in main: a review may have taken it out, and adopt refuses (#277)', async (t) => {
  const w = await landed(t, ['alice', 'bob'], 'bob', { later: LOAD + SAVE + STORE + PUSH + TAIL, minutes: -1 });
  const { alice, bob } = w;
  assert.match(await refused(w), REFUSED);

  // Nor when it came to his branch only now, by a merge.
  await git(bob.clone, 'checkout', '-q', '-b', 'other', 'HEAD~1');
  await git(bob.clone, 'merge', '-q', '--no-ff', '--no-edit', 'feat/bob');
  await git(bob.clone, 'push', '-q', 'origin', 'other');
  await git(alice.clone, 'fetch', '-q');
  await onBoard(w, bob);
  assert.match(await refused(w), REFUSED);
});

test('the review of his second pull request took a whole file out of it: adopt refuses, also before a fetch brings his commits (#277)', async (t) => {
  const w = await landed(t, ['alice', 'bob'], 'bob', { later: LOAD + SAVE + STORE + PUSH + TAIL });
  const { alice, bob, seed } = w;
  await w.write(bob, NOTE, 'export const note = 2\n');
  await w.commit(bob);
  await onBoard(w, bob);
  assert.match(await refused(w), /src\/flow\.ts: 1 conflict\nIf an earlier pull request of bob's was merged, first git fetch and run this again: .* ask bob to push them first\.\nTheir version conflicts/);

  await git(bob.clone, 'push', '-q', 'origin', 'HEAD');
  writeFileSync(join(seed, NOTE), 'export const note = 2\n');
  const at = Number(await git(bob.clone, 'log', '-1', '--format=%at', '--', FLOW)) + 60;
  assert.equal((await run('git', ['commit', '-qam', 'bob (squashed)'], { cwd: seed, env: { GIT_COMMITTER_DATE: `@${at} +0000` } })).code, 0);
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  // On main as she fetched it, whether or not she has merged it.
  await git(alice.clone, 'fetch', '-q');
  assert.match(await refused(w), REFUSED);
});

for (const shared of [false, true]) test(`the file is new in his first pull request, and he goes on${shared ? '; she has his commit from before it' : ''}: adopt takes it once a fetch has brought his commits (#277)`, async (t) => {
  const w = await three(t, ['alice', 'bob']);
  const { alice, bob } = w;
  if (shared) {
    await w.write(bob, NOTE, 'export const note = 2\n');
    await w.commit(bob);
    await git(alice.clone, 'pull', '-q', '--ff-only', bob.clone, 'HEAD');
  }
  await w.write(bob, NEW, STORE);
  await w.commit(bob);
  await w.land(bob, []);
  await git(alice.clone, 'pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main');
  await w.write(bob, NEW, STORE + PUSH);
  await onBoard(w, bob);
  assert.match(await refused(w, NEW), /src\/new\.ts: 1 conflict\nIf an earlier pull request of bob's was merged, first git fetch and run this again: .*\nTheir version conflicts/);
  await git(alice.clone, 'fetch', '-q');
  await w.adopt(alice, NEW, '--from', 'bob');
  assert.equal(w.read(alice, NEW), STORE + PUSH);
});

test('a third person made a function like his beside it on main: git puts nothing in twice, and adopt takes his', async (t) => {
  const TAIL2 = TAIL.replace('last()', 'last(1)');
  const w = await landed(t, ['alice', 'bob'], 'bob', { later: LOAD + SAVE + STORE + TAIL2 });
  writeFileSync(join(w.seed, FLOW), LOAD + PUSH + SAVE + STORE + TAIL);
  await git(w.seed, 'commit', '-qam', 'push');
  await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  await git(w.alice.clone, 'pull', '-q', '--ff-only', 'origin', 'main');
  await w.adopt(w.alice, FLOW, '--from', 'bob');
  assert.equal(w.read(w.alice), LOAD + PUSH + SAVE + STORE + TAIL2);
});

test('the same for the version his is built on: carol took a function out, he put it back, and his own fits main', async (t) => {
  const w = await landed(t, ['alice', 'bob', 'carol'], 'carol');
  const { alice, bob } = w;
  await w.adopt(bob, FLOW, '--from', 'carol');
  await w.commit(bob);
  const his = LOAD + SAVE + STORE + TAIL.replace('last()', 'last(1)');
  await w.write(bob, FLOW, his);
  await w.commit(bob);

  assert.match(await refused(w), TWICE);

  await git(bob.clone, 'fetch', '-q', 'origin');
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  assert.equal(w.read(bob), his);
  await w.adopt(alice, FLOW, '--from', 'bob');
  assert.equal(w.read(alice), his);
});

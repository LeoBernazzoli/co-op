// What is typed after `coop`: options it does not have, --help, and files named from a subfolder (#215). What a hook sends (#698).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { shellPath } from '../packages/daemon/src/policy.ts';
import { asGit } from '../packages/daemon/src/repo.ts';
import { COOP, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'cli-token';
const FILES = { 'build/keep.txt': 'root directory', 'src/inner': 'plain text', 'src/a.ts': 'export const a = 1;\n', 'src/a.css': 'a {}\n', 'src/gone.css': 'b {}\n', 'b.ts': 'export const b = 1;\n', 'src/b.ts': 'export const inner = 1;\n', '-n.css': 'n {}\n', 'b.css': 'root {}\n', 'src/b.css': 'src {}\n', ...(process.platform === 'win32' ? {} : { 'src/notes:12': 'export const note = 1;\n' }) };

let world;
let relay;
let alice;
let bob;
const env = () => ({ COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: 'bob', COOP_SHARE_CODE: 'true' });
/** A command of bob's, run in `src/`. */
const inSrc = (...args) => run(process.execPath, [COOP, ...args], { cwd: join(world.clones.bob, 'src'), env: env() });
const write = (dev, file, text) => writeFileSync(join(dev.clone, file), text);

before(async () => {
  world = await makeWorld(FILES, ['alice', 'bob']);
  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  bob = developer('bob', world.clones.bob, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  write(alice, 'src/a.ts', 'export const a = 2;\n');
  write(alice, 'src/a.css', 'a { color: red }\n');
  write(alice, 'src/gone.css', 'b { color: red }\n');
  write(alice, 'src/theirs.css', 'c {}\n');
  write(alice, '-n.css', 'n { color: red }\n');
  write(alice, 'b.css', 'root { color: red }\n');
  write(alice, 'src/b.css', 'src { color: red }\n');
  write(bob, 'src/a.ts', 'export const a = 3;\n');
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await bob.who()).peers.some((peer) => peer.lights.length === 7), { what: "alice's changes on the board" });
  assert.equal((await bob.coop('graph', 'src/a.ts')).code, 0);
});

after(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

test('an option that is not one, or has no value, is refused before anything is done', async () => {
  const head = await git(bob.clone, 'rev-parse', 'HEAD');
  for (const [args, said] of [
    [['adopt', '--all', '--from', 'alice', '--dry-run'], 'unknown option --dry-run'],
    [['adopt', '--all=yes', '--from', 'alice'], '--all takes no value'],
    [['adopt', 'src/a.css', '--from'], '--from needs a value'],
    [['adopt', 'src/a.css', '--from='], '--from needs a value'],
    [['adopt', '--from', '--all'], '--from needs a value'],
    [['restack', '--on', 'x'], 'unknown option --on'],
    [['restack', '-n'], 'unknown option -n'],
    [['show', 'src/a.ts', '--form=alice'], 'unknown option --form'],
    [['merge-check', '--all'], 'unknown option --all'],
    [['msg', 'send', 'alice', 'hi', '--about'], '--about needs a value'],
    ...['who', 'plan', 'graph', 'decisions', 'diff', 'stack', 'view', 'status', 'stop', 'version'].map((command) => [[command, '--nope'], 'unknown option --nope']),
  ]) {
    const { code, stdout, stderr } = await bob.coop(...args);
    assert.deepEqual([code, stdout, stderr], [1, '', `coop: ${said} (see coop help)\n`], args.join(' '));
  }
  assert.equal(await git(bob.clone, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(bob.clone, 'src/a.css'), 'utf8'), FILES['src/a.css']);
});

test('a positional word too many is refused before anything is done', async () => {
  const head = await git(bob.clone, 'rev-parse', 'HEAD');
  assert.equal((await bob.coop('decide', 'src/a.ts', 'Keep', 'this', 'one')).code, 0);
  const id = await waitFor(async () => /\[([0-9a-f]{8})\]/.exec((await bob.coop('decisions')).stdout)?.[1], { what: 'decision id' });
  for (const [args, extra] of [
    [['who', 'maya'], 'maya'],
    [['stack', 'extra'], 'extra'],
    [['diff', 'src/a.ts'], 'src/a.ts'],
    [['view', 'now'], 'now'],
    [['status', 'ok'], 'ok'],
    [['stop', 'now'], 'now'],
    [['msg', 'inbox', 'extra'], 'extra'],
    [['plan', 'Maya', 'Rossi'], 'Rossi'],
    [['show', 'src/a.ts', 'b.ts'], 'b.ts'],
    [['merge-check', 'src/a.ts', 'b.ts'], 'b.ts'],
    [['decisions', 'forget', id, '1a2b3c4d'], '1a2b3c4d'],
    [['restack', 'develop'], 'develop'],
    [['restack', '--onto', 'origin/main', 'develop'], 'develop'],
    [['restack', '--landed', 'alice', 'bob'], 'bob'],
  ]) {
    const { code, stdout, stderr } = await bob.coop(...args);
    assert.deepEqual([code, stdout, stderr], [1, '', `coop: unexpected argument ${extra} (see coop help)\n`], args.join(' '));
  }
  assert.equal(await git(bob.clone, 'rev-parse', 'HEAD'), head, 'restack did not merge');
  assert.ok(existsSync(join(bob.clone, '.git', 'coop', 'daemon.json')), 'stop did not stop the daemon');
  assert.match((await bob.coop('decisions')).stdout, /Keep this one/, 'decisions forget withdrew nothing');
  assert.equal((await bob.coop('decisions', 'forget', id)).code, 0, 'clean up decision for later tests');
  await waitFor(async () => /^No decisions/.test((await bob.coop('decisions')).stdout), { what: 'decision withdrawn' });
});

test('a value can follow an equals sign', async () => {
  assert.match((await bob.coop('show', 'src/a.ts', '--from=zed')).stderr, /nobody called zed/);
  assert.match((await bob.coop('merge-check', '--from=alice')).stdout, /src\/a\.ts with alice's/);
});

test('--help prints the help and does nothing else, except as a word of a text', async () => {
  const commands = [['restack'], ['adopt', '--all', '--from', 'alice'], ['stop'], ['who'], ['msg'], ['msg', 'send'], ['msg', 'send', 'alice'], ['decide'], ['decide', 'src/a.ts'], ['decisions', 'forget']];
  for (const args of commands) {
    for (const help of ['--help', '-h']) {
      const { code, stdout } = await bob.coop(...args, help);
      assert.equal(code, 0);
      assert.match(stdout, /^coop: a shared board between/, args.join(' '));
    }
  }
  assert.ok(existsSync(join(bob.clone, '.git', 'coop', 'daemon.json')), 'the daemon still runs');
  assert.match((await bob.coop('decisions')).stdout, /^No decisions/);
  assert.match((await bob.coop('decide', 'src/a.ts', '--help', 'and', '--json', 'stay')).stdout, /recorded for src\/a\.ts/);
  await waitFor(async () => /"--help and --json stay"/.test((await bob.coop('decisions')).stdout), { what: 'the decision, whole' });
  assert.equal((await bob.coop('msg', 'send', 'alice', 'use', '--dry-run', 'first', '--about=src/a.ts')).code, 0);
  assert.match(await waitFor(async () => /.*dry-run.*/.exec((await alice.coop('msg', 'inbox')).stdout)?.[0], { what: 'the note' }), /about src\/a\.ts.*"use --dry-run first"/);
});

test('in a subfolder a file can be named from there, and anywhere by its absolute path', async () => {
  const conflict = /^src\/a\.ts with alice's unmerged version: 1 conflict$/m;
  for (const name of ['a.ts', './a.ts', 'src/a.ts', join(bob.clone, 'src/a.ts')]) assert.match((await inSrc('merge-check', name)).stdout, conflict, name);
  assert.match((await bob.coop('merge-check', join(bob.clone, 'src/a.ts'))).stdout, conflict);
  const outside = await inSrc('merge-check', join(alice.clone, 'src/a.ts'));
  assert.equal(outside.code, 1);
  assert.match(outside.stderr, /is not a file of this checkout/);

  assert.match((await inSrc('show', 'a.css')).stdout, /color: red/);
  assert.match((await inSrc('show', 'a.ts#a')).stdout, /a = 2/);
  assert.match((await inSrc('show', 'theirs.css')).stdout, /src\/theirs\.css/, 'a file only the teammate has');
  assert.match((await inSrc('graph', './b.ts')).stdout, /^src\/b\.ts /);
  assert.match((await inSrc('graph', '../b.ts')).stdout, /^b\.ts /);
  assert.match((await inSrc('graph', 'inner')).stdout, /^src\/b\.ts#inner /, 'a name is not a file');
  assert.match((await inSrc('decide', './b.ts', 'Stays', 'small.')).stdout, /recorded for src\/b\.ts/);
  await waitFor(async () => /Stays small/.test((await inSrc('decisions', './b.ts')).stdout), { what: 'the decision' });
  await inSrc('msg', 'send', 'alice', 'look here', '--about', './b.ts');
  await waitFor(async () => /about src\/b\.ts.*look here/.test((await alice.coop('msg', 'inbox')).stdout), { what: 'the note' });

  const adopted = await inSrc('adopt', 'a.css', 'theirs.css', '--from', 'alice');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.match(readFileSync(join(bob.clone, 'src/a.css'), 'utf8'), /red/);
  assert.match((await inSrc('adopt', '--drop', 'a.css')).stdout, /^coop: src\/a\.css: no longer/);
  // Built on alice's now, so that restack looks at what it is given.
  assert.match((await bob.coop('restack', '--onto=origin/release')).stderr, /origin\/release/);
  // Deleted here: it is still a change on the board.
  rmSync(join(bob.clone, 'src/gone.css'));
  assert.match((await inSrc('merge-check', 'gone.css')).stdout, /^src\/gone\.css with alice's.*you deleted the file/m);
});

test('a path as co-op prints it is the same file from any folder', async () => {
  // Both `b.css` and `src/b.css` are there: without `./` it is the one at the root.
  assert.match((await inSrc('show', 'b.css')).stdout, /root \{ color: red/);
  assert.match((await inSrc('show', './b.css')).stdout, /src \{ color: red/);
  assert.match((await inSrc('graph', 'b.ts')).stdout, /^b\.ts /);
  const adopted = await inSrc('adopt', 'b.css', '--from', 'alice', '--no-deps');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.match(readFileSync(join(bob.clone, 'b.css'), 'utf8'), /red/);
  assert.equal(readFileSync(join(bob.clone, 'src/b.css'), 'utf8'), FILES['src/b.css']);
  for (const from of [bob.coop, inSrc]) assert.match((await from('show', shellPath('-n.css'))).stdout, /n \{ color: red/);
});

test('a path is spelled as git spells it on each system', () => {
  const apart = 'src/caffe\u0300.ts';
  assert.deepEqual(['win32', 'darwin', 'linux'].map((system) => asGit('.\\src\\a.ts', system)), ['./src/a.ts', '.\\src\\a.ts', '.\\src\\a.ts']);
  assert.deepEqual(['win32', 'darwin', 'linux'].map((system) => asGit(apart, system)), [apart, 'src/caff\u00e8.ts', apart]);
});

test('on Windows a file is found as PowerShell completes its name', { skip: process.platform !== 'win32' && 'elsewhere a \\ is part of a name' }, async () => {
  for (const at of [bob.coop, inSrc]) assert.match((await at('merge-check', 'src\\a.ts')).stdout, /^src\/a\.ts with alice's unmerged version: 1 conflict$/m);
  for (const [at, name] of [[bob.coop, '.\\src\\a.ts'], [bob.coop, join(bob.clone, 'src\\a.ts')], [inSrc, '.\\a.ts'], [inSrc, '..\\src\\a.ts']]) {
    assert.match((await at('merge-check', name)).stdout, /^src\/a\.ts with alice's unmerged version: 1 conflict$/m, name);
  }
  assert.match((await bob.coop('show', 'src\\a.ts#a')).stdout, /a = 2/);
  write(alice, 'src/new.css', 'd {}\n');
  await alice.who();
  await waitFor(async () => /d \{\}/.test((await bob.coop('show', '.\\src\\new.css')).stdout), { what: 'a file only the teammate has' });
  assert.match((await bob.coop('graph', '.\\src\\b.ts')).stdout, /^src\/b\.ts /);
});

test('on a Mac a file is found also when its accent is a character of its own, as on the disk', { skip: process.platform !== 'darwin' && 'elsewhere these are two names' }, async () => {
  const [composed, apart] = ['caff\u00e8.ts', 'caffe\u0300.ts'];
  write(alice, `src/${composed}`, 'export const c = 1;\n');
  await alice.who();
  await waitFor(async () => /c = 1/.test((await bob.coop('show', `src/${apart}`)).stdout), { what: 'a file only the teammate has' });
  write(bob, `src/${apart}`, 'export const c = 2;\n');
  for (const [at, name] of [[bob.coop, `src/${apart}`], [bob.coop, join(bob.clone, 'src', apart)], [inSrc, `src/${apart}`], [inSrc, apart], [inSrc, `./${apart}`]]) {
    assert.match((await at('merge-check', name)).stdout, new RegExp(`^src/${composed} with alice's unmerged version: 1 conflict$`, 'm'), name);
  }
});

test('dotless paths in a subfolder resolve without hiding declarations', async () => {
  write(alice, 'src/Makefile', 'all: one\n');
  write(bob, 'src/Makefile', 'all: two\n');
  await alice.who();
  await waitFor(async () => /all: one/.test((await inSrc('show', './Makefile')).stdout), { what: "alice's Makefile" });
  for (const name of ['./Makefile', 'Makefile']) {
    assert.match((await inSrc('merge-check', name)).stdout, /^src\/Makefile with alice's unmerged version: 1 conflict$/m, name);
  }
  assert.match((await inSrc('show', 'Makefile', '--from', 'alice')).stdout, /all: one/);
  rmSync(join(bob.clone, 'src/Makefile'));
  const adopted = await inSrc('adopt', 'Makefile', '--from', 'alice');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.equal(readFileSync(join(bob.clone, 'src/Makefile'), 'utf8'), 'all: one\n');
  assert.match((await inSrc('adopt', '--drop', 'Makefile')).stdout, /^coop: src\/Makefile: no longer/);
});

test('a root file wins over a dotless path in the current folder', async () => {
  write(alice, 'Dockerfile', 'FROM root\n');
  write(alice, 'src/Dockerfile', 'FROM nested\n');
  await alice.who();
  await waitFor(async () => /FROM nested/.test((await inSrc('show', './Dockerfile')).stdout), { what: "alice's nested Dockerfile" });
  assert.match((await inSrc('show', 'Dockerfile')).stdout, /FROM root/);
});

test('an unchanged file beside a declaration does not shadow it', async () => {
  write(alice, 'src/b.ts', 'export const inner = 2;\n');
  await alice.who();
  await waitFor(async () => /inner = 2/.test((await inSrc('show', 'src/b.ts#inner', '--from', 'alice')).stdout), { what: "alice's declaration" });
  assert.match((await inSrc('show', 'inner', '--from', 'alice')).stdout, /inner = 2/);
  assert.match((await inSrc('graph', 'inner')).stdout, /^src\/b\.ts#inner /);
  assert.match((await inSrc('decide', 'inner', 'Keep the name')).stdout, /recorded for src\/b\.ts#inner/);
  await waitFor(async () => /Keep the name/.test((await inSrc('decisions', 'inner')).stdout), { what: 'declaration decision' });
});

test('a directory at the root does not shadow a file in the current folder', async () => {
  write(alice, 'src/build', 'one\n');
  write(bob, 'src/build', 'two\n');
  await alice.who();
  await waitFor(async () => /one/.test((await inSrc('show', './build')).stdout), { what: "alice's build file" });
  assert.match((await inSrc('merge-check', 'build')).stdout, /^src\/build with alice's unmerged version: 1 conflict$/m);
});

test('a folder can have a # in its name', async (t) => {
  const price = 'class Price {\n  public static int Of(int n) { return n * 2; }\n}\n';
  const shop = await makeWorld({ 'C#/Price.cs': price, 'C#/Order.cs': 'class Order {\n  int Total(int n) { return Price.Of(n); }\n}\n', 'cart.ts': 'export class Cart {\n  #count = 1;\n}\n' }, ['ann', 'ben']);
  const [ann, ben] = ['ann', 'ben'].map((name) => developer(name, shop.clones[name], relay, TOKEN, { COOP_SHARE_CODE: 'true' }));
  t.after(async () => {
    for (const dev of [ann, ben]) await dev.stop();
    shop.cleanup();
  });
  const inFolder = (...args) => run(process.execPath, [COOP, ...args], { cwd: join(ben.clone, 'C#'), env: { ...env(), COOP_USER: 'ben' } });
  write(ann, 'C#/Price.cs', price.replace('* 2', '* 3'));
  await ann.who();
  await waitFor(async () => (await ben.who()).peers.some((peer) => peer.lights.length), { what: "ann's change" });
  const typed = [[ben.coop, 'C#/Price.cs'], [inFolder, 'C#/Price.cs'], [inFolder, 'Price.cs'], [inFolder, './Price.cs'], [ben.coop, join(ben.clone, 'C#', 'Price.cs')]];
  if (process.platform === 'win32') typed.push([ben.coop, 'C#\\Price.cs'], [inFolder, '.\\Price.cs']);
  for (const [at, path] of typed) {
    assert.match((await at('graph', `${path}#Price.Of`)).stdout, /used by: .*C#\/Order\.cs#Order\.Total/, path);
    assert.match((await at('graph', path)).stdout, /^C#\/Price\.cs {2}file/m, path);
    for (const node of [path, `${path}#Price.Of`]) assert.match((await at('show', node, '--from', 'ann')).stdout, /\* 3/, node);
  }
  assert.match((await ben.coop('graph', 'cart.ts#Cart.#count')).stdout, /^cart\.ts#Cart\.#count {2}field/m, 'a private field');
  assert.match((await ben.coop('decide', 'C#/Price.cs', 'Prices are in cents.')).stdout, /recorded for C#\/Price\.cs\./);
  assert.match((await inFolder('decide', 'Price.cs#Price.Of', 'It doubles.')).stdout, /recorded for C#\/Price\.cs#Price\.Of\./);
  assert.match((await inFolder('decisions', 'Price.cs')).stdout, /Prices are in cents\.[^]*It doubles\./);

  // And an agent of ben's that edits what uses it is told of both.
  await ben.hook('SessionStart');
  const told = (await ben.hook('PreToolUse', { tool: 'Edit', file: 'C#/Order.cs', toolInput: { old_string: 'Price.Of(n)', new_string: 'Price.Of(n + 1)' } })).stdout;
  assert.match(told, /uses `Price\.Of` in C#\/Price\.cs \(ann\), which/);
  assert.match(told, /decision about `Price\.Of` in C#\/Price\.cs, which `Order\.Total` uses/);
  // A plan that names the declaration is a plan to change that file.
  await ben.hook('PreToolUse', { tool: 'ExitPlanMode', toolInput: { plan: 'Round `Price.Of` down.' } });
  await waitFor(async () => (await ann.who()).peers.some((peer) => peer.lights.some((light) => light.kind === 'intent' && light.path === 'C#/Price.cs' && light.symbols?.includes('Price.Of'))), { what: "ben's plan" });
});

test('a hook call that co-op cannot answer is in the trace too, once and with the reason', async () => {
  const file = join(world.dir, 'trace.jsonl');
  const outside = join(world.dir, 'outside');
  const broken = join(world.dir, 'broken');
  for (const dir of [outside, broken]) mkdirSync(dir);
  // An empty `.git` makes no checkout (#1105).
  mkdirSync(join(outside, '.git'));
  await git(broken, 'init', '-q');
  // A file where the daemon's folder would be: it cannot start.
  writeFileSync(join(broken, '.git', 'coop'), '');
  const edit = (cwd) => ({ cwd, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(cwd, 'b.ts') } });
  const hook = async (cwd, input) => {
    rmSync(file, { force: true });
    const { code, stdout, stderr } = await run(process.execPath, [COOP, 'hook'], { cwd, env: { ...env(), COOP_TRACE: file }, input: typeof input === 'string' ? input : JSON.stringify(input) });
    assert.deepEqual([code, stderr], [0, '']);
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(stdout, entry.output ? JSON.stringify(entry.output) : '');
    return entry;
  };

  const answered = await hook(bob.clone, edit(bob.clone));
  assert.deepEqual([answered.input.tool_input, 'unanswered' in answered], [edit(bob.clone).tool_input, false]);
  await bob.coop('stop');
  for (const [cwd, input, why] of [
    [outside, edit(outside), /^not in a git repository$/],
    [bob.clone, edit(bob.clone), /^stopped with `coop stop`$/],
    [bob.clone, 'not { JSON', /^the input is not JSON$/],
    [broken, edit(broken), /^failed: Error: E/],
  ]) {
    const entry = await hook(cwd, input);
    assert.deepEqual([entry.input.tool_input ?? entry.input, entry.output], [input.tool_input ?? input, null]);
    assert.match(entry.unanswered, why);
    assert.deepEqual(Object.keys(entry), [...Object.keys(answered), 'unanswered']);
  }
});

test('a file is found with the line and column written after it', async () => {
  for (const [args, said] of [
    [['graph', 'src/a.ts:1'], /^src\/a\.ts  file/],
    [['show', 'src/a.css:1:5', '--from', 'alice'], /color: red/],
    [['merge-check', 'src/a.ts:1'], /1 conflict/],
  ]) {
    const { stdout, stderr } = await bob.coop(...args);
    assert.match(stdout + stderr, said, args.join(' '));
  }
  assert.match((await inSrc('show', 'theirs.css:1:5')).stdout, /c \{\}/);
  assert.match((await bob.coop('show', `${join(bob.clone, 'src/a.ts')}:12:5`, '--from', 'alice')).stdout, /a = 2/);
  const adopted = await bob.coop('adopt', 'src/b.css:1:5', '--from', 'alice');
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.match(readFileSync(join(bob.clone, 'src/b.css'), 'utf8'), /color: red/);
  if (process.platform !== 'win32') {
    write(alice, 'src/notes:12', 'export const note = 2;\n');
    await alice.who();
    await waitFor(async () => /note = 2/.test((await bob.coop('show', 'src/notes:12')).stdout), { what: 'the file whose name ends in :12' });
  }
  assert.match((await bob.coop('decide', 'src/a.ts:2', 'The line number is ignored.')).stdout, /recorded for src\/a\.ts\./);
  assert.match((await bob.coop('decisions', 'src/a.ts:2')).stdout, /The line number is ignored/);
  assert.equal((await bob.coop('msg', 'send', 'alice', 'about the line', '--about', 'src/a.ts:2')).code, 0);
  await waitFor(async () => /about src\/a\.ts.*about the line/.test((await alice.coop('msg', 'inbox')).stdout), { what: 'the note about the file line' });
});

test('merge-check gives advice for deleted files, lock files and line conflicts', async (t) => {
  const files = {
    'src/left.ts': 'export const left = 1;\n',
    'src/right.ts': 'export const right = 1;\n',
    'src/removed-here.ts': 'export const here = 1;\n',
    'src/removed-there.ts': 'export const there = 1;\n',
    'package-lock.json': '{ "version": "1.0.0" }\n',
    'nested/pnpm-lock.yaml': 'lockfileVersion: "1"\n',
    'bun.lockb': '\0 1\n',
    'logo.png': '\0 1\n',
    'src/same.ts': 'export const same = 1;\n',
  };
  const mixed = await makeWorld(files, ['ann', 'ben']);
  const ann = developer('ann smith', mixed.clones.ann, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  const ben = developer('ben', mixed.clones.ben, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  t.after(async () => {
    for (const dev of [ann, ben]) await dev.stop();
    mixed.cleanup();
  });

  for (const file of ['src/left.ts', 'src/right.ts', 'package-lock.json', 'nested/pnpm-lock.yaml', 'bun.lockb', 'logo.png']) {
    write(ann, file, files[file].replace('1', '2'));
    write(ben, file, files[file].replace('1', '3'));
  }
  write(ann, 'src/removed-here.ts', 'export const here = 2;\n');
  rmSync(join(ben.clone, 'src/removed-here.ts'));
  rmSync(join(ann.clone, 'src/removed-there.ts'));
  write(ben, 'src/removed-there.ts', 'export const there = 2;\n');
  for (const dev of [ann, ben]) {
    write(dev, 'src/same.ts', 'export const same = 2;\n');
    await dev.hook('SessionStart');
  }
  await ann.who();
  await waitFor(async () => (await ben.who()).peers.some((peer) => peer.user === ann.name && Object.keys(files).every((file) => peer.lights.some((light) => light.path === file))), { what: "ann's seven changes on the board" });

  const adopt = 'coop adopt --all --from ' + (process.platform === 'win32' ? '"ann smith"' : "'ann smith'");
  const lines = /off their lines|copy theirs/;
  const lock = /Do not edit it by hand/;
  const check = async (...args) => {
    const { code, stdout, stderr } = await ben.coop('merge-check', ...args);
    assert.deepEqual([code, stderr], [0, '']);
    return stdout;
  };

  await t.test('deleted here and deleted there name the way forward', async () => {
    for (const [file, description] of [
      ['src/removed-here.ts', /you deleted the file and ann smith changed it/],
      ['src/removed-there.ts', /ann smith deleted the file and you changed it/],
    ]) {
      const stdout = await check(file);
      assert.match(stdout, description);
      assert.ok(stdout.includes(adopt), stdout);
      assert.match(stdout, /make the change where that code lives now/i);
      assert.doesNotMatch(stdout, lines);
      assert.doesNotMatch(stdout, lock);
    }
  });

  await t.test('lock files are regenerated rather than edited by hand', async () => {
    // A binary one too, of which the agent was told that it will conflict.
    for (const file of ['package-lock.json', 'nested/pnpm-lock.yaml', 'bun.lockb']) {
      const stdout = await check(file);
      assert.match(stdout, file === 'bun.lockb' ? /git cannot merge it, so it conflicts unless both versions are the same/ : /unmerged version: 1 conflict/);
      assert.match(stdout, lock);
      assert.match(stdout, /whoever merges second.*package manager.*install again/i);
      assert.doesNotMatch(stdout, lines);
      assert.ok(!stdout.includes(adopt));
    }
  });

  await t.test('a picture that could not be tried is not taken for a clean merge', async () => {
    const stdout = await check('logo.png');
    assert.match(stdout, /not tried \(your logo\.png is a binary file\)\n\ngit may find a conflict at the merge in a file that was not tried: say so/);
    assert.doesNotMatch(stdout, lock);
  });

  await t.test('line conflicts and clean merges keep their advice', async () => {
    const conflict = await check('src/left.ts');
    assert.match(conflict, /1 conflict/);
    assert.match(conflict, lines);
    assert.doesNotMatch(conflict, lock);
    assert.ok(!conflict.includes(adopt));
    const clean = await check('src/same.ts');
    assert.match(clean, /merges cleanly/);
    assert.doesNotMatch(clean, lines);
    assert.doesNotMatch(clean, lock);
    assert.ok(!clean.includes(adopt));
  });

  await t.test('all three ways appear once in a mixed answer', async () => {
    const stdout = await check('--from', ann.name);
    for (const file of Object.keys(files)) assert.ok(stdout.includes(file), file);
    assert.equal(stdout.split(adopt).length - 1, 1, stdout);
    assert.equal((stdout.match(/Do not edit it by hand/g) ?? []).length, 1, stdout);
    assert.equal((stdout.match(/Move your change off their lines/g) ?? []).length, 1, stdout);
    const raw = JSON.parse(await check('--from', ann.name, '--json'));
    assert.equal(raw.files.find((file) => file.path === 'src/removed-here.ts').whole, 'deleted-here');
    assert.equal(raw.files.find((file) => file.path === 'src/removed-there.ts').whole, 'deleted-there');
    assert.ok(raw.files.find((file) => file.path === 'package-lock.json').conflicts.length > 0);
    assert.equal(raw.files.find((file) => file.path === 'src/same.ts').conflicts.length, 0);
  });
});

test('merge-check refuses a name that is no file (#967)', async () => {
  for (const name of ['src/a.ts#a', 'a', 'src', 'src/aa.ts']) {
    const { code, stdout, stderr } = await bob.coop('merge-check', name);
    assert.equal(code, 1, `${name}: ${stdout}${stderr}`);
    assert.match(`${stdout}${stderr}`, /file/i, name);
    const json = await bob.coop('merge-check', name, '--json');
    assert.equal(json.code, 1, `${name} --json: ${json.stdout}`);
    const parsed = JSON.parse(json.stdout);
    assert.match(parsed.error, /file/i, name);
    assert.deepEqual(parsed.files, [], name);
  }
  mkdirSync(join(bob.clone, 'C#'), { recursive: true });
  write(bob, 'C#/notes.txt', 'mine\n');
  write(alice, 'src/hers.css', 'd {}\n');
  await alice.who();
  await waitFor(async () => (await bob.coop('show', 'src/hers.css')).code === 0, { what: 'a file only alice has' });
  for (const name of ['b.ts', 'C#/notes.txt', 'src/hers.css']) assert.equal((await bob.coop('merge-check', name)).code, 0, name);
  assert.equal((await bob.coop('merge-check')).code, 0);
});

test('a changed file typed in another case is the changed file', async () => {
  // Said to have no change, a file in another case was taken for one without a conflict.
  assert.match((await bob.coop('merge-check', 'SRC/A.ts')).stdout, /^src\/a\.ts with alice's unmerged version: 1 conflict/);
  assert.match((await inSrc('merge-check', './A.ts')).stdout, /^src\/a\.ts with alice's unmerged version: 1 conflict/);
  assert.match((await bob.coop('show', 'src/Theirs.css')).stdout, /^coop: alice's unmerged version of src\/theirs\.css/);
});

test('a name with an @ is that person, and a name that is no file is refused with what to type', async () => {
  assert.equal((await bob.coop('show', 'src/a.css', '--from', '@alice')).code, 0);
  assert.equal((await bob.coop('msg', 'send', '@alice', 'hello')).code, 0);
  assert.match((await bob.coop('show', 'src/a.css', '--from', '@zed')).stderr, /nobody called zed is on the board/);

  for (const name of ['src', 'alice', 'src/a.css#a', 'alice:src/a.css']) {
    const { code, stderr } = await bob.coop('adopt', name, '--from', 'alice');
    assert.equal(code, 1, name);
    assert.match(stderr, /[^.]\. Name a file as coop who lists it: coop adopt takes whole files, or with --all --from <user> all/, name);
  }
  assert.match((await bob.coop('show', 'alice')).stderr, /no teammate has unmerged changes to alice\. Name a file as coop who lists it, and whose version with --from/);
  assert.doesNotMatch((await bob.coop('show', 'b.ts')).stderr, /Name a file/);

  write(alice, 'src/n#1.css', 'n {}\n');
  await alice.who();
  await waitFor(async () => (await bob.who()).peers.some((peer) => peer.lights.some((light) => light.path === 'src/n#1.css')), { what: 'a file with a # in its name' });
  assert.match((await bob.coop('show', 'src/n#1.css')).stdout, /^coop: alice's unmerged version of src\/n#1\.css/);
});

test('with --json, adopt --drop and decisions answer in JSON, also when something is wrong', async () => {
  const dropped = await bob.coop('adopt', '--drop', 'b.ts', '--json');
  assert.deepEqual(JSON.parse(dropped.stdout), { dropped: [] });

  const list = async (name) => {
    const { code, stdout } = await bob.coop('decisions', name, '--json');
    return { code, ...JSON.parse(stdout) };
  };
  await bob.coop('decide', 'b.ts', 'For', 'a', 'script.');
  const { id } = await waitFor(async () => (await list('b.ts')).decisions.find((one) => one.text === 'For a script.'), { what: 'the decision' });
  const forget = async () => {
    const { code, stdout } = await bob.coop('decisions', 'forget', id, '--json');
    return { code, ...JSON.parse(stdout) };
  };
  const done = await forget();
  assert.deepEqual([done.code, done.ok], [0, true]);
  await waitFor(async () => (await list('b.ts')).decisions.length === 0, { what: 'the decision to go' });
  const again = await forget();
  assert.equal(again.code, 1);
  assert.match(again.error, /no decision with that id/);

  const wrong = await list('nowhere.ts');
  assert.match(wrong.error, /no file or declaration called "nowhere\.ts"/);
  assert.equal(wrong.code, 1);
});

test('coop who says when it does not name every declaration that changed in a file', async () => {
  const functions = (count) => Array.from({ length: count }, (_, i) => `export const f${i} = () => ${i};\n`).join('');
  write(bob, 'src/many.ts', functions(30));
  write(bob, 'src/few.ts', functions(3));
  const { stdout } = await bob.coop('who');
  assert.match(stdout, /^  src\/many\.ts .* f23 and more \(list capped at 24\)$/m);
  assert.match(stdout, /^  src\/few\.ts .* f0, f1, f2$/m);
  for (const file of ['src/many.ts', 'src/few.ts']) rmSync(join(bob.clone, file));
});

test('a path with a space is in quotes in what graph, decide and decisions print', async () => {
  write(bob, 'src/my cart.ts', 'export const total = () => 1;\n');
  await bob.who();
  const said = async (...args) => (await bob.coop(...args)).stdout;
  assert.match(await said('graph', 'src/my cart.ts'), /^"src\/my cart\.ts"  file, 1 declaration/);
  assert.match(await said('graph', 'src/my cart.ts#total'), /^"src\/my cart\.ts#total"  /);
  assert.match(await said('decisions', 'src/my cart.ts'), /^No decisions recorded about "src\/my cart\.ts"\./);
  assert.match(await said('decide', 'src/my cart.ts', 'totals are in cents'), /^coop: recorded for "src\/my cart\.ts"\./);
  const [{ id }] = JSON.parse(await said('decisions', 'src/my cart.ts', '--json')).decisions;
  assert.match(await said('decisions', 'forget', id), /^coop: withdrawn the decision about "src\/my cart\.ts"\./);
  rmSync(join(bob.clone, 'src/my cart.ts'));
});

test('merge-check --exit-code: 0 when all merges, 1 when a change of yours conflicts, 2 when that is not known', async (t) => {
  const text = 'one\ntwo\nthree\nfour\nfive\n';
  const own = await makeWorld({ 'a.txt': text, 'b.txt': text, 'c.txt': text, 'd.txt': text }, ['ann', 'ben']);
  const ann = developer('ann', own.clones.ann, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  const ben = developer('ben', own.clones.ben, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  const away = developer('ben', own.clones.ben, { url: 'ws://127.0.0.1:9' }, TOKEN);
  t.after(async () => {
    for (const dev of [ann, ben]) await dev.stop();
    own.cleanup();
  });
  // Advance main on c.txt while ann stays on the older base, so ben's merge-check
  // sees a conflict with main's lines (not ben's change) that must still exit 0.
  write(ann, 'a.txt', text.replace('one', 'ONE'));
  write(ann, 'b.txt', text.replace('one', 'ONE'));
  write(ann, 'c.txt', text.replace('one', 'ANN'));
  write(ben, 'a.txt', text.replace('five', 'FIVE'));
  for (const dev of [ann, ben]) await dev.hook('SessionStart');
  await waitFor(async () => (await ben.who()).peers.some((peer) => peer.lights.length === 3), { what: "ann's changes on the board" });
  const code = async (...args) => (await ben.coop('merge-check', ...args, '--exit-code')).code;

  assert.deepEqual([await code(), await code('--json'), await code('b.txt')], [0, 0, 0], 'all that both changed merges');
  write(ben, 'b.txt', text.replace('one', '1'));
  assert.deepEqual([await code(), await code('--json'), await code('b.txt')], [1, 1, 1], 'a conflict');
  assert.equal(await code('a.txt'), 0, 'not in the file that is asked about');
  assert.equal(await code('no-such-file.txt'), 2, 'a name that is no file');
  assert.equal(await code('no-such-file.txt', '--json'), 2, 'a name that is no file with --json');
  assert.equal((await ben.coop('merge-check')).code, 0, 'without the option, as today');

  // A file deleted on one side and changed on the other conflicts (1).
  write(ann, 'd.txt', text.replace('two', 'TWO'));
  rmSync(join(ben.clone, 'd.txt'));
  await waitFor(async () => (await ben.who()).peers.some((peer) => peer.lights.some((l) => l.path === 'd.txt')), { what: "ann's d.txt on the board" });
  assert.equal(await code('d.txt'), 1, 'deleted here while teammate changed it');

  // A conflict only with main's lines (not ben's change) does not count (0).
  const { execFileSync } = await import('node:child_process');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const mainClone = own.clones.ben;
  write(ben, 'c.txt', text.replace('one', 'MAIN'));
  git(mainClone, 'add', 'c.txt');
  git(mainClone, 'commit', '-m', 'main changes line 1');
  git(mainClone, 'push', 'origin', 'HEAD:main');
  git(mainClone, 'fetch', 'origin', 'main');
  git(mainClone, 'checkout', '-B', 'ben-on-main', 'origin/main');
  write(ben, 'c.txt', text.replace('one', 'MAIN').replace('five', 'BEN'));
  const mainOnly = await ben.coop('merge-check', 'c.txt', '--exit-code');
  assert.match(mainOnly.stdout, /main's/, mainOnly.stdout);
  assert.equal(mainOnly.code, 0, "conflict with main's lines only is not your conflict");

  await ben.stop();
  assert.equal((await away.coop('merge-check', '--exit-code')).code, 2, 'without the relay nobody knows');
  assert.equal((await away.coop('merge-check', '--exit-code', '--json')).code, 2, 'without the relay with --json');
});

test('merge-check names whoever cannot be asked for their version, and --exit-code is 2 then (#1206)', async (t) => {
  const text = 'one\ntwo\nthree\nfour\nfive\n';
  const HERS = ['a.txt', 'c.txt', 'e.txt', 'f.txt', 'my cart.txt'];
  const own = await makeWorld(Object.fromEntries([...HERS, 'b.txt', 'd.txt'].map((file) => [file, text])), ['ann', 'old', 'ben', 'cy', 'ci']);
  const at = (dir, name, share) => developer(name, own.clones[dir], relay, TOKEN, { COOP_SHARE_CODE: share });
  const [ann, old, ben, cy, ci] = [at('ann', 'ann', 'true'), at('old', 'ann', 'true'), at('ben', 'ben', 'true'), at('cy', 'cy', 'false'), at('ci', 'ci', 'true')];
  t.after(async () => {
    for (const dev of [ann, old, ben, cy, ci]) await dev.stop();
    own.cleanup();
  });
  const commit = async (dev, file, from, to) => {
    write(dev, file, readFileSync(join(dev.clone, file), 'utf8').replace(from, to));
    await git(dev.clone, 'commit', '-qam', to);
  };
  // cy's commit is on main, which she has not fetched, and in ben's branch. ann's branch goes on in another clone than the one she left.
  await commit(cy, 'd.txt', 'one', 'CY');
  await git(ben.clone, 'pull', '-q', cy.clone, 'feat/cy');
  await git(ben.clone, 'push', '-q', 'origin', 'HEAD:main');
  await commit(ann, 'b.txt', 'one', 'ONE');
  await git(old.clone, 'fetch', '-q', ann.clone, 'feat/ann');
  await git(old.clone, 'checkout', '-q', '-B', 'feat/ann', 'FETCH_HEAD');
  await commit(ann, 'b.txt', 'two', 'TWO');
  // What CI checks out for a pull request of ann's: main with her branch merged into it, on no branch.
  await git(ci.clone, 'fetch', '-q', 'origin');
  await git(ci.clone, 'checkout', '-q', '--detach', 'origin/main');
  await git(ci.clone, 'pull', '-q', '--no-rebase', '--no-edit', ann.clone, 'feat/ann');
  for (const file of ['b.txt', 'd.txt']) write(ben, file, readFileSync(join(ben.clone, file), 'utf8').replace('five', 'FIVE'));
  for (const dev of [ann, old, ben, cy, ci]) await dev.hook('SessionStart');
  const seen = (what, ok) => waitFor(async () => ok((await ben.who()).peers), { what });
  await seen('four checkouts', (peers) => peers.length === 4 && peers.every((peer) => peer.user === 'cy' || peer.lights.length === 1));
  for (const dev of [old, ci]) await dev.stop();
  await seen('the clone left behind and the CI run, offline', (peers) => peers.filter((peer) => !peer.online).length === 2);
  const check = (...args) => ben.coop('merge-check', ...args);
  const code = async (...args) => (await check(...args, '--exit-code')).code;
  assert.deepEqual([await code(), await code('b.txt'), await code('d.txt')], [0, 0, 0], 'not for a clone left behind, a CI run that is over, nor for what is on main');
  assert.equal((await check()).stdout, "b.txt with ann's unmerged version: merges cleanly\n");

  // On no branch either, but at work.
  await git(cy.clone, 'checkout', '-q', '--detach');
  for (const file of HERS) {
    write(cy, file, text.replace('one', 'CY'));
    write(ben, file, text.replace('one', 'BEN'));
  }
  await cy.who();
  await seen("cy's files", (peers) => peers.some((peer) => peer.user === 'cy' && peer.lights.length === 5));
  const { stdout, code: plain } = await check();
  assert.match(stdout, /^a\.txt, c\.txt, e\.txt, f\.txt and 1 more with cy's unmerged version: not tried \(cy has not switched on code sharing for their checkout\)$/m);
  assert.match(stdout, /^b\.txt with ann's unmerged version: merges cleanly$/m);
  assert.equal(stdout.match(/not tried/g).length, 1, stdout);
  assert.equal(plain, 0, 'without the option, as before');
  assert.match((await check('my cart.txt')).stdout, /^"my cart\.txt" with cy's unmerged version: not tried/);
  assert.deepEqual(JSON.parse((await check('--json')).stdout).files.filter(({ error }) => error).map(({ path }) => path).sort(), HERS);
  assert.deepEqual([await code(), await code('--json'), await code('a.txt'), await code('--from', 'cy')], [2, 2, 2, 2]);
  assert.deepEqual([await code('b.txt'), await code('--from', 'ann')], [0, 0], 'only what was asked about');
  write(ben, 'b.txt', text.replace('one', 'BEN'));
  assert.equal(await code(), 1, 'a conflict is known, whatever else is not');

  await ann.stop();
  await seen('ann offline', (peers) => peers.filter((peer) => !peer.online).length === 3);
  assert.match((await check('b.txt')).stdout, /^b\.txt with ann's unmerged version: not tried \(ann's checkout is offline: [^\n]*\)\n$/);
  assert.equal(await code('b.txt'), 2);
});

test('coop plan @alice is the plan of alice', async () => {
  await alice.hook('PreToolUse', { tool: 'ExitPlanMode', toolInput: { plan: '# Move the cart to cents\n\nNo file yet.\n' } });
  await waitFor(async () => /Move the cart to cents/.test((await bob.coop('plan', 'alice')).stdout), { what: "alice's plan to reach bob" });
  const plain = await bob.coop('plan', 'alice');
  const at = await bob.coop('plan', '@alice');
  assert.equal(at.stderr, '');
  assert.match(at.stdout, /^alice's plan, [^\n]*"Move the cart to cents"/);
  assert.equal(at.stdout, plain.stdout, 'the same as without the @');
  assert.equal((await bob.coop('plan', '@alice', '--full')).stdout, (await bob.coop('plan', 'alice', '--full')).stdout, 'with --full too');
  // Your own name with an @ is your plan.
  const own = await alice.coop('plan', '@alice');
  assert.equal(own.stderr, '');
  assert.equal(own.stdout, (await alice.coop('plan', 'alice')).stdout);
  assert.match(own.stdout, /^your plan/);
  // As today: a name that nobody has is refused.
  const nobody = await bob.coop('plan', '@nobody');
  assert.equal(nobody.code, 1);
  assert.match(nobody.stderr, /no shared plan from "@?nobody" \(plans from: [^)]*alice/);
});

test('a command in a folder that was deleted says so, but a hook stays quiet', { skip: process.platform === 'win32' && 'Windows does not delete a folder that a program is in' }, async (t) => {
  // Delete the empty folder while a child is in it, then start the real CLI there.
  const inGone = (args, input) => {
    const cwd = mkdtempSync(join(tmpdir(), 'coop-gone-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    return run(process.execPath, ['-e', `require('node:fs').rmdirSync(process.cwd()); const child = require('node:child_process').spawnSync(process.execPath, ${JSON.stringify([COOP, ...args])}, { stdio: 'inherit' }); if (child.error) throw child.error; process.exitCode = child.status ?? 1;`], { cwd, env: env(), input });
  };
  for (const command of ['who', 'status', 'plan']) {
    const { code, stdout, stderr } = await inGone([command]);
    assert.equal(code, 1, command);
    assert.equal(stdout, '', command);
    assert.match(stderr, /^coop: [^\n]*folder[^\n]*\n$/, command);
    assert.match(stderr, /change to a folder that exists and run the command again/, command);
    assert.doesNotMatch(stderr, /uv_cwd|ENOENT/, command);
  }

  assert.deepEqual(await inGone(['hook'], JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'gone' })), { code: 0, stdout: '', stderr: '' });
  // An error before the command asks for its folder is still that error, not a wrong-folder warning.
  assert.deepEqual(await inGone(['who', '--nope']), { code: 1, stdout: '', stderr: 'coop: unknown option --nope (see coop help)\n' });
});

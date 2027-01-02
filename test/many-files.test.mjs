// Many files at once, file names, and a daemon that starts, stops or loses its folder (#189).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

async function start(t, files, { share = true, preload, relayPreload } = {}) {
  const world = await makeWorld(files, ['alice', 'bob']);
  const loading = (name, code) => {
    if (!code) return {};
    writeFileSync(join(world.dir, name), code);
    return { NODE_OPTIONS: `--import=${pathToFileURL(join(world.dir, name))}` };
  };
  const relay = await startRelay(world.dir, 'tok', { env: loading('relay-preload.mjs', relayPreload) });
  const env = { ...(share ? { COOP_SHARE_CODE: 'true' } : {}), ...loading('preload.mjs', preload) };
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'tok', env));
  t.after(async () => {
    for (const dev of [alice, bob]) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [alice, bob]) {
    await dev.hook('SessionStart');
    await waitFor(async () => (await dev.who()).connected, { timeoutMs: 20_000, what: `${dev.name} on the board` });
  }
  return { world, relay, env, alice, bob };
}

const context = ({ json }) => json?.hookSpecificOutput?.additionalContext ?? '';
const seesOf = (dev, user) => async () => ((await dev.who()).peers.find((peer) => peer.user === user)?.lights ?? []).map((light) => light.path);

test('two formatters run over many files: a few conflicts in full, all the others counted, none lost', async (t) => {
  const many = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`);
  const text = 'export function f() {\n  const a = 1;\n  return a;\n}\n';
  const { alice, bob } = await start(t, Object.fromEntries(many.map((path) => [path, text])));
  for (const path of many) writeFileSync(join(alice.clone, path), text.replaceAll('  ', '\t'));
  await waitFor(async () => (await alice.who()).own.length === 30, { what: "alice's files" });
  await waitFor(async () => (await seesOf(bob, 'alice')()).length === 30, { what: 'bob to see them' });
  for (const path of many) writeFileSync(join(bob.clone, path), text.replaceAll('  ', '    '));

  let told = '';
  let full = 0;
  let counted = 0;
  await waitFor(async () => {
    const said = context(await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'fmt' } }));
    told += said;
    full += said.match(/as you have it now would not merge/g)?.length ?? 0;
    counted += Number(/about alice: (\d+) more files? here would not merge/.exec(said)?.[1] ?? 0);
    return full + counted >= 30;
  }, { timeoutMs: 90_000, what: 'every conflict to be told' }).catch((error) => assert.fail(`${error.message}: ${full} in full, ${counted} counted\n${told.slice(-3000)}`));
  assert.deepEqual([full, counted], [4, 26]);
  assert.ok(told.length < 8000, `${told.length} characters`);
  // Each time a new session. A daemon that a busy machine holds up for a second gives a hook no answer, and may be replaced by one that tries the files again.
  let later = '';
  let asked = 0;
  const all = /about alice: 26 more files here would not merge with their unmerged versions \((src\/\S+, ){3}src\/\S+ and 22 more\)[.;].*coop merge-check --from alice/;
  await waitFor(async () => all.test((later = context(await bob.hook('UserPromptSubmit', { session: `next ${++asked}`, prompt: 'go on' })))), { timeoutMs: 30_000, what: 'a later session to be told' }).catch(() => {});
  assert.match(later, all);
  assert.ok(later.length < 5000, `${later.length} characters`);

  // The file an agent has just edited is told in full, whatever came before.
  writeFileSync(join(alice.clone, 'src/new.ts'), 'export const hers = 1;\n');
  await alice.who();
  await waitFor(async () => (await seesOf(bob, 'alice')()).includes('src/new.ts'), { what: 'her new file' });
  writeFileSync(join(bob.clone, 'src/new.ts'), 'export const his = 1;\n');
  await waitFor(async () => /src\/new\.ts as you have it now would not merge/.test(context(await bob.hook('PostToolUse', { tool: 'Write', file: 'src/new.ts', toolInput: { content: '' } }))), { what: 'the file just edited' });

  // One that a command changed is counted, and named.
  writeFileSync(join(alice.clone, 'src/by-hand.ts'), 'export const hers = 1;\n');
  await alice.who();
  await waitFor(async () => (await seesOf(bob, 'alice')()).includes('src/by-hand.ts'), { what: 'her other new file' });
  writeFileSync(join(bob.clone, 'src/by-hand.ts'), 'export const his = 1;\n');
  await waitFor(async () => /about alice: 1 more file here would not merge with their unmerged versions \(src\/by-hand\.ts\)\. See: /.test(context(await bob.hook('PostToolUse', { tool: 'Bash' }))), { what: 'the name of one more' });
});

test('in a folder of many files that one moved and the other changed, no file has a look at all the others on the disk, nor a merge of both branches, for itself', async (t) => {
  const paths = Array.from({ length: 55 }, (_, i) => `old/page${i}.ts`);
  const text = (value) => `export function f() {\n  const a = ${value};\n  return a;\n}\n`;
  // Written next to the clones as the daemon ends.
  const preload = `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { realpathSync, mkdtempSync } = fs;
    let looks = 0;
    let merges = 0;
    fs.realpathSync = Object.assign((...args) => (looks++, realpathSync(...args)), { native: realpathSync.native });
    fs.mkdtempSync = (...args) => (merges++, mkdtempSync(...args));
    syncBuiltinESMExports();
    if (process.argv[2] === 'daemon') process.on('exit', () => fs.writeFileSync(new URL('count-' + process.env.COOP_USER, import.meta.url), JSON.stringify({ looks, merges })));`;
  const { world, alice, bob } = await start(t, Object.fromEntries(paths.map((path) => [path, text(1)])), { preload });
  mkdirSync(join(alice.clone, 'new'));
  for (const path of paths) {
    rmSync(join(alice.clone, path));
    writeFileSync(join(alice.clone, path.replace('old', 'new')), text(2));
  }
  await alice.who();
  await waitFor(async () => (await seesOf(bob, 'alice')()).length === 110, { what: 'bob to see them' });
  for (const path of paths) writeFileSync(join(bob.clone, path), text(3));
  let told = 0;
  await waitFor(async () => {
    const said = context(await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'fmt' } }));
    told += (said.match(/alice deleted old/g)?.length ?? 0) + Number(/about alice: (\d+) more files? here would not merge/.exec(said)?.[1] ?? 0);
    return told >= 55;
  }, { timeoutMs: 60_000, what: 'every conflict to be told' });
  await bob.stop();
  const { looks, merges } = JSON.parse(readFileSync(join(world.dir, 'count-bob'), 'utf8'));
  assert.ok(looks < 4000 && merges < 20, `${looks} looks and ${merges} merges for 55 files`);
});

test('an edit is stopped under any name the disk takes for the file', { skip: process.platform === 'linux' }, async (t) => {
  const text = 'export function f() {\n  return 1;\n}\n\n\nexport function g() {\n  return 2;\n}\n';
  const files = ['src/App.ts', ...(process.platform === 'darwin' ? ['src/perché.ts'] : [])];
  const { alice, bob } = await start(t, Object.fromEntries(files.map((path) => [path, text])));
  for (const path of files) writeFileSync(join(alice.clone, path), text.replace('return 1', 'return 5'));
  await alice.who();
  await waitFor(async () => (await seesOf(bob, 'alice')()).length === files.length, { what: "alice's files" });
  const decision = async (file, from) =>
    (await bob.hook('PreToolUse', { session: file + from, tool: 'Edit', file, toolInput: { old_string: from, new_string: 'return 7' } })).json?.hookSpecificOutput?.permissionDecision;
  for (const path of files) {
    for (const name of new Set([path, path.replace('App', 'app'), path.replace('src', 'SRC'), path.normalize('NFD')])) {
      assert.equal(await decision(name, 'return 1'), 'deny', name);
      assert.notEqual(await decision(name, 'return 2'), 'deny', `${name}, another line`);
    }
  }
  // On disk in another case than git has it, as after a teammate renamed it so: git's name is the file's, and it is still given and taken.
  for (const { clone } of [alice, bob]) renameSync(join(clone, 'src/App.ts'), join(clone, 'src/app.ts'));
  await alice.who();
  assert.deepEqual((await seesOf(bob, 'alice')()).sort(), [...files].sort());
  for (const name of ['src/App.ts', 'src/app.ts']) {
    const { json } = await bob.hook('PreToolUse', { session: `renamed ${name}`, tool: 'Edit', file: name, toolInput: { old_string: 'return 1', new_string: 'return 7' } });
    assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny', name);
  }
  for (const path of files) {
    assert.match((await bob.coop('show', path, '--from', 'alice')).stdout, /return 5/, path);
    const { code, stderr } = await bob.coop('adopt', path, '--from', 'alice');
    assert.equal(code, 0, `${path}: ${stderr}`);
    assert.match(readFileSync(join(bob.clone, path), 'utf8'), /return 5/);
  }

  // A new file has no name on disk yet; its folder does.
  mkdirSync(join(alice.clone, 'src/new'));
  writeFileSync(join(alice.clone, 'src/new/città.ts'), 'export const hers = 1;\n');
  await alice.who();
  await waitFor(async () => (await seesOf(bob, 'alice')()).includes('src/new/città.ts'), { what: 'her new file' });
  const name = process.platform === 'darwin' ? 'SRC/new/città.ts'.normalize('NFD') : 'SRC/new/città.ts';
  const { json } = await bob.hook('PreToolUse', { tool: 'Write', file: name, toolInput: { content: 'export const his = 1;\n' } });
  assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('of more files than the board holds, the ones changed last stay on it when the daemon starts again', async (t) => {
  const tracked = Array.from({ length: 520 }, (_, i) => `gen/${String(i).padStart(3, '0')}.txt`);
  const { alice } = await start(t, Object.fromEntries([...tracked, 'zz/last.txt'].map((path) => [path, 'one\n'])));
  const old = new Date(Date.now() - 3_600_000);
  for (const path of tracked) {
    writeFileSync(join(alice.clone, path), 'two\n');
    utimesSync(join(alice.clone, path), old, old);
  }
  writeFileSync(join(alice.clone, 'zz/last.txt'), 'two\n');
  const board = async () => (await alice.who()).own.map((light) => light.path);
  const before = await board();
  assert.equal(before.length, 500);
  assert.ok(before.includes('zz/last.txt'));

  // Untracked: a build folder from before, and a new file.
  for (const path of tracked) writeFileSync(join(alice.clone, path), 'one\n');
  for (let i = 0; i < 600; i++) {
    writeFileSync(join(alice.clone, `out-${i}.txt`), '');
    utimesSync(join(alice.clone, `out-${i}.txt`), old, old);
  }
  writeFileSync(join(alice.clone, 'zz/new.txt'), 'mine\n');
  await alice.hook('PostToolUse', { tool: 'Write', file: 'zz/new.txt', toolInput: { content: 'mine\n' } });
  assert.ok((await board()).includes('zz/new.txt'));
  await alice.stop();
  await alice.hook('SessionStart');
  await waitFor(async () => (await board()).length === 500, { timeoutMs: 20_000, what: 'the board after a restart' });
  const after = await board();
  assert.ok(after.includes('zz/new.txt') && after.includes('zz/last.txt'));
});

test('a file that a teammate changed too stays on a board that leaves files out, and a command does not say of the others that they are unchanged', async (t) => {
  const many = Array.from({ length: 510 }, (_, i) => `src/f${String(i).padStart(3, '0')}.ts`);
  const text = 'export const a = 1;\nexport const b = 2;\n';
  const { alice, bob } = await start(t, Object.fromEntries(many.map((path) => [path, text])));
  const [both, other] = many;
  writeFileSync(join(bob.clone, both), text.replace('1', '10'));
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } });
  await waitFor(async () => (await seesOf(alice, 'bob')()).includes(both), { what: "bob's file" });
  // The first ones longest ago: those are left out.
  const at = Date.now() - 3_600_000;
  many.forEach((path, i) => {
    writeFileSync(join(alice.clone, path), text.replaceAll(';', ''));
    utimesSync(join(alice.clone, path), new Date(at + i * 1000), new Date(at + i * 1000));
  });
  await alice.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'fmt' } });
  let listed = [];
  await waitFor(async () => (listed = await seesOf(bob, 'alice')()).length === 500, { timeoutMs: 60_000, what: "alice's 500 files" });
  assert.ok(listed.includes(both));
  assert.ok(!listed.includes(other));
  let told = '';
  await waitFor(async () => (told += context(await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } }))).includes(`${both} as you have it now would not merge`), { timeoutMs: 30_000, what: 'the conflict' });
  assert.match((await bob.coop('adopt', other, '--from', 'alice')).stderr, /alice has no unmerged change to src\/f001\.ts among the 500 files that coop compares/);
});

test('a daemon that cannot start costs a hook no wait, and the first one that can start does', async (t) => {
  const { alice } = await start(t, { 'a.txt': 'one\n' });
  await alice.stop();
  // As on a full disk: its state file cannot be written.
  const state = join(alice.clone, '.git/coop/daemon.json');
  mkdirSync(state);
  for (let i = 0; i < 2; i++) {
    const before = Date.now();
    assert.equal((await alice.hook('PostToolUse', { tool: 'Bash', toolInput: {} })).json, null);
    // Waiting for the start would take COOP_DAEMON_START_MS: 10 seconds here.
    assert.ok(Date.now() - before < 8_000, `${Date.now() - before} ms`);
  }
  assert.equal(existsSync(join(alice.clone, '.git/coop/daemon.lock')), false);
  rmSync(state, { recursive: true });
  // Several at once: one daemon starts, and those that leave it the checkout are waited for as before.
  await Promise.all([1, 2, 3].map((session) => alice.hook('PostToolUse', { session: `s${session}`, tool: 'Bash', toolInput: {} })));
  assert.ok(existsSync(state));
  await waitFor(async () => (await alice.who()).connected, { what: 'the daemon to serve' });
});

test('a git worktree that is removed leaves the board, also when the relay is busy; a daemon that only stops keeps its work on it', async (t) => {
  // The relay reads nothing for as many milliseconds as the file `busy` says, from when it takes that file away.
  const relayPreload = `import { readFileSync, rmSync } from 'node:fs';
    const busy = new URL('busy', import.meta.url);
    setInterval(() => {
      let ms = 0;
      try { ms = Number(readFileSync(busy, 'utf8')); } catch {}
      if (!ms) return;
      rmSync(busy);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }, 5).unref();`;
  const { world, relay, env, alice, bob } = await start(t, { 'a.txt': 'one\n' }, { relayPreload });
  const keepBusy = async (ms) => {
    writeFileSync(join(world.dir, 'busy'), String(ms));
    await waitFor(() => !existsSync(join(world.dir, 'busy')), { what: 'the relay to be busy' });
  };
  const tree = join(world.dir, 'tree');
  await git(alice.clone, 'worktree', 'add', '-q', '-b', 'feat/tree', tree, 'main');
  const second = developer('carol', tree, relay, 'tok', env);
  const daemon = () => JSON.parse(readFileSync(join(alice.clone, '.git/worktrees/tree/coop/daemon.json'), 'utf8'));
  const ask = ({ port, secret }, path) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'x-coop-secret': secret } }).catch(() => {});
  const board = seesOf(bob, 'carol');
  await second.hook('SessionStart');
  writeFileSync(join(tree, 'a.txt'), 'two\n');
  await waitFor(async () => (await second.who()).own.length === 1 && (await board()).length === 1, { what: 'the worktree on the board' });

  await ask(daemon(), '/stop');
  await waitFor(async () => (await bob.who()).peers.find((peer) => peer.user === 'carol')?.online === false, { what: 'it to be offline' });
  assert.deepEqual(await board(), ['a.txt'], 'unmerged work of someone away');

  await second.hook('SessionStart');
  await waitFor(async () => (await second.who()).connected, { what: 'it to be back' });
  const state = daemon();
  await git(alice.clone, 'worktree', 'remove', '--force', tree);
  // On Windows what the relay has not read when the daemon ends is lost (#669).
  await keepBusy(600);
  // What its timer does every 20 seconds.
  await ask(state, '/rescan');
  await waitFor(async () => (await board()).length === 0, { what: 'the board without it' });
  await waitFor(() => { try { return !process.kill(state.pid, 0); } catch { return true; } }, { what: 'its daemon to end' });
  assert.equal(existsSync(tree), false);

  // As Windows leaves it when a program has its folder in use: empty, and no worktree to git any more.
  await git(alice.clone, 'worktree', 'add', '-q', '-b', 'feat/left', tree, 'main');
  await second.hook('SessionStart');
  const again = async () => (await bob.who()).peers.filter((peer) => peer.user === 'carol').flatMap((peer) => peer.lights);
  writeFileSync(join(tree, 'a.txt'), 'two\n');
  await waitFor(async () => (await second.who()).own.length === 1 && (await again()).length === 1, { what: 'the second worktree on the board' });
  const left = daemon();
  rmSync(join(tree, '.git'));
  rmSync(join(tree, 'a.txt'));
  rmSync(join(alice.clone, '.git/worktrees'), { recursive: true, maxRetries: 5 });
  await ask(left, '/rescan');
  await waitFor(async () => (await again()).length === 0, { what: 'the board without the second one' });

  // A clone whose git directory is on a disk that is no longer there: its work stays, as that of someone away.
  const [clone, disk] = [join(world.dir, 'dave'), join(world.dir, 'disk')];
  mkdirSync(disk);
  await git(world.dir, 'clone', '-q', '--separate-git-dir', join(disk, 'repo.git'), join(world.dir, 'origin.git'), clone);
  const dave = developer('dave', clone, relay, 'tok', env);
  await dave.hook('SessionStart');
  writeFileSync(join(clone, 'a.txt'), 'two\n');
  await waitFor(async () => (await dave.who()).own.length === 1 && (await seesOf(bob, 'dave')()).length === 1, { what: 'the clone on the board' });
  const apart = JSON.parse(readFileSync(join(disk, 'repo.git/coop/daemon.json'), 'utf8'));
  rmSync(disk, { recursive: true, maxRetries: 5 });
  await ask(apart, '/rescan');
  await waitFor(async () => (await bob.who()).peers.find((peer) => peer.user === 'dave')?.online === false, { what: 'dave to be offline' });
  assert.deepEqual(await seesOf(bob, 'dave')(), ['a.txt']);

  // A relay that never answers does not keep a daemon.
  await keepBusy(60_000);
  const from = Date.now();
  await alice.stop();
  const took = Date.now() - from;
  relay.child.kill('SIGKILL');
  assert.ok(took < 6_000, `${took} ms`);
});

test('past 200 changed files the names stay exact, and a file git cannot read takes no other off the board', async (t) => {
  const code = Array.from({ length: 40 }, (_, i) => `export function f${i}() {\n  return ${i};\n}\n`).join('\n');
  const many = Array.from({ length: 205 }, (_, i) => `gen/${String(i).padStart(3, '0')}.txt`);
  const { alice, bob } = await start(t, Object.fromEntries([...many.map((path) => [path, 'one\n']), ['a.ts', code], ['b.bin', 'one\n'], ['src/zz.ts', code]]), { share: false });
  for (const path of many) writeFileSync(join(alice.clone, path), 'two\n');
  for (const path of ['a.ts', 'src/zz.ts']) writeFileSync(join(alice.clone, path), code.replace('return 30;', 'return 300;'));
  const own = async () => new Map((await alice.who()).own.map((light) => [light.path, light.symbols]));
  await waitFor(async () => (await own()).get('src/zz.ts')?.join() === 'f30', { what: 'the one function changed' });

  writeFileSync(join(alice.clone, '.git/info/attributes'), 'b.bin filter=gone\n');
  await git(alice.clone, 'config', 'filter.gone.clean', 'coop-no-such-filter');
  await git(alice.clone, 'config', 'filter.gone.required', 'true');
  writeFileSync(join(alice.clone, 'b.bin'), 'another\n');
  await waitFor(async () => (await own()).has('b.bin'), { what: 'the file git cannot read' });
  const now = await own();
  assert.equal(now.size, 208);
  assert.deepEqual(now.get('src/zz.ts'), ['f30']);
  assert.equal(now.get('a.ts'), undefined, 'where it differs is not known: the whole file is assumed');
  await waitFor(async () => (await seesOf(bob, 'alice')()).includes('b.bin'), { what: 'bob to see it' });
  const { json } = await bob.hook('PreToolUse', { tool: 'Edit', file: 'a.ts', toolInput: { old_string: 'return 30;', new_string: 'return 31;' } });
  assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny');
});

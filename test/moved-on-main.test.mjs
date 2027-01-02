// #622: main moved a file. A teammate on that main and one whose branch is older change it, each under
// the name it has on their branch: to git, which looks from where the two part, it is one file.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CLONE, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';
import { ALICE, BOB, FILES, FLOW, NOTE, setup as built } from './three.mjs';

const START = ['one', 'two', 'three', 'four', 'five', 'six'].map((name) => `export function ${name}() {\n  return '${name}'\n}\n`).join('\n');
const [WAS, NOW] = ['src/a.ts', 'app/a.ts'];
const SAID = "coop: main moved src/a.ts to app/a.ts, where ann has unmerged changes to it. To git that is one file, and co-op does not try the two versions. Commit, then git merge origin/main, before you go on with it.";

/** Ann is on the main that moved the files, and Bob, who has fetched it, on the one before. `behind`: so is she, and has not fetched. `partial`: his clone has only the files that he checked out. */
async function setup(t, { behind = false, partial = false, env = {} } = {}) {
  const world = await makeWorld({ [WAS]: START, 'src/b.ts': START.replaceAll("'\n", " of b'\n"), 'README.md': 'hello\n' }, ['ann', 'bob']);
  const relay = await startRelay(world.dir, 'moved-token');
  const seed = join(world.dir, 'seed');
  mkdirSync(join(seed, 'app'));
  for (const name of ['a.ts', 'b.ts']) await git(seed, 'mv', `src/${name}`, `app/${name}`);
  writeFileSync(join(seed, 'app/b.ts'), `${readFileSync(join(seed, 'app/b.ts'), 'utf8')}export {}\n`);
  await git(seed, '-c', 'user.name=Seed', '-c', 'user.email=seed@example.invalid', 'commit', '-qam', 'the app folder');
  await git(seed, 'push', '-q', 'origin', 'HEAD:main');
  if (!behind) await git(world.clones.ann, 'pull', '-q', '--ff-only', 'origin', 'main');
  if (partial) {
    const origin = join(world.dir, 'origin.git');
    await git(origin, 'config', 'uploadpack.allowFilter', 'true');
    world.clones.bob = join(world.dir, 'bob-partial');
    await git(world.dir, ...CLONE, '-c', 'user.name=bob', '-c', 'user.email=bob@example.invalid', '--filter=blob:none', '--no-checkout', pathToFileURL(origin).href, world.clones.bob);
    await git(world.clones.bob, 'checkout', '-q', '--no-track', '-b', 'feat/bob', 'origin/main^');
    // The address as Ann has it: on Windows file:///D:/x and D:\x are two boards.
    await git(world.clones.bob, 'remote', 'set-url', 'origin', (await git(world.clones.ann, 'remote', 'get-url', 'origin')).trim());
  } else await git(world.clones.bob, 'fetch', '-q');
  const [ann, bob] = ['ann', 'bob'].map((name) => developer(name, world.clones[name], relay, 'moved-token', { COOP_SHARE_CODE: 'true', ...(name === 'bob' ? env : {}) }));
  t.after(async () => {
    for (const dev of [ann, bob]) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [ann, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await ann.who()).peers.length && (await bob.who()).peers.length, { what: 'both on the board' });
  const said = (answer) => answer.json?.hookSpecificOutput?.permissionDecisionReason ?? answer.json?.hookSpecificOutput?.additionalContext ?? '';
  /** An edit by the agent there, which `other` then sees: what was said of it. */
  const edit = async (dev, path, name, other) => {
    const file = join(dev.clone, path);
    const call = { tool: 'Edit', file: path, toolInput: { old_string: `return '${name}`, new_string: `return '${dev.name} ${name}` } };
    const before = said(await dev.hook('PreToolUse', call));
    writeFileSync(file, readFileSync(file, 'utf8').replace(call.toolInput.old_string, call.toolInput.new_string));
    const after = said(await dev.hook('PostToolUse', call));
    await waitFor(async () => (await other.who()).peers.some(({ lights }) => lights.some((light) => light.path === path)), { what: `${path} on ${other.name}'s board` });
    return before + after;
  };
  /** What an agent hears at its next calls, until it is `line`. */
  const hears = (dev, line) => waitFor(async () => said(await dev.hook('PostToolUse', { tool: 'Bash' })).split('\n').includes(line), { what: line });
  const news = async (dev) => said(await dev.hook('PostToolUse', { tool: 'Bash' }));
  return { world, seed, ann, bob, edit, hears, news };
}

test('who changes it under the old name is told once, after the edit, to merge main first', async (t) => {
  const { seed, ann, bob, edit, hears, news } = await setup(t);
  await edit(ann, NOW, 'three', bob);
  assert.doesNotMatch(await edit(bob, WAS, 'three', ann), /stop|deny/);
  await hears(bob, SAID);
  assert.doesNotMatch(await edit(bob, WAS, 'five', ann), /main moved/);
  assert.equal(await news(bob), '');
  assert.doesNotMatch(await news(ann), /main moved/);

  // As git has it.
  for (const dev of [ann, bob]) {
    await git(dev.clone, 'commit', '-qam', dev.name);
    await git(dev.clone, 'push', '-q', 'origin', `HEAD:refs/heads/done/${dev.name}`);
  }
  await git(seed, 'fetch', '-q');
  assert.match((await run('git', ['merge-tree', '--write-tree', 'origin/done/ann', 'origin/done/bob'], { cwd: seed })).stdout, /Merge conflict in app\/a\.ts/);
  // Once he has merged main it is one file to co-op too.
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/main');
  await bob.who();
  await waitFor(async () => /app\/a\.ts.*1 conflict/.test((await bob.coop('merge-check')).stdout), { what: 'the trial' });
  assert.doesNotMatch(await news(bob), /main moved/);
});

test('told too when the teammate comes to it later, and nothing before', async (t) => {
  const { ann, bob, edit, hears, news } = await setup(t);
  await edit(bob, WAS, 'three', ann);
  await edit(ann, 'app/b.ts', 'three', bob);
  assert.doesNotMatch(await news(bob), /main moved/);
  await edit(ann, NOW, 'five', bob);
  await hears(bob, SAID);
});

test('in conflict with a teammate who then merges that main: told that the file moved, and not that the conflict is gone', async (t) => {
  const { ann, bob, edit, news } = await setup(t, { behind: true });
  await edit(ann, WAS, 'three', bob);
  let heard = await edit(bob, WAS, 'three', ann);
  assert.match(heard, /would not merge/);
  await git(ann.clone, 'commit', '-qam', 'ann');
  await git(ann.clone, 'pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main');
  await ann.who();
  await waitFor(async () => (heard += `\n${await news(bob)}`).split('\n').includes(SAID), { what: SAID });
  assert.doesNotMatch(heard + (await news(bob)), /no longer has the changes/);
});

/** Whether git merges the two branches as they are now: what it stops at. */
async function conflicts(seed, ...devs) {
  for (const dev of devs) {
    await git(dev.clone, 'add', '-A');
    await run('git', ['commit', '-qm', dev.name], { cwd: dev.clone });
    await git(dev.clone, 'push', '-qf', 'origin', `HEAD:refs/heads/done/${dev.name}`);
  }
  await git(seed, 'fetch', '-q');
  const { stdout } = await run('git', ['merge-tree', '--write-tree', ...devs.map(({ name }) => `origin/done/${name}`)], { cwd: seed });
  return stdout.match(/^CONFLICT.*/gm) ?? [];
}
const checked = async (dev) => Object.fromEntries(JSON.parse((await dev.coop('merge-check', '--json')).stdout).files.map(({ path, ...found }) => [path, found]));

// Where main has it by now, or elsewhere; and with a plain mv, which git is not told of.
for (const [there, add] of [[NOW, true], ['lib/b.ts', true], ['lib/a.ts', false]]) {
  test(`a teammate moved it herself, to ${there}${add ? '' : ' and git is not told'}: the two versions are tried, also once she has fetched (#623)`, async (t) => {
    const { seed, ann, bob, edit, news } = await setup(t, { behind: true });
    mkdirSync(join(ann.clone, there, '..'), { recursive: true });
    if (add) await git(ann.clone, 'mv', WAS, there);
    else renameSync(join(ann.clone, WAS), join(ann.clone, there));
    await edit(ann, there, 'three', bob);
    let heard = await edit(bob, WAS, 'five', ann);
    assert.match(heard, /A trial merge says this edit, as written, merges with their version/);
    await git(ann.clone, 'fetch', '-q');
    await edit(ann, there, 'one', bob);
    heard += await edit(bob, WAS, 'six', ann);
    for (const dev of [ann, bob]) assert.equal((await checked(dev))[WAS]?.conflicts.length, 0, dev.name);
    assert.deepEqual(await conflicts(seed, ann, bob), []);
    for (let i = 0; i < 5; i++) heard += await news(bob);
    assert.doesNotMatch(heard, /main moved|stop before|conflict at merge/);

    assert.match(await edit(bob, WAS, 'three', ann), /stop before editing src\/a\.ts\. ann .* deleted this file/);
    for (const [dev, whole] of [[ann, 'deleted-here'], [bob, 'deleted-there']]) await waitFor(async () => (await checked(dev))[WAS]?.whole === whole, { what: `${dev.name}'s conflict` });
    assert.deepEqual(await conflicts(seed, ann, bob), [`CONFLICT (content): Merge conflict in ${there}`]);
  });
}

test('her move is on main, squashed, and he moves or deletes the file there: not told that it merges before she has that main (#623)', async (t) => {
  const { seed, ann, bob, edit, news } = await setup(t, { behind: true });
  mkdirSync(join(ann.clone, 'app'));
  for (const name of ['a.ts', 'b.ts']) await git(ann.clone, 'mv', `src/${name}`, `app/${name}`);
  // As main has them.
  writeFileSync(join(ann.clone, 'app/b.ts'), `${readFileSync(join(ann.clone, 'app/b.ts'), 'utf8')}export {}\n`);
  await git(ann.clone, 'commit', '-qam', 'the app folder');
  await git(bob.clone, 'merge', '-q', '--ff-only', 'origin/main');
  mkdirSync(join(bob.clone, 'lib'));
  await git(bob.clone, 'mv', NOW, 'lib/a.ts');
  await git(bob.clone, 'rm', '-q', 'app/b.ts');
  for (const [dev, other] of [[ann, bob], [bob, ann]]) {
    await dev.hook('PostToolUse', { tool: 'Bash' });
    await waitFor(async () => (await other.who()).peers[0]?.lights.filter(({ path }) => path.startsWith('app/')).length === 2, { what: `${dev.name}'s changes` });
  }
  const [hers, his] = [await checked(ann), await checked(bob)];
  for (const path of [NOW, 'app/b.ts']) {
    assert.equal(hers[path].error, 'they deleted or moved it, and it is not known whether git can merge that');
    assert.match(hers[path].first, /first run `git fetch`/);
    assert.equal(his[path].once, 'they have merged main');
  }
  const stops = await conflicts(seed, ann, bob);
  assert.match(stops.join('\n'), /\(rename\/rename\): src\/a\.ts/);
  assert.match(stops.join('\n'), /\(rename\/delete\): src\/b\.ts/);

  // She goes on with one of them: a conflict to both, also once she has fetched.
  let heard = await edit(ann, NOW, 'three', bob);
  assert.match(heard, /first run `git fetch`[^]*bob .* deleted this file .* It is not known yet whether git carries this edit over/);
  const told = (dev, what) => waitFor(async () => (heard += await news(dev)).includes(what), { what });
  await told(bob, 'you deleted app/a.ts, which ann is changing');
  await git(ann.clone, 'fetch', '-q');
  await told(ann, 'bob deleted app/a.ts, which you are changing');
  assert.equal((await checked(ann))[NOW].whole, 'deleted-there');
  assert.equal((await checked(bob))[NOW].whole, 'deleted-here');
  assert.doesNotMatch(heard + (await news(bob)), /merges cleanly/);
  assert.match((await conflicts(seed, ann, bob)).join('\n'), /\(rename\/rename\): src\/a\.ts/);
});

test('no hook waits for what git says of it, and one git is asked once', { skip: process.platform === 'win32' && 'its git is a shell script' }, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'coop-moved-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const [held, log] = [join(bin, 'held'), join(bin, 'log')];
  writeFileSync(held, '');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nPATH="\${PATH#*:}"\ncase " $* " in *" -l7000 "*) echo asked >> '${log}'; while [ -e '${held}' ]; do sleep 0.05; done;; esac\nexec git "$@"\n`, { mode: 0o755 });
  const { ann, bob, edit, hears, news } = await setup(t, { env: { PATH: `${bin}:${process.env.PATH}` } });
  await edit(ann, NOW, 'three', bob);
  await bob.hook('PreToolUse', { tool: 'Edit', file: 'README.md', toolInput: { old_string: 'hello', new_string: 'hi' } });
  assert.equal(existsSync(log), false, 'nothing of his is missing on main');
  await edit(bob, WAS, 'three', ann);
  await waitFor(() => existsSync(log), { what: 'the question' });
  assert.doesNotMatch(await edit(bob, WAS, 'five', ann), /main moved/);
  assert.equal(await news(bob), '');
  // Nor does the next look at what he changed.
  writeFileSync(join(bob.clone, 'README.md'), 'hi\n');
  await waitFor(async () => (await bob.who()) && (await ann.who()).peers[0].lights.some(({ path }) => path === 'README.md'), { what: "README.md on ann's board" });
  rmSync(held);
  await hears(bob, SAID);
  await edit(bob, WAS, 'one', ann);
  assert.equal(readFileSync(log, 'utf8'), 'asked\n');
});

test('in a partial clone: a file moved as it was is found, and nothing is downloaded', async (t) => {
  const { ann, bob, edit, hears } = await setup(t, { partial: true });
  const missing = async () => (await git(bob.clone, 'rev-list', '--objects', '--all', '--missing=print')).match(/^\?.*/gm)?.length;
  // The other file, which main moved and changed.
  assert.equal(await missing(), 1);
  await edit(ann, NOW, 'three', bob);
  await edit(ann, 'app/b.ts', 'three', bob);
  await edit(bob, 'src/b.ts', 'three', ann);
  await edit(bob, WAS, 'three', ann);
  await hears(bob, SAID);
  assert.equal(await missing(), 1);
});

/** Alice builds on bob's file, his branch lands, and main has the file in another folder: moved by somebody, or by him in review. */
async function movedAfter(t, { inReview = false, bobs = BOB, alices = ALICE, lands = 'bob' } = {}) {
  const w = await built(t, ['alice', 'bob']);
  const { alice, bob } = w;
  const moved = 'lib/flow.ts';
  const move = async (dir) => {
    mkdirSync(join(dir, 'lib'), { recursive: true });
    await git(dir, 'mv', FLOW, moved);
  };
  await w.write(bob, FLOW, bobs);
  await w.write(bob, NOTE, 'export const note = 2\n');
  await w.commit(bob);
  await w.adopt(alice, '--all', '--from', 'bob');
  if (alices !== bobs) await w.write(alice, FLOW, alices);
  await w.commit(alice);
  if (inReview) await move(bob.clone).then(() => w.commit(bob));
  await w.land(w[lands], []);
  if (!inReview) {
    await move(w.seed);
    await git(w.seed, 'commit', '-qm', 'the lib folder');
    await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
  }
  await git(alice.clone, 'fetch', '-q');
  return { ...w, moved, move };
}

for (const inReview of [false, true]) {
  test(`coop restack: work that is on main in a file ${inReview ? 'its author moved in review' : 'somebody moved since'} has landed, and merges`, async (t) => {
    const w = await movedAfter(t, { inReview });
    const result = await w.restack(w.alice);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(result.files.map(({ path, landed }) => [path, landed]), [[FLOW, true], [NOTE, true]]);
    assert.equal(w.read(w.alice, w.moved), ALICE);
    assert.equal(existsSync(join(w.alice.clone, FLOW)), false);
    assert.deepEqual(await w.stack(w.alice), {}, 'she waits for nothing');
  });
}

test('coop restack: the same when this branch moved the file there too', async (t) => {
  const w = await movedAfter(t);
  await w.move(w.alice.clone);
  await w.commit(w.alice);
  const result = await w.restack(w.alice);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.deepEqual([w.read(w.alice, w.moved), result.carried], [ALICE, []]);
});

test('coop restack: lines of a moved file that are not in the merge are told with the name it has now', async (t) => {
  // One of his lines changed back, the others kept.
  const w = await movedAfter(t, { alices: BOB.replace('function flow(options)', 'function flow()') });
  const { stdout } = await w.alice.coop('restack');
  assert.match(stdout, /git diff origin\/main -- lib\/flow\.ts/);
});

for (const landed of [false, true]) {
  test(`coop restack: main moved the file and that came in here before the teammate landed${landed ? ', and then landed in another shape' : ''} (#1073)`, async (t) => {
    const w = await built(t, ['alice', 'bob']);
    const { alice, bob } = w;
    await w.write(bob, FLOW, BOB);
    await w.commit(bob);
    await w.adopt(alice, '--all', '--from', 'bob');
    await w.write(alice, FLOW, ALICE);
    await w.commit(alice);
    mkdirSync(join(w.seed, 'lib'));
    await git(w.seed, 'mv', FLOW, 'lib/flow.ts');
    await git(w.seed, 'commit', '-qm', 'the lib folder');
    await git(w.seed, 'push', '-q', 'origin', 'HEAD:main');
    await git(alice.clone, 'fetch', '-q');
    await git(alice.clone, 'merge', '-q', '--no-edit', 'origin/main');
    assert.equal(w.read(alice, 'lib/flow.ts'), ALICE);
    assert.deepEqual(await w.stack(alice), { bob: [FLOW] }, 'his work is still to come');
    await w.land(bob);
    const result = await w.restack(alice, ...(landed ? ['--landed', 'bob'] : []));
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.deepEqual(result.files.map((file) => [file.path, file.landed, file.share]), [[FLOW, true, 1]]);
    assert.deepEqual([w.read(alice, 'lib/flow.ts'), existsSync(join(alice.clone, FLOW))], [ALICE, false]);
    assert.deepEqual(await w.stack(alice), {}, 'she waits for nothing');
  });
}

test('coop restack: the branch that was built on, when the other one landed first and main then moved the file, keeps what it changed since (#1073)', async (t) => {
  const w = await movedAfter(t, { lands: 'alice' });
  const { bob } = w;
  const since = (text) => text.replace('  openStore(options)\n', '  openStore(options, readOnly)\n');
  await w.write(bob, FLOW, since(BOB));
  await w.commit(bob);
  await git(bob.clone, 'fetch', '-q');
  const result = await w.restack(bob);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.deepEqual(result.files.map((file) => [file.path, file.role, file.landed]), [[FLOW, 'given', true], [NOTE, 'given', true]]);
  assert.deepEqual([w.read(bob, w.moved), existsSync(join(bob.clone, FLOW)), result.moved, result.undone], [since(ALICE), false, [], []]);
});

test('a plain merge of a main that moved the file ends what was built on it', async (t) => {
  // Little of it is his: git pairs the two names in a merge that knows nothing of his version.
  const bobs = FILES[FLOW].replace('check()', 'checkEverything()');
  const w = await movedAfter(t, { bobs, alices: bobs });
  await git(w.alice.clone, 'merge', '-q', '--no-edit', 'origin/main');
  await w.alice.who();
  assert.deepEqual(await w.stack(w.alice), {});
});

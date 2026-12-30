// #622: main moved a file. A teammate on that main and one whose branch is older change it, each under
// the name it has on their branch: to git, which looks from where the two part, it is one file.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CLONE, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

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

test('not told of a teammate who moved it herself and has its old name on her board: the two versions are tried. Told once she has fetched, and that ends', async (t) => {
  const { ann, bob, edit, hears, news } = await setup(t, { behind: true });
  mkdirSync(join(ann.clone, 'app'));
  await git(ann.clone, 'mv', WAS, NOW);
  await edit(ann, NOW, 'three', bob);
  let heard = await edit(bob, WAS, 'five', ann);
  assert.match(heard, /A trial merge says this edit, as written, merges with their version/);
  for (let i = 0; i < 10; i++) heard += await news(bob);
  assert.doesNotMatch(heard, /main moved/);
  await git(ann.clone, 'fetch', '-q');
  await ann.who();
  await hears(bob, SAID);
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

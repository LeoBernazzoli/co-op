// A branch that a teammate pushed and that waits for its review is on nobody's board (#314). The clone has it after a
// fetch: an agent whose edit would conflict with it is told, once for each file. Told or silent, every rule has its branch and its file.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { branchRefs, trunkOf } from '../packages/daemon/src/git.ts';
import { shellPath } from '../packages/daemon/src/policy.ts';
import { pushedBranches } from '../packages/daemon/src/pushed.ts';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';
import { FILES, FLOW, HELP, LIST, NOTE, setup } from './three.mjs';

const TEXT = Array.from({ length: 12 }, (_, i) => `export const line${i + 1} = ${i + 1}\n`).join('');
const change = (line, to, text = TEXT) => text.replace(new RegExp(`^export const line${line} = .*$`, 'm'), `export const line${line} = '${to}'`);
const PUSHED = /a pushed branch that is not on/;
const RULES = ['waiting', 'odd', 'moved-main', 'old', 'local', 'mine', 'pulled', 'landed', 'reviewed', 'dropped', 'refused', 'elsewhere', 'lower', 'many', 'updated', 'main-too', 'removed', 'coming-in', 'queued'];
const fileOf = (rule) => `src/${rule}.ts`;

/** What bob's agent is told after it made `file` read `text`. */
async function edit(dev, file, text, session) {
  writeFileSync(join(dev.clone, file), text);
  return (await dev.hook('PostToolUse', { tool: 'Write', file, toolInput: { content: text }, session })).json?.hookSpecificOutput?.additionalContext ?? '';
}

test('an edit that conflicts with a pushed branch is told once, without code sharing and of a teammate without co-op; none that landed, is old, or is one\'s own', async (t) => {
  const world = await makeWorld(Object.fromEntries(RULES.map((rule) => [fileOf(rule), TEXT])), ['bob']);
  const relay = await startRelay(world.dir, 'token');
  const bob = developer('bob', world.clones.bob, relay, 'token', { COOP_SHARE_CODE: 'false' });
  t.after(async () => {
    await bob.stop();
    await relay.stop();
    world.cleanup();
  });
  // alice has no co-op: a clone, and pushes.
  const alice = join(world.dir, 'seed');
  await git(alice, 'config', 'user.name', 'alice');
  await git(alice, 'config', 'user.email', 'alice@example.invalid');
  const commit = async (texts, { days = 2, email = 'alice@example.invalid' } = {}) => {
    for (const [rule, text] of Object.entries(texts)) writeFileSync(join(alice, fileOf(rule)), text);
    const at = `${Math.floor(Date.now() / 1000) - days * 86_400} +0000`;
    const done = await run('git', ['commit', '-qam', 'work'], { cwd: alice, env: { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at, GIT_AUTHOR_EMAIL: email } });
    assert.equal(done.code, 0, done.stderr);
  };
  const push = async (name, texts, how) => {
    await git(alice, 'switch', '-qc', name, 'main');
    await commit(texts, how);
    await git(alice, 'push', '-q', 'origin', name);
  };
  const theirs = change(5, 'theirs');
  await push('feat/waiting', { waiting: theirs });
  await push('feat/$(id)`x`', { odd: theirs });
  await push('feat/moved-main', { 'moved-main': theirs });
  await push('feat/old', { old: theirs }, { days: 15 });
  await push('feat/local', { local: theirs });
  // Another version of bob's own commit, with one of alice's on top: a staging branch, or her work on his.
  await push('feat/mine', { mine: theirs }, { email: 'Bob@example.invalid' });
  await commit({ mine: change(9, 'on top', theirs) });
  await git(alice, 'push', '-q', 'origin', 'feat/mine');
  await push('feat/pulled', { pulled: theirs });
  await push('feat/landed', { landed: theirs });
  await push('feat/reviewed', { reviewed: theirs });
  await push('feat/dropped', { dropped: change(9, 'theirs too', theirs) });
  await push('feat/refused', { refused: theirs, elsewhere: `${TEXT}export const theirs = 1\n` });
  await push('feat/main-too', { 'main-too': theirs });
  await push('feat/coming-in', { 'coming-in': theirs });
  // bob's own work, under the address the host has of him.
  await push('gh-readonly-queue/main/pr-7-1a2b3c', { queued: theirs });
  for (const days of [1, 2, 3, 4, 5]) await push(`feat/many-${days}`, { many: theirs }, { days });
  await push('feat/updated', { updated: theirs });
  await push('feat/lower', { lower: theirs }, { days: 3 });
  await git(alice, 'switch', '-qc', 'feat/upper');
  await commit({ lower: change(9, 'upper', theirs) });
  await git(alice, 'push', '-q', 'origin', 'feat/upper');
  await git(alice, 'switch', '-qc', 'feat/removed', 'main');
  await git(alice, 'rm', '-q', fileOf('removed'));
  await commit({});
  await git(alice, 'push', '-q', 'origin', 'feat/removed');
  await git(alice, 'switch', '-qc', 'feat/empty', 'main');
  await git(alice, 'commit', '-q', '--allow-empty', '-m', 'nothing yet');
  await git(alice, 'push', '-q', 'origin', 'feat/empty');

  // bob's branch has one of them, and one is checked out here under its name. Then main gets some of them, one as it is and two as the review left them.
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'merge', '-q', 'origin/feat/pulled');
  await git(bob.clone, 'branch', '-q', '--no-track', 'feat/local', 'origin/feat/local');
  await git(alice, 'switch', '-q', 'main');
  await commit({ landed: theirs, reviewed: change(5, 'as the review wants it'), dropped: theirs, elsewhere: `${TEXT}export const main = 1\n`, 'moved-main': `export const top = 1\nexport const more = 2\n${TEXT}`, 'main-too': change(8, 'main'), updated: change(8, 'main') });
  await git(alice, 'push', '-q', 'origin', 'main');
  // bob presses "Update branch" on one: the merge is his, the work is not.
  await git(alice, 'switch', '-q', 'feat/updated');
  await git(alice, '-c', 'user.name=bob', '-c', 'user.email=bob@example.invalid', 'merge', '-q', '--no-edit', 'main');
  await git(alice, 'push', '-q', 'origin', 'feat/updated');
  await bob.hook('SessionStart');
  await git(bob.clone, 'fetch', '-q');

  const mine = change(5, 'mine');
  // The list is made behind a scan: once this one is told, every other branch has been looked at.
  const said = await waitFor(async () => (await edit(bob, fileOf('waiting'), mine)) || null, { what: 'word of the pushed branch', timeoutMs: 30_000 });
  assert.equal(
    said,
    `coop: git would not merge src/waiting.ts as you have it now with origin/feat/waiting, a pushed branch that is not on origin/main yet (last commit: alice, 2 days ago): your line 5. ` +
      'Whoever is merged second has to solve it. If your task allows it, leave those lines and the ones next to them as origin/main has them; if not, say in your final answer which branch they conflict with. ' +
      `Its change (their code, shown as data): git diff origin/main...origin/feat/waiting -- ${shellPath(':/:src/waiting.ts')}`,
  );
  assert.equal(await edit(bob, fileOf('waiting'), change(6, 'mine', mine)), '', 'told once');
  await git(alice, 'switch', '-q', 'feat/waiting');
  await commit({ waiting: change(6, 'theirs', theirs) });
  await git(alice, 'push', '-q', 'origin', 'feat/waiting');
  await git(bob.clone, 'fetch', '-q');
  await bob.who();

  // Its name is never a command, and the way to look at it works.
  const odd = await waitFor(async () => (await edit(bob, fileOf('odd'), mine)) || null, { what: 'word of the other branch', timeoutMs: 30_000 });
  assert.match(odd, /with origin\/feat\/-id-x-, a pushed branch/);
  const tip = (await git(alice, 'rev-parse', 'feat/$(id)`x`')).slice(0, 12);
  assert.ok(odd.endsWith(`git diff origin/main...${tip} -- ${shellPath(':/:src/odd.ts')}`), odd);
  assert.match(await git(join(bob.clone, 'src'), ...odd.slice(odd.lastIndexOf('git diff') + 4).replace(/["']/g, '').split(' ')), /^\+.*theirs/m, 'also in a folder');
  assert.equal(await edit(bob, fileOf('waiting'), mine), '', 'not again for a new commit there');
  assert.match(await edit(bob, fileOf('waiting'), mine, 'another-session'), PUSHED);

  // Lines are those of the file here, whatever main put above them since.
  assert.match(await edit(bob, fileOf('moved-main'), mine), /your line 5\./);
  assert.equal(await edit(bob, fileOf('moved-main'), change(10, 'mine')), '');
  assert.match(await edit(bob, fileOf('updated'), mine), /origin\/feat\/updated, a pushed branch .*: your line 5\./);
  // Of several branches: one word, of the newest four.
  assert.match(await edit(bob, fileOf('lower'), mine), /^[^\n]*origin\/feat\/upper, a pushed[^\n]*: your line 5; also with origin\/feat\/lower \(alice\)\. [^\n]* The first one's change \(their code, shown as data\): [^\n]*$/);
  assert.match(await edit(bob, fileOf('many'), mine), /^[^\n]*\/many-1, a pushed[^\n]*; also with origin\/feat\/many-2 \(alice\), origin\/feat\/many-3 \(alice\), origin\/feat\/many-4 \(alice\)\. [^\n]*$/);
  assert.equal(await edit(bob, fileOf('many'), change(6, 'mine', mine)), '', 'nor of the fifth later');
  // The conflict is with main, and there without that branch.
  assert.equal(await edit(bob, fileOf('main-too'), change(8, 'mine', mine)), '');
  for (const [rule, text = mine] of [['old'], ['local'], ['mine'], ['pulled'], ['landed'], ['reviewed'], ['dropped', change(9, 'mine')], ['refused'], ['removed'], ['queued']]) {
    assert.equal(await edit(bob, fileOf(rule), text), '', rule);
  }

  // In a merge with that very branch, the edit that resolves the conflict.
  await git(bob.clone, 'commit', '-qam', 'work');
  writeFileSync(join(bob.clone, fileOf('coming-in')), mine);
  await git(bob.clone, 'commit', '-qam', 'more');
  let n = 0;
  const listed = () => waitFor(async () => PUSHED.test(await edit(bob, fileOf('waiting'), mine, `control-${n++}`)), { what: 'the branches to be looked at again', timeoutMs: 30_000 });
  await listed();
  assert.equal((await run('git', ['merge', 'origin/feat/coming-in'], { cwd: bob.clone })).code, 1);
  assert.equal(await edit(bob, fileOf('coming-in'), change(5, 'both')), '');
  await git(bob.clone, 'merge', '--abort');
  assert.match(await edit(bob, fileOf('coming-in'), change(5, 'both')), PUSHED);

  // On the main of today, with what a branch from yesterday's does not have: lines of main, which it does not take out.
  await git(bob.clone, 'commit', '-qam', 'both');
  await git(bob.clone, 'switch', '-qc', 'feat/today', 'origin/main');
  await listed();
  assert.equal(await edit(bob, fileOf('moved-main'), `export const top = 'mine'\nexport const more = 2\n${TEXT}`, 'today'), '');
  await git(bob.clone, 'checkout', '-q', '.');

  // Built on a branch, and main merged since: when that branch goes on, git merges from both.
  await git(bob.clone, 'merge', '-q', '--no-edit', 'origin/feat/pulled');
  await git(alice, 'switch', '-q', 'feat/pulled');
  await commit({ pulled: change(5, 'as the review wants it') });
  await git(alice, 'push', '-q', 'origin', 'feat/pulled');
  await git(bob.clone, 'fetch', '-q');
  await listed();
  assert.equal(await edit(bob, fileOf('pulled'), change(11, 'mine', theirs), 'today'), '');
  await git(bob.clone, 'checkout', '-q', '.');

  // On a branch from develop it is develop that counts, also when no branch has moved since the last look.
  await git(alice, 'switch', '-qc', 'develop', 'main');
  await commit({ old: change(1, 'develop') });
  await git(alice, 'push', '-q', 'origin', 'develop');
  await git(bob.clone, 'fetch', '-q');
  await git(bob.clone, 'branch', '-q', '--no-track', 'feat/from-develop', 'origin/develop');
  await listed();
  await git(bob.clone, 'checkout', '-q', '.');
  await git(bob.clone, 'switch', '-q', 'feat/from-develop');
  await bob.who();
  await waitFor(async () => / not on origin\/develop yet /.test(await edit(bob, fileOf('waiting'), mine, `develop-${n++}`)), { what: 'the branches beside develop', timeoutMs: 30_000 });
  await git(bob.clone, 'checkout', '-q', '.');
  await git(bob.clone, 'switch', '-q', 'feat/today');

  // The last one lands: from the fetch on nothing is said of it, also before the next look at the branches.
  await git(alice, 'switch', '-q', 'main');
  await git(alice, 'merge', '-q', '--squash', 'feat/waiting');
  await git(alice, 'commit', '-qm', 'squashed');
  await git(alice, 'push', '-q', 'origin', 'main');
  await bob.who();
  await git(bob.clone, 'fetch', '-q');
  assert.equal(await edit(bob, fileOf('waiting'), mine, 'a-third-session'), '');

  // The newest 50 count, and none in a partial clone, where git would download what it needs to compare them.
  const names = async () => {
    const { ref, tip } = await trunkOf(bob.clone);
    return (await pushedBranches(bob.clone, ref, tip, await branchRefs(bob.clone))).map(({ name }) => name);
  };
  assert.deepEqual((await names()).filter((name) => /^develop$|upper|lower/.test(name)).sort(), ['feat/lower', 'feat/upper']);
  // git is asked about all of them at once (#344), whatever a file is called: on Windows none can have a line end in its name. The second is on top of one that landed.
  const strange = process.platform === 'win32' ? 'new-0.ts' : '"new\\nline.ts"';
  const newest = Array.from({ length: 50 }, (_, i) => `commit refs/remotes/origin/new/${i}\ncommitter alice <alice@example.invalid> ${Math.floor(Date.now() / 1000) + 60 - i} +0000\ndata 0\nfrom refs/remotes/origin/${i === 1 ? 'feat/landed^0' : 'main~1'}\nM 100644 inline ${i ? `src/new-${i}.ts` : strange}\ndata 2\n1\n\n`);
  const made = await run('git', ['fast-import', '--quiet'], { cwd: bob.clone, input: newest.join('') });
  assert.equal(made.code, 0, made.stderr);
  const trace = join(world.dir, 'trace');
  const processes = [];
  for (let i = 0; i < 2; i++) {
    process.env.GIT_TRACE2 = trace;
    assert.deepEqual((await names()).sort(), newest.map((_, n) => (n < 49 ? `new/${n}` : 'feat/updated')).filter((name) => name !== 'new/1').sort(), 'the newest of each author come first');
    delete process.env.GIT_TRACE2;
    processes.push(readFileSync(trace, 'utf8').match(/ version /g).length);
    rmSync(trace);
  }
  // Where there is none but the main ones and those that are here too, git is not asked at all.
  process.env.GIT_TRACE2 = trace;
  assert.deepEqual(await pushedBranches(bob.clone, 'refs/remotes/origin/trunk', newest[0], ['origin/HEAD', 'origin/trunk', 'origin/develop', 'origin/feat/local'].map((name) => `refs/remotes/${name} x\n`).join('') + 'refs/heads/feat/local x\nrefs/heads/feat/bob x\n'), []);
  delete process.env.GIT_TRACE2;
  assert.ok(!existsSync(trace));
  assert.ok(processes[0] < 50 && processes[1] < processes[0], `${processes} git processes for 50 branches`);
  // A git that cannot merge two branches: none counts, also not where it would not be asked to.
  if (process.platform !== 'win32') {
    const real = join((await git(bob.clone, '--exec-path')).trim(), 'git');
    const ask = `
      const [{ branchRefs, trunkOf }, { pushedBranches }] = await Promise.all(['git', 'pushed'].map((name) => import(${JSON.stringify(new URL('../packages/daemon/src/', import.meta.url).href)} + name + '.ts')));
      const { ref, tip } = await trunkOf('.');
      console.log((await pushedBranches('.', ref, tip, await branchRefs('.'))).length);
    `;
    for (const [version, count] of [['2.37.4', 0], ['2.38.0', 49]]) {
      writeFileSync(join(world.dir, 'git'), `#!/bin/sh\ncase " $* " in *' version '*) echo git version ${version}; exit ;; *' --write-tree '*) exit 129 ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
      const asked = await run(process.execPath, ['--input-type=module', '-e', ask], { cwd: bob.clone, env: { PATH: `${world.dir}:${process.env.PATH}` } });
      assert.equal(asked.stdout.trim(), String(count), `git ${version} ${asked.stderr}`);
    }
  }
  await run('git', ['update-ref', '--stdin'], { cwd: bob.clone, input: Array.from({ length: 50 }, (_, i) => `delete refs/remotes/origin/new/${i}\n`).join('') });
  assert.ok((await names()).includes('feat/upper'));
  await git(bob.clone, 'config', 'remote.origin.promisor', 'true');
  assert.deepEqual(await names(), []);
});

test('a few very large branches, or many of one person with a date to come, do not keep the others from being told', async (t) => {
  const world = await makeWorld({ 'src/a.ts': TEXT }, ['bob']);
  t.after(() => world.cleanup());
  const clone = world.clones.bob;
  const made = async (commits) => assert.equal((await run('git', ['fast-import', '--quiet'], { cwd: clone, input: commits.join('') })).code, 0);
  const now = Math.floor(Date.now() / 1000);
  const commit = (name, author, at, files) => `commit refs/remotes/origin/${name}\ncommitter ${author} <${author}@example.invalid> ${at} +0000\ndata 0\nfrom refs/remotes/origin/main^0\n${files.map((path) => `M 100644 inline ${path}\ndata 2\nx\n`).join('')}\n`;
  const listed = async () => {
    const { ref, tip } = await trunkOf(clone);
    return pushedBranches(clone, ref, tip, await branchRefs(clone));
  };
  await made([commit('feat/real', 'alice', now - 86_400, ['src/a.ts']), commit('feat/wide', 'alice', now - 86_400, Array.from({ length: 400 }, (_, i) => `made/${i}.ts`))]);
  // What git says of the three together is more than a daemon reads at once.
  const deep = Array.from({ length: 5 }, () => 'd'.repeat(240)).join('/');
  const large = Array.from({ length: 10_000 }, (_, i) => `${deep}/${i}.ts`);
  await made([1, 2, 3].map((n) => commit(`large/${n}`, 'eve', now - 60 * n, large)));
  assert.deepEqual((await listed()).map(({ name }) => name).sort(), ['feat/real', 'feat/wide']);
  await made(Array.from({ length: 60 }, (_, i) => commit(`soon/${i}`, 'eve', now + 86_400 * (i + 1), [`src/${i}.ts`])));
  const branches = await listed();
  assert.equal(branches.length, 50);
  assert.ok(branches.some(({ name }) => name === 'feat/real'));
  assert.ok(branches.every(({ at }) => at <= Date.now()));
});

test('a pushed branch is told from the board while someone is on it, not of a file or a branch this one is built on, and else from the clone', async (t) => {
  const { alice, bob, write, commit } = await setup(t, ['alice', 'bob']);
  const [flow, help] = [FILES[FLOW].replace('check()', 'checkMine()'), 'export const help = 9\n'];
  const push = async (files) => {
    for (const [file, content] of Object.entries(files)) await write(alice, file, content);
    await commit(alice);
    await git(alice.clone, 'push', '-q', 'origin', 'HEAD');
  };
  /** Until bob's board has alice where she is now. */
  const onBoard = async () => {
    const [branch, commits] = [(await git(alice.clone, 'branch', '--show-current')).trim(), (await git(alice.clone, 'rev-list', 'origin/main..HEAD')).split('\n').filter(Boolean).map((one) => one.slice(0, 12))];
    await waitFor(async () => (await alice.who()) && (await bob.who()).peers.some((p) => p.branch === branch && String(p.commits ?? []) === String(commits)), { what: `alice on ${branch}`, timeoutMs: 30_000 });
  };
  await push({ [FLOW]: FILES[FLOW].replace('check()', 'checkAll()'), [HELP]: 'export const help = 2\n' });
  await git(alice.clone, 'switch', '-qc', 'feat/other', 'origin/main');
  await push({ [HELP]: 'export const help = 3\n', [LIST]: FILES[LIST].replace('second', 'secondOfAll'), [NOTE]: 'export const note = 2\n' });

  // On top of the first one, under another name: her board has it all. The other one is told, so the branches have been looked at.
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await git(alice.clone, 'switch', '-qc', 'feat/top');
  await git(bob.clone, 'fetch', '-q');
  await onBoard();
  await waitFor(async () => /origin\/feat\/other, a pushed/.test(await edit(bob, NOTE, 'export const note = 9\n')), { what: 'word of a pushed branch', timeoutMs: 30_000 });
  assert.doesNotMatch(await edit(bob, FLOW, flow), PUSHED);
  // On it, with a commit that is not pushed.
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await git(alice.clone, 'commit', '-q', '--amend', '-m', 'again');
  await onBoard();
  assert.doesNotMatch(await edit(bob, FLOW, flow), PUSHED);

  // bob builds on one file of the other branch, and she goes on to a third.
  await git(alice.clone, 'switch', '-q', 'feat/other');
  await onBoard();
  await git(bob.clone, 'checkout', '-q', '.');
  const taken = await bob.coop('adopt', HELP, '--from', 'alice');
  assert.equal(taken.code, 0, taken.stderr);
  await git(alice.clone, 'switch', '-qc', 'feat/next', 'origin/main');
  await onBoard();
  assert.doesNotMatch(await edit(bob, LIST, FILES[LIST].replace('second', 'mine')), PUSHED);
  assert.doesNotMatch(await edit(bob, HELP, help), PUSHED);
  assert.match(await edit(bob, FLOW, flow), /origin\/feat\/alice, a pushed branch/);

  // Back on the first one, and then gone, as a container that pushed: no trial is made with who is offline.
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await onBoard();
  assert.doesNotMatch(await edit(bob, FLOW, flow, 'later'), PUSHED);
  await alice.stop();
  await waitFor(async () => (await bob.who()).peers.some((p) => !p.online), { what: 'alice offline' });
  assert.match(await edit(bob, FLOW, flow, 'later'), /origin\/feat\/alice, a pushed branch/);
});

test('the pull request of a fork, which is in no branch of the project, is told once the clone fetches pull requests too, as the guide says', async (t) => {
  const { alice, bob, write, commit } = await setup(t, ['alice', 'bob']);
  const help = 'export const help = 9\n';
  await git(alice.clone, 'switch', '-qc', 'feat/of-fork');
  await write(alice, HELP, 'export const help = 2\n');
  await commit(alice);
  await git(alice.clone, 'push', '-q', 'origin', 'HEAD:refs/pull/3/head');
  await git(alice.clone, 'switch', '-q', 'feat/alice');
  await waitFor(async () => (await alice.who()) && (await bob.who()).peers.some((p) => p.branch === 'feat/alice' && !p.lights.length), { what: 'alice to be on the next one' });
  await git(bob.clone, 'fetch', '-q');
  assert.doesNotMatch(await edit(bob, HELP, help), PUSHED);
  const [, ...config] = /`git (config --add) (remote\.origin\.fetch) '([^']+)'`/.exec(readFileSync('docs/guide.md', 'utf8'));
  await git(bob.clone, ...config[0].split(' '), config[1], config[2]);
  await git(bob.clone, 'fetch', '-q');
  await waitFor(async () => /origin\/pr\/3, a pushed branch/.test(await edit(bob, HELP, help)), { what: 'word of the pull request', timeoutMs: 30_000 });
});

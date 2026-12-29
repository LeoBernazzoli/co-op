// What counts as a checkout's own work (#119): branches from develop, big untracked folders, unresolved merges.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { baseCommit, fetchMain, mainRef } from '../packages/daemon/src/git.ts';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const FILE = 'flow.ts';
const ORIGINAL = 'prepare()\nvalidate()\nprocessData()\nfinish()\n';
const DEVELOP = 'refs/remotes/origin/develop';
const MAIN = 'refs/remotes/origin/main';

/** A world whose seed clone integrates: `land` puts a commit on a branch of origin and gives its hash. */
async function gitflow(names) {
  const world = await makeWorld({ [FILE]: ORIGINAL }, names);
  const seed = join(world.dir, 'seed');
  await git(seed, 'config', 'user.name', 'Integrator');
  await git(seed, 'config', 'user.email', 'integrator@example.invalid');
  const commit = async (clone, name) => {
    writeFileSync(join(clone, name), `${name}\n`);
    await git(clone, 'add', name);
    await git(clone, 'commit', '-qm', name);
    return (await git(clone, 'rev-parse', 'HEAD')).trim();
  };
  const land = async (branch, name) => {
    await git(seed, 'checkout', '-q', branch);
    const hash = await commit(seed, name);
    await git(seed, 'push', '-q', 'origin', branch);
    return hash;
  };
  /** Merge a branch of origin into another, as a pull request does. */
  const merge = async (from, into) => {
    await git(seed, 'fetch', '-q', 'origin');
    await git(seed, 'checkout', '-q', into);
    await git(seed, 'merge', '-q', '--no-ff', '--no-edit', `origin/${from}`);
    await git(seed, 'push', '-q', 'origin', into);
  };
  await git(seed, 'branch', 'develop');
  return { world, seed, commit, land, merge };
}

test('a branch from develop is measured against develop, before and after develop, main and the branch move', async (t) => {
  const { world, seed, commit, land, merge } = await gitflow(['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  const at = async (base, ref) => assert.deepEqual([await baseCommit(alice), await mainRef(alice)], [base, ref]);
  await land('develop', 'one.ts');
  const fork = await land('develop', 'two.ts');
  await git(alice, 'fetch', '-q', 'origin');
  await git(alice, 'checkout', '-q', '-b', 'feat/x', 'origin/develop');
  await at(fork, DEVELOP);
  await commit(alice, 'mine.ts');
  await at(fork, DEVELOP);

  await land('develop', 'three.ts');
  await git(alice, 'fetch', '-q', 'origin');
  await at(fork, DEVELOP);
  // A release puts the fork commit on main too: the branch is still develop's.
  await merge('develop', 'main');
  await git(alice, 'fetch', '-q', 'origin');
  await at(fork, DEVELOP);
  // Merged into develop: nothing of it is unmerged.
  await git(alice, 'push', '-q', 'origin', 'feat/x');
  await merge('feat/x', 'develop');
  await git(alice, 'fetch', '-q', 'origin');
  await at((await git(alice, 'rev-parse', 'feat/x')).trim(), DEVELOP);

  // develop itself, with a commit that is not pushed, while the remote moves on.
  await git(alice, 'checkout', '-q', 'develop');
  const tip = (await git(alice, 'rev-parse', 'origin/develop')).trim();
  await commit(alice, 'local.ts');
  await at(tip, DEVELOP);
  await land('develop', 'four.ts');
  await git(alice, 'fetch', '-q', 'origin');
  await at(tip, DEVELOP);

  // A hotfix from the released main is main's.
  const release = (await git(seed, 'rev-parse', 'main')).trim();
  await git(alice, 'checkout', '-q', '-b', 'hotfix', 'origin/main');
  await commit(alice, 'hotfix.ts');
  await at(release, MAIN);
});

test('work from another main than the one origin/HEAD names is measured from that one, and a main may be called trunk (#481)', async (t) => {
  const { world, seed, commit, land } = await gitflow(['alice']);
  t.after(() => world.cleanup());
  const { alice } = world.clones;
  /** A new branch from `from`, where origin/HEAD names `named`. */
  const at = async (named, from, base, ref = `refs/remotes/origin/${from}`) => {
    await git(alice, 'remote', 'set-head', 'origin', named);
    await git(alice, 'checkout', '-q', '--no-track', '-B', 'feat/x', `origin/${from}`);
    await commit(alice, `${from.replace('/', '-')}.ts`);
    assert.deepEqual([await baseCommit(alice), await mainRef(alice)], [base, ref], `${from}, with ${named} named`);
  };
  await git(seed, 'branch', 'release/1.2');
  const tips = {};
  for (const branch of ['main', 'develop', 'release/1.2']) tips[branch] = await land(branch, `${branch.replace('/', '-')}-only.ts`);
  await git(alice, 'fetch', '-q', 'origin');
  for (const named of ['release/1.2', 'develop']) for (const from of ['main', 'develop', named]) await at(named, from, tips[from]);
  // Work from develop that takes a hotfix from main stays develop's, before that merge is committed too.
  for (const step of [['merge', '-q', '--no-commit', 'origin/main'], ['commit', '-qm', 'the hotfix']]) {
    await git(alice, ...step);
    assert.deepEqual([await baseCommit(alice), await mainRef(alice)], [tips.develop, DEVELOP], step[0]);
  }

  // An older git does not set origin/HEAD in a repository that was not cloned.
  const trunk = await commit(seed, 'settings.ts');
  await git(seed, 'push', '-q', 'origin', 'HEAD:trunk');
  await git(seed, 'push', '-q', 'origin', '--delete', 'develop', 'release/1.2');
  await git(join(world.dir, 'origin.git'), 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
  await git(seed, 'push', '-q', 'origin', '--delete', 'main');
  await git(alice, 'checkout', '-q', '--detach');
  await git(alice, 'branch', '-qD', 'main');
  await git(alice, 'fetch', '-q', '--prune', 'origin');
  await git(alice, 'checkout', '-q', '--no-track', '-B', 'feat/x', 'origin/trunk');
  await commit(alice, 'mine.ts');
  await git(alice, 'remote', 'set-head', 'origin', '--delete');
  assert.deepEqual([await baseCommit(alice), await mainRef(alice)], [trunk, 'refs/remotes/origin/trunk']);
});

test('in a clone without an origin, main is the one of the remote that the main here follows', async (t) => {
  const { world, land } = await gitflow(['alice', 'bob', 'carol', 'dave']);
  t.after(() => world.cleanup());
  const { alice, bob, carol, dave } = world.clones;
  await git(alice, 'remote', 'rename', 'origin', 'upstream');
  // Her fork, which has an older main.
  await git(alice, 'remote', 'add', 'alice', bob);
  await git(bob, 'remote', 'rename', 'origin', 'acme');
  // A remote that no main here follows, as one that only deploys: the main here is the one that counts, as before.
  await git(carol, 'remote', 'remove', 'origin');
  await git(carol, 'remote', 'add', 'deploy', join(world.dir, 'origin.git'));
  // Cloned on a release branch, with a develop that follows a contributor's fork: neither their main nor its settings are the project's.
  await git(dave, 'remote', 'rename', 'origin', 'acme');
  await git(dave, 'remote', 'add', 'fork', join(world.dir, 'origin.git'));
  await git(dave, 'fetch', '-q', 'fork');
  await git(dave, 'checkout', '-q', '-b', 'release');
  await git(dave, 'branch', '-qD', 'main');
  await git(dave, 'branch', '-q', '--track', 'develop', 'fork/main');
  assert.equal(await fetchMain(dave), 'git fetch');
  const merged = await land('main', 'merged.ts');
  for (const [clone, remote] of [[alice, 'upstream'], [bob, 'acme'], [carol, 'deploy']]) {
    await git(clone, 'fetch', '-q', '--all');
    await git(clone, 'checkout', '-q', '-b', 'feat/new', '--no-track', `${remote}/main`);
  }
  const at = async (clone) => [await baseCommit(clone), await mainRef(clone), await fetchMain(clone)];
  assert.deepEqual(await at(alice), [merged, 'refs/remotes/upstream/main', 'git fetch upstream']);
  assert.deepEqual(await at(bob), [merged, 'refs/remotes/acme/main', 'git fetch acme']);
  assert.deepEqual((await at(carol)).slice(1), ['refs/heads/main', 'git fetch']);
});

test('work from main merged into develop as a staging branch still counts against main', async (t) => {
  const { world, seed, commit, land, merge } = await gitflow(['alice', 'bob']);
  t.after(() => world.cleanup());
  const { alice, bob } = world.clones;
  await land('develop', 'staged.ts');
  const fork = await land('main', 'released.ts');
  for (const clone of [alice, bob]) {
    await git(clone, 'fetch', '-q', 'origin');
    await git(clone, 'reset', '-q', '--hard', 'origin/main');
  }
  await commit(alice, 'mine.ts');
  await git(alice, 'push', '-q', 'origin', 'feat/alice');
  await merge('feat/alice', 'develop');
  await commit(bob, 'squashed.ts');
  await git(bob, 'push', '-q', 'origin', 'feat/bob');
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'merge', '-q', '--squash', 'origin/feat/bob');
  await git(seed, 'commit', '-qm', 'squash');
  await git(seed, 'push', '-q', 'origin', 'develop');
  for (const clone of [alice, bob]) {
    await git(clone, 'fetch', '-q', 'origin');
    assert.equal(await baseCommit(clone), fork);
    assert.equal(await mainRef(clone), MAIN);
  }
  // A develop that was never pushed is this developer's own work.
  await git(alice, 'push', '-q', 'origin', '--delete', 'develop');
  await git(alice, 'checkout', '-q', '-b', 'develop');
  assert.equal(await baseCommit(alice), fork);
});

async function start(t, world, names) {
  const relay = await startRelay(world.dir, 'what-counts');
  const devs = names.map((name) => developer(name, world.clones[name], relay, 'what-counts', { COOP_SHARE_CODE: 'true' }));
  t.after(async () => {
    for (const dev of devs) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of devs) await dev.hook('SessionStart');
  return devs;
}
const write = async (dev, file, content) => {
  writeFileSync(join(dev.clone, file), content);
  await dev.hook('PostToolUse', { tool: 'Write', file, toolInput: { content } });
};
const read = (dev) => readFileSync(join(dev.clone, FILE), 'utf8');
const sees = (dev, file) => waitFor(async () => (await dev.who()).peers.some((peer) => peer.lights.some((light) => light.path === file)), { what: `${dev.name} to see ${file}` });

test('in a develop team adopt, land on develop and restack work without configuration', async (t) => {
  const { world, seed, land } = await gitflow(['alice', 'bob']);
  await land('develop', 'unreleased.ts');
  for (const name of ['alice', 'bob']) {
    await git(world.clones[name], 'fetch', '-q', 'origin');
    await git(world.clones[name], 'reset', '-q', '--hard', 'origin/develop');
  }
  const [alice, bob] = await start(t, world, ['alice', 'bob']);
  await write(bob, FILE, ORIGINAL.replace('validate()', 'validate(strict)'));
  await sees(alice, FILE);
  assert.deepEqual((await alice.who()).peers[0].lights.map((light) => light.path), [FILE], 'what is on develop is nobody’s change');

  const adopted = await alice.coop('adopt', FILE, '--from', 'bob');
  assert.equal(adopted.code, 0, adopted.stderr);
  const mine = ORIGINAL.replace('validate()', 'validate(strict, all)');
  await write(alice, FILE, mine);
  for (const dev of [alice, bob]) await git(dev.clone, 'commit', '-qam', dev.name);
  await git(bob.clone, 'push', '-q', 'origin', 'feat/bob');
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'merge', '-q', '--squash', 'origin/feat/bob');
  await git(seed, 'commit', '-qm', 'bob');
  await git(seed, 'push', '-q', 'origin', 'develop');
  await git(alice.clone, 'fetch', '-q', 'origin');
  const restacked = await alice.coop('restack', '--json');
  assert.equal(restacked.code, 0, restacked.stderr || restacked.stdout);
  const { status, onto } = JSON.parse(restacked.stdout);
  assert.deepEqual([status, onto], ['done', 'origin/develop']);
  assert.equal(read(alice), mine);
  assert.equal(JSON.parse((await alice.coop('stack', '--json')).stdout).builtOn, null);
  assert.deepEqual((await alice.who()).own.map((light) => light.path), [FILE]);
});

test('where a release only moves main up to develop, a hotfix squashed on main and merged back is nobody’s change any more (#495)', async (t) => {
  const { world, seed, commit, land, merge } = await gitflow(['alice', 'bob']);
  const release = await land('develop', 'released.ts');
  await git(seed, 'push', '-q', 'origin', 'develop:main');
  // develop has more in the same file: it is never again as the hotfix has it.
  writeFileSync(join(seed, FILE), ORIGINAL.replace('finish()', 'finish(all)'));
  await git(seed, 'commit', '-qam', 'not released yet');
  await git(seed, 'push', '-q', 'origin', 'develop');
  for (const [name, from] of [['alice', 'main'], ['bob', 'develop']]) {
    await git(world.clones[name], 'fetch', '-q', 'origin');
    await git(world.clones[name], 'remote', 'set-head', 'origin', 'develop');
    await git(world.clones[name], 'reset', '-q', '--hard', `origin/${from}`);
  }
  const [alice, bob] = await start(t, world, ['alice', 'bob']);
  const at = async (base, ref, when) => assert.deepEqual([await baseCommit(alice.clone), await mainRef(alice.clone)], [base, ref], when);
  await write(alice, FILE, ORIGINAL.replace('prepare()', 'prepare(now)'));
  await git(alice.clone, 'commit', '-qam', 'hotfix');
  await sees(bob, FILE);
  await git(alice.clone, 'push', '-q', 'origin', 'feat/alice');
  await git(seed, 'fetch', '-q', 'origin');
  await git(seed, 'checkout', '-q', '-B', 'main', 'origin/main');
  await git(seed, 'merge', '-q', '--squash', 'origin/feat/alice');
  await git(seed, 'commit', '-qm', 'hotfix (#1)');
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(alice.clone, 'fetch', '-q', 'origin');
  await at(release, DEVELOP, 'develop does not have it yet');
  await merge('main', 'develop');
  await git(alice.clone, 'fetch', '-q', 'origin');
  await at(release, MAIN, 'merged back');
  assert.deepEqual((await alice.who()).own, []);
  await waitFor(async () => (await bob.who()).peers.every((peer) => !peer.lights.length), { what: 'the hotfix to leave the board' });
  const edit = await bob.hook('PreToolUse', { tool: 'Edit', file: FILE, toolInput: { old_string: 'prepare()', new_string: 'prepare(later)' } });
  assert.equal(edit.stdout, '');

  // Another hotfix on main, not merged back yet, does not bring it back (#524).
  await land('main', 'second.ts');
  await git(alice.clone, 'fetch', '-q', 'origin');
  await at(release, MAIN, 'another one on main');
  assert.deepEqual((await alice.who()).own, []);

  // What develop brings in is not the hotfix's, while that merge waits either.
  await git(alice.clone, 'merge', '-q', '--no-commit', 'origin/develop');
  await at((await git(alice.clone, 'rev-parse', 'origin/develop')).trim(), DEVELOP, 'develop coming in');
  await git(alice.clone, 'merge', '--abort');
  // Nor is every branch from the released commit main's.
  await git(alice.clone, 'checkout', '-q', '-b', 'feat/next', release);
  await at(release, DEVELOP, 'a new branch');
  await commit(alice.clone, 'next.ts');
  await at(release, DEVELOP, 'a new branch with a commit');
});

test('a big untracked folder hides neither a tracked change nor a new file an agent writes', async (t) => {
  const world = await makeWorld({ 'src/a.ts': 'one()\n' }, ['alice']);
  const [alice] = await start(t, world, ['alice']);
  mkdirSync(join(alice.clone, '.venv'));
  for (let i = 0; i < 600; i++) writeFileSync(join(alice.clone, '.venv', `${i}.py`), '');
  writeFileSync(join(alice.clone, 'src/a.ts'), 'two()\n');
  await write(alice, 'src/new.ts', 'three()\n');
  const own = await waitFor(async () => {
    const { own } = await alice.who();
    return own.some((light) => light.path === 'src/new.ts') && own;
  }, { what: 'the new file on the board' });
  assert.equal(own.length, 500);
  assert.ok(own.some((light) => light.path === 'src/a.ts'));
  // Written once, at the first scan over the limit, which may come before the last file is there.
  assert.match(readFileSync(join(alice.clone, '.git/coop/daemon.log'), 'utf8'), /[56]\d\d changed files, and the board holds 500/);
});

test('a file with unresolved conflicts is not given, and not recommended to build on', async (t) => {
  const world = await makeWorld({ [FILE]: ORIGINAL }, ['alice', 'bob']);
  const [alice, bob] = await start(t, world, ['alice', 'bob']);
  const theirs = ORIGINAL.replace('validate()', 'validate(strict)');
  await git(bob.clone, 'checkout', '-q', '-b', 'other');
  writeFileSync(join(bob.clone, FILE), ORIGINAL.replace('validate()', 'validate(loose)'));
  await git(bob.clone, 'commit', '-qam', 'other');
  await git(bob.clone, 'checkout', '-q', 'feat/bob');
  writeFileSync(join(bob.clone, FILE), theirs);
  await git(bob.clone, 'commit', '-qam', 'strict');
  assert.equal((await run('git', ['merge', 'other'], { cwd: bob.clone })).code, 1);
  // Resolved on disk and not in the index: it is the index that says.
  await write(bob, FILE, theirs);
  await sees(alice, FILE);

  const refused = /resolving merge conflicts in flow\.ts/;
  for (const args of [['show', FILE, '--from', 'bob'], ['show', FILE, '--diff', '--from', 'bob'], ['adopt', FILE, '--from', 'bob']]) {
    const result = await alice.coop(...args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.match(result.stderr + result.stdout, refused);
  }
  assert.equal(read(alice), ORIGINAL);
  const edit = { tool: 'Edit', file: FILE, toolInput: { old_string: 'validate()', new_string: 'validate(all)' } };
  const stopped = await alice.hook('PreToolUse', edit);
  assert.ok(stopped.stdout, 'alice is still told that bob is on the file');
  assert.doesNotMatch(stopped.stdout, /coop adopt/);
  await write(alice, FILE, ORIGINAL.replace('validate()', 'validate(all)'));
  assert.match((await alice.coop('merge-check')).stdout, refused);

  // `git add` ends it without touching the file: the refusal is not kept for good.
  await git(bob.clone, 'add', FILE);
  await waitFor(async () => /validate\(strict\)/.test((await alice.coop('merge-check')).stdout), { timeoutMs: 20_000, what: 'the trial merge to work again' });
  const adopted = await bob.coop('adopt', FILE, '--from', 'alice');
  assert.doesNotMatch(adopted.stderr, refused);
});

test('where GitButler or jj keeps HEAD off the branch an edit is stopped, and building on a teammate is neither offered nor done (#481)', async (t) => {
  const world = await makeWorld({ [FILE]: ORIGINAL }, ['alice', 'bob']);
  const [alice, bob] = await start(t, world, ['alice', 'bob']);
  await write(bob, FILE, ORIGINAL.replace('validate()', 'validate(strict)'));
  await sees(alice, FILE);
  const stop = async (session) => (await alice.hook('PreToolUse', { session, tool: 'Edit', file: FILE, toolInput: { old_string: 'validate()', new_string: 'validate(all)' } })).json.hookSpecificOutput;
  const adopt = () => alice.coop('adopt', '--all', '--from', 'bob');
  const refused = async (tool) => {
    const { permissionDecision, permissionDecisionReason } = await stop(tool);
    assert.equal(permissionDecision, 'deny');
    assert.doesNotMatch(permissionDecisionReason, /coop adopt/);
    const { code, stderr } = await adopt();
    assert.equal(code, 1);
    assert.match(stderr, new RegExp(`^coop: ${tool} keeps HEAD off your branch in this checkout, .* go on with your change and say in your final answer where it conflicts`));
    assert.equal(read(alice), ORIGINAL);
  };
  await git(alice.clone, 'checkout', '-q', '-b', 'gitbutler/workspace');
  await alice.who();
  await refused('GitButler');
  await git(alice.clone, 'checkout', '-q', '--detach', 'feat/alice');
  mkdirSync(join(alice.clone, '.jj'));
  await alice.who();
  await refused('jj');
  // The folder alone says nothing: jj may have been tried once.
  await git(alice.clone, 'checkout', '-q', 'feat/alice');
  await alice.who();
  assert.match((await stop('git')).permissionDecisionReason, /coop adopt --all --from bob/);
  assert.equal((await adopt()).code, 0);
});

test('a file that was emptied a moment ago is not given: it may be about to be written (#322)', async (t) => {
  const world = await makeWorld({ [FILE]: ORIGINAL, 'old/__init__.py': 'shown = 20\n' }, ['alice', 'bob']);
  const [alice, bob] = await start(t, world, ['alice', 'bob']);
  const emptied = async (at, file = FILE) => {
    mkdirSync(dirname(join(bob.clone, file)), { recursive: true });
    writeFileSync(join(bob.clone, file), '');
    utimesSync(join(bob.clone, file), at / 1000, at / 1000);
    await bob.who();
  };
  // At a time to come: that moment lasts as long as the test needs.
  await emptied(Date.now() + 60 * 60_000);
  await sees(alice, FILE);
  const adopted = await alice.coop('adopt', FILE, '--from', 'bob');
  assert.equal(adopted.code, 1, adopted.stdout);
  assert.match(adopted.stderr, /bob is writing flow\.ts, or has just emptied it: try again in a moment/);
  assert.equal(read(alice), ORIGINAL);
  // One that stays empty is a version like any other.
  await emptied(Date.now() - 60 * 60_000);
  assert.equal((await alice.coop('adopt', FILE, '--from', 'bob')).code, 0);
  assert.equal(read(alice), '');
  // A new `__init__.py` is complete as it is, one that had something in it may be about to be written (#336).
  for (const [file, code] of [['old/__init__.py', 1], ['new/__init__.py', 0]]) {
    await emptied(Date.now() + 60 * 60_000, file);
    await sees(alice, file);
    const result = await alice.coop('adopt', file, '--from', 'bob');
    assert.equal(result.code, code, file + result.stdout + result.stderr);
  }
});

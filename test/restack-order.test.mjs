// A change on main outside the adopted file must not settle the dependency,
// whether we ask for a restack or merge main ourselves and let the daemon rescan.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

async function setup(t, file, original, snapshot) {
  const world = await makeWorld({ [file]: original }, ['alice', 'bob', 'maintainer']);
  const { alice, bob, maintainer } = world.clones;
  const token = 'restack-test';
  const devs = [];
  let relay;
  t.after(async () => {
    for (const dev of devs) await dev.stop();
    await relay?.stop();
    world.cleanup();
  });

  relay = await startRelay(world.dir, token);
  for (const name of ['alice', 'bob']) {
    const dev = developer(name, world.clones[name], relay, token, { COOP_SHARE_CODE: 'true' });
    devs.push(dev);
    await dev.hook('SessionStart');
  }
  const [recipient, owner] = devs;
  // A tag may have the branch's name: neither adopt nor restack takes that for another branch.
  await git(alice, 'tag', 'feat/alice');
  writeFileSync(join(bob, file), snapshot);
  await owner.hook('PostToolUse', { tool: 'Write', file, toolInput: { content: snapshot } });
  await waitFor(async () => (await recipient.who()).peers.some((peer) => peer.lights.some((l) => l.path === file)), { what: 'the shared file' });
  const result = await recipient.coop('adopt', file, '--from', 'bob');
  assert.equal(result.code, 0, result.stderr);
  writeFileSync(join(alice, 'feature.ts'), 'export const feature = true\n');
  await git(alice, 'add', '-A');
  await git(alice, 'commit', '-qm', 'build on bob');
  const stack = async () => JSON.parse((await recipient.coop('stack', '--json')).stdout).builtOn;
  const hash = (await stack()).files[0].hash;
  const assertRetained = async () => {
    assert.equal((await stack())?.files[0]?.hash, hash);
    assert.equal(readFileSync(join(alice, '.git', 'coop', 'snapshots', hash), 'utf8'), snapshot);
    assert.equal(readFileSync(join(alice, file), 'utf8'), snapshot);
    assert.equal(await git(alice, 'status', '--porcelain'), '');
  };

  // Commit directly on the integration branch, as a squash merge would.
  const advance = async (path, content) => {
    writeFileSync(join(maintainer, path), content);
    await git(maintainer, 'add', path);
    await git(maintainer, 'commit', '-qm', 'update ' + path);
    await git(maintainer, 'push', '-q', 'origin', 'HEAD:main');
    await git(alice, 'fetch', '-q', 'origin');
  };
  await advance('README.md', 'unrelated change\n');
  return { alice, recipient, assertRetained, stack, land: () => advance(file, snapshot) };
}

test('restack waits for the reorder and accepts it once it lands', async (t) => {
  const reordered = 'validate()\nprepare()\nfinish()\n';
  const { alice, recipient, assertRetained, stack, land } = await setup(t, 'flow.ts', 'prepare()\nvalidate()\nfinish()\n', reordered);
  const head = await git(alice, 'rev-parse', 'HEAD');
  const early = await recipient.coop('restack', '--json');
  const result = JSON.parse(early.stdout);
  assert.equal(result.status, 'waiting');
  assert.equal(early.code, 1);
  assert.equal(result.files[0].share, 0);
  assert.equal(result.files[0].landed, false);
  assert.equal(await git(alice, 'rev-parse', 'HEAD'), head);
  await assertRetained();

  await land();
  const done = await recipient.coop('restack', '--json');
  assert.equal(done.code, 0, done.stderr || done.stdout);
  assert.equal(JSON.parse(done.stdout).status, 'done');
  assert.equal(await git(alice, 'show', 'HEAD:flow.ts'), reordered);
  assert.equal(await stack(), null);
});

test('restack ends with git, not with what a hook leaves running in the background', { skip: process.platform === 'win32' }, async (t) => {
  const { alice, recipient, land } = await setup(t, 'flow.ts', 'prepare()\nfinish()\n', 'validate()\nprepare()\nfinish()\n');
  await land();
  const pid = join(alice, '.git', 'left-running');
  t.after(() => existsSync(pid) && process.kill(Number(readFileSync(pid, 'utf8'))));
  writeFileSync(join(alice, '.git', 'hooks', 'post-merge'), `#!/bin/sh\nsleep 90 &\necho $! > '${pid}'\n`, { mode: 0o755 });
  const done = await recipient.coop('restack', '--json');
  assert.equal(done.code, 0, done.stderr || done.stdout);
  assert.equal(JSON.parse(done.stdout).status, 'done');
  process.kill(Number(readFileSync(pid, 'utf8')), 0); // Still running: throws when it is not.
});

test('a restack asked for again while it runs is made once, with one answer for both; another one waits for its end (#365)', async (t) => {
  const { alice, recipient, land } = await setup(t, 'flow.ts', 'prepare()\nfinish()\n', 'validate()\nprepare()\nfinish()\n');
  await land();
  await recipient.who();
  const { port, secret } = JSON.parse(readFileSync(join(alice, '.git/coop/daemon.json'), 'utf8'));
  // Not by the command, which takes its time to start.
  const ask = (onto) => fetch(`http://127.0.0.1:${port}/restack`, { method: 'POST', headers: { 'x-coop-secret': secret }, body: JSON.stringify({ joins: true, onto }) }).then((res) => res.json());
  const [one, again, other] = await Promise.all([ask(''), ask(''), ask('origin/main')]);
  assert.deepEqual(again, one);
  const [first, second] = one.ok ? [one, other] : [other, one];
  assert.equal(first.status, 'done', first.error);
  assert.equal((await git(alice, 'rev-parse', 'HEAD')).trim(), first.commit);
  assert.equal(second.status, 'nothing', second.error);
});

test('a rescan after merging main keeps an indentation change until it lands', async (t) => {
  const indented = 'if ready:\n    prepare()\n    run()\n';
  const { alice, assertRetained, stack, land } = await setup(t, 'flow.py', 'if ready:\n    prepare()\nrun()\n', indented);
  await git(alice, 'merge', '--no-edit', 'origin/main');
  await assertRetained();

  await land();
  await git(alice, 'merge', '--no-edit', 'origin/main');
  assert.equal(await stack(), null);
  assert.equal(await git(alice, 'show', 'HEAD:flow.py'), indented);
});

test('restack signs its merge commit when commit.gpgsign asks, and changes nothing when it cannot', async (t) => {
  const { alice, recipient, assertRetained, land } = await setup(t, 'flow.ts', 'prepare()\nfinish()\n', 'validate()\nprepare()\nfinish()\n');
  await land();
  const key = join(alice, '..', 'signing-key');
  const made = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  assert.equal(made.code, 0, made.stderr);
  // In this clone's own config only.
  for (const [name, value] of [['gpg.format', 'ssh'], ['user.signingkey', key], ['commit.gpgsign', 'true'], ['gpg.ssh.program', 'coop-no-such-signer']]) await git(alice, 'config', name, value);

  const head = await git(alice, 'rev-parse', 'HEAD');
  const refused = await recipient.coop('restack');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /could not sign the merge commit, as commit\.gpgsign asks: .*coop-no-such-signer.*Nothing was changed.*unlock the key/s);
  assert.equal(await git(alice, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(alice, 'symbolic-ref', 'HEAD'), 'refs/heads/feat/alice\n');
  await assertRetained();

  if (process.platform !== 'win32') {
    // Another branch is checked out while the key is asked for.
    const slow = join(alice, '..', 'slow-signer');
    writeFileSync(slow, `#!/bin/sh\n(unset GIT_DIR GIT_INDEX_FILE; git -C '${alice}' switch -q -c aside) || exit 1\nexec ssh-keygen "$@"\n`, { mode: 0o755 });
    await git(alice, 'config', 'gpg.ssh.program', slow);
    assert.match((await recipient.coop('restack')).stderr, /feat\/alice is not checked out any more: nothing was changed/);
    for (const branch of ['aside', 'feat/alice']) assert.equal(await git(alice, 'rev-parse', `refs/heads/${branch}`), head);
    await git(alice, 'switch', '-q', 'feat/alice');
  }

  await git(alice, 'config', 'gpg.ssh.program', 'ssh-keygen');
  const done = await recipient.coop('restack');
  assert.equal(done.code, 0, done.stderr);
  assert.match(await git(alice, 'cat-file', 'commit', 'HEAD'), /^parent .*\nparent .*\n[^]*^gpgsig -----BEGIN SSH SIGNATURE-----/m);
});

test('restack leaves a change that is not committed alone', async (t) => {
  const { alice, recipient, land } = await setup(t, 'flow.ts', 'prepare()\nfinish()\n', 'validate()\nprepare()\nfinish()\n');
  await land();
  const head = await git(alice, 'rev-parse', 'HEAD');
  writeFileSync(join(alice, 'feature.ts'), 'not committed\n');
  const refused = await recipient.coop('restack');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /commit your work first/);
  assert.equal(await git(alice, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(alice, 'feature.ts'), 'utf8'), 'not committed\n');
});

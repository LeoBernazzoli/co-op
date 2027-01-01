// Two branches that each add a dependency: the lock file is written again on top of the teammate's, not merged by hand (#121).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { manifestsOf, noteTrial } from '../packages/daemon/src/policy.ts';
import { CLONE, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
// Local packages, so that npm needs no network. `npm` is a script on Windows, which spawn does not start.
async function npm(cwd, ...args) {
  const all = [...args, '--offline', '--no-audit', '--no-fund'];
  const result = process.platform === 'win32' ? await run('cmd', ['/c', 'npm', ...all], { cwd }) : await run('npm', all, { cwd });
  assert.equal(result.code, 0, `npm ${args.join(' ')}: ${result.stderr || result.stdout}`);
}

async function setUp(t, files, env = {}) {
  const world = await makeWorld(files, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'token');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'token', { COOP_SHARE_CODE: 'true', ...env }));
  t.after(async () => {
    await alice.stop();
    await bob.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  return { world, alice, bob };
}

/** What a finished turn tells the agent, once the other side's change to `file` is known. */
async function stopAfter(dev, other, file) {
  await other.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } });
  await waitFor(async () => (await dev.who()).peers.some((peer) => peer.lights.some((light) => light.path === file)), { what: `${other.name}'s ${file}` });
  return (await dev.hook('Stop')).json?.reason ?? '';
}

/** bob's branch lands squashed, alice restacks; then her branch merges into main, checked out for a build. */
async function mergeBoth(world, alice, bob) {
  for (const dev of [bob, alice]) {
    await git(dev.clone, 'add', '-A');
    await git(dev.clone, 'commit', '--quiet', '-m', dev.name);
    await git(dev.clone, 'push', '--quiet', 'origin', 'HEAD');
  }
  const main = join(world.dir, 'main');
  await git(world.dir, ...CLONE, join(world.dir, 'origin.git'), main);
  await git(main, 'config', 'user.name', 'main');
  await git(main, 'config', 'user.email', 'main@example.invalid');
  await git(main, 'merge', '--quiet', '--squash', 'origin/feat/bob');
  await git(main, 'commit', '--quiet', '-m', 'bob');
  await git(main, 'push', '--quiet', 'origin', 'main');
  await git(alice.clone, 'fetch', '--quiet');
  const restack = await alice.coop('restack');
  assert.equal(restack.code, 0, restack.stderr || restack.stdout);
  await git(alice.clone, 'push', '--quiet', 'origin', 'HEAD');
  await git(main, 'fetch', '--quiet');
  await git(main, 'merge', '--quiet', '--no-edit', 'origin/feat/alice');
  return main;
}

const lib = (name) => ({ [`libs/${name}/package.json`]: json({ name, version: '1.0.0' }), [`libs/${name}/index.js`]: `module.exports = '${name}';\n` });

/** Packages of the registry, each needing two more: about 400 bytes each in the lock file. */
function registry(count) {
  const names = Array.from({ length: count }, (_, i) => `pkg-${createHash('sha1').update(`${i}`).digest('hex').slice(0, 9)}`);
  const packages = names.map((name, i) => {
    const needs = [2 * i + 1, 2 * i + 2].filter((n) => n < count).map((n) => [names[n], '^1.0.0']);
    return [`node_modules/${name}`, { version: '1.0.0', resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`, integrity: `sha512-${createHash('sha512').update(name).digest('base64')}`, license: 'MIT', ...(needs.length ? { dependencies: Object.fromEntries(needs.sort()) } : {}) }];
  });
  return { first: names[0], packages: Object.fromEntries(packages.sort(([a], [b]) => (a < b ? -1 : 1))) };
}

// `apart`: whether the two lines in package.json merge; when not, the advice has one more step.
// `large`: how many packages of the registry are in the lock file too, so that it cannot be sent whole (#144).
for (const [title, mine, apart, large = 0] of [['package.json merges', 'aaa', true], ['package.json conflicts too', 'yyy', false], ['a lock file of 300 KB', 'aaa', true, 900]]) {
  test(`npm: the advice, followed to the letter, merges clean and installs (${title})`, async (t) => {
    const seed = {
      '.gitignore': 'node_modules\n',
      'package.json': json({ name: 'app', version: '1.0.0', dependencies: { mmm: 'file:libs/mmm', nnn: 'file:libs/nnn' } }),
      ...Object.assign({}, ...['aaa', 'mmm', 'nnn', 'yyy', 'zzz'].map(lib)),
    };
    // Nothing to download them from: npm then works on the lock file alone.
    const lockOnly = large ? ['--package-lock-only'] : [];
    if (large) {
      const { first, packages } = registry(large);
      const app = JSON.parse(seed['package.json']);
      app.dependencies[first] = '^1.0.0';
      seed['package.json'] = json(app);
      seed['package-lock.json'] = json({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': app, ...packages } });
    }
    const { world, alice, bob } = await setUp(t, seed);
    // The lock file of main, on both branches.
    await npm(alice.clone, 'install', '--package-lock-only');
    await git(alice.clone, 'add', '-A');
    await git(alice.clone, 'commit', '--quiet', '-m', 'lock');
    await git(alice.clone, 'push', '--quiet', 'origin', 'HEAD:main');
    await git(alice.clone, 'fetch', '--quiet');
    await git(bob.clone, 'pull', '--quiet', 'origin', 'main');

    assert.equal(statSync(join(bob.clone, 'package-lock.json')).size > 200 * 1024, large > 0);
    await npm(bob.clone, 'install', './libs/zzz', ...lockOnly);
    await npm(alice.clone, 'install', `./libs/${mine}`, ...lockOnly);
    const told = await stopAfter(alice, bob, 'package-lock.json');
    const command = 'coop adopt package.json package-lock.json --from bob';
    assert.ok(told.includes(`coop: package-lock.json would not merge with bob's unmerged version. Do not edit it by hand. Now run \`${command}\` (theirs replaces yours), then your package manager's install or lock command`), told);
    if (!apart) assert.match(told, /If package\.json does not merge either, undo your change to it first and make it again after\./);
    assert.equal(/package\.json as you have it now would not merge/.test(told), !apart, told);

    if (!apart) {
      const early = await alice.coop(...command.split(' ').slice(1));
      assert.notEqual(early.code, 0);
      assert.match(early.stderr, /your version of package\.json does not merge/);
      const manifest = JSON.parse(readFileSync(join(alice.clone, 'package.json'), 'utf8'));
      delete manifest.dependencies[mine];
      writeFileSync(join(alice.clone, 'package.json'), json(manifest));
    }
    const adopt = await alice.coop(...command.split(' ').slice(1));
    assert.equal(adopt.code, 0, adopt.stderr);
    assert.match(adopt.stdout, /package-lock\.json: yours did not merge with theirs\. Run your package manager's install or lock command now/);
    await npm(alice.clone, 'install', ...(apart ? [] : [`./libs/${mine}`]), ...lockOnly);
    assert.equal((await alice.hook('Stop')).json, null, 'nothing more to say');

    const main = await mergeBoth(world, alice, bob);
    if (large) {
      const merged = readFileSync(join(main, 'package-lock.json'), 'utf8');
      for (const name of [mine, 'zzz']) assert.ok(JSON.parse(merged).packages[`node_modules/${name}`], name);
      await npm(main, 'install', ...lockOnly);
      assert.equal(readFileSync(join(main, 'package-lock.json'), 'utf8'), merged, 'npm has nothing to add to it');
      return;
    }
    await npm(main, 'ci');
    const out = await run(process.execPath, ['-p', `require('${mine}') + require('zzz')`], { cwd: main });
    assert.equal(out.stdout.trim(), `${mine}zzz`, out.stderr);
  });
}

test('go.sum: the lines of both are kept', async (t) => {
  const mod = (...lines) => `module app\n\ngo 1.22\n\nrequire (\n${lines.map((line) => `\t${line} v1.0.0\n`).join('')})\n`;
  const sum = (...lines) => lines.map((line) => `${line} v1.0.0 h1:${line}=\n`).join('');
  const { world, alice, bob } = await setUp(t, { 'go.mod': mod('m.io/m', 'n.io/n'), 'go.sum': sum('m.io/m') });
  const write = (dev, file, text) => writeFileSync(join(dev.clone, file), text);
  write(bob, 'go.mod', mod('m.io/m', 'n.io/n', 'z.io/z'));
  write(bob, 'go.sum', sum('m.io/m', 'z.io/z'));
  write(alice, 'go.mod', mod('a.io/a', 'm.io/m', 'n.io/n'));
  write(alice, 'go.sum', sum('m.io/m', 'y.io/y'));
  const told = await stopAfter(alice, bob, 'go.sum');
  assert.match(told, /`coop adopt go\.mod go\.sum --from bob`: it keeps the lines of both\. Then build, without `go mod tidy`/);
  const adopt = await alice.coop('adopt', 'go.mod', 'go.sum', '--from', 'bob');
  assert.equal(adopt.code, 0, adopt.stderr);
  const main = await mergeBoth(world, alice, bob);
  assert.deepEqual(readFileSync(join(main, 'go.sum'), 'utf8').trim().split('\n').sort(), sum('m.io/m', 'y.io/y', 'z.io/z').trim().split('\n'));
  assert.equal(readFileSync(join(main, 'go.mod'), 'utf8'), mod('a.io/a', 'm.io/m', 'n.io/n', 'z.io/z'));
});

test('what is said of a lock file: its manifests, and what to do when theirs cannot be taken', () => {
  assert.deepEqual(manifestsOf('web/yarn.lock', ['web/package.json', 'web/ui/package.json', 'api/package.json', 'web/src/a.ts']), ['web/package.json', 'web/ui/package.json']);
  assert.deepEqual(manifestsOf('pnpm-lock.yaml', ['packages/ui/package.json', 'pnpm-workspace.yaml', 'src/a.ts']), ['packages/ui/package.json', 'pnpm-workspace.yaml']);
  assert.deepEqual(manifestsOf('pnpm-lock.yaml', ['packages/ui/package.json', 'src/a.ts']), ['packages/ui/package.json']);
  for (const manifest of ['deno.json', 'deno.jsonc']) assert.deepEqual(manifestsOf('deno.lock', [manifest, 'other.txt']), [manifest]);
  const report = { path: 'uv.lock', user: 'bob', conflicts: [{ lines: [3, 9], symbols: [] }] };
  assert.match(noteTrial(report, undefined, { adopt: 'again' }), /Now run `coop adopt uv\.lock --from bob` \(theirs replaces yours\), then your package manager's install or lock command, which adds your dependencies to it\.$/);
  assert.equal(
    noteTrial(report, undefined),
    "coop: uv.lock would not merge with bob's unmerged version. Do not edit it by hand. Say in your final answer that whoever merges second installs again to write it.",
  );
  assert.equal(noteTrial(report, 1), undefined, 'said once');
  // The lock files of Swift, Nix and Pixi, each with the manifest it is written from (#678).
  for (const [lock, manifest] of [['Package.resolved', 'Package.swift'], ['flake.lock', 'flake.nix'], ['pixi.lock', 'pixi.toml']]) {
    assert.deepEqual(manifestsOf(lock, [manifest, 'other.txt']), [manifest], lock);
    assert.equal(
      noteTrial({ ...report, path: lock }, undefined, { adopt: 'again', manifests: [manifest] }),
      `coop: ${lock} would not merge with bob's unmerged version. Do not edit it by hand. Now run \`coop adopt ${manifest} ${lock} --from bob\` (theirs replaces yours), then your package manager's install or lock command, which adds your dependencies to it. If ${manifest} does not merge either, undo your change to it first and make it again after.`,
      lock,
    );
  }
});

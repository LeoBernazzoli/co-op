// #135: five people at once. The scenario of bench/tasks/five-people played once by the scripts of
// bench/five-people.mjs, which plays it in many orders; and, as `todo`, what those runs found that co-op does not
// do yet, each reduced to the few files it takes.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { chance, firstEdit, planOf, playFive, report } from '../bench/five-people.mjs';
import { madeOf } from '../packages/daemon/src/stack.ts';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const python = await run('python3', ['-c', 'import sys; sys.exit(sys.version_info < (3, 12))']).catch(() => ({ code: 1 }));
const skip = process.platform === 'win32' ? "the sample app's own tests delete a database that is still open" : python.code === 0 ? false : 'needs python3 3.12';
// The split goes first here: the orders where it comes last are what the `todo` tests below are about.
const plan = { work: 'one after another', people: ['dev-c', 'dev-d', 'dev-a', 'dev-b', 'dev-e'], batch: 1, merges: null, wholeFiles: true };

test('five people without co-op: every branch is green, and git cannot merge the five', { skip }, async () => {
  const result = await playFive(plan, { withCoop: false });
  assert.deepEqual(result.agents.map((agent) => agent.tests.ok), [true, true, true, true, true], report(result));
  assert.ok(result.clean < 5 && !result.suite.ok, report(result));
});

test('five people with co-op, one after another: five clean merges, every test of the five passes', { skip }, async () => {
  const result = await playFive(plan);
  assert.ok(result.ok && result.untouched, report(result));
});

test('a seed always gives the same order, and an edit is the first difference with a text that is there once', () => {
  assert.deepEqual({ ...planOf(7), shuffle: null }, { ...planOf(7), shuffle: null });
  assert.deepEqual(chance(3).shuffle([1, 2, 3, 4]).sort(), [1, 2, 3, 4]);
  assert.deepEqual(firstEdit('a\nb\nc\nd\n', 'a\nB\nc\nd\nE\n'), { old: 'b', new: 'B' });
  const { old, new: added } = firstEdit('x\nsame\nx\nsame\n', 'x\nsame\nx\nnew\nsame\n');
  assert.equal('x\nsame\nx\nsame\n'.replace(old, added), 'x\nsame\nx\nnew\nsame\n');
});

const TOKEN = 'five-token';
const LINES = Array.from({ length: 12 }, (_, i) => `export const n${i} = ${i};\n`).join('');

/** A relay and a developer for each name, everyone on the board and the code read. */
async function team(files, names, body) {
  const world = await makeWorld(files, names);
  const relay = await startRelay(world.dir, TOKEN);
  const devs = names.map((name) => developer(name, world.clones[name], relay, TOKEN, { COOP_SHARE_CODE: 'true' }));
  try {
    for (const dev of devs) await dev.hook('SessionStart');
    await waitFor(async () => (await devs[0].who()).peers.length === names.length - 1, { what: 'everyone on the board' });
    for (const dev of devs) await waitFor(async () => (await dev.who()).graph.indexed >= Object.keys(files).length, { what: 'the code graph' });
    await body(devs);
  } finally {
    for (const dev of devs) await dev.stop();
    await relay.stop();
    world.cleanup();
  }
}

/** `dev` writes these files, an hour ago, and `others` know. */
async function wrote(dev, files, others) {
  const then = new Date(Date.now() - 3_600_000);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dev.clone, path)), { recursive: true });
    writeFileSync(join(dev.clone, path), text);
    utimesSync(join(dev.clone, path), then, then);
  }
  await dev.who();
  for (const other of others) {
    await waitFor(async () => {
      const lights = (await other.who()).peers.find((peer) => peer.user === dev.name)?.lights ?? [];
      return Object.keys(files).every((path) => lights.some((light) => light.path === path));
    }, { what: `${other.name} to see what ${dev.name} wrote` });
  }
}

test('a file removed with rm while a teammate changes it: the note says how to keep both', async () => {
  await team({ 'src/cli.ts': LINES }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(bob, { 'src/cli.ts': LINES.replace('n5 = 5', 'n5 = 50') }, [ann]);
    rmSync(join(ann.clone, 'src/cli.ts'));
    const said = await waitFor(async () => {
      const { json } = await ann.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'rm src/cli.ts' } });
      return /you deleted src\/cli\.ts, which bob is changing.*/s.exec(json?.hookSpecificOutput?.additionalContext ?? '')?.[0];
    }, { what: 'the note about the deleted file' });
    assert.match(said, /coop adopt --all --from bob/);
  });
});

test('of a file deleted here, main has only what was taken: in any order, and not when a line more was added or removed', () => {
  const [bob, cleo] = [LINES.replace('n2 = 2;', 'n2 = 2;\nbob();'), LINES.replace('n2 = 2;', 'n2 = 2;\ncleo();')];
  const main = LINES.replace('n2 = 2;', 'n2 = 2;\ncleo();\n\nbob();');
  assert.equal(madeOf(LINES, [bob, cleo], main), true);
  assert.equal(madeOf(LINES, [bob], main), false);
  assert.equal(madeOf(LINES, [bob, cleo], `${main}dave();\n`), false);
  assert.equal(madeOf(LINES, [bob, cleo], main.replace('export const n9 = 9;\n', '')), false);
  assert.equal(madeOf(LINES, [bob, cleo], null), false);
});

test('the end of a turn on top of a teammate who changed many files: a third one whose new file no longer fits is still named', async () => {
  const fee = 'export function fee(days: number): number {\n  return days * 2;\n}\n';
  const many = Array.from({ length: 12 }, (_, i) => `src/part${i}.ts`);
  await team({ 'src/fee.ts': fee, ...Object.fromEntries(many.map((path) => [path, LINES])) }, ['ann', 'bob', 'cleo'], async ([ann, bob, cleo]) => {
    await wrote(bob, { 'src/bill.ts': "import { fee } from './fee';\n\nexport const bill = fee(3);\n" }, [ann]);
    await wrote(cleo, Object.fromEntries(many.map((path) => [path, LINES.replace('n5 = 5', 'n5 = 50')])), [ann]);
    const taken = await ann.coop('adopt', '--all', '--from', 'cleo');
    assert.equal(taken.code, 0, taken.stderr);
    writeFileSync(join(ann.clone, 'src/fee.ts'), fee.replace('days: number', 'days: number, rate: number').replace('* 2', '* rate'));
    await ann.hook('PostToolUse', { tool: 'Edit', file: 'src/fee.ts', toolInput: { old_string: 'days: number', new_string: 'days: number, rate: number' } });
    const { json } = await ann.hook('Stop');
    assert.match(json?.reason ?? 'not held', /bob's unmerged src\/bill\.ts uses `fee` without `rate`/);
  });
});

test('coop restack when this branch deleted a file that main changed: it says what to do about a file, not about lines', async () => {
  await team({ 'src/cli.ts': LINES, 'src/a.ts': LINES }, ['ann', 'bob', 'cleo'], async ([ann, bob, cleo]) => {
    await wrote(bob, { 'src/a.ts': LINES.replace('n5 = 5', 'n5 = 50') }, [ann]);
    await wrote(cleo, { 'src/cli.ts': LINES.replace('n5 = 5', 'n5 = 50') }, [ann]);
    const taken = await ann.coop('adopt', '--all', '--from', 'bob');
    assert.equal(taken.code, 0, taken.stderr);
    rmSync(join(ann.clone, 'src/cli.ts'));
    await git(ann.clone, 'commit', '--quiet', '-am', 'split');
    for (const dev of [bob, cleo]) {
      await git(dev.clone, 'commit', '--quiet', '-am', dev.name);
      await git(dev.clone, 'pull', '--quiet', '--no-rebase', '--no-edit', 'origin', 'main');
      await git(dev.clone, 'push', '--quiet', 'origin', 'HEAD:main');
    }
    await git(ann.clone, 'fetch', '--quiet');
    const { code, stderr } = await ann.coop('restack');
    assert.equal(code, 1);
    assert.match(stderr, /src\/cli\.ts: 1 conflict/);
    assert.match(stderr, /deleted/);
    assert.doesNotMatch(stderr, /leaves those lines alone/);
    // What it says, done to the letter.
    const [, base] = /git diff (\w+) origin\/main -- src\/cli\.ts\./.exec(stderr);
    assert.match(await git(ann.clone, 'diff', base, 'origin/main', '--', 'src/cli.ts'), /\+export const n5 = 50;/);
    await git(ann.clone, 'checkout', '--quiet', 'origin/main', '--', 'src/cli.ts');
    await git(ann.clone, 'commit', '--quiet', '-m', 'back');
    const again = await ann.coop('restack');
    assert.equal(again.code, 0, again.stderr);
    await git(ann.clone, 'rm', '--quiet', 'src/cli.ts');
    await git(ann.clone, 'commit', '--quiet', '-m', 'split');
    await git(ann.clone, 'push', '--quiet', 'origin', 'HEAD:main');
  });
});

test('a file deleted here that two teammates change: it is built on both, and merges after either and after both', async () => {
  await team({ 'src/cli.ts': LINES, 'src/a.ts': LINES }, ['ann', 'bob', 'cleo'], async ([ann, bob, cleo]) => {
    await wrote(bob, { 'src/cli.ts': LINES.replace('n2 = 2', 'n2 = 20') }, [ann]);
    await wrote(cleo, { 'src/cli.ts': LINES.replace('n8 = 8', 'n8 = 80') }, [ann]);
    rmSync(join(ann.clone, 'src/cli.ts'));
    for (const from of ['bob', 'cleo']) {
      const { code, stdout, stderr } = await ann.coop('adopt', '--all', '--from', from);
      assert.equal(code, 0, stderr);
      assert.match(stdout, /src\/cli\.ts +you deleted or moved it/);
    }
    // Taken again when one of them moves: the other stays.
    await wrote(bob, { 'src/cli.ts': LINES.replace('n2 = 2', 'n2 = 21') }, [ann]);
    await waitFor(async () => (await ann.coop('show', 'src/cli.ts', '--from', 'bob')).stdout.includes('n2 = 21'), { what: "bob's latest" });
    assert.equal((await ann.coop('adopt', '--all', '--from', 'bob')).code, 0);
    assert.match((await ann.coop('stack')).stdout, /bob's unmerged work[^]*src\/cli\.ts[^]*cleo's unmerged work[^]*src\/cli\.ts/);
    assert.match((await ann.coop('merge-check', 'src/cli.ts')).stdout, /bob's unmerged version: merges cleanly[^]*cleo's unmerged version: merges cleanly/);
    await git(ann.clone, 'commit', '--quiet', '-am', 'split');
    for (const dev of [cleo, bob]) {
      await git(dev.clone, 'commit', '--quiet', '-am', dev.name);
      await git(dev.clone, 'pull', '--quiet', '--no-rebase', '--no-edit', 'origin', 'main');
      await git(dev.clone, 'push', '--quiet', 'origin', 'HEAD:main');
      await git(ann.clone, 'fetch', '--quiet');
      const { code, stdout, stderr } = await ann.coop('restack');
      assert.equal(code, 0, `after ${dev.name}: ${stderr}`);
      assert.match(stdout, /src\/cli\.ts: changed by .*deleted or moved on your branch/);
    }
    assert.equal(await git(ann.clone, 'ls-files', 'src/cli.ts'), '');
  });
});

test('merged after a branch that was built on it and deleted one of its files: restack keeps the deletion and says what to check', async () => {
  await team({ 'src/cli.ts': LINES, 'src/a.ts': LINES }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(bob, { 'src/cli.ts': LINES.replace('n5 = 5', 'n5 = 50'), 'src/a.ts': LINES.replace('n5 = 5', 'n5 = 50') }, [ann]);
    rmSync(join(ann.clone, 'src/cli.ts'));
    assert.equal((await ann.coop('adopt', '--all', '--from', 'bob')).code, 0);
    writeFileSync(join(ann.clone, 'src/split.ts'), LINES.replace('n5 = 5', 'n5 = 50'));
    await waitFor(async () => /src\/cli\.ts/.test((await bob.coop('stack')).stdout), { what: 'bob to know that ann built on his work' });
    await git(ann.clone, 'add', '-A');
    for (const dev of [ann, bob]) await git(dev.clone, 'commit', '--quiet', '-am', dev.name);
    await git(ann.clone, 'push', '--quiet', 'origin', 'HEAD:main');
    await git(bob.clone, 'fetch', '--quiet');
    const { code, stdout, stderr } = await bob.coop('restack');
    assert.equal(code, 0, stderr);
    assert.match(stdout, /src\/cli\.ts +given to ann: deleted on origin\/main after it was taken/);
    const [, from, to] = /git diff (\w+) (HEAD\^) -- src\/cli\.ts\./.exec(stdout);
    assert.match(await git(bob.clone, 'diff', from, to, '--', 'src/cli.ts'), /\+export const n5 = 50;/);
  });
});

test('coop restack on the branch a teammate built on: it goes first, and is not told to wait for theirs', async () => {
  await team({ 'src/a.ts': LINES, 'src/b.ts': LINES }, ['ann', 'bob', 'cleo'], async ([ann, bob, cleo]) => {
    await wrote(bob, { 'src/a.ts': LINES.replace('n5 = 5', 'n5 = 50') }, [ann]);
    const taken = await ann.coop('adopt', '--all', '--from', 'bob');
    assert.equal(taken.code, 0, taken.stderr);
    writeFileSync(join(cleo.clone, 'src/b.ts'), LINES.replace('n1 = 1', 'n1 = 10'));
    for (const dev of [bob, cleo]) await git(dev.clone, 'commit', '--quiet', '-am', dev.name);
    await git(cleo.clone, 'push', '--quiet', 'origin', 'HEAD:main');
    await waitFor(async () => /ann/.test((await bob.coop('stack')).stdout), { what: 'bob to know that ann built on his work' });
    await git(bob.clone, 'fetch', '--quiet');
    const { stdout, stderr } = await bob.coop('restack');
    assert.doesNotMatch(stdout + stderr, /The other branch goes first/);
    assert.match(stderr, /Your branch goes first/);
    // And to the one on top, that it waits.
    await git(ann.clone, 'commit', '--quiet', '-am', 'ann');
    await git(ann.clone, 'fetch', '--quiet');
    assert.match((await ann.coop('restack')).stderr, /The other branch goes first/);
  });
});

test('coop adopt that leaves out a file here from another teammate: it names the new files that do not work without it', { todo: 'it lists the file as "not taken"; nothing says that the new file taken next to it needs it, and the hold at the end of a turn blames "still mid-change"' }, async () => {
  await team({ 'src/a.ts': LINES }, ['ann', 'bob', 'cleo'], async ([ann, bob, cleo]) => {
    await wrote(cleo, { 'src/a.ts': LINES.replace('n1 = 1', 'n1 = 10') }, [ann]);
    await wrote(bob, { 'src/a.ts': `${LINES}export const extra = 1;\n`, 'src/new.ts': "import { extra } from './a';\n\nexport const twice = extra * 2;\n" }, [ann]);
    for (const from of ['cleo', 'bob']) {
      const { code, stdout, stderr } = await ann.coop('adopt', '--all', '--from', from);
      assert.equal(code, 0, stderr);
      if (from === 'cleo') continue;
      assert.match(stdout, /not taken: src\/a\.ts \(is here as cleo's version/);
      assert.match(stdout, /src\/new\.ts.*`?extra`?/);
    }
  });
});

test('an edit on top of a teammate\'s version that would conflict with a third one once restacked is stopped', async () => {
  const before = 'one()\ntwo()\n\nlast()\nend()\n';
  await team({ 'src/a.ts': before }, ['ann', 'bob', 'cleo'], async ([ann, bob, cleo]) => {
    await wrote(bob, { 'src/a.ts': before.replace('two()', 'two(2)') }, [ann]);
    await wrote(cleo, { 'src/a.ts': before.replace('last()', 'cleo()\n\nlast()') }, [ann]);
    const taken = await ann.coop('adopt', '--all', '--from', 'bob');
    assert.equal(taken.code, 0, taken.stderr);
    const { json } = await ann.hook('PreToolUse', { tool: 'Edit', file: 'src/a.ts', toolInput: { old_string: 'last()', new_string: 'ann()\n\nlast()' } });
    // What happens at the merge, after the two others are on main.
    writeFileSync(join(ann.clone, 'src/a.ts'), before.replace('two()', 'two(2)').replace('last()', 'ann()\n\nlast()'));
    await git(ann.clone, 'commit', '--quiet', '-am', 'ann');
    for (const dev of [bob, cleo]) {
      await git(dev.clone, 'commit', '--quiet', '-am', dev.name);
      await git(dev.clone, 'pull', '--quiet', '--no-rebase', '--no-edit', 'origin', 'main');
      await git(dev.clone, 'push', '--quiet', 'origin', 'HEAD:main');
    }
    await git(ann.clone, 'fetch', '--quiet');
    assert.match((await ann.coop('restack')).stderr, /src\/a\.ts: 1 conflict/, 'the restack conflicts');
    assert.equal(json?.hookSpecificOutput?.permissionDecision, 'deny', json?.hookSpecificOutput?.additionalContext);
  });
});

test('two people on top of different versions of a teammate\'s new file, changing lines far apart: no conflict is reported', { todo: 'main has no version of the file, and only the same taken version counts as a common base: everything that differs is called a conflict' }, async () => {
  await team({ 'src/a.ts': LINES }, ['ann', 'bob', 'cleo'], async ([ann, bob, cleo]) => {
    const has = (dev, from, text) => waitFor(async () => (await dev.coop('show', 'src/new.ts', '--from', from)).stdout.includes(text), { what: `${dev.name} to see ${text} from ${from}` });
    await wrote(cleo, { 'src/new.ts': LINES }, [ann]);
    assert.equal((await ann.coop('adopt', '--all', '--from', 'cleo')).code, 0);
    const later = LINES.replace('n11 = 11', 'n11 = 110');
    await wrote(cleo, { 'src/new.ts': later }, [bob]);
    await has(bob, 'cleo', 'n11 = 110');
    assert.equal((await bob.coop('adopt', '--all', '--from', 'cleo')).code, 0);
    await wrote(bob, { 'src/new.ts': later.replace('n8 = 8', 'n8 = 80') }, [ann]);
    await has(ann, 'bob', 'n8 = 80');
    writeFileSync(join(ann.clone, 'src/new.ts'), LINES.replace('n1 = 1;', 'n1 = 10;'));
    assert.match((await ann.coop('merge-check', 'src/new.ts')).stdout, /with bob's unmerged version: merges cleanly/);
  });
});

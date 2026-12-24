// #236: the teammate a branch is built on adds a test afterwards, and it uses what this branch changed. git merges
// the two, and a test in it fails: in the second run with five agents nobody was told of such a test.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';
import { put } from './restructure.mjs';

const PARSER = 'shed/cli/parser.py';
const TEST = 'tests/test_command.py';
const parser = (names) => `def build_parser():\n    return [\n${names.map((name) => `        "${name}",\n`).join('')}    ]\n\n\ndef version():\n    return 1\n`;
const listed = (from, names) => `from ${from} import build_parser\n\nCOMMANDS = {${names.map((name) => `"${name}"`).join(', ')}}\n\n\ndef test_every_command():\n    assert set(build_parser()) == COMMANDS\n`;
const FILES = {
  'shed/__init__.py': '',
  'shed/cli/__init__.py': 'from shed.cli.parser import build_parser, version\n',
  [PARSER]: parser(['seed', 'lend', 'renew']),
  'web/Bar.tsx': 'export default function Bar() {\n  return <b>bar</b>;\n}\n\nexport const size = 1;\n',
  'README.md': 'shed\n',
};

/** Everyone but bob builds on what bob has: a line in the README. */
async function onTopOfBob(t, others, extra = {}) {
  const names = ['bob', ...others];
  const world = await makeWorld({ ...FILES, ...extra }, names);
  const relay = await startRelay(world.dir, 'added');
  const devs = names.map((name) => developer(name, world.clones[name], relay, 'added', { COOP_SHARE_CODE: 'true' }));
  t.after(async () => {
    await Promise.allSettled(devs.map((dev) => dev.stop()));
    await relay.stop();
    world.cleanup();
  });
  for (const dev of devs) await dev.hook('SessionStart');
  const write = async (dev, files) => {
    for (const [path, text] of Object.entries(files)) put(dev.clone, path, text);
    await dev.hook('PostToolUse', { tool: 'Bash' });
    const mine = (await dev.who()).own.filter((light) => light.path in files);
    for (const other of devs.filter((one) => one !== dev)) {
      await waitFor(async () => {
        const seen = (await other.who()).peers.find((peer) => peer.user === dev.name)?.lights ?? [];
        return mine.every((light) => seen.some((at) => at.path === light.path && at.touchedAt >= light.touchedAt - 2));
      }, { what: `${other.name} to see what ${dev.name} wrote` });
    }
  };
  const adopt = async (dev, from) => {
    const { code, stderr } = await dev.coop('adopt', '--all', '--from', from);
    assert.equal(code, 0, stderr);
    await dev.hook('PostToolUse', { tool: 'Bash' });
  };
  await write(devs[0], { 'README.md': 'shed, split\n' });
  for (const dev of devs.slice(1)) {
    await waitFor(async () => (await dev.who()).graph.indexed >= 4, { what: 'the code graph' });
    await adopt(dev, 'bob');
  }
  const stop = async (dev, session) => (await dev.hook('Stop', { session })).json?.reason ?? '';
  return { devs, write, adopt, stop };
}

test('a new test of his that uses what she changed, through the package: held once, with the file, the name and the way out', async (t) => {
  const { devs: [bob, alice], write, adopt, stop } = await onTopOfBob(t, ['alice']);
  await write(alice, { [PARSER]: parser(['seed', 'lend', 'renew', 'label']) });
  assert.equal(await stop(alice), '', 'nothing of his is new');
  // The rest of the package and another name of the same file are nothing she changed.
  await write(bob, { 'tests/test_version.py': 'from shed.cli import version\n\n\ndef test_version():\n    assert version() == 1\n', 'shed/other.py': listed('shed.cli', []) });
  assert.equal(await stop(alice), '', 'a test of nothing she changed, and a file that is no test and still fits');

  await write(bob, { [TEST]: listed('shed.cli', ['seed', 'lend', 'renew']) });
  const held = await stop(alice);
  assert.match(held, /^coop: you are about to finish, and bob, whose work your branch is built on, has added a test that is not here and uses what you changed: tests\/test_command\.py \(uses `build_parser` of shed\/cli\/parser\.py\)\. .*`coop adopt --all --from bob`.*Then run the tests/);
  assert.doesNotMatch(held, /test_version|other\.py|\n/);
  assert.equal(await stop(alice), '', 'held once');
  await write(bob, { [TEST]: listed('shed.cli', ['seed', 'lend', 'renew']) + '# more\n', 'tests/test_more.py': listed('shed.cli.parser', ['seed']) });
  assert.equal(await stop(alice), '', 'once for each teammate, not for each version or file');

  await adopt(alice, 'bob');
  assert.equal(await stop(alice, 'later'), '', 'the files are here');
});

test('a test he only moved is no new one, also with its imports fitted, renamed, or taken from him before: no hold, and the next really new one is told', async (t) => {
  const old = (from) => `${from}\n\n\ndef test_first():\n    assert build_parser()[0] == "seed"\n\n\ndef test_last():\n    assert build_parser()[-1] == "renew"\n`;
  const plain = old('from shed.cli import build_parser');
  const { devs: [bob, alice], write, adopt, stop } = await onTopOfBob(t, ['alice'], { 'tests/test_old.py': plain, 'tests/test_ends.py': plain.replaceAll('build_parser()', 'list(build_parser())') });
  const his = plain.replace('test_first', 'test_start').replace('test_last', 'test_end').replaceAll('assert ', 'assert "" != ');
  await write(bob, { 'tests/test_his.py': his });
  await adopt(alice, 'bob');
  await write(alice, { [PARSER]: parser(['seed', 'label', 'lend', 'renew']) });
  const move = async (from, to, text) => {
    rmSync(join(bob.clone, from));
    await write(bob, { [to]: text });
    await waitFor(async () => {
      const lights = (await alice.who()).peers.find((peer) => peer.user === 'bob').lights;
      const mine = (await bob.who()).own;
      return lights.some((light) => light.path === from) === mine.some((light) => light.path === from) && lights.some((light) => light.path === to);
    }, { what: 'alice to see the move' });
  };
  await move('tests/test_old.py', 'tests/unit/test_old.py', plain);
  assert.equal(await stop(alice), '', 'moved as it was');
  await move('tests/test_ends.py', 'tests/unit/test_both_ends.py', plain.replaceAll('build_parser()', 'list(build_parser())').replace('from shed.cli import', 'from shed.cli.parser import'));
  assert.equal(await stop(alice), '', 'moved and renamed, with its import changed');
  await move('tests/test_his.py', 'tests/unit/test_his.py', his);
  assert.equal(await stop(alice), '', 'one of his that she has already');

  await write(bob, { [TEST]: listed('shed.cli', ['seed', 'lend', 'renew']) });
  const held = await stop(alice);
  assert.match(held, /has added a test that is not here and uses what you changed: tests\/test_command\.py \(/);
  assert.doesNotMatch(held, /unit/);
});

test('of what a new test uses, three files are named', async (t) => {
  const names = ['a', 'b', 'c', 'd', 'e'];
  const module = (name, value) => `def f_${name}():\n    return ${value}\n`;
  const { devs: [bob, alice], write, stop } = await onTopOfBob(t, ['alice'], Object.fromEntries(names.map((name) => [`shed/${name}.py`, module(name, 1)])));
  await write(alice, Object.fromEntries(names.map((name) => [`shed/${name}.py`, module(name, 2)])));
  await write(bob, { 'tests/test_all.py': `${names.map((name) => `from shed.${name} import f_${name}\n`).join('')}\n\ndef test_all():\n    assert f_a() == 1\n` });
  assert.match(await stop(alice), /tests\/test_all\.py \(uses `f_a` of shed\/a\.py, `f_b` of shed\/b\.py, `f_c` of shed\/c\.py and 2 more\)\. /);
});

test('many new tests are one hold with three names; a default import counts; a branch not built on his is left alone', async (t) => {
  const { devs: [bob, alice, carol], write, stop } = await onTopOfBob(t, ['alice', 'carol']);
  assert.equal((await carol.coop('adopt', '--drop', '--all')).code, 0);
  put(carol.clone, 'README.md', 'shed\n');
  const mine = { 'web/Bar.tsx': FILES['web/Bar.tsx'].replace('<b>bar</b>', '<i>bar</i>') };
  await write(alice, mine);
  await write(carol, mine);
  await write(bob, Object.fromEntries(['A', 'B', 'C', 'D', 'E'].map((name) => [`web/${name}.test.tsx`, `import Bar from './Bar';\nexport const ${name} = () => <Bar />;\n`])));
  assert.match(await stop(alice), /has added tests that are not here and use what you changed: web\/A\.test\.tsx \(uses `Bar` of web\/Bar\.tsx\); web\/B\.test\.tsx \([^)]*\); web\/C\.test\.tsx \([^)]*\) and 2 more\. /);
  assert.equal(await stop(carol), '');
});

test('the next one, who edited the same line of that test, is where the held one is led: built one on the other, all merge clean', async (t) => {
  const { devs: [bob, alice, carol], write, adopt, stop } = await onTopOfBob(t, ['alice', 'carol']);
  await write(alice, { [PARSER]: parser(['seed', 'label', 'lend', 'renew']) });
  await write(bob, { [TEST]: listed('shed.cli.parser', ['seed', 'lend', 'renew']) });
  await adopt(carol, 'bob');
  await write(carol, { [PARSER]: parser(['seed', 'lend', 'renew', 'statement']), [TEST]: listed('shed.cli.parser', ['seed', 'lend', 'renew', 'statement']) });

  assert.match(await stop(alice), /tests\/test_command\.py/);
  await adopt(alice, 'bob');
  const edit = { old_string: '"seed", ', new_string: '"seed", "label", ' };
  const denied = (await alice.hook('PreToolUse', { tool: 'Edit', file: TEST, toolInput: edit })).json?.hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(denied, /carol.*no placement of this edit merges.*coop adopt --all --from carol/s);
  await adopt(alice, 'carol');
  await write(alice, { [TEST]: readFileSync(join(alice.clone, TEST), 'utf8').replace(edit.old_string, edit.new_string) });
  assert.equal(await stop(alice), '');

  for (const dev of [bob, carol, alice]) {
    await git(dev.clone, 'add', '-A');
    await git(dev.clone, 'commit', '-qm', dev.name);
    await git(dev.clone, 'fetch', '-q', 'origin');
    if (dev !== bob) assert.equal(JSON.parse((await dev.coop('restack', '--json')).stdout).status, 'done');
    await git(dev.clone, 'push', '-q', 'origin', 'HEAD:main');
  }
  assert.equal(readFileSync(join(alice.clone, TEST), 'utf8'), listed('shed.cli.parser', ['seed', 'label', 'lend', 'renew', 'statement']));
  assert.equal(readFileSync(join(alice.clone, PARSER), 'utf8'), parser(['seed', 'label', 'lend', 'renew', 'statement']));
});

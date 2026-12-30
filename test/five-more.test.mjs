// #135, #202, #600: merges that git makes cleanly and that do not build, found by the scripted runs of bench/tasks/five-people-ts
// and five-people-go, each reduced to the few files it takes.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';
import { setup } from './many-people.mjs';

const TOKEN = 'five-token';

/** A relay and a developer for each name, everyone on the board and the code read. */
async function team(files, names, body) {
  const world = await makeWorld(files, names);
  const relay = await startRelay(world.dir, TOKEN);
  const devs = names.map((name) => developer(name, world.clones[name], relay, TOKEN, { COOP_SHARE_CODE: 'true' }));
  const patience = { timeoutMs: 30_000 };
  try {
    for (const dev of devs) await dev.hook('SessionStart');
    await waitFor(async () => (await devs[0].who()).peers.length === names.length - 1, { ...patience, what: 'everyone on the board' });
    for (const dev of devs) await waitFor(async () => (await dev.who()).graph.indexed >= Object.keys(files).filter((path) => /\.(ts|go)$/.test(path)).length, { ...patience, what: 'the code graph' });
    await body(devs);
  } finally {
    for (const dev of devs) await dev.stop();
    await relay.stop();
    world.cleanup();
  }
}

/** `dev` writes these files, an hour ago or `ago` ms, or takes them away (null), and `others` know. */
async function wrote(dev, files, others, ago = 3_600_000) {
  const then = new Date(Date.now() - ago);
  for (const [path, text] of Object.entries(files)) {
    if (text === null) {
      rmSync(join(dev.clone, path));
      continue;
    }
    mkdirSync(dirname(join(dev.clone, path)), { recursive: true });
    writeFileSync(join(dev.clone, path), text);
    utimesSync(join(dev.clone, path), then, then);
  }
  await dev.who();
  for (const other of others) {
    await waitFor(async () => {
      const lights = (await other.who()).peers.find((peer) => peer.user === dev.name)?.lights ?? [];
      return Object.keys(files).every((path) => lights.some((light) => light.path === path && (files[path] === null || Math.abs(light.touchedAt - then) < 1000)));
    }, { timeoutMs: 30_000, what: `${other.name} to see what ${dev.name} wrote` });
  }
}

/** Writes a file as an agent does, then ends the turn: everything co-op said on the way. */
async function writes(dev, file, content) {
  const call = { tool: 'Write', file, toolInput: { content } };
  const before = (await dev.hook('PreToolUse', call)).json?.hookSpecificOutput;
  mkdirSync(dirname(join(dev.clone, file)), { recursive: true });
  writeFileSync(join(dev.clone, file), content);
  const after = (await dev.hook('PostToolUse', call)).json?.hookSpecificOutput;
  const stop = (await dev.hook('Stop')).json;
  return [before?.permissionDecisionReason, before?.additionalContext, after?.additionalContext, stop?.reason].filter(Boolean).join('\n');
}

const GO = {
  'go.mod': 'module shop\n\ngo 1.24\n',
  'cli/cli.go': 'package cli\n\n// Run runs a command.\nfunc Run() string {\n\treturn "run"\n}\n',
  'cli/stock.go': 'package cli\n\n// Low says what is low.\nfunc Low() string {\n\treturn "low"\n}\n',
};
const CENTS = '\nfunc cents(n int) int {\n\treturn n / 100\n}\n';

test('Go: two people declare the same function in two files of one package, which merges and does not build', async () => {
  await team(GO, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(ann, { 'cli/cli.go': GO['cli/cli.go'] + CENTS }, [bob]);
    assert.match(await writes(bob, 'cli/stock.go', GO['cli/stock.go'] + CENTS), /`cents`/);
  });
});

const DATES = 'export function today(): string {\n  return new Date().toISOString();\n}\n\nexport function tomorrow(): string {\n  return today();\n}\n\nexport function later(): string {\n  return tomorrow();\n}\n';
const DAYS = 'export function daysBetween(a: string, b: string): number {\n  return Date.parse(b) - Date.parse(a);\n}\n';

test('TypeScript: two people add the same function at two places of one file, which merges and does not build', async () => {
  await team({ 'src/dates.ts': DATES }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(ann, { 'src/dates.ts': `${DAYS}\n${DATES}` }, [bob]);
    assert.match(await writes(bob, 'src/dates.ts', `${DATES}\n${DAYS}`), /daysBetween.*(twice|also|already|both)/s);
  });
});

const LINE = 'export interface Line {\n  sku: string;\n  total: number;\n}\n';

test('TypeScript: a type gains a required field while a teammate writes a value of it by hand', async () => {
  await team({ 'src/line.ts': LINE }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(ann, { 'src/line.ts': LINE.replace('  total', '  origin: string;\n  total') }, [bob]);
    assert.match(await writes(bob, 'src/sample.ts', "import type { Line } from './line';\n\nexport const sample: Line = { sku: 'a', total: 1 };\n"), /`origin`/);
  });
});

const ROW = 'package report\n\n// Row is a line of the report.\ntype Row struct {\n\tSKU   string\n\tTotal int\n}\n';

test('Go: a struct gains a field while a teammate writes a value of it without field names', async () => {
  await team({ 'go.mod': GO['go.mod'], 'report/row.go': ROW }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(ann, { 'report/row.go': ROW.replace('Total int\n', 'Total int\n\tSupplier string\n') }, [bob]);
    assert.match(await writes(bob, 'report/sample.go', 'package report\n\n// Sample is a line for the tests.\nvar Sample = Row{"a", 1}\n'), /`?Supplier`?/);
  });
});

const REPORT = 'package report\n\n// Low is what is low.\nfunc Low() int {\n\treturn 1\n}\n\n// Value is what it is worth.\nfunc Value() int {\n\treturn 2\n}\n';
const CALLER = 'package cli\n\nimport "shop/report"\n\n// Low prints what is low.\nfunc Low() int {\n\treturn report.Low()\n}\n\n// First is here to keep two changes apart.\nfunc First() int {\n\treturn 1\n}\n';

test('Go: coop restack after renaming a package says that main has a new call by the old name, in a file both changed', async () => {
  await team({ 'go.mod': GO['go.mod'], 'report/report.go': REPORT, 'cli/stock.go': CALLER, 'cli/cli.go': GO['cli/cli.go'] }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(bob, { 'cli/cli.go': GO['cli/cli.go'].replace('"run"', '"ran"') }, [ann]);
    assert.equal((await ann.coop('adopt', '--all', '--from', 'bob')).code, 0);
    await wrote(ann, { 'reports/report.go': REPORT.replace('package report', 'package reports'), 'cli/stock.go': CALLER.replace('shop/report', 'shop/reports').replace('report.Low', 'reports.Low') }, [bob]);
    rmSync(join(ann.clone, 'report'), { recursive: true });
    await wrote(bob, { 'cli/stock.go': `${CALLER}\n// Value prints what it is worth.\nfunc Value() int {\n\treturn report.Value()\n}\n` }, []);
    for (const dev of [ann, bob]) {
      await git(dev.clone, 'add', '-A');
      await git(dev.clone, 'commit', '--quiet', '-m', dev.name);
    }
    await git(bob.clone, 'push', '--quiet', 'origin', 'HEAD:main');
    await git(ann.clone, 'fetch', '--quiet');
    const { code, stdout, stderr } = await ann.coop('restack');
    assert.match(stdout, /merged origin\/main/, `${code} ${stderr}`);
    assert.match(stdout, /cli\/stock\.go[^\n]*report/);
  });
});

/** What co-op says of a name added twice, or of an import that is gone; the rest is of no interest here. */
const twice = (text) => text.split('\n').filter((line) => /declared twice/.test(line)).join('\n');

test('Go: what a package may declare more than once is not told, and what moved is not either', async () => {
  const files = {
    ...GO,
    'cli/money.go': `package cli\n${CENTS}`,
    'cmd/a/a.go': 'package main\n\nfunc main() {}\n',
  };
  await team(files, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(ann, {
      'cli/cli.go': `${GO['cli/cli.go']}\nfunc init() {}\n\nvar _ = Run()\n\ntype a struct{}\n\nfunc (a) name() {}\n\nfunc root() {}\n\ntype T struct{ A int }\n`,
      'cli/open_linux.go': 'package cli\n\nfunc open() {}\n',
      'cli/tagged.go': '//go:build extra\n\npackage cli\n\nfunc extra() {}\n',
      'cli/ann_test.go': 'package cli_test\n\nfunc helper() {}\n',
      'cmd/a/more.go': 'package main\n\nfunc main() {}\n\nfunc run() {}\n',
      // `cents` goes from money.go to coins.go.
      'cli/money.go': 'package cli\n',
      'cli/coins.go': `package cli\n${CENTS}`,
      'cli/testdata/x.go': 'package cli\n\nfunc fixture() {}\n',
    }, [bob]);
    const quiet = {
      'cli/stock.go': `${GO['cli/stock.go']}\nfunc init() {}\n\nvar _ = Low()\n\ntype b struct{}\n\nfunc (b) name() {}\n`,
      'cli/open_windows.go': 'package cli\n\nfunc open() {}\n',
      'cli/plain.go': '//go:build !extra\n\npackage cli\n\nfunc extra() {}\n',
      'cli/bob_test.go': 'package cli\n\nfunc helper() {}\n',
      'cmd/a/other.go': 'package main\n\nfunc main() {}\n\nfunc run() {}\n',
      'cli/money.go': `${files['cli/money.go']}\nfunc euros() {}\n`,
      'cli/testdata/y.go': 'package cli\n\nfunc fixture() {}\n',
    };
    for (const [path, text] of Object.entries(quiet)) assert.equal(twice(await writes(bob, path, text)), '', path);
    const told = await writes(bob, 'cli/ways.go', 'package cli\n\nfunc root() {}\n\nfunc mine() {}\n\ntype T struct{ A int }\n');
    assert.match(told, /cli\/ways\.go adds `root`, `T`, and ann's unmerged cli\/cli\.go adds them too, in the same package/);
    assert.equal(twice(await writes(bob, 'cli/ways.go', 'package cli\n\nfunc root() {}\n')), '', 'said once');
  });
});

for (const how of ['adopted', 'pulled']) {
  test(`Go: what a teammate only moved of the code they ${how} from here is not declared twice, what they add is`, async () => {
    await team(GO, ['ann', 'bob'], async ([ann, bob]) => {
      const mine = `${GO['cli/cli.go']}\nfunc euros() {}\n${CENTS}`;
      const money = 'package cli\n\nfunc pounds() {}\n';
      await wrote(ann, { 'cli/cli.go': mine, 'cli/money.go': money }, [bob]);
      if (how === 'adopted') assert.equal((await bob.coop('adopt', '--all', '--from', 'ann')).code, 0);
      else {
        await git(ann.clone, 'add', '-A');
        await git(ann.clone, 'commit', '--quiet', '-m', 'ann');
        await git(ann.clone, 'push', '--quiet', 'origin', 'HEAD');
        await git(bob.clone, 'pull', '--quiet', '--ff-only', 'origin', 'feat/ann');
      }
      // One function to a new file, and a whole file to another name.
      rmSync(join(bob.clone, 'cli/money.go'));
      await wrote(bob, { 'cli/cli.go': mine.replace(CENTS, ''), 'cli/coins.go': `package cli\n${CENTS}\nfunc yen() {}\n`, 'cli/pounds.go': money }, [ann]);
      const more = mine.replace('"run"', '"ran"');
      assert.equal(twice(await writes(ann, 'cli/cli.go', more)), '');
      assert.equal(twice(await writes(ann, 'cli/money.go', `${money}\nfunc pence() {}\n`)), '');
      // Moved here too, within the file: the merge has it at the new place, and in theirs.
      assert.match(twice(await writes(ann, 'cli/cli.go', mine.replace(CENTS, '').replace('package cli\n', `package cli\n${CENTS}`))), /cli\/cli\.go adds `cents`, and bob's unmerged cli\/coins\.go adds it too/);
      assert.match(twice(await writes(ann, 'cli/cli.go', `${more}\nfunc yen() {}\n`)), /cli\/cli\.go adds `yen`, and bob's unmerged cli\/coins\.go adds it too/);
    });
  });
}

test('TypeScript: overloads, declarations that merge, and a type and a value of one name are not told; an import written twice is', async () => {
  await team({ 'src/dates.ts': DATES }, ['ann', 'bob'], async ([ann, bob]) => {
    const both = (n) => `export interface Range { from: string }\nexport namespace Zone { export const z${n} = 1; }\nexport enum Unit { U${n} = ${n} }\n`;
    await wrote(ann, { 'src/dates.ts': `import { format } from 'node:util';\nexport function at(a: string): string;\nexport type Day = string;\n${both(1)}\n${DATES}` }, [bob]);
    const quiet = `${DATES}\n${both(2)}export function at(a: number): string;\nexport function at(a: unknown): string {\n  return String(a);\n}\nexport const Day = 1;\n`;
    assert.equal(twice(await writes(bob, 'src/dates.ts', quiet)), '');
    const told = await writes(bob, 'src/dates.ts', `${DATES}\nimport { format } from 'node:util';\n`);
    assert.match(told, /adds `format`, and ann's unmerged version of it adds it too, at another place/);
    assert.doesNotMatch(told, /as written, merges with their version/);
  });
});

test('coop restack names what the merge has twice and what it uses without the import, and else says to build', async () => {
  const files = { ...GO, 'src/dates.ts': DATES, 'src/use.ts': "import { today } from './dates';\n\nexport const a = today();\n\nexport const b = 1;\n\nexport const c = 2;\n\nexport const d = 3;\n" };
  const python = { 'app/dates.py': 'def today():\n    return 1\n', 'app/use.py': 'from app.dates import today\n\na = today()\n\nb = 1\n\nc = 2\n\nd = 3\n' };
  Object.assign(files, python);
  const merged = async (hers, his) => {
    let said = '';
    await team(files, ['ann', 'bob'], async ([ann, bob]) => {
      await wrote(bob, { 'go.mod': `${GO['go.mod']}\n` }, [ann]);
      assert.equal((await ann.coop('adopt', '--all', '--from', 'bob')).code, 0);
      await wrote(ann, hers, [bob]);
      await wrote(bob, his, []);
      for (const dev of [ann, bob]) {
        await git(dev.clone, 'add', '-A');
        await git(dev.clone, 'commit', '--quiet', '-m', dev.name);
      }
      await git(bob.clone, 'push', '--quiet', 'origin', 'HEAD:main');
      await git(ann.clone, 'fetch', '--quiet');
      said = (await ann.coop('restack')).stdout;
    });
    return said;
  };
  const bad = await merged(
    { 'src/dates.ts': `${DAYS}\n${DATES}`, 'src/use.ts': files['src/use.ts'].replace("import { today } from './dates';\n\nexport const a = today();", 'export const a = 0;'), 'app/use.py': python['app/use.py'].replace('from app.dates import today\n\na = today()', 'a = 0'), 'cli/stock.go': GO['cli/stock.go'] + CENTS },
    { 'src/dates.ts': `${DATES}\n${DAYS}`, 'src/use.ts': files['src/use.ts'].replace('d = 3', 'd = today()'), 'app/use.py': python['app/use.py'].replace('d = 3', 'd = today()'), 'cli/cli.go': GO['cli/cli.go'] + CENTS },
  );
  assert.match(bad, /your src\/dates\.ts has `daysBetween` twice/);
  assert.match(bad, /your src\/use\.ts uses `today`, which it does not import any more/);
  assert.match(bad, /your app\/use\.py uses `today`, which it does not import any more/);
  assert.match(bad, /your cli\/stock\.go and cli\/cli\.go from origin\/main both declare `cents`/);
  assert.doesNotMatch(bad, /compares names/);
  const good = await merged({ 'cli/stock.go': GO['cli/stock.go'] + CENTS }, { 'src/use.ts': files['src/use.ts'].replace('d = 3', 'd = today()'), 'app/use.py': python['app/use.py'].replace('d = 3', 'd = today()') });
  assert.match(good, /co-op compares names, not behavior: build and run the tests/);
  assert.doesNotMatch(good, /do not fit together/);
});

// Far enough apart for git: `load` at the top, the new use at the end.
const STORE = "import { readFileSync } from 'node:fs';\n\nfunction load(path: string): string {\n  return readFileSync(path, 'utf8');\n}\n\nexport const one = load('one');\n\nexport function size(text: string): number {\n  return text.length;\n}\n\nexport function lines(text: string): number {\n  return text.split('\\n').length;\n}\n";
const RENAMED = STORE.replaceAll('load(', 'fetchAll(');
const USED = `${STORE}\nexport function both(): string {\n  return load('one') + load('two');\n}\n`;
const GONE = /src\/store\.ts uses `load`, which bob's unmerged src\/store\.ts no longer has\. git says nothing of that/;

test('a function that a teammate renamed in the file that uses it is told at the edit, and at the end of the turn when the rename came later (#600)', async () => {
  await team({ 'src/store.ts': STORE }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(bob, { 'src/store.ts': RENAMED }, [ann]);
    const edit = { tool: 'Write', file: 'src/store.ts', toolInput: { content: USED } };
    const said = (await ann.hook('PreToolUse', edit)).json.hookSpecificOutput;
    assert.equal(said.permissionDecision, undefined);
    assert.match(said.additionalContext, GONE);
    // What works with his version is no news.
    assert.doesNotMatch(await writes(ann, 'src/store.ts', `${STORE}\nexport const two = size(one);\n`), /no longer has/);
  });
  await team({ 'src/store.ts': STORE }, ['ann', 'bob'], async ([ann, bob]) => {
    assert.doesNotMatch(await writes(ann, 'src/store.ts', USED), /no longer has/);
    await wrote(bob, { 'src/store.ts': RENAMED }, [ann]);
    const { json } = await ann.hook('Stop');
    assert.equal(json?.decision, 'block');
    assert.match(json.reason, GONE);
    assert.match(json.reason, /coop adopt --all --from bob/);
  });
});

test('a function that main renamed is not told as a change of the teammate who starts from there, and one renamed in what was taken from them is (#600)', async () => {
  await team({ 'src/store.ts': STORE }, ['ann', 'bob'], async ([ann, bob]) => {
    writeFileSync(join(bob.clone, 'src/store.ts'), RENAMED);
    await git(bob.clone, 'commit', '--quiet', '-am', 'main');
    await git(bob.clone, 'push', '--quiet', 'origin', 'HEAD:main');
    for (const dev of [ann, bob]) await git(dev.clone, 'fetch', '--quiet');
    await wrote(bob, { 'src/store.ts': RENAMED.replace("split('\\n')", "split('\\r')") }, [ann]);
    assert.doesNotMatch(await writes(ann, 'src/store.ts', USED), /bob's unmerged src\/store\.ts no longer has/);
  });
  await team({ 'src/store.ts': STORE.replaceAll('load(', 'read(') }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(bob, { 'src/store.ts': STORE }, [ann]);
    assert.equal((await ann.coop('adopt', '--all', '--from', 'bob')).code, 0);
    await wrote(bob, { 'src/store.ts': RENAMED, 'src/more.ts': 'export {};\n' }, [ann]);
    assert.match(await writes(ann, 'src/store.ts', USED), GONE);
  });
});

test('who renamed a function is told at the end of the turn that a teammate who is done uses it in the same file (#600)', async () => {
  await team({ 'src/store.ts': STORE }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(bob, { 'src/store.ts': USED }, [ann]);
    assert.match(await writes(ann, 'src/store.ts', RENAMED), /bob's unmerged src\/store\.ts uses `load`, which your src\/store\.ts no longer has/);
  });
});

const MOVED = { 'src/store.ts': null };
test('a function that a teammate renamed in a file that one of the two moved is told where git puts the file, and the rest of it is no news (#628)', async () => {
  await team({ 'src/store.ts': STORE }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(bob, { ...MOVED, 'src/lib/store.ts': RENAMED }, [ann]);
    assert.doesNotMatch(await writes(ann, 'src/store.ts', `${STORE}\nexport const two = size(one);\n`), /no longer has/);
    const said = (await ann.hook('PreToolUse', { tool: 'Write', file: 'src/store.ts', toolInput: { content: USED } })).json.hookSpecificOutput;
    assert.equal(said.permissionDecision, undefined);
    assert.match(said.additionalContext, /src\/store\.ts uses `load`, which bob's unmerged src\/lib\/store\.ts no longer has\. git says nothing of that/);
  });
  await team({ 'src/store.ts': STORE }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(bob, { 'src/store.ts': RENAMED }, [ann]);
    await wrote(ann, { ...MOVED, 'src/lib/store.ts': STORE }, [bob]);
    assert.equal((await ann.hook('Stop')).json, null);
    const { reason } = (await wrote(ann, { 'src/lib/store.ts': USED }, [bob]), (await ann.hook('Stop')).json);
    assert.match(reason, /src\/lib\/store\.ts uses `load`, which bob's unmerged src\/store\.ts no longer has\. git says nothing of that/);
  });
});

test('who renamed a function is told where a teammate who is done uses it, also when one of the two moved the file (#628)', async (t) => {
  await team({ 'src/store.ts': STORE }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(bob, { 'src/store.ts': USED }, [ann]);
    await wrote(ann, { ...MOVED, 'src/lib/store.ts': RENAMED }, [bob]);
    assert.match((await ann.hook('Stop')).json.reason, /bob's unmerged src\/store\.ts uses `load`, which your src\/lib\/store\.ts no longer has/);
  });
  const { alice, teammate } = await setup(t, { 'src/store.ts': STORE });
  await teammate('bob', { 'src/store.ts': '', 'src/lib/store.ts': USED }, { answer: ({ path }) => (path === 'src/store.ts' ? { status: 'deleted' } : {}) });
  assert.match(await writes(alice, 'src/store.ts', RENAMED), /bob's unmerged src\/lib\/store\.ts uses `load`, which your src\/store\.ts no longer has/);
});

test('a name whose import a teammate changed in a file that they moved is told at the end of the turn, on both sides (#628)', async () => {
  const api = 'export const load = (path: string): string => path;\n';
  const use = STORE.replace(/function load.*?\n}\n/s, "import { load } from './api';\n");
  const call = `${use}\nexport const two = load('two');\n`;
  const renamed = { 'src/api.ts': api.replace('load', 'fetchAll'), 'src/use.ts': null, 'src/lib/use.ts': use.replaceAll('load', 'fetchAll').replace('./api', '../api') };
  await team({ 'src/api.ts': api, 'src/use.ts': use }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(ann, { 'src/use.ts': call }, [bob]);
    await wrote(bob, renamed, [ann]);
    assert.match((await ann.hook('Stop')).json?.reason ?? '', /src\/use\.ts uses `load`, which bob's unmerged src\/api\.ts no longer has/);
    assert.match((await bob.hook('Stop')).json?.reason ?? '', /ann's unmerged src\/use\.ts uses `load`, which your src\/api\.ts no longer has/);
  });
});

for (const [who, hers, his, said] of [
  ['here', USED, RENAMED, /\n  your src\/store\.ts uses `load`, which src\/store\.ts on origin\/main no longer has\n/],
  ['on main', RENAMED, USED, /\n  src\/store\.ts from origin\/main uses `load`, which your src\/store\.ts no longer has\n/],
]) {
  test(`coop restack says that what is used ${who} has another name in the same file by now (#600)`, async () => {
    await team({ ...GO, 'src/store.ts': STORE }, ['ann', 'bob'], async ([ann, bob]) => {
      await wrote(bob, { 'go.mod': `${GO['go.mod']}\n` }, [ann]);
      assert.equal((await ann.coop('adopt', '--all', '--from', 'bob')).code, 0);
      await wrote(ann, { 'src/store.ts': hers }, [bob]);
      await wrote(bob, { 'src/store.ts': his }, []);
      for (const dev of [ann, bob]) {
        await git(dev.clone, 'add', '-A');
        await git(dev.clone, 'commit', '--quiet', '-m', dev.name);
      }
      await git(bob.clone, 'push', '--quiet', 'origin', 'HEAD:main');
      await git(ann.clone, 'fetch', '--quiet');
      assert.match((await ann.coop('restack')).stdout, said);
    });
  });
}

const API = 'export interface Doc {\n  title: string;\n}\n\nexport function load(id: string): Doc {\n  return { title: id };\n}\n';
const PAGE = "import { load, type Doc } from './api';\n\nexport function page(doc: Doc): string {\n  return doc.title + load('a').title;\n}\n\nexport function one(): number {\n  return 1;\n}\n\nexport function two(): number {\n  return 2;\n}\n";
/** A change of his that uses nothing of api.ts. */
const elsewhere = (page) => page.replace('return 2', 'return 22');

for (const [what, from, to, own] of [
  ['a name', /load/g, 'fetchDoc', "load('b')"],
  ['a field', /title/g, 'heading', '({} as Doc).title'],
  ['a parameter more', /id: string/, 'id: string, lang: string', "load('b')"],
]) {
  test(`a teammate who changes ${what} and has yet to come to the caller is not told as a break of it, a use of one's own is`, async () => {
    await team({ 'src/api.ts': API, 'src/page.ts': PAGE }, ['ann', 'bob'], async ([ann, bob]) => {
      await wrote(ann, { 'src/api.ts': API.replace(from, to) }, [bob], 0);
      assert.doesNotMatch(await writes(bob, 'src/page.ts', elsewhere(PAGE)), /no longer has|now requires/);
      assert.match(await writes(bob, 'src/page.ts', `${elsewhere(PAGE)}\nexport const mine = ${own};\n`), /page\.ts.*(no longer has|now requires)/);
    });
  });
}

test('a caller that a teammate left as it was is told once they have changed no file for a minute, or have committed the rename', async () => {
  await team({ 'src/api.ts': API, 'src/page.ts': PAGE }, ['ann', 'bob'], async ([ann, bob]) => {
    const renamed = { 'src/api.ts': API.replace('load', 'fetchDoc') };
    await wrote(ann, renamed, [bob], 0);
    assert.doesNotMatch(await writes(bob, 'src/page.ts', elsewhere(PAGE)), /no longer has/);
    await git(ann.clone, 'commit', '-qam', 'rename');
    await ann.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'git commit' } });
    await waitFor(async () => (await bob.who()).peers[0].lights.some((light) => light.commit), { timeoutMs: 30_000, what: 'the commit on the board' });
    assert.match(await writes(bob, 'src/note.ts', 'export const note = 1;\n'), /`load`, which ann's unmerged src\/api\.ts no longer has/);
  });
  await team({ 'src/api.ts': API, 'src/page.ts': PAGE }, ['ann', 'bob'], async ([ann, bob]) => {
    const renamed = { 'src/api.ts': API.replace('load', 'fetchDoc') };
    await wrote(ann, renamed, [bob], 0);
    assert.doesNotMatch(await writes(bob, 'src/page.ts', elsewhere(PAGE)), /no longer has/);
    await wrote(ann, renamed, [bob], 90_000);
    assert.match(await writes(bob, 'src/note.ts', 'export const note = 1;\n'), /`load`, which ann's unmerged src\/api\.ts no longer has/);
  });
});

test('an old use that is left once the teammate has updated the caller is told then', async () => {
  // By another name here, so that his new use shows no `load` of its own.
  const page = PAGE.replace('{ load,', '{ load as read,').replace('load(', 'read(');
  await team({ 'src/api.ts': API, 'src/page.ts': page }, ['ann', 'bob'], async ([ann, bob]) => {
    await wrote(ann, { 'src/api.ts': API.replace('load', 'fetchDoc') }, [bob], 0);
    assert.doesNotMatch(await writes(bob, 'src/page.ts', `${page}\nexport const mine = read('b');\n`), /no longer has/);
    await wrote(ann, { 'src/page.ts': PAGE.replaceAll('load', 'fetchDoc') }, [bob], 0);
    assert.match((await bob.hook('Stop')).json?.reason ?? '', /`load`, which ann's unmerged src\/api\.ts no longer has/);
  });
});

// Symbols and the code graph, end to end without Claude: three clones, one relay,
// the real hook binary with its parser bundle.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'test-token';
const BUTTON = 'src/Button.tsx';
const TOOLBAR = 'src/Toolbar.tsx';
const APP = 'src/App.tsx';
const UTIL = 'src/util.ts';
const CARD = 'src/Card.astro';
const MANY = 'src/many.ts';
const LONG = 'src/long.ts';
const CONSTS = 'src/consts.ts';
const READER = 'src/reader.ts';
const SHARED = 'src/shared.ts';
const GAPS = ['inside', 'below', 'gone', 'imports', 'documented'].map((name) => `src/gap-${name}.ts`);
const LIST = 'src/list.test.ts';
const MANY_COUNT = 41;
const MANY_NAMES = Array.from({ length: MANY_COUNT }, (_, i) => `f${i}`);

const FILES = {
  [BUTTON]: 'export function Button({ label, onClick }: { label: string; onClick: () => void }) {\n  return <button onClick={onClick}>{label}</button>;\n}\n',
  [TOOLBAR]: [
    "import { Button } from './Button';",
    '',
    'export function Toolbar({ onNew }: { onNew: () => void }) {',
    '  return (',
    '    <div className="toolbar">',
    '      <Button label="New" onClick={onNew} />',
    '    </div>',
    '  );',
    '}',
    '',
    'export function exportAll(items: string[]): string {',
    "  return items.join(', ');",
    '}',
    '',
  ].join('\n'),
  [APP]: "import { Toolbar } from './Toolbar';\n\nexport function App() {\n  return <Toolbar onNew={() => {}} />;\n}\n",
  [MANY]: Array.from({ length: MANY_COUNT }, (_, i) => `export function f${i}(a: number) {\n  const b = a + ${i};\n  return b;\n}\n`).join(''),
  [READER]: `import { ${MANY_NAMES.join(', ')} } from './many';\nexport function readAll(): number {\n  return ${MANY_NAMES.map((name) => `${name}(1)`).join(' + ')};\n}\n`,
  [SHARED]: 'export function shared(n: number): number {\n  return n + 1;\n}\n',
  ...Object.fromEntries(Array.from({ length: MANY_COUNT }, (_, i) => [
    `src/use${i}.ts`,
    `import { shared } from './shared';\nexport const value${i} = shared(${i});\n`,
  ])),
  [CONSTS]: 'export const A = 1;\nexport const B = 2;\nexport const C = 3;\n\nexport const D = 4;\n\nexport const E = 5;\n',
  ...Object.fromEntries(GAPS.map((file) => [file, `import './util';\n\nexport function one() {\n  return 1;\n}\n\n${file.includes('documented') ? '/** Two. */\n' : ''}export function two() {\n  return 2;\n}\n`])),
  [LIST]: "import { expect, it } from 'vitest';\n\ndescribe('list', () => {\n  it('sorts by name', () => {\n    expect(1).toBe(1);\n  });\n\n  it('keeps stars first', () => {\n    expect(2).toBe(2);\n  });\n});\n\nit('is empty at first', () => {\n  expect(0).toBe(0);\n});\n",
  [LONG]: `export function first() {\n  return 1;\n}\n${'// more\n'.repeat(5200)}export function last() {\n  return 2;\n}\n`,
  // A kind of file that co-op does not read.
  [CARD]: Array.from({ length: 300 }, (_, i) => `<p>line ${i + 1}</p>\n`).join(''),
  [UTIL]: 'export function formatDate(d: Date): string {\n  return d.toISOString();\n}\n\nexport function other(n: number): number {\n  return n + 1;\n}\n',
};

let world;
let relay;
let alice;
let bob;
let carol;

before(async () => {
  world = await makeWorld(FILES, ['alice', 'bob', 'carol']);
  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN);
  bob = developer('bob', world.clones.bob, relay, TOKEN);
  // Carol's machine cannot load the parser: she works at file level, next to the others.
  carol = developer('carol', world.clones.carol, relay, TOKEN, { COOP_GRAPH: 'off' });
  for (const dev of [alice, bob, carol]) await dev.hook('SessionStart');
  await waitFor(async () => (await bob.who()).peers.length === 2, { what: 'bob to see alice and carol' });
  // `coop graph` waits for the parser to load and the repository to be read.
  for (const dev of [alice, bob]) assert.equal((await dev.coop('graph', APP)).code, 0);
});

after(async () => {
  for (const dev of [alice, bob, carol]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

const deny = (result) => result.json?.hookSpecificOutput?.permissionDecision === 'deny';
const reason = (result) => result.json?.hookSpecificOutput?.permissionDecisionReason ?? '';
const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? '';

/** Change a file the way an agent's Edit would, then let coop know the tool ran. */
async function edit(dev, file, from, to) {
  const path = join(dev.clone, file);
  const text = readFileSync(path, 'utf8');
  assert.ok(text.includes(from), `${file} contains ${from}`);
  writeFileSync(path, text.replace(from, to));
  await dev.hook('PostToolUse', { tool: 'Edit', file });
}

/** What `viewer` sees of `user`'s light on `file`, once `test` accepts it. */
const lightOf = (viewer, user, file, accept) =>
  waitFor(
    async () => {
      const light = (await viewer.who()).peers.find((p) => p.user === user)?.lights.find((l) => l.path === file);
      return light && accept(light) ? light : null;
    },
    { what: `${user}'s light on ${file} to reach ${viewer.name}` },
  );

const about = (session, file, old_string) => ({ session, tool: 'Edit', file, toolInput: { old_string, new_string: 'x' } });

test('a change is published by declaration, not only by file', async () => {
  await edit(alice, BUTTON, '{label}</button>', '{label.trim()}</button>');
  const light = await lightOf(bob, 'alice', BUTTON, (l) => l.symbols?.length > 0);
  assert.deepEqual(light.symbols, ['Button']);
  assert.match((await bob.coop('who')).stdout, /src\/Button\.tsx {2}edited \S+( min)? ago {2}Button/);
});

test('editing code that uses a declaration someone is changing earns one line, once', async () => {
  const first = await bob.hook('PreToolUse', about('bob-1', TOOLBAR, '<Button label="New"'));
  assert.equal(deny(first), false);
  assert.match(context(first), /`Toolbar` uses `Button` in src\/Button\.tsx \(alice\), which they are changing/);
  assert.equal((await bob.hook('PreToolUse', about('bob-1', TOOLBAR, '<Button label="New"'))).stdout, '');
});

test('code that does not touch the changed declaration costs nothing', async () => {
  // App uses Toolbar, which uses Button: two steps away.
  assert.equal((await bob.hook('PreToolUse', about('bob-1', APP, '<Toolbar onNew'))).stdout, '');
  // exportAll is in the file that uses Button, but does not use it itself.
  assert.equal((await bob.hook('PreToolUse', about('bob-1', TOOLBAR, 'items.join'))).stdout, '');
});

test('the other direction: the declaration being edited is used by code someone is changing', async () => {
  await edit(bob, TOOLBAR, 'label="New"', 'label="Create"');
  await lightOf(alice, 'bob', TOOLBAR, (l) => l.symbols?.includes('Toolbar'));
  const result = await alice.hook('PreToolUse', about('alice-1', BUTTON, 'return <button'));
  assert.equal(deny(result), false);
  assert.match(context(result), /`Button` is used by `Toolbar` in src\/Toolbar\.tsx \(bob\), which they are changing/);
  assert.match(context(result), /keep how `Button` is used compatible/);
});

test('same file, another declaration: a note. The same declaration: a stop', async () => {
  await edit(alice, TOOLBAR, "items.join(', ')", "items.join('; ')");
  const light = await lightOf(bob, 'alice', TOOLBAR, (l) => l.symbols?.length > 0);
  assert.deepEqual(light.symbols, ['exportAll']);

  const elsewhere = await bob.hook('PreToolUse', about('bob-2', TOOLBAR, 'label="Create"'));
  assert.equal(deny(elsewhere), false, 'alice is on exportAll, bob on Toolbar');
  assert.match(context(elsewhere), /about src\/Toolbar\.tsx: alice .*changing: `exportAll`/);
  assert.match(context(elsewhere), /You are editing `Toolbar`, a different part/);

  const same = await bob.hook('PreToolUse', about('bob-2', TOOLBAR, 'items.join'));
  assert.equal(deny(same), true);
  assert.match(reason(same), /changing the same code right now/);
  assert.match(reason(same), /changing: `exportAll`/);
  assert.equal(deny(await bob.hook('PreToolUse', about('bob-2', TOOLBAR, 'items.join'))), false, 'the retry goes through');
});

test('an edit that cannot be placed treats the file as one spot', async () => {
  const write = await bob.hook('PreToolUse', { session: 'bob-3', tool: 'Write', file: TOOLBAR, toolInput: { content: 'export {};\n' } });
  assert.equal(deny(write), true);
  assert.match(reason(write), /changing the same code right now/);
  const missing = await bob.hook('PreToolUse', about('bob-4', TOOLBAR, 'text that is not in the file'));
  assert.equal(deny(missing), true);
});

test('a whole new text is judged by what it changes, not by the whole file', async () => {
  await edit(alice, MANY, 'a + 30;', 'a + 300;');
  await lightOf(bob, 'alice', MANY, (l) => l.symbols?.includes('f30'));
  let file = MANY;
  let text = readFileSync(join(bob.clone, file), 'utf8');
  // As Cursor sends it.
  const write = (session, content) =>
    bob.hook('PreToolUse', { extra: { cursor_version: '3.13.25', session_id: session, tool_use_id: session, cwd: '', workspace_roots: [bob.clone], hook_event_name: 'preToolUse', tool_name: 'Write', tool_input: { file_path: join(bob.clone, file), content } } });
  const stopped = async (...args) => (await write(...args)).json?.permission === 'deny';
  assert.equal(await stopped('w-1', text.replace('a + 37;', 'a + 370;')), false, 'another function');
  assert.equal(await stopped('w-2', text.replace('a + 37;', 'a + 370;').replace(/\n/g, '\r\n')), false, 'whatever its line ends');
  assert.equal(await stopped('w-3', text.replace('export function f37', 'const added = 1;\nexport function f37')), false, 'a line added elsewhere');
  assert.equal(await stopped('w-4', text + 'export const last = 1;\n'), false, 'a line added at the end');
  assert.equal(await stopped('w-5', text.replace('a + 30;', 'a + 31;')), true, 'the same function');
  assert.equal(await stopped('w-6', text.replace('  return b;\n}\nexport function f31', '  // why\n  return b;\n}\nexport function f31')), true, 'a line added in it');
  assert.equal(await stopped('w-7', text.replace('a + 1;', 'a + 10;').replace('a + 37;', 'a + 370;')), true, 'changes around it, over more declarations than a light names');
  assert.equal(await stopped('w-8', 'export {};'), true, 'nothing left of the file');
  assert.equal(await stopped('w-9', text.replace('export function f30', '// why\nexport function f30')), true, 'a line added right above it');
  await edit(alice, MANY, 'export function f0(', "import './util';\nexport function f0(");
  await lightOf(bob, 'alice', MANY, (l) => l.symbols?.length === 2);
  assert.equal(await stopped('w-10', `import './Button';\n${text}`), true, 'a line added at the top, as she did');

  // One line each, at one place, with no blank line around: git conflicts, and neither has the other's name.
  file = CONSTS;
  text = readFileSync(join(bob.clone, file), 'utf8');
  await edit(alice, CONSTS, 'export const B', 'export const hers = 9;\nexport const B');
  await lightOf(bob, 'alice', CONSTS, (l) => l.symbols?.includes('hers'));
  const mine = 'export const his = 9;\n';
  assert.equal(await stopped('c-1', text.replace('export const B', `${mine}export const B`)), true, 'between two declarations');
  assert.equal(await stopped('c-2', text.replace('C = 3', 'C = 33')), false, 'another declaration');
  const editing = async (session, from, to) => deny(await bob.hook('PreToolUse', { session, tool: 'Edit', file, toolInput: { old_string: from, new_string: to } }));
  assert.equal(await editing('c-3', 'export const A = 1;', `export const A = 1;\n${mine.trim()}`), true, 'as an Edit');
  assert.equal(await editing('c-4', 'export const D = 4;', `export const D = 4;\n\n${mine.trim()}`), false, 'next to a blank line');
  assert.equal(await editing('c-5', 'C = 3', 'C = 33'), false);

  file = LONG;
  text = readFileSync(join(bob.clone, file), 'utf8');
  await edit(alice, LONG, 'return 2;', 'return 20;');
  await lightOf(bob, 'alice', LONG, (l) => l.symbols?.includes('last'));
  assert.equal(await stopped('w-11', text.replace('return 1;', 'return 10;')), false);
  assert.equal(await stopped('w-12', text.replace('return 1;', 'return 10;').replace('return 2;', 'return 21;')), true, 'however far apart its changes are');
});

test('what an Edit adds below a blank line is next to the declaration under it, not to the one above', async () => {
  const [inside, below, gone, imports, documented] = GAPS;
  for (const file of [inside, documented]) await edit(alice, file, 'return 1;', 'return 10;');
  await edit(alice, below, 'function two()', 'function two(n = 2)');
  await edit(alice, gone, 'export function one() {\n  return 1;\n}\n\n', '');
  await edit(alice, imports, "import './util';\n", "import './util';\n\nconst hers = 1;\n");
  for (const [file, name] of [[inside, 'one'], [documented, 'one'], [below, 'two'], [gone, 'one'], [imports, 'hers']]) await lightOf(bob, 'alice', file, (l) => l.symbols?.includes(name));
  const his = 'function his() {}\n';
  const stopped = async (session, file, from, to) => deny(await bob.hook('PreToolUse', { session, tool: 'Edit', file, toolInput: { old_string: from, new_string: to } }));
  assert.equal(await stopped('g-1', inside, '}\n\nexport function two', `}\n\n${his}\nexport function two`), false, 'git merges it with a change of the one above');
  assert.equal(await stopped('g-2', inside, '  return 1;\n}', `  return 1;\n}\n\n${his.trim()}`), false, 'also when only the one above is named');
  assert.equal(await stopped('g-3', documented, '}\n\n/** Two. */\n', `}\n\n${his}\n/** Two. */\n`), false, 'above the comment of the next one');
  assert.equal(await stopped('g-4', inside, '  return 1;\n}', `  return 1;\n}\n${his.trim()}`), true, 'right under its last line');
  assert.equal(await stopped('g-5', below, '  return 1;\n}', `  return 1;\n}\n\n${his.trim()}`), true, 'the line under it is changed');
  // Git conflicts here. The names that a light has do not tell it from the first two.
  assert.equal(await stopped('g-6', gone, '  return 1;\n}', `  return 1;\n}\n\n${his.trim()}`), false);
  assert.equal(await stopped('g-7', imports, "import './util';\n", `import './util';\n\n${his}`), false);
  assert.equal(await stopped('g-8', imports, "import './util';\n\nexport", `import './util';\n\n${his}\nexport`), true, 'the blank line is in the text it replaces');
});

test('two edits of different tests pass, and a test is read by its title, which is in nothing that is sent', async () => {
  await edit(alice, LIST, 'toBe(1)', 'toBe(10)');
  const light = await lightOf(bob, 'alice', LIST, (l) => l.symbols?.length > 0);
  assert.deepEqual(light.symbols, ['test "sorts by name"']);
  const other = await bob.hook('PreToolUse', about('t-1', LIST, 'toBe(2)'));
  assert.equal(deny(other), false);
  assert.match(context(other), /changing: `test "sorts by name"`.* You are editing `test "keeps stars first"`, a different part/);
  const same = await bob.hook('PreToolUse', about('t-2', LIST, 'toBe(1)'));
  assert.equal(deny(same), true);
  const shown = [other.stdout, same.stdout, (await bob.coop('who')).stdout, (await alice.coop('who')).stdout, (await bob.coop('graph', LIST, '--json')).stdout];
  for (const text of shown) assert.match(text, /sorts by name/);

  // Both add one at the end of the file: git conflicts there.
  await edit(alice, LIST, 'toBe(0);\n});\n', "toBe(0);\n});\n\nit('has a footer', () => {});\n");
  await lightOf(bob, 'alice', LIST, (l) => l.symbols?.includes('a test'));
  const added = (session, from) => bob.hook('PreToolUse', { session, tool: 'Edit', file: LIST, toolInput: { old_string: from, new_string: `${from}\n\nit('has a header', () => {});` } });
  const both = await added('t-3', '  expect(0).toBe(0);\n});');
  assert.equal(deny(both), true);
  assert.match(reason(both), /changing: `tests and top-level code`/);

  const db = new DatabaseSync(join(world.dir, 'relay.db'), { readOnly: true });
  const sent = JSON.stringify(db.prepare('SELECT lights FROM presence').all());
  db.close();
  assert.match(sent, /test [0-9a-f]{6}\.[0-9a-f]{6}/);
  assert.doesNotMatch(sent, /sorts by name|has a footer|stars first/);
  for (const text of [...shown, both.stdout]) assert.doesNotMatch(text, /test [0-9a-f]{6}/);
});

test('a renamed function is named as it was and as it is', async () => {
  await edit(alice, UTIL, 'function formatDate(', 'function formatDay(');
  const light = await lightOf(bob, 'alice', UTIL, (l) => l.symbols?.length > 0);
  assert.deepEqual([...light.symbols].sort(), ['formatDate', 'formatDay']);
});

test('a checkout without the parser works at file level, and the others cope with it', async () => {
  // With symbols this would be "a different part" (alice changed formatDate, this is `other`).
  const result = await carol.hook('PreToolUse', about('carol-1', UTIL, 'return n + 1'));
  assert.equal(deny(result), true);
  assert.match(reason(result), /changing this file right now/);
  assert.equal(deny(await bob.hook('PreToolUse', about('bob-5', UTIL, 'return n + 1'))), false, 'bob, with the graph, is let through');

  await edit(carol, APP, '() => {}', '() => undefined');
  const light = await lightOf(bob, 'carol', APP, () => true);
  assert.equal('symbols' in light, false);
  // Bob cannot know which part of App.tsx carol changed: any overlap in that file is a stop.
  assert.equal(deny(await bob.hook('PreToolUse', about('bob-5', APP, 'import { Toolbar }'))), true);
});

test('coop graph shows a declaration, its neighbours and who is on them', async () => {
  const button = (await bob.coop('graph', 'Button')).stdout;
  assert.match(button, /^src\/Button\.tsx#Button {2}function, lines 1-3, exported$/m);
  assert.match(button, /uses: +nothing in the files that co-op reads/);
  assert.match(button, /used by: +src\/Toolbar\.tsx#Toolbar/);
  assert.match(button, /changing: +alice \(feat\/alice, edited \S+( min)? ago\)/);

  const toolbar = (await bob.coop('graph', `${TOOLBAR}#Toolbar`)).stdout;
  assert.match(toolbar, /uses: +src\/Button\.tsx#Button/);
  assert.match(toolbar, /used by: +src\/App\.tsx#App/);
  assert.match(toolbar, /changing: +you \(feat\/bob/);
  assert.match(toolbar, /nearby: +alice \(feat\/alice, edited \S+( min)? ago\) is changing src\/Button\.tsx#Button, which this uses/);
  assert.match(toolbar, /nearby: +carol \(.*\) is changing src\/App\.tsx#App, which uses this/);

  const file = (await bob.coop('graph', TOOLBAR)).stdout;
  assert.match(file, /^src\/Toolbar\.tsx {2}file, 2 declaration\(s\)$/m);
  assert.match(file, /Toolbar +function +lines 3-9 {2}<- you \(feat\/bob/);
  assert.match(file, /exportAll +function +lines 11-13 {2}<- alice \(feat\/alice/);

  assert.match((await bob.coop('graph', 'nothingHere')).stdout, /nothing called "nothingHere" in the code graph, and no name or path contains it/);
  // One match of a part is another name than the one typed: it is listed, its report is not given.
  assert.equal((await bob.coop('graph', 'exportal')).stdout.trimEnd(), 'coop: nothing called "exportal" in the code graph; names and paths that contain it: 1. Ask for one of:\n  src/Toolbar.tsx#exportAll');
  assert.match((await bob.coop('graph', 'button')).stdout, /nothing called "button" .* contain it: 2\. Ask for one of:\n {2}src\/Button\.tsx\n {2}src\/Button\.tsx#Button\n/);
  assert.notEqual((await bob.coop('graph')).code, 0);
});

test('coop graph marks declaration, uses and used-by lists that reached the 40-entry cap', async () => {
  const file = (await bob.coop('graph', MANY)).stdout;
  assert.match(file, /^src\/many\.ts {2}file, 40\+ declaration\(s\)$/m);

  const reader = (await bob.coop('graph', `${READER}#readAll`)).stdout;
  assert.match(reader, /^  uses: +.+ and more \(list capped at 40\)$/m);

  const shared = (await bob.coop('graph', `${SHARED}#shared`)).stdout;
  assert.match(shared, /^  used by: +.+ and more \(list capped at 40\)$/m);

  const toolbar = (await bob.coop('graph', `${TOOLBAR}#Toolbar`)).stdout;
  assert.match(toolbar, /^  uses: +src\/Button\.tsx#Button$/m);
  assert.match(toolbar, /^  used by: +src\/App\.tsx#App$/m);
  assert.doesNotMatch(toolbar, /capped/);
});

test('a plan that names a declaration lights its file, with the name', async () => {
  const plans = join(world.dir, 'home', '.claude', 'plans');
  mkdirSync(plans, { recursive: true });
  const file = join(plans, 'alice.md');
  writeFileSync(file, '# Faster start\n\nMake `formatDay` cheaper and load `other()` lazily. `Nope` is not a thing.\n');
  await alice.hook('PostToolUse', { tool: 'Write', absoluteFile: file });
  // util.ts is already changed in alice's checkout, so the plan adds nothing there: an edit says more than an intent.
  const peer = (await bob.who()).peers.find((p) => p.user === 'alice');
  assert.equal(peer.lights.some((l) => l.kind === 'intent'), false);

  writeFileSync(file, '# Faster start\n\nMake `App` lazy.\n');
  await alice.hook('PostToolUse', { tool: 'Write', absoluteFile: file });
  const light = await lightOf(bob, 'alice', APP, (l) => l.kind === 'intent');
  assert.deepEqual(light.symbols, ['App']);
  assert.match((await bob.coop('plan', 'alice')).stdout, /files named: src\/App\.tsx/);
});

test('coop graph on a file that co-op does not read says so, and who is on it', async () => {
  await edit(alice, CARD, 'line 280<', 'line 280, changed<');
  await lightOf(bob, 'alice', CARD, () => true);
  const shown = (await bob.coop('graph', CARD)).stdout;
  assert.match(shown, /^src\/Card\.astro {2}a kind of file that co-op does not read: what it declares and uses is not known$/m);
  assert.match(shown, /changing: +alice \(feat\/alice, edited /);
  assert.doesNotMatch(shown, /used by:|nothing called/);
});

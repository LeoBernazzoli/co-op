// The code graph, from source: extraction with tree-sitter, edges, and the rules that use symbols.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { before, test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { LocalGraph, loadAliases } from '../packages/daemon/src/codegraph.ts';
import { parseHunks } from '../packages/daemon/src/git.ts';
import { trialMerge } from '../packages/daemon/src/merge.ts';
import { ACTIVE_WINDOW_MS, gateEdit, hitsOn, newSessionState, noteDecisions, noteNear, sameSpot } from '../packages/daemon/src/policy.ts';
import * as graphModule from '../packages/graph/src/index.ts';
import { CodeGraph, TOP_LEVEL, isSupported, loadExtractor, loadGrammars, outermost, symbolsAt } from '../packages/graph/src/index.ts';
import { testsAt } from '../packages/graph/src/model.ts';
import { besideScript, goPackage, resolveAmong } from '../packages/graph/src/resolve.ts';
import { LIMITS, sanitizePresenceUpdate } from '../packages/protocol/src/index.ts';

const NOW = 1_800_000_000_000;

const FILES = {
  'src/Button.tsx': 'export function Button({ label }: { label: string }) {\n  return <button>{label}</button>;\n}\n',
  'src/Toolbar.tsx': [
    "import { Button } from './Button';",
    "import * as format from './lib/format';",
    "import Store, { helper as h } from '@/store';",
    '',
    'export function Toolbar({ onNew }: { onNew: () => void }) {',
    "  return <Button label={format.title('New')} />;",
    '}',
    '',
    'export const count = () => new Store().size + h(1);',
    '',
  ].join('\n'),
  'src/lib/format.ts': 'export function title(s: string): string {\n  return s.toUpperCase();\n}\nexport const lower = (s: string) => s.toLowerCase();\n',
  'src/store/index.ts': "export { default } from './Store';\nexport * from './helpers';\n",
  'src/store/Store.ts': [
    "import { helper } from './helpers';",
    'export default class Store {',
    '  count = 0;',
    '  get size() {',
    '    return this.count;',
    '  }',
    '  add(n: number) {',
    '    this.count += helper(n);',
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/store/helpers.ts': 'const secret = 1;\nfunction helper(n: number) {\n  return n + secret;\n}\nexport { helper };\n',
  'src/App.tsx': "import { Toolbar } from './Toolbar.js';\nexport default function App() {\n  return <Toolbar onNew={() => {}} />;\n}\n",
};

let extract;
let graph;

before(async () => {
  extract = await loadExtractor();
  await loadGrammars(['a.ts', 'a.tsx', 'a.py', 'a.go', 'a.java', 'a.cs', 'a.rs']);
  graph = new CodeGraph();
  graph.setUniverse(Object.keys(FILES));
  graph.setAliases({ baseUrl: null, paths: [{ prefix: '@/', suffix: '', targets: ['src/*'] }] });
  for (const [path, source] of Object.entries(FILES)) graph.set(path, extract(path, source));
});

const names = (path) => graph.file(path).symbols.map((s) => `${s.kind} ${s.name} ${s.startLine}-${s.endLine}${s.exported ? ' exported' : ''}`);

test('a text with an error that holds the parser is given up, one without is read however long it takes', (t) => {
  // After this line every other costs a hundred times more: 1,000 of them took two seconds.
  const line = "async function t<>(d,T?'':E?g:(e);.t?``:'';[rn((``:''+you\".'untitled'\"(())``('')\\nRead one with:";
  const rest = Array.from({ length: 300 }, (_, i) => `const count${i} = (n: number): string => String(n + ${i});`).join('\n');
  t.mock.method(process, 'cpuUsage', () => ({ user: 1e9, system: 0 }));
  assert.equal(extract('a.ts', `${line}\n${rest}`), null);
  assert.equal(extract('a.ts', rest).symbols.length, 300);
});

test('declarations are read with their kind, lines and members', () => {
  assert.deepEqual(names('src/Toolbar.tsx'), ['function Toolbar 5-7 exported', 'function count 9-9 exported']);
  assert.deepEqual(names('src/store/Store.ts'), [
    'class Store 2-10 exported',
    'field Store.count 3-3 exported',
    'method Store.size 4-6 exported',
    'method Store.add 7-9 exported',
  ]);
  assert.deepEqual(names('src/store/helpers.ts'), ['variable secret 1-1', 'function helper 2-4 exported'], '`export { helper }` marks the declaration');
  assert.equal(graph.file('src/store/Store.ts').defaultExport, 'Store');
  assert.equal(extract('notes.md', '# hello'), null, 'an unsupported language is not guessed at');
});

test('a test of TypeScript has a digest of its titles for a name, and is no declaration', () => {
  const text = [
    "describe('list', () => {",
    "  it('sorts', () => {",
    '    x();',
    '  });',
    '  it.skip(`sorts`, async () => {});',
    "  it.each([1])('has %i', () => {});",
    '  it(`has ${n}`, () => {});',
    '});',
    "describe.only('store', function () {",
    "  test('sorts', { timeout: 5 }, () => {});",
    '});',
    "suite('other', () => {});",
    'it(title, () => {});',
    '',
  ].join('\n');
  const info = extract('a.test.ts', text);
  assert.deepEqual(info.symbols, []);
  assert.deepEqual(info.tests.map(({ title, startLine, endLine }) => [title, startLine, endLine]), [['list', 1, 8], ['sorts', 2, 4], ['sorts', 5, 5], ['store', 9, 11], ['sorts', 10, 10]]);
  const [list, sorts, quoted, store, other] = info.tests.map(({ name }) => name);
  assert.match(list, /^test [0-9a-f]{6}$/);
  assert.match(sorts, new RegExp(`^${list}\\.[0-9a-f]{6}$`));
  assert.equal(quoted, sorts, 'whatever its quotes');
  assert.ok(other.startsWith(`${store}.`) && other.split('.')[1] !== sorts.split('.')[1], 'of another describe');
  assert.deepEqual(extract('a.test.ts', `\n${text}`).tests.map(({ name }) => name), info.tests.map(({ name }) => name), 'wherever it is');
  assert.equal(extract('a.test.ts', text, 'exports').tests, undefined);

  const at = (...range) => testsAt(info, [range]).map((name) => info.tests.find((one) => one.name === name)?.title ?? name);
  assert.deepEqual(testsAt(info, [[3, 3]]), [sorts]);
  assert.deepEqual(at(13, 13), [TOP_LEVEL, 'store'], 'git conflicts where a test is added next to one that changed');
  assert.deepEqual(at(8, 8), ['list', 'store', 'sorts']);
});

test('a change is named after the innermost declaration on its lines', () => {
  const store = graph.file('src/store/Store.ts');
  assert.deepEqual(symbolsAt(store, [[8, 8]]), ['Store.add']);
  assert.deepEqual(symbolsAt(store, [[4, 8]]), ['Store.size', 'Store.add']);
  assert.deepEqual(symbolsAt(store, [[2, 2]]), ['Store'], 'the class line itself is the class');
  assert.deepEqual(symbolsAt(store, [[1, 3]]), ['Store', 'Store.count', TOP_LEVEL], 'imports are top-level code, listed last');
  assert.deepEqual(symbolsAt(extract('slice.ts', 'const { add, clear } = cart.actions;\n'), [[1, 1]]), ['add', 'clear'], 'each name of a pattern');
});

test('uses follow imports: relative, aliased, default, namespace and through a barrel', () => {
  assert.deepEqual(graph.uses('src/Toolbar.tsx#Toolbar'), ['src/Button.tsx#Button', 'src/lib/format.ts#title']);
  assert.deepEqual(graph.uses('src/Toolbar.tsx#count'), ['src/store/Store.ts#Store', 'src/store/helpers.ts#helper']);
  assert.deepEqual(graph.uses('src/App.tsx#App'), ['src/Toolbar.tsx#Toolbar'], 'a .js specifier finds the .tsx source');
  assert.deepEqual(graph.uses('src/store/helpers.ts#helper'), ['src/store/helpers.ts#secret']);
});

test('used-by is the reverse, and a class member answers for its class', () => {
  assert.deepEqual(graph.usedBy('src/Button.tsx#Button'), ['src/Toolbar.tsx#Toolbar']);
  assert.deepEqual(graph.usedBy('src/store/helpers.ts#helper'), ['src/Toolbar.tsx#count', 'src/store/Store.ts#Store', 'src/store/Store.ts#Store.add']);
  assert.deepEqual(graph.usedBy('src/store/Store.ts#Store'), ['src/Toolbar.tsx#count'], 'found through the barrel and the default export');
  assert.deepEqual(graph.usedBy('src/store/Store.ts#Store.add'), ['src/Toolbar.tsx#count']);
  assert.deepEqual(graph.usedBy('src/Toolbar.tsx'), ['src/App.tsx#App']);
});

test('a file whose code outside every declaration uses a name is in its used-by, by its path', () => {
  const files = {
    'src/price.ts': 'export function total(items: number[]) {\n  return items.length;\n}\n',
    'src/main.ts': "import { total } from './price';\n\nconsole.log(total([1]));\n",
    'src/a.ts': "import { total } from './price';\n\nexport function other() {\n  return total([2]);\n}\n",
    'test/price.test.ts': "import { test } from 'node:test';\nimport { total } from '../src/price';\n\ntest('adds', () => {\n  total([1, 2]);\n});\n",
    'legacy/run.js': "const { total } = require('../src/price');\n\nconsole.log(total([3]));\n",
    'shop/area.py': 'def area(w, h):\n    return w * h\n',
    'shop/print_area.py': 'from shop.area import area\n\nprint(area(1, 2))\n',
  };
  const code = new CodeGraph();
  code.setUniverse(Object.keys(files));
  for (const [path, source] of Object.entries(files)) code.set(path, extract(path, source));

  const users = ['legacy/run.js', 'src/a.ts#other', 'src/main.ts', 'test/price.test.ts'];
  assert.deepEqual(code.usedBy('src/price.ts#total'), users, 'a script, a test and a declaration, and no file twice');
  assert.deepEqual(code.usedBy('src/price.ts'), users, 'the file itself asked for');
  assert.deepEqual(code.usedBy('shop/area.py#area'), ['shop/print_area.py'], 'a Python script without functions');
  assert.deepEqual(code.usedBy('shop/area.py'), ['shop/print_area.py']);

  code.set('src/main.ts', extract('src/main.ts', 'console.log(2);\n'));
  assert.deepEqual(code.usedBy('src/price.ts#total'), ['legacy/run.js', 'src/a.ts#other', 'test/price.test.ts'], 'the file changed and no longer imports it');
});

test('a name finds its node', () => {
  assert.deepEqual(graph.find('helper'), ['src/store/helpers.ts#helper']);
  assert.deepEqual(graph.find('add'), ['src/store/Store.ts#Store.add']);
  assert.deepEqual(graph.find('Store.ts'), ['src/store/Store.ts']);
  assert.deepEqual(graph.find('src/Button.tsx#Button'), ['src/Button.tsx#Button']);
  assert.deepEqual(graph.find('nothing'), []);
});

test('a part of a name or of a path finds what contains it, only for who searches (#715)', () => {
  assert.deepEqual(graph.containing('toolbar'), ['src/Toolbar.tsx', 'src/Toolbar.tsx#Toolbar'], 'other capitals');
  assert.deepEqual(graph.containing('ELP'), ['src/store/helpers.ts', 'src/store/helpers.ts#helper'], 'the middle of a name');
  assert.deepEqual(graph.containing('store.AD'), ['src/store/Store.ts#Store.add'], 'a member with its class');
  assert.deepEqual(graph.containing('ad'), ['src/store/Store.ts#Store.add'], 'a member by its own name');
  assert.deepEqual(graph.containing('./src/lib'), ['src/lib/format.ts'], 'a folder');
  assert.deepEqual(graph.containing('l', 3), ['src/lib/format.ts', 'src/lib/format.ts#lower', 'src/Toolbar.tsx'], 'those that start with it first, up to the limit');
  assert.deepEqual(graph.containing('l', 1), ['src/lib/format.ts']);
  for (const none of ['nothing', '', ' ', './', 'src/Button.tsx#But']) assert.deepEqual(graph.containing(none), [], `"${none}"`);
  // Decisions, plans and coop show take what find gives as the thing that was named.
  for (const part of ['toolbar', 'Tool', 'Store.ad', 'src/lib', 'button.tsx']) assert.deepEqual(graph.find(part), [], `"${part}" is not a whole name`);
});

test('re-reading one file updates its edges without touching the others', () => {
  const local = new CodeGraph();
  local.setUniverse(Object.keys(FILES));
  for (const [path, source] of Object.entries(FILES)) local.set(path, extract(path, source));
  local.set('src/Button.tsx', extract('src/Button.tsx', 'export function Btn() {\n  return null;\n}\n'));
  assert.deepEqual(local.uses('src/Toolbar.tsx#Toolbar'), ['src/Button.tsx', 'src/lib/format.ts#title'], 'the import now points at a name that is gone: the file is all that is known');
  assert.deepEqual(local.usedBy('src/Button.tsx#Btn'), []);
  local.set('src/Button.tsx', extract('src/Button.tsx', FILES['src/Button.tsx']));
  assert.deepEqual(local.usedBy('src/Button.tsx#Button'), ['src/Toolbar.tsx#Toolbar']);
});

test('the same aliases again leave the edges as they are, others do not (#217)', () => {
  const code = new CodeGraph();
  const files = { 'a.ts': "import { b } from '@/b';\nexport const a = b;\n", 'src/b.ts': 'export const b = 1;\n', 'lib/b.ts': 'export const b = 2;\n' };
  const to = (folder) => ({ baseUrl: null, paths: [{ prefix: '@/', suffix: '', targets: [`${folder}/*`] }] });
  code.setUniverse(Object.keys(files));
  code.setAliases(to('src'));
  for (const [path, source] of Object.entries(files)) code.set(path, extract(path, source));
  assert.deepEqual(code.uses('a.ts#a'), ['src/b.ts#b']);
  code.setAliases(to('src'));
  assert.equal(code.stale, false);
  code.setAliases(to('lib'));
  assert.deepEqual(code.uses('a.ts#a'), ['lib/b.ts#b']);
});

test('hunk headers give the changed lines on both sides', () => {
  const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -3,2 +3 @@ function a() {', '@@ -10,0 +10,4 @@', '@@ -20,3 +23,0 @@ function c() {'].join('\n');
  const hunks = parseHunks(diff, 6, 80).get('a.ts');
  assert.deepEqual(hunks.oldRanges, [[3, 4], [20, 22]]);
  assert.deepEqual(hunks.newRanges, [[3, 3], [10, 13], [23, 23]], 'a pure deletion is placed at the line it happened at');
  assert.deepEqual(hunks.areas, ['function a', 'function c']);
});

// ---- the rules, with symbols ---------------------------------------------------------------

function peer(symbols, overrides = {}) {
  return {
    clientId: 'client-alice',
    user: 'alice',
    branch: 'feat/export',
    what: '',
    online: true,
    updatedAt: NOW,
    version: 1,
    lights: [{ nodeId: 'a.ts', path: 'a.ts', kind: 'edit', areas: [], ...(symbols ? { symbols } : {}), touchedAt: NOW - 60_000 }],
    ...overrides,
  };
}
const hits = (p) => hitsOn('a.ts', [p], NOW);

test('the same spot means the same declaration, or a class and its member; unknown means yes', () => {
  const light = (symbols) => peer(symbols).lights[0];
  assert.equal(sameSpot(['Toolbar'], light(['Toolbar'])), true);
  assert.equal(sameSpot(['Store.add'], light(['Store'])), true);
  assert.equal(sameSpot(['Store'], light(['Store.add'])), true);
  assert.equal(sameSpot(['Toolbar'], light(['exportAll'])), false);
  assert.equal(sameSpot(['Storefront'], light(['Store'])), false, 'a shared prefix is not a member');
  assert.equal(sameSpot(null, light(['Toolbar'])), true);
  assert.equal(sameSpot(['Toolbar'], light(undefined)), true);
  assert.equal(sameSpot([TOP_LEVEL], light([TOP_LEVEL])), true, 'two edits to the imports collide');
  const names = Array.from({ length: LIMITS.maxSymbols }, (_, i) => `f${i}`);
  assert.equal(sameSpot(['g'], light(names)), true, 'a list as long as it may be was cut');
  assert.equal(sameSpot(['g'], light(names.slice(1))), false);
});

test('someone active on another declaration of the file is a note, not a stop', () => {
  const s = newSessionState();
  const first = gateEdit(s, 'a.ts', hits(peer(['exportAll'])), NOW, ['Toolbar']);
  assert.equal(first.deny, undefined);
  assert.match(first.note, /changing: `exportAll`/);
  assert.match(first.note, /You are editing `Toolbar`, a different part/);
  assert.deepEqual(gateEdit(s, 'a.ts', hits(peer(['exportAll'])), NOW, ['Toolbar']), { note: undefined, overlapWith: [] }, 'said once');

  // Moving onto their declaration is still a stop, once.
  const collide = gateEdit(s, 'a.ts', hits(peer(['exportAll'])), NOW, ['exportAll']);
  assert.match(collide.deny, /changing the same code right now/);
  assert.deepEqual(gateEdit(s, 'a.ts', hits(peer(['exportAll'])), NOW, ['exportAll']).overlapWith, ['client-alice']);
});

test('an edit moved to another declaration after a stop is not reported as going on anyway (#218)', () => {
  const s = newSessionState();
  const edit = (target) => gateEdit(s, 'a.ts', hits(peer(['exportAll'])), NOW, [target]);
  assert.match(edit('exportAll').deny, /changing the same code right now/);
  assert.deepEqual(edit('Toolbar').overlapWith, []);
  assert.deepEqual(edit('exportAll').overlapWith, ['client-alice'], 'back on their code, it is');
  assert.deepEqual(edit('exportAll').overlapWith, [], 'once');
});

test('without symbols on either side the whole file is one spot', () => {
  assert.match(gateEdit(newSessionState(), 'a.ts', hits(peer(undefined)), NOW, ['Toolbar']).deny, /stop before editing a\.ts/);
  assert.match(gateEdit(newSessionState(), 'a.ts', hits(peer(['exportAll'])), NOW, null).deny, /changing this file right now/);
  const old = peer(['Toolbar'], { lights: [{ ...peer(['Toolbar']).lights[0], touchedAt: NOW - ACTIVE_WINDOW_MS - 1 }] });
  assert.equal(gateEdit(newSessionState(), 'a.ts', hits(old), NOW, ['Toolbar']).deny, undefined, 'old work on the same declaration is still only a note');
});

test('a related change is one line, once per changed declaration', () => {
  const alice = peer(['Button']);
  const near = [
    { peer: alice, light: { ...alice.lights[0], path: 'src/Button.tsx' }, mine: 'Toolbar', theirs: 'Button', relation: 'uses' },
    { peer: alice, light: { ...alice.lights[0], path: 'src/App.tsx' }, mine: 'Toolbar', theirs: 'App', relation: 'usedBy' },
  ];
  const s = newSessionState();
  const note = noteNear(s, 'src/shared.ts', near, NOW);
  assert.match(note, /^coop: `Toolbar` uses `Button` in src\/Button\.tsx \(alice\), which they are changing: your copy is from before that\.$/m);
  assert.match(note, /^coop: `Toolbar` is used by `App` in src\/App\.tsx \(alice\), which they are changing without your version: keep how `Toolbar` is used compatible, or tell your user\.$/m);
  assert.equal(note.split('\n').length, 2);
  assert.equal(noteNear(s, 'src/shared.ts', near, NOW), undefined);
  assert.equal(noteNear(newSessionState(), 'src/shared.ts', [], NOW), undefined);
});

test('many callers a teammate is changing are one line, once; of more than three files the rest is pointed to (#218)', () => {
  const alice = peer(['x']);
  const near = (path, theirs, relation = 'usedBy') => ({ peer: alice, light: { ...alice.lights[0], path }, mine: 'makeLoan', theirs, relation });
  const s = newSessionState();
  const callers = Array.from({ length: 15 }, (_, i) => near('tests/loans.ts', `test${i}`));
  const note = noteNear(s, 'src/shared.ts', callers, NOW);
  assert.equal(note.split('\n').length, 1);
  assert.match(note, /is used by `test0`, `test1`, .*`test7` and 7 more in tests\/loans\.ts \(alice\), which they are changing without your version: keep how `makeLoan` is used compatible/);
  assert.equal(noteNear(s, 'src/shared.ts', callers, NOW), undefined, 'and nothing at the next edits');
  assert.match(noteNear(s, 'src/shared.ts', [near('src/a.ts', 'one', 'uses'), near('src/a.ts', 'two', 'uses')], NOW), /uses `one`, `two` in src\/a\.ts \(alice\), which they are changing: your copy is from before that\.$/);

  const files = ['b', 'c', 'd', 'e', 'f'].map((name) => near(`src/${name}.ts`, 'run'));
  assert.match(noteNear(s, 'src/shared.ts', files, NOW), /^coop: `makeLoan` is used by `run` in src\/b\.ts \(alice\), `run` in src\/c\.ts \(alice\), `run` in src\/d\.ts \(alice\), which they .* More: coop graph src\/shared\.ts$/, 'one line');
  assert.match(noteNear(s, 'src/shared.ts', files, NOW), /^coop: `makeLoan` is used by `run` in src\/e\.ts \(alice\), `run` in src\/f\.ts \(alice\), which they .* or tell your user\.$/, 'what was left out comes at the next edit');
});

test('teammates who change what one edit uses, or what uses it, are one line for each direction, with who is away or changed it long ago', () => {
  const at = (who, path, theirs, relation, minutes = 1) => ({ peer: who, light: { ...who.lights[0], path, touchedAt: NOW - minutes * 60_000 }, mine: 'total', theirs, relation });
  const person = (name, overrides) => peer(['x'], { clientId: `client-${name}`, user: name, ...overrides });
  const [alice, bob, carol] = [person('alice'), person('bob', { as: 'bob:feat/pay' }), person('carol', { online: false })];
  assert.equal(
    noteNear(newSessionState(), 'src/cart.ts', [at(alice, 'src/types.ts', 'Order', 'uses'), at(bob, 'src/types.ts', 'Order', 'uses'), at(carol, 'src/pay.ts', 'charge', 'usedBy', 180)], NOW),
    'coop: `total` uses `Order` in src/types.ts (alice; bob:feat/pay), which they are changing: your copy is from before that.\n' +
      'coop: `total` is used by `charge` in src/pay.ts (carol, edited 3 h ago, offline now), which they are changing without your version: keep how `total` is used compatible, or tell your user.',
  );
});

test('symbols survive the wire, clamped like every other text from a peer', () => {
  const clean = sanitizePresenceUpdate({
    branch: 'b',
    what: '',
    version: 1,
    lights: [
      { path: 'a.ts', kind: 'edit', areas: [], symbols: ['Toolbar', 'x'.repeat(500), 7, ''], touchedAt: 1 },
      { path: 'b.ts', kind: 'edit', areas: [], touchedAt: 1 },
    ],
  });
  assert.deepEqual(clean.lights[0].symbols, ['Toolbar', 'x'.repeat(120)]);
  assert.equal('symbols' in clean.lights[1], false, 'no symbols stays "unknown", not "none"');
});

test('decisions are told once each, a few at a time, with one framing line in the session', () => {
  const decision = (id, node, text) => ({ id, node, text, author: 'alice', authorClientId: 'c', commit: '', at: NOW - 3 * 24 * 3_600_000 });
  const hits = [
    { decision: decision('d1', 'src/a.ts#run', 'Runs are idempotent.'), relation: 'same', mine: '', changes: 0 },
    { decision: decision('d2', 'src/a.ts', 'No default exports here.'), relation: 'same', mine: '', changes: 4 },
    { decision: decision('d3', 'src/b.ts#Queue', 'FIFO only.'), relation: 'uses', mine: 'run', changes: null },
    { decision: decision('d4', 'src/c.ts#main', 'Calls run once.'), relation: 'usedBy', mine: 'run', changes: 1 },
  ];
  const s = newSessionState();
  const first = noteDecisions(s, hits, NOW).split('\n');
  assert.equal(first.length, 5, 'three decisions, a pointer to the rest, the framing');
  assert.equal(first[0], 'coop: decision about `run` in src/a.ts (by alice, 3 days ago): "Runs are idempotent."');
  assert.equal(first[1], 'coop: decision about src/a.ts (by alice, 3 days ago, 4 commits to that file since): "No default exports here."');
  assert.equal(first[2], 'coop: decision about `Queue` in src/b.ts, which `run` uses (by alice, 3 days ago): "FIFO only."');
  assert.match(first[3], /more decisions apply here; list them with: coop decisions src\/c\.ts/);
  assert.match(first[4], /^A decision records a choice a teammate or their agent already made/);

  const second = noteDecisions(s, hits, NOW).split('\n');
  assert.equal(second[0], 'coop: decision about `main` in src/c.ts, which uses `run` (by alice, 3 days ago, 1 commit to that file since): "Calls run once."');
  assert.equal(second.length, 1, 'the framing came with the first');
  assert.equal(noteDecisions(s, hits, NOW), undefined);

  // As the daemon asks: without those it was told, the newest first.
  let left = Array.from({ length: 14 }, (_, i) => ({ ...hits[1], decision: decision(`m${i}`, 'src/m.ts', `Number ${i}.`) }));
  const read = (more = []) => {
    left = [...more, ...left].filter((hit) => !s.seen.has(`decision|${hit.decision.id}`));
    return noteDecisions(s, left, NOW)?.match(/Number \d+|more decisions/g)?.length;
  };
  assert.deepEqual([read(), read(), read(), read(), read()], [4, 4, 4, undefined, undefined], 'nine in all, and with the last of them that there are more');
  const newer = { ...hits[1], decision: decision('m14', 'src/m.ts', 'A newer one.') };
  const other = { ...hits[1], decision: decision('n1', 'src/n.ts', 'Number 1 of another file.') };
  assert.equal(read([newer, other]), 2, 'another file has its own, and of a newer one it is said that there is more');
});

test('the picture holds what is lit or decided, and what is one step away from it', async () => {
  const { buildViewGraph, MAX_VIEW_NODES } = await import('../packages/daemon/src/view.ts');
  const uses = { 'src/App.tsx#App': ['src/Toolbar.tsx#Toolbar'], 'src/Toolbar.tsx#Toolbar': ['src/Button.tsx#Button', 'src/util.ts#cx'], 'docs/guide.md': [] };
  const graph = {
    file: (path) => (path.endsWith('.md') ? null : {}),
    symbol: (id) => (id.endsWith('#Ghost') ? null : { kind: 'function', startLine: 3, endLine: 9 }),
    uses: (id) => uses[id] ?? [],
    usedBy: (id) => Object.keys(uses).filter((from) => uses[from].includes(id)),
  };
  const light = (path, kind, symbols, touchedAt = NOW - 60_000) => ({ nodeId: path, path, kind, areas: [], ...(symbols ? { symbols } : {}), touchedAt });
  const person = (id, online, lights) => ({ id, user: id, own: id === 'me', online, branch: 'b', what: '', updatedAt: NOW, plan: null, lights });
  const people = [
    person('me', true, [light('src/Toolbar.tsx', 'edit', ['Toolbar'])]),
    person('alice', true, [light('src/Button.tsx', 'intent', ['Button']), light('src/Button.tsx', 'edit', ['Button', 'Ghost']), light('docs/guide.md', 'edit')]),
    person('carol', false, [light('src/Button.tsx', 'edit', ['Button'])]),
  ];
  const decision = { id: 'd1', node: 'src/App.tsx#App', text: 'x', author: 'alice', authorClientId: 'c', commit: '', at: NOW };
  const view = buildViewGraph({ now: NOW, people, decisions: [decision], focus: [], graph });
  const byId = new Map(view.nodes.map((n) => [n.id, n]));

  assert.deepEqual([...byId.keys()].sort(), ['docs/guide.md', 'src/App.tsx#App', 'src/Button.tsx#Button', 'src/Button.tsx#Ghost', 'src/Toolbar.tsx#Toolbar', 'src/util.ts#cx']);
  const button = byId.get('src/Button.tsx#Button');
  assert.deepEqual(button.lights.map((l) => [people[l.person].id, l.kind, l.active]), [['alice', 'edit', true], ['carol', 'edit', false]], 'an edit wins over an intent; offline is not active');
  assert.deepEqual([button.kind, button.lines, button.missing, button.context], ['function', [3, 9], false, false]);
  assert.equal(byId.get('src/Button.tsx#Ghost').missing, true, 'named by a light, not declared here');
  assert.equal(byId.get('src/util.ts#cx').context, true, 'only a neighbour');
  assert.equal(byId.get('src/App.tsx#App').decisions, 1);
  assert.equal(byId.get('src/App.tsx#App').context, false, 'a decision is a reason to be in the picture');
  assert.equal(byId.get('docs/guide.md').kind, 'file');

  const edges = view.edges.map(([a, b]) => `${view.nodes[a].id} > ${view.nodes[b].id}`).sort();
  assert.deepEqual(edges, ['src/App.tsx#App > src/Toolbar.tsx#Toolbar', 'src/Toolbar.tsx#Toolbar > src/Button.tsx#Button', 'src/Toolbar.tsx#Toolbar > src/util.ts#cx']);
  assert.equal(view.hidden, 0);

  // Without a graph: the same lights, per file or per named declaration, and no links.
  const flat = buildViewGraph({ now: NOW, people, decisions: [], focus: [], graph: null });
  assert.equal(flat.edges.length, 0);
  assert.ok(flat.nodes.every((n) => !n.context && !n.missing));

  // A full picture says how much it left out, and keeps what is being changed now.
  const crowd = person('dave', true, Array.from({ length: MAX_VIEW_NODES + 10 }, (_, i) => light(`old/f${i}.txt`, 'edit', null, NOW - 3 * 3_600_000)));
  const full = buildViewGraph({ now: NOW, people: [people[0], crowd], decisions: [], focus: [], graph: null });
  assert.equal(full.nodes.length, MAX_VIEW_NODES);
  assert.equal(full.hidden, 11);
  assert.ok(full.nodes.some((n) => n.id === 'src/Toolbar.tsx#Toolbar'));
});

test('a folder with a # in its name changes the paths and nothing else', async () => {
  const moved = new CodeGraph();
  moved.setUniverse(Object.keys(FILES).map((path) => `F#/${path}`));
  moved.setAliases({ baseUrl: null, paths: [{ prefix: '@/', suffix: '', targets: ['F#/src/*'] }] });
  for (const [path, source] of Object.entries(FILES)) moved.set(`F#/${path}`, extract(`F#/${path}`, source));
  const there = (ids) => ids.map((id) => `F#/${id}`);
  for (const path of Object.keys(FILES)) for (const id of [path, ...graph.file(path).symbols.map((one) => `${path}#${one.name}`)]) {
    assert.deepEqual([moved.uses(`F#/${id}`), moved.usedBy(`F#/${id}`), moved.find(`F#/${id}`)], [graph.uses(id), graph.usedBy(id), [id]].map(there), id);
  }

  const { buildViewGraph } = await import('../packages/daemon/src/view.ts');
  const lights = [{ nodeId: 'F#/src/App.tsx', path: 'F#/src/App.tsx', kind: 'edit', areas: [], symbols: ['App'], touchedAt: NOW }];
  const view = buildViewGraph({ now: NOW, people: [{ id: 'me', user: 'me', own: true, online: true, branch: 'b', what: '', updatedAt: NOW, plan: null, lights }], decisions: [], focus: [], graph: moved });
  assert.deepEqual(view.nodes.map((n) => [n.path, n.symbol, n.missing]), [['F#/src/App.tsx', 'App', false], ['F#/src/Toolbar.tsx', 'Toolbar', false]]);
  lights[0].symbols = ['test "1/2 #3"'];
  const titled = buildViewGraph({ now: NOW, people: [{ id: 'me', user: 'me', own: true, online: true, branch: 'b', what: '', updatedAt: NOW, plan: null, lights }], decisions: [], focus: [], graph: moved });
  assert.deepEqual(titled.nodes.map((n) => [n.path, n.symbol, n.missing]), [['F#/src/App.tsx', 'test "1∕2 #3"', false]]);
});

test('the overlaps of the picture follow the rule of the stop, and are found before the picture is cut', async () => {
  const { buildViewGraph, MAX_VIEW_NODES } = await import('../packages/daemon/src/view.ts');
  const HOUR_AGO = NOW - 3_600_000;
  const light = (path, kind, symbols) => ({ nodeId: path, path, kind, areas: [], ...(symbols ? { symbols } : {}), touchedAt: HOUR_AGO });
  const person = (id, lights) => ({ id, user: id, own: id === 'me', online: true, branch: 'b', what: '', updatedAt: NOW, plan: null, lights });
  const uses = { 'page.ts#Page': ['api.ts#Api', 'cart.ts#total'] };
  const graph = { file: () => ({}), symbol: () => null, uses: (id) => uses[id] ?? [], usedBy: () => [] };
  const view = (...people) => buildViewGraph({ now: NOW, people, decisions: [], focus: [], graph });
  const overlaps = (...people) => view(...people).overlaps.map((o) => [o.ids.join(o.uses ? ' uses ' : ' + '), o.lights.map((l) => `${people[l.person].id} ${l.kind}`).sort().join(', ')]);

  assert.deepEqual(overlaps(person('me', [light('api.ts', 'edit', ['Api.get'])]), person('bob', [light('api.ts', 'edit', ['Api'])])), [['api.ts#Api + api.ts#Api.get', 'bob edit, me edit']], 'a class and one of its members');
  assert.deepEqual(overlaps(person('me', [light('cart.ts', 'intent')]), person('bob', [light('cart.ts', 'edit', ['total', 'Tax'])])), [['cart.ts + cart.ts#total + cart.ts#Tax', 'bob edit, me intent']], 'a whole file and what is in it, once');
  assert.deepEqual(overlaps(person('me', [light('page.ts', 'edit', ['Page'])]), person('bob', [light('api.ts', 'intent', ['Api']), light('cart.ts', 'edit')])), [['page.ts#Page uses api.ts#Api', 'bob intent, me edit'], ['page.ts#Page uses cart.ts', 'bob edit, me edit']]);
  for (const [what, mine, theirs] of [
    ['two plans', light('cart.ts', 'intent'), light('cart.ts', 'intent', ['total'])],
    ['two members', light('api.ts', 'edit', ['Api.get']), light('api.ts', 'edit', ['Api.put'])],
    ['names that begin alike', light('api.ts', 'edit', ['Api']), light('api.ts', 'edit', ['ApiError'])],
    ['two files', light('api.ts', 'edit'), light('cart.ts', 'edit')],
  ]) assert.deepEqual(overlaps(person('me', [mine]), person('bob', [theirs])), [], what);
  assert.deepEqual(overlaps(person('me', [light('api.ts', 'edit', ['Api', 'Api.get'])])), [], 'one person alone');

  // A commit that both branches have, as when one was started from the other, is no overlap; what is changed on top of it is.
  const at = (path, commit) => ({ ...light(path, 'edit'), commit });
  const listed = (commits, ...people) => buildViewGraph({ now: NOW, people, decisions: [], focus: [], graph, commits }).overlaps.length;
  const [me, bob, carol] = [(l) => person('me', [l]), (l) => person('bob', [l]), (l) => person('carol', [l])];
  assert.equal(listed([], me(light('cart.ts', 'edit')), bob(light('cart.ts', 'edit'))), 1, 'neither is committed');
  assert.equal(listed(['c1'], me(at('cart.ts', 'c1')), bob(at('cart.ts', 'c1'))), 0);
  assert.equal(listed(['c1'], me(light('cart.ts', 'edit')), bob(at('cart.ts', 'c1'))), 0, 'mine is made from theirs');
  assert.equal(listed(['c1'], me(at('cart.ts', 'c1')), bob(light('cart.ts', 'edit'))), 1, 'theirs has moved on');
  assert.equal(listed([], bob(at('cart.ts', 'c1')), carol(at('cart.ts', 'c1'))), 0, 'two teammates');
  assert.equal(listed(['c1'], bob(at('cart.ts', 'c1')), carol(light('cart.ts', 'edit'))), 1, 'what is here still overlaps between two others');

  // A teammate with more changed files than the picture holds pushes nobody's overlap out of it.
  const crowd = person('carol', Array.from({ length: MAX_VIEW_NODES + 10 }, (_, i) => light(`gen/f${i}.ts`, 'edit')));
  const full = view(person('me', [light('zz.ts', 'edit', ['pay'])]), person('bob', [light('zz.ts', 'edit', ['pay'])]), crowd);
  assert.deepEqual(full.overlaps.map((o) => o.ids), [['zz.ts#pay']]);
  assert.ok(full.nodes.some((n) => n.id === 'zz.ts#pay'));
  assert.equal(full.nodes.length, MAX_VIEW_NODES);
  assert.equal(full.moreOverlaps, 0);

  // More than the list holds: what is being edited now is in it, and the rest is counted.
  const [mine, theirs] = [light('zz.ts', 'edit', ['pay']), { ...light('zz.ts', 'edit', ['pay']), touchedAt: NOW }];
  const many = view(person('me', [...crowd.lights, mine]), person('bob', [...crowd.lights, theirs]));
  assert.deepEqual([many.overlaps.length, many.moreOverlaps, many.overlaps[0].ids], [100, MAX_VIEW_NODES + 11 - 100, ['zz.ts#pay']]);
});

test('import checks tie fields to their typed receiver and keep private analysis out of the graph', () => {
  const text = `import type { Item as Doc } from './types';
    function totals(rows: readonly Doc[], other: {kind: string}) {
      const wrong = other.kind;
      for (const row of rows) console.log(row.sizeBytes);
      rows.some(row => row.starred);
      return rows.map((row) => row.updatedAt);
    }
    const show = (row: Doc) => [row.title, others.map(row => row.kind), "row.kind"]; // row.kind
  `;
  assert.deepEqual(extract('new.ts', text, 'imports').imports[0].fields, ['sizeBytes', 'starred', 'updatedAt', 'title']);
  assert.equal(extract('new.ts', text).imports[0].fields, undefined);
  assert.equal(extract('new.ts', text + 'const x =', 'imports'), null);
});

test('a parameter named in a type is no value of the code around it (#217)', () => {
  const fields = (code) => extract('Row.tsx', `import type { Doc } from './doc';\n${code}`, 'imports').imports[0].fields;
  for (const type of ['interface P { on: (item: Doc) => void }', 'type P = new (item: Doc) => void;', 'interface P { on(item: Doc): void }', 'interface P { (item: Doc): void }', 'interface P { new (item: Doc): P }', 'declare function p(item: Doc): void;', 'abstract class P { abstract on(item: Doc): void }']) {
    assert.equal(fields(`${type}\nfunction Row({ item }: Props) { return item.kind; }\n`), undefined, type);
  }
  assert.deepEqual(fields('interface P { on: (item: Doc) => void }\nconst kind = (d: Doc) => d.kind;\n'), ['kind']);
  assert.deepEqual(fields('const row = (item: Doc, on: (item: string) => void) => item.kind;\n'), ['kind'], 'nor does it hide the one around it');
});

test('what a function requires of its callers, and what each use of an import gives (#85)', () => {
  const api = extract('Toolbar.tsx', `export interface Props { title: string; count?: number; onExport: () => void }
    export function Toolbar({ title }: Props) { return <b>{title}</b>; }
    export const Row = ({ title }: { title: string; note?: string }, key: string, more = 1, ...rest: string[]) => title;
    const hidden = (a: string) => a;
    export const Loose = (props: Props & { x: number }) => null;
    export const Wrapped = memo((props: Props) => null);
  `, 'exports').signatures;
  const asks = ({ shape, ...rest }) => rest;
  assert.deepEqual(api.get('Toolbar').shape.types, new Map([['(0)', 'Props'], ['()', '']]));
  assert.deepEqual(asks(api.get('Toolbar')), { params: ['argument 1'], max: 1, props: new Set(['title', 'onExport']) });
  assert.deepEqual(asks(api.get('Row')), { params: ['argument 1', 'key'], max: Infinity, props: new Set(['title']) });
  assert.deepEqual(asks(api.get('Loose')), { params: ['props'], max: 1, props: null });
  assert(!api.has('hidden') && !api.has('Wrapped') && api.get('Props').shape && !api.get('Props').props);
  // The type of the constant, or the overloads, say what a call has to give (#217).
  const typed = extract('parse.ts', `type Parse = (source: string, name?: string) => string[];
    export const parse: Parse = (source, name) => [];
    export function split(a: string): string[];
    export function split(a: string, by?: string): string[];
    export function split(a: string, by: string) { return []; }
    export const plain = (source: string, name: string) => [];
  `, 'exports').signatures;
  assert.deepEqual([...typed.keys()], ['plain']);
  // A component typed on its constant says the same as one typed on its parameter (#674).
  const components = extract('Card.tsx', `interface Props { title: string; note?: number }
    export const Card = ({ title }: Props) => <b>{title}</b>;
    export const Typed: React.FC<Props> = ({ title }) => <b>{title}</b>;
    export const Short: FC<Props> = ({ title }) => <b>{title}</b>;
    export const Long: FunctionComponent<Props> = ({ title }) => <b>{title}</b>;
    export const Qualified: React.FunctionComponent<Props> = ({ title }) => <b>{title}</b>;
    export const Inline: FC<{ title: string; note?: number }> = ({ title }) => <b>{title}</b>;
    export const Parse: Parse = (source) => [];
  `, 'exports').signatures;
  for (const name of ['Card', 'Typed', 'Short', 'Long', 'Qualified', 'Inline']) {
    assert.deepEqual(asks(components.get(name)), { params: ['argument 1'], max: 1, props: new Set(['title']) }, name);
  }
  assert(!components.has('Parse'), 'another type on a constant is still skipped');
  const uses = extract('use.tsx', `import { Toolbar, format, Other } from './Toolbar';
    const a = <Toolbar title="a" onExport={go} />;
    const b = <Toolbar><i /></Toolbar>;
    const c = <Toolbar {...props} />;
    const d = <Toolbar title="d">text</Toolbar>;
    const e = <Toolbar></Toolbar>;
    format(1, 'x'); format(); format(...args); other.format(1);
  `, 'imports').imports;
  assert.deepEqual(uses[0].jsx, [['title', 'onExport'], ['children'], ['title', 'children'], []]);
  assert.deepEqual(uses[1].calls, [2, 0]);
  assert.equal(uses[2].jsx, undefined);
});

test('export checks respect aliases, re-exports, default-only declarations and incomplete types', () => {
  const text = `type Row = { title: string; kind: string };
    export { Row as Item };
    export { typeLabel as kindLabel } from './helpers';
    export default function oldName() {}
    export interface Child extends Row { title: string }
    export interface Indexed { [key: string]: string }
  `;
  const api = extract('types.ts', text, 'exports').namedExports;
  assert.deepEqual(api.get('Item'), new Set(['title', 'kind']));
  assert(!api.has('Row') && !api.has('oldName'));
  assert.deepEqual(api.get('Child'), new Set(['title', 'kind']));
  for (const name of ['kindLabel', 'Indexed']) assert.equal(api.get(name), null);
  assert(extract('types.ts', "export * from './next';", 'exports').namedExports.has('*'));
  assert.equal(extract('types.ts', 'export interface Item {', 'exports'), null);
});

test('Python: fields of a class, and what a function requires; silent where the syntax does not tell all (#107)', () => {
  const api = extract('m.py', `from dataclasses import dataclass, field
import dataclasses

@dataclass(frozen=True)
class Loan:
    """Taken and given back."""
    id: str
    taken: date = field(default=None)
    LIMIT = 3

    @property
    def is_open(self): return True

    def close(self):
        self.closed = True

class Plain:
    x: int

@dataclasses.dataclass
class Early:
    x: int
Early.y = property(lambda self: self.x)

class Child(Loan):
    x: int
@frozen
class Decorated:
    x: int
class Dynamic:
    x: int
    def __getattr__(self, name): return 1
class Made:
    x: int
    def __init__(self, x): self.x = x
@dataclass
class Compat:
    x: int
    def __post_init__(self): object.__setattr__(self, 'y', self.x)
class Bare:
    x = 1
class Branch:
    x: int
    if WINDOWS:
        y: int

if FAST:
    class Either:
        x: int
class Twice:
    x: int
Twice = wrap(Twice)

def fee(loan: Loan, item, /, today=None, *, note): pass
async def load(path: str): pass
def rest(a, *args): pass
def words(a, **kw: int): pass
@cached
def wrapped(a): pass
def again(a): pass
def again(a, b): pass
`, 'exports');
  const shape = (name) => { const found = api.namedExports.get(name); return found && [...found]; };
  assert.deepEqual(shape('Loan'), ['id', 'taken', 'LIMIT()', 'is_open()', 'close()', 'closed()']);
  assert.deepEqual(shape('Plain'), ['x']);
  for (const name of ['Early', 'Child', 'Decorated', 'Dynamic', 'Made', 'Compat', 'Bare', 'Branch', 'Either', 'Twice']) assert.equal(shape(name), null, name);
  const args = [{ name: 'loan', needed: true, by: 'place' }, { name: 'item', needed: true, by: 'place' }, { name: 'today', needed: false }, { name: 'note', needed: true, by: 'name' }];
  assert.deepEqual([...api.signatures].filter(([name]) => /^[A-Z]/.test(name)).map(([name, { params }]) => [name, ...params]), [['Plain'], ['Dynamic'], ['Made', 'x'], ['Bare'], ['Branch']]);
  assert.deepEqual([...api.signatures].filter(([name]) => !/^[A-Z]/.test(name)), [['fee', { params: ['loan', 'item'], props: null, args }], ['load', { params: ['path'], props: null, args: [{ name: 'path', needed: true }] }]]);
});

test('Python: fields are tied to values of an imported class, calls to an imported function (#107)', () => {
  const used = (code, head = 'from .models import Loan as L, fee\nfrom .rules import fees\nimport app.models\nimport app.models as m\n') =>
    Object.fromEntries(extract('app/use.py', head + code, 'imports').imports.filter((i) => i.fields || i.calls).map((i) => [`${i.from}:${i.imported}`, [i.fields ?? [], i.calls ?? []]]));
  // What is read.
  assert.deepEqual(used('def f(a: L, b: "L", c: L | None = None, *, d: Optional[L]): return a.a, b.b, c.c, d.d'), { './models:Loan': [['a', 'b', 'c', 'd'], []] });
  assert.deepEqual(used('def f():\n    x = L(taken=1, **more)\n    return lambda: x.due'), { './models:Loan': [['taken', 'due'], []] });
  assert.deepEqual(used('def f(rows: list[L]):\n    for r in rows: r.a\n    return [r.b for r in rows if r.c]'), { './models:Loan': [['a', 'b', 'c'], []] });
  assert.deepEqual(used('fee(1, 2)\nfees.late(1)\napp.models.fee()\ndef f(x: m.Loan): return x.due, m.fee(1)'), {
    './models:fee': [[], [2]],
    './rules/fees:late': [[], [1]],
    'app/models:fee': [[], [1]],
    'app/models:Loan': [['due'], []],
  });
  // What is not: the value, or the name, may be something else.
  for (const code of [
    'def f(a): return a.taken',
    'def f(a: L):\n    a = other()\n    return a.taken',
    'def f(a: L):\n    for a in rows: a.taken',
    'def f(a: L):\n    with g() as a: a.taken',
    'def f(a: L): return [a.taken for a in rows]',
    'def f(a: L):\n    if hasattr(a, "taken"): return a.taken',
    'def f(a: L): return getattr(a, "taken")',
    'def f(a: L | Old): return a.taken',
    'def f(a: L):\n    def g():\n        nonlocal a\n        a = 1\n    return a.taken',
    'def f(a: L):\n    b, a = 1, 2\n    return a.taken',
    'def f(a: L): return lambda a: a.taken',
    'def f(a: dict[str, L]): return a.taken',
    'class A:\n    a: L\n    def f(self): return a.taken',
    'def f(fee): return fee(1)',
    'def f():\n    from old import fee\n    fee(1)',
    'fee(*args)\nfee(1, **kw)\nx.fee(1)',
    'def fee(a): pass\nfee(1)',
    'def f(fees): fees.late(1)',
  ]) assert.deepEqual(used(code), {}, code);
  assert.deepEqual(used('fee(1)', 'try:\n    from .a import fee\nexcept ImportError:\n    from .b import fee\n'), {}, 'one name from two places');
});

test('Python: a call is held against the changed parameters by position and by name; silent where they cannot be known (#115)', () => {
  const local = new LocalGraph({ root: tmpdir() }, graphModule, extract, () => {});
  /** What is told of `call` once `def place(was)` is `def place(now)`; either may be the whole module instead. */
  const told = (was, now, call) => {
    const [before, after] = [was, now].map((text) => (text.includes('\n') ? text : `def place(${text}): pass\n`));
    const uses = extract('use.py', `from .shop import place\nimport functools\n${call}\n`, 'imports').imports.filter((item) => item.imported === 'place');
    return [...local.removed('shop.py', before, after, uses), ...[...local.gained('shop.py', before, after, uses)].map(([name, parts]) => `${name} without ${parts}`)];
  };
  // [was, now, call, told]
  for (const [was, now, call, ...expected] of [
    ['order, urgent=False', 'order, rush=False', 'place(1, urgent=True)', 'place(urgent=)'],
    ['order, urgent', 'order, rush', 'place(1, urgent=True)', 'place(urgent=)', 'place without rush'],
    ['order, urgent=False', 'order, currency, urgent=False', 'place(1, urgent=True)', 'place without currency'],
    ['order, urgent=False', 'order, *, currency, urgent=False', 'place(1, urgent=True)', 'place without currency'],
    ['order, urgent=False', 'order, *, currency, urgent=False', 'place(1)', 'place without currency'],
    ['order, urgent', 'order, currency, urgent', 'place(1, 2)', 'place without currency'],
    ['order, urgent=False', 'order, urgent', 'place(order=1)', 'place without urgent'],
    ['order, item=1', 'item, order', 'place(1, item=2)', 'place without order'],
    ['order', 'order, /', 'place(order=1)', 'place(order=)', 'place without order'],
    ['order, item', 'order', 'place(1, 2)', 'place(order, item)'],
    ['order, item=1', 'order, *, item=1', 'place(1, 2)', 'place(order, item)'],
    ['order, item', 'order, *, item', 'place(1, 2)', 'place without item'],
    ['order=1', 'def place[T = int](order: T, item: int = 1): pass\n', 'place()', 'place without order'],
    // It still fits.
    ['order, item, rush=False', 'order, item', 'place(1, \\\n  2)'],
    ['order, urgent=False', 'order, urgent=False, currency="EUR"', 'place(1, urgent=True)'],
    ['order, urgent=False', 'order, *, urgent: bool', 'place(1, urgent=True)'],
    ['order, urgent=False', 'urgent, order', 'place(urgent=True, order=1)'],
    ['order, urgent=False', 'order', 'place(1)'],
    ['order', 'def place[T = int](order: T, item: int = 1): pass\n', 'place(1)'],
    // What it takes, or is given, is not known.
    ['order, urgent=False', 'order, **options', 'place(1, urgent=True)'],
    ['order, **options', 'order', 'place(1, urgent=True)'],
    ['order, urgent=False', '*orders, rush=False', 'place(1, urgent=True)'],
    ['order, urgent=False', 'order, currency', 'place(1, urgent=True, **more)'],
    ['order, urgent=False', 'order, currency', 'place(*more, urgent=True)'],
    ['order, urgent=False', 'order, rush', 'functools.partial(place, urgent=True)(1)'],
    ['order, urgent=False', 'order, rush', 'place = functools.partial(place, 1)\nplace(urgent=True)'],
    ['order, urgent=False', '@click.command()\ndef place(order): pass\n', 'place(1, urgent=True)'],
    ['order, urgent=False', '@overload\ndef place(order: int): ...\n@overload\ndef place(order: str): ...\ndef place(order, rush=False): pass\n', 'place(1, urgent=True)'],
    ['order, urgent=False', 'def place(order): pass\nplace = wrap(place)\n', 'place(1, urgent=True)'],
    // A class, by the `__init__` of its own; one without it and without a base takes nothing.
    ['class place:\n    def __init__(self, order, urgent): pass\n', 'class place:\n    def __init__(self, order, rush): pass\n', 'place(1, urgent=True)', 'place(urgent=)', 'place without rush'],
    ['class place(Base):\n    def __init__(self, order): pass\n', 'class place(Base):\n    """As:\n    def __init__(self, order)"""\n    def __init__(self, order, *, rush): pass\n', 'place(1)', 'place without rush'],
    ['class place(metaclass=ABCMeta):\n    def __init__(self, order, urgent=False): pass\n', 'class place(metaclass=ABCMeta):\n    def __init__(self, order): pass\n', 'place(1, True)', 'place(order, urgent)'],
    ['class place:\n    rate = 1\n', 'class place:\n    def __init__(self, order): pass\n', 'place()', 'place without order'],
    ['class place:\n    def __init__(self, order): pass\n', 'class place:\n    rate = 1\n', 'place(1)', 'place(order)'],
    ['order', 'class place:\n    def __init__(self, order, rush): pass\n', 'place(1)', 'place without rush'],
    ['class place:\n    def __init__(self, order): pass\n', 'class place:\n    def __init__(self, /, order, rush=False): pass\n', 'place(order=1)'],
    // What a base, a metaclass, a decorator or other code makes of the call is not known.
    ...[
      'class place(Base):\n    rate = 1\n',
      'class place(metaclass=Once):\n    def __init__(self, order, rush): pass\n',
      'class place(str, enum.Enum):\n    def __init__(self, order, rush): pass\n',
      '@dataclass\nclass place:\n    order: int\n    rush: bool\n',
      'class place:\n    def __new__(cls, *given): pass\n    def __init__(self, order, rush): pass\n',
      'class place:\n    @inject\n    def __init__(self, order, rush): pass\n',
      'class place:\n    if FAST:\n        def __init__(self, order): pass\n    else:\n        def __init__(self, order, rush): pass\n',
      'class place:\n    __init__ = made\n',
      'class place:\n    def __init__(self, order, rush): pass\nplace.__init__ = made\n',
      'class place:\n    def __init__(self, *given): pass\n',
      'class place:\n    def __init__(*given): pass\n',
      'class place:\n    def __init__(self, order, rush): pass\nfrom .more import *\n',
    ].map((now) => ['class place:\n    def __init__(self, order): pass\n', now, 'place(1)']),
    // Wrong before the change too.
    ['order', 'order, rush', 'place(1, urgent=True)'],
    ['order, urgent', 'order, urgent, rush', 'place(urgent=True)'],
  ]) assert.deepEqual(told(was, now, call), expected, `${was} -> ${now}: ${call}`);
  // A field of a dataclass given by keyword is told as a field, as before.
  const data = (field) => `@dataclass\nclass place:\n    ${field}: int\n`;
  assert.deepEqual(told(data('urgent'), data('rush'), 'place(urgent=1)'), ['place.urgent']);
});

test('Python: declarations with their decorators and members, imports within the repository, importable names', () => {
  const files = {
    'app/__init__.py': 'from .models import User\n',
    'app/models.py': [
      'import os',
      'from dataclasses import dataclass',
      'from . import util',
      'from .util import slug as make_slug',
      'from ..shared.text import clean',
      'import shared.text as text',
      '',
      'LIMIT = 10',
      '',
      '@dataclass',
      'class User:',
      '    name: str',
      '',
      '    @property',
      '    def slug(self):',
      '        return make_slug(clean(self.name))[:LIMIT]',
      '',
      '@util.cached',
      'async def load(path):',
      '    return User(text.clean(os.path.basename(path)))',
      '',
    ].join('\n'),
    'app/util.py': 'def slug(s):\n    return s.lower()\n\ndef cached(f):\n    return f\n',
    'shared/text.py': 'def clean(s):\n    return s.strip()\n',
    'src/lib/__init__.py': 'VERSION = "1"\n',
    'main.py': 'from app import User, models\nimport lib\n\ndef run():\n    return User(lib.VERSION), models.load("x")\n',
  };
  const py = new CodeGraph();
  py.setUniverse(Object.keys(files));
  for (const [path, source] of Object.entries(files)) py.set(path, extract(path, source));

  assert.deepEqual(
    py.file('app/models.py').symbols.map((s) => `${s.kind} ${s.name} ${s.startLine}-${s.endLine}`),
    ['variable LIMIT 8-8', 'class User 10-16', 'field User.name 12-12', 'method User.slug 14-16', 'function load 18-20'],
  );
  assert.deepEqual(symbolsAt(py.file('app/models.py'), [[14, 14]]), ['User.slug'], 'a decorator belongs to what it decorates');
  assert.deepEqual(symbolsAt(py.file('app/models.py'), [[18, 18]]), ['load']);
  assert.deepEqual(py.uses('app/models.py#User.slug'), ['app/models.py#LIMIT', 'app/util.py#slug', 'shared/text.py#clean']);
  assert.deepEqual(py.uses('app/models.py#load'), ['app/models.py#User', 'app/util.py#cached', 'shared/text.py#clean'], 'the standard library is ignored');
  assert.deepEqual(py.uses('main.py#run'), ['app/models.py#User', 'app/models.py#load', 'src/lib/__init__.py#VERSION']);
  assert.deepEqual(py.usedBy('shared/text.py#clean'), ['app/models.py#User', 'app/models.py#User.slug', 'app/models.py#load']);
  assert.equal(py.resolve('app/models.py', 'os'), null);

  const api = extract('m.py', 'from .a import f\nA = B = 1\ntry:\n    import fast\nexcept ImportError:\n    fast = None\ndef g():\n    hidden = 1\nclass K:\n    x = 1\n', 'exports').namedExports;
  assert.deepEqual([...api.keys()], ['f', 'A', 'B', 'fast', 'g', 'K']);
  assert(extract('m.py', 'from .a import *\n', 'exports').namedExports.has('*'));
  assert.equal(extract('m.py', 'def g(:\n', 'exports'), null);
  assert.deepEqual(extract('m.py', 'if T:\n    from .a import f as g\ndef h(): pass\n', 'imports'), { symbols: [], imports: [{ local: 'g', imported: 'f', from: './a' }], reexports: [{ exported: 'g', imported: 'f', from: './a' }], defaultExport: null, exportAliases: {}, modules: [{ from: './a', names: ['f'] }] });
});

test('Python: an absolute import is looked for from the folders above its package, never in the package (#217)', () => {
  const resolve = (from, specifier, ...files) => resolveAmong(from, specifier, new Set(files), { baseUrl: null, paths: [] });
  const backend = ['backend/shop/__init__.py', 'backend/shop/models.py', 'backend/orders/__init__.py'];
  assert.equal(resolve('backend/orders/views.py', 'shop/models', ...backend), 'backend/shop/models.py');
  assert.equal(resolve('backend/orders/views.py', 'shop/models', ...backend, 'shop/models.py'), 'backend/shop/models.py', 'the nearest one');
  assert.equal(resolve('orders/views.py', 'shop/models', ...backend, 'shop/models.py'), 'shop/models.py');
  assert.equal(resolve('orders/views.py', 'shop/models', ...backend), null, 'not in a folder beside it');
  assert.equal(resolve('backend/tests/unit/test_a.py', 'shop/models', 'backend/src/shop/models.py'), 'backend/src/shop/models.py');
  assert.equal(resolve('tools/run.py', 'config', 'tools/config.py'), 'tools/config.py', 'next to a script');
  assert.equal(resolve('tools/run.py', 'config', 'tools/config.py', 'config.py'), 'config.py');
  const lib = ['lib/__init__.py', 'lib/typing.py', 'lib/util/__init__.py', 'lib/util/typing.py', 'lib/bare/a.py'];
  for (const from of ['lib/a.py', 'lib/util/lang.py', 'lib/bare/a.py']) assert.equal(resolve(from, 'typing', ...lib), null, from);
  assert.equal(resolve('lib/util/lang.py', './typing', ...lib), 'lib/util/typing.py');
  assert.equal(resolve('__init__.py', 'lang', '__init__.py', 'lang.py'), 'lang.py');
  // Asked among a few files only (those that are gone), the packages are those of the whole repository.
  const code = new CodeGraph();
  code.setUniverse([...backend, ...lib]);
  assert.equal(code.resolve('backend/orders/views.py', 'shop/old', new Set(['shop/old.py', 'backend/shop/old.py'])), 'backend/shop/old.py');
  assert.equal(code.resolve('lib/util/lang.py', 'redis', new Set(['lib/util/redis.py'])), null);
});

test('Python: a default of a type parameter, as from Python 3.13, does not hide the file (#737)', () => {
  const read = (code, check) => extract('a.py', `${code}\n\ndef load_entry(name): ...\n`, check);
  for (const code of [
    'class A[T = int]:\n    data: T',
    'class A[T: Base = Base]:\n    data: T',
    'class A[T: dict[str, int] = dict[str, int]](Base[T]):\n    data: T',
    'class A[*Ts = *tuple[int], **P = [int]]:\n    data: int',
    'def f[T = int](x: T) -> T:\n    return x',
    'type Rows[T = int] = list[T]',
    'class A[\n    T = int,  # not [this = one]\n    *Ts = *tuple[\n        int,\n    ],\n]:\n    data: T',
    'class A[T = "a ] = b"]:\n    data: T',
    'class A:\n    async def f[T: (int, str) = int](self, x: T = 1, *, y=2): ...',
    'NOTE = """class A[T = int"""  # def f[T = 1\nclass A[T = int]: ...',
  ]) {
    assert.equal(read(code).symbols.at(-1).name, 'load_entry', code);
    assert(read(code, 'exports')?.namedExports.has('load_entry'), code);
  }
  assert.deepEqual(read('class A[T: Base = Other]: ...').symbols[0].refs, ['T', 'Base', 'Other']);
  assert.deepEqual(read('class A[T = Other]: ...').symbols[0].refs, ['T', 'Other']);
  assert.equal(read('class A[\n    T = int,\n]: ...').symbols.at(-1).startLine, 5);
  for (const half of ['class A[T = int:\n    data: T', 'class A[T = ]:\n    data: T', 'class A[T = int = str]:\n    data: T', 'class A[T = int]\n    data: T']) assert.equal(read(half, 'exports'), null, half);
});

test('Python: an absolute import leads to another project of the repository, by its pyproject.toml (#701)', async (t) => {
  const resolve = (from, specifier, files, among = files) => resolveAmong(from, specifier, new Set(among), loadAliases('.', files), new Set(files));
  const core = 'packages/core/src/core/price.py';
  const workspace = ['pyproject.toml', 'packages/core/pyproject.toml', 'packages/core/src/core/__init__.py', core, 'packages/core/tests/util.py', 'packages/core/scripts/release.py', 'packages/api/pyproject.toml', 'packages/api/src/api/cart.py', 'packages/api/tests/util.py'];
  const cart = 'packages/api/src/api/cart.py';
  assert.equal(resolve(cart, 'core/price', workspace), core);
  assert.equal(resolve(cart, 'core', workspace), 'packages/core/src/core/__init__.py');
  assert.equal(resolve('tools/run.py', 'core/price', workspace), core, 'from a file of no project');
  const flat = ['packages/core/pyproject.toml', 'packages/core/core/price.py', 'packages/core/rates.py', cart];
  assert.equal(resolve(cart, 'core/price', flat), 'packages/core/core/price.py', 'without src/');
  assert.equal(resolve(cart, 'rates', flat), 'packages/core/rates.py', 'a module that is one file');
  // The folders above the file come first, and what two projects have is of neither.
  for (const name of ['core', 'api']) assert.equal(resolve(`packages/${name}/tests/test_a.py`, 'tests/util', workspace), `packages/${name}/tests/util.py`);
  assert.equal(resolve(cart, 'core/price', [...workspace, 'packages/api/src/core/price.py']), 'packages/api/src/core/price.py');
  const services = ['a/pyproject.toml', 'a/app/main.py', 'a/app/models.py', 'b/pyproject.toml', 'b/app/models.py'];
  assert.equal(resolve('a/app/main.py', 'app/models', services, ['b/app/models.py']), null, 'asked among the files of a teammate only');
  assert.equal(resolve('main.py', 'app/models', services), null);
  assert.equal(resolve(cart, 'scripts/release', workspace), null, 'beside the src/ of another project');
  const rooted = ['pyproject.toml', 'src/app/main.py', 'scripts/release.py', 'b/pyproject.toml', 'b/src/scripts/helper.py', cart];
  assert.equal(resolve(cart, 'scripts/helper', rooted), 'b/src/scripts/helper.py', 'what is beside the src/ of the root hides nothing');
  // A file nearer by is meant also when it is none of those asked among.
  const near = ['a/pyproject.toml', 'a/tools/cart.py', 'a/tools/rates.py', 'b/pyproject.toml', 'b/src/rates.py'];
  assert.equal(resolve('a/tools/cart.py', 'rates', near), 'a/tools/rates.py');
  assert.equal(resolve('a/tools/cart.py', 'rates', near, ['b/src/rates.py']), null);
  const shadowed = ['a/pyproject.toml', 'a/tools/cart.py', 'a/tools/rates/__init__.py', 'b/pyproject.toml', 'b/src/rates/vat.py'];
  assert.equal(resolve('a/tools/cart.py', 'rates/vat', shadowed), null, 'a package nearer by has the name');
  assert.equal(resolve(cart, 'core/price', workspace.filter((file) => file !== 'packages/core/pyproject.toml')), null, 'no project');
  assert.equal(resolve(cart, 'json', [...workspace, 'packages/core/src/json/__init__.py']), null, "Python's own");
  const files = { 'pyproject.toml': '[tool.uv.workspace]\nmembers = ["packages/*"]\n', 'packages/core/pyproject.toml': '[project]\nname = "core"\n', [core]: 'def total(n): ...\n', 'packages/api/pyproject.toml': '[project]\nname = "api"\ndependencies = ["core"]\n' };
  assert.deepEqual(await told(t, files, { [core]: 'def order_total(n): ...\n' }, cart, 'from core.price import total\n\ntotal(1)\n'), ['total']);
});

test('Python: every way a module binds a name counts as having it (#217)', () => {
  const api = (text) => [...extract('m.py', text, 'exports').namedExports.keys()];
  assert.deepEqual(api('type Config = dict[str, Any]\ntype Rows[T] = list[T]\n'), ['Config', 'Rows']);
  assert.deepEqual(extract('m.py', 'type Config = dict[str, Item]\nclass K:\n    type Id = int\n').symbols.map((s) => `${s.kind} ${s.name} ${s.refs}`), ['type Config dict,str,Item', 'class K Id,int', 'field K.Id int']);
  assert.deepEqual(api('a, (b, *c) = x\n[d, e.f, g[0]] = y\n'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(api('for a, (b, c) in x:\n    d = 1\nwith o() as e, p() as (f, g):\n    pass\nif (h := 1):\n    pass\n'), ['d', 'a', 'b', 'c', 'e', 'f', 'g', 'h'], 'a loop, a with, a :=');
  assert.deepEqual(api('def f():\n    for a in x:\n        with o() as b: (c := 1)\nclass K:\n    for d in x: pass\n'), ['f', 'K'], 'not those of a function or a class');
  for (const text of ['__getattr__ = lazy(__name__)\n', '__getattr__, __dir__, __all__ = lazy.attach(__name__)\n', 'from lazy import __getattr__\n', 'def __getattr__(name): pass\n']) assert(api(text).includes('*'), text);
  assert.equal(extract('m.py', 'def f(a): pass\nwith g() as f: pass\n', 'exports').signatures.has('f'), false, 'bound twice');
});

test('require() and import() with a literal path are imports; anything else is ignored', () => {
  const files = {
    'lib/a.js': 'exports.f = () => 1;\nfunction g() {}\nmodule.exports.g = g;\n',
    'lib/b.ts': 'export const one = 1;\nexport default function two() {}\n',
    'main.js': [
      "const a = require('./lib/a');",
      "const { g, one: uno } = require('./lib/b'), fs = require('fs');",
      "require('./lib/setup');",
      'function direct() {',
      '  return a.g() + uno;',
      '}',
      'async function lazy(name) {',
      "  const { default: two } = await import('./lib/b');",
      '  await import(name);',
      '  return two(require(`./lib/${name}`));',
      '}',
      "const late = () => import('./lib/a').then((m) => m.f());",
      '',
    ].join('\n'),
    'lib/setup.js': 'globalThis.ready = true;\n',
  };
  const js = new CodeGraph();
  js.setUniverse(Object.keys(files));
  for (const [path, source] of Object.entries(files)) js.set(path, extract(path, source));
  assert.deepEqual(js.file('main.js').symbols.map((s) => s.name), ['direct', 'lazy', 'late']);
  assert.deepEqual(js.uses('main.js#direct'), ['lib/a.js#g', 'lib/b.ts#one']);
  assert.deepEqual(js.uses('main.js#lazy'), ['lib/b.ts']);
  assert.deepEqual(js.uses('main.js#late'), ['lib/a.js']);
  assert.deepEqual(js.uses('main.js'), ['lib/a.js', 'lib/a.js#g', 'lib/b.ts', 'lib/b.ts#one', 'lib/setup.js']);
  assert.deepEqual(js.usedBy('lib/b.ts#one'), ['main.js#direct']);
  assert.deepEqual(
    extract('main.js', files['main.js'], 'imports').imports.map((i) => `${i.local}=${i.imported}@${i.from}`),
    ['a=*@./lib/a', 'g=g@./lib/b', 'uno=one@./lib/b', 'fs=*@fs', 'a=g@./lib/a', 'import ./lib/a f=f@./lib/a', 'import ./lib/b default=default@./lib/b'],
  );
  for (const value of ["require('./lib/a')", "import('./lib/a')"]) {
    const info = extract('m.js', `export const f = ${value};\n`, 'exports');
    assert.deepEqual(info.symbols.map((s) => `${s.name}:${s.exported}:${s.refs}`), ['f:true:import ./lib/a'], value);
    assert.deepEqual([...info.namedExports.keys()], ['f'], value);
  }
  const destructured = extract('m.js', "export const { f } = require('./lib/a');\n", 'exports');
  assert.deepEqual(destructured.symbols.map((s) => `${s.name}:${s.exported}:${s.refs}`), ['f:true:import ./lib/a']);
  assert.deepEqual([...destructured.namedExports.keys()], ['f']);
});

test('tsconfig: a relative extends is followed, the child wins, and a file takes the nearest config above it', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configs = {
    'tsconfig.json': '{ "extends": "./config/base", /* comment */ "compilerOptions": { "paths": { "@/*": ["./src/*"], }, }, }',
    'config/base.json': '{ "extends": ["../config/base.json", "@tsconfig/node22/tsconfig.json"], "compilerOptions": { "baseUrl": "..", "paths": { "old/*": ["nowhere/*"] } } }',
    'packages/ui/tsconfig.json': '{ "extends": "../tsconfig.shared.json", "compilerOptions": { "baseUrl": "./src" } }',
    'packages/tsconfig.shared.json': '{ "compilerOptions": { "paths": { "~/*": ["./*"], "exact": ["./lib/exact.ts"] } } }',
    'packages/api/jsconfig.json': '{}',
  };
  for (const [path, text] of Object.entries(configs)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const aliases = loadAliases(root, Object.keys(configs));
  assert.deepEqual({ ...aliases, nested: undefined, packages: undefined, modules: undefined }, { baseUrl: '.', paths: [{ prefix: '@/', suffix: '', exact: false, targets: ['src/*'] }], nested: undefined, packages: undefined, modules: undefined });
  assert.deepEqual(aliases.nested.map(([dir]) => dir), ['packages/api', 'packages/ui']);

  const code = new CodeGraph();
  code.setUniverse(['src/a.ts', 'packages/ui/src/b.ts', 'packages/ui/src/lib/exact.ts', 'packages/ui/src/Button.tsx', 'packages/api/server.ts']);
  code.setAliases(aliases);
  assert.equal(code.resolve('src/index.ts', '@/a'), 'src/a.ts');
  assert.equal(code.resolve('src/index.ts', 'src/a'), 'src/a.ts', 'baseUrl of the parent, relative to the parent');
  assert.equal(code.resolve('src/index.ts', 'old/a'), null, 'paths of the child replace the parent\'s');
  assert.equal(code.resolve('packages/ui/src/Button.tsx', '~/b'), 'packages/ui/src/b.ts', 'paths are relative to the baseUrl in force');
  assert.equal(code.resolve('packages/ui/src/Button.tsx', 'exact'), 'packages/ui/src/lib/exact.ts');
  assert.equal(code.resolve('packages/ui/src/Button.tsx', 'b'), 'packages/ui/src/b.ts');
  assert.equal(code.resolve('packages/ui/src/Button.tsx', '@/a'), null, 'the root config is not this package\'s');
  assert.equal(code.resolve('packages/api/server.ts', '@/a'), null);
  assert.deepEqual(loadAliases(root), { ...aliases, nested: [] });
});

test('tsconfig: an extends by the name of a package of the repository is followed (#745)', (t) => {
  const shared = 'packages/typescript-config';
  const own = '{ "compilerOptions": { "paths": { "@/*": ["${configDir}/src/*"] } } }';
  /** Where `@/lib/money` leads in an app whose config is `config`, with `files` beside it in the repository. */
  const money = (config, files = {}, inGit = (path) => !path.startsWith('node_modules/')) => {
    const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const all = { 'apps/web/tsconfig.json': config, 'apps/web/src/lib/money.ts': '', [`${shared}/package.json`]: '{ "name": "@repo/typescript-config" }', [`${shared}/nextjs.json`]: own, ...files };
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    // As git lists them: what an install wrote is on the disk only.
    const known = Object.keys(all).filter(inGit);
    return resolveAmong('apps/web/src/cart.ts', '@/lib/money', new Set(known), loadAliases(root, known));
  };
  const here = 'apps/web/src/lib/money.ts';
  const exported = (exports) => ({ [`${shared}/package.json`]: JSON.stringify({ name: '@repo/typescript-config', exports }) });
  assert.equal(money('{ "extends": "@repo/typescript-config/nextjs.json" }'), here);
  assert.equal(money('{ "extends": "@repo/typescript-config/nextjs" }'), here, 'without .json');
  assert.equal(money('{ "extends": ["@tsconfig/strictest", "@repo/typescript-config/nextjs.json"] }'), here, 'in a list');
  assert.equal(money('{ "extends": "@repo/typescript-config" }', { [`${shared}/tsconfig.json`]: own }), here, 'the name alone is its tsconfig.json');
  assert.equal(money('{ "extends": "@repo/typescript-config" }'), null, 'which it does not have');
  assert.equal(money('{ "extends": "@repo/typescript-config/nextjs.json" }', exported({ './*': './*' })), here, 'with exports');
  assert.equal(money('{ "extends": "@repo/typescript-config/app" }', exported({ './app': { default: './nextjs.json' } })), here, 'under the name that exports gives it');
  assert.equal(money('{ "extends": "@repo/typescript-config" }', exported({ '.': './nextjs.json' })), here, 'exports of the name alone');
  assert.equal(money('{ "extends": "@repo/typescript-config/next/app.json" }', { [`${shared}/next/app.json`]: '{ "extends": "../nextjs.json" }' }), here, 'from one shared config to another');
  assert.equal(money('{ "extends": "@repo/typescript-config/a.json" }', { [`${shared}/a.json`]: '{ "extends": "@repo/typescript-config/a.json" }' }), null, 'a ring ends');
  // Not in the repository: passed over, and what the config says itself counts.
  const elsewhere = { 'node_modules/@tsconfig/node22/package.json': '{ "name": "@tsconfig/node22" }', 'node_modules/@tsconfig/node22/tsconfig.json': own };
  assert.equal(money('{ "extends": "@tsconfig/node22/tsconfig.json" }', elsewhere), null);
  assert.equal(money('{ "extends": "@tsconfig/node22/tsconfig.json" }', elsewhere, () => true), null, 'also when node_modules is in git');
  assert.equal(money('{ "extends": "@tsconfig/node22/tsconfig.json", "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }', elsewhere), here);
  assert.equal(money('{ "extends": "@repo/typescript-config/nextjs.json", "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }'), null, 'the paths of the child replace those');
});

test('tsconfig: ${configDir} is the folder of the config that was asked for, not of the one it is written in (#677)', (t) => {
  const leads = (specifier, base, config = '{ "extends": "../../config/base.json" }') => {
    const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const files = {
      'config/base.json': '{ "extends": "../tsconfig.shared.json" }',
      'tsconfig.shared.json': JSON.stringify({ compilerOptions: base }),
      'packages/ui/tsconfig.json': config,
      'packages/ui/tsconfig.app.json': '{ "extends": "../../tsconfig.shared.json" }',
      'packages/ui/src/b.ts': '',
      'src/b.ts': '',
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return resolveAmong('packages/ui/src/a.ts', specifier, new Set(Object.keys(files)), loadAliases(root, Object.keys(files)));
  };
  const at = (target) => ({ paths: { '@/*': [target] } });
  assert.equal(leads('@/b', at('${configDir}/src/*')), 'packages/ui/src/b.ts');
  assert.equal(leads('b', { baseUrl: '${configDir}/src' }), 'packages/ui/src/b.ts');
  assert.equal(leads('src/b', { baseUrl: '${configDir}' }), 'packages/ui/src/b.ts');
  assert.equal(leads('@/b', { baseUrl: './config', ...at('${configDir}/src/*') }), 'packages/ui/src/b.ts', 'whatever the baseUrl');
  assert.equal(leads('@/b', at('${configDir}/src/*'), '{ "references": [{ "path": "./tsconfig.app.json" }] }'), 'packages/ui/src/b.ts', 'through a config beside it');
  assert.equal(leads('@/b', at('./src/*')), 'src/b.ts', 'without it, from the config that says so');
  assert.equal(leads('@/b', at('./${configDir}/src/*')), null, 'only at the start, as in TypeScript');
});

test('tsconfig: one that only references others takes the paths of the first beside it that has them (#217)', (t) => {
  const paths = '"compilerOptions": { "paths": { "@/*": ["./src/*"] } }';
  const app = { 'web/src/money.ts': '', 'web/tsconfig.node.json': '{}', 'web/tsconfig.app.json': `{ ${paths} }` };
  const references = '"references": [{ "path": "../lib" }, { "path": "./gone.json" }, { "path": "./tsconfig.node.json" }, { "path": "./tsconfig.app.json" }]';
  const money = (files) => {
    const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return resolveAmong('web/src/a.ts', '@/money', new Set(Object.keys(files)), loadAliases(root, Object.keys(files)));
  };
  assert.equal(money({ ...app, 'web/tsconfig.json': `{ "files": [], ${references} }` }), 'web/src/money.ts');
  assert.equal(money({ ...app, 'web/tsconfig.json': `{ "compilerOptions": { "baseUrl": "." }, ${references} }` }), null, 'its own come first');
  assert.equal(money({ ...app, 'web/tsconfig.json': '{ "references": [{ "path": "../lib/tsconfig.json" }] }', 'lib/tsconfig.json': `{ ${paths} }` }), null, 'one of another folder is for the files there');
});

test('tsconfig: a Nuxt 4 config referencing .nuxt/tsconfig.app.json resolves ~/ and #shared/ (#738)', (t) => {
  const nuxtPaths = '{ "compilerOptions": { "paths": { "~/*": ["../app/*"], "#shared/*": ["../shared/*"] } } }';
  const rootConfig = '{ "files": [], "references": [{ "path": "./.nuxt/tsconfig.app.json" }, { "path": "./.nuxt/tsconfig.server.json" }] }';
  const resolve = (files, from, specifier, listedFiles = Object.keys(files)) => {
    const root = mkdtempSync(join(tmpdir(), 'coop-nuxt-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return resolveAmong(from, specifier, new Set(listedFiles), loadAliases(root, listedFiles));
  };
  const rootProject = {
    'tsconfig.json': rootConfig,
    '.nuxt/tsconfig.app.json': nuxtPaths,
    'app/composables/useCart.ts': '',
    'app/utils/money.ts': '',
    'shared/types.ts': '',
  };
  assert.equal(resolve(rootProject, 'app/composables/useCart.ts', '~/utils/money'), 'app/utils/money.ts');
  assert.equal(resolve(rootProject, 'app/composables/useCart.ts', '#shared/types'), 'shared/types.ts');
  const listedWithoutNuxt = Object.keys(rootProject).filter((file) => !file.startsWith('.nuxt/'));
  assert.equal(resolve(rootProject, 'app/composables/useCart.ts', '~/utils/money', listedWithoutNuxt), 'app/utils/money.ts', 'found on disk even when .nuxt/ is not in git');
  assert.equal(resolve({ 'tsconfig.json': rootConfig, 'app/composables/useCart.ts': '', 'app/utils/money.ts': '' }, 'app/composables/useCart.ts', '~/utils/money'), null, 'without .nuxt/ it resolves to nothing');
  const nestedProject = {
    'web/tsconfig.json': rootConfig,
    'web/.nuxt/tsconfig.app.json': nuxtPaths,
    'web/app/composables/useCart.ts': '',
    'web/app/utils/money.ts': '',
    'web/shared/types.ts': '',
  };
  assert.equal(resolve(nestedProject, 'web/app/composables/useCart.ts', '~/utils/money'), 'web/app/utils/money.ts');
  assert.equal(resolve(nestedProject, 'web/app/composables/useCart.ts', '#shared/types'), 'web/shared/types.ts');
  const otherPackage = {
    'tsconfig.json': '{ "files": [], "references": [{ "path": "./packages/a/tsconfig.json" }] }',
    'packages/a/tsconfig.json': '{ "compilerOptions": { "paths": { "~/*": ["../../app/*"] } } }',
    'app/composables/useCart.ts': '',
    'app/utils/money.ts': '',
  };
  assert.equal(resolve(otherPackage, 'app/composables/useCart.ts', '~/utils/money'), null, 'another package config is not taken');
});

test('tsconfig: a byte order mark, as some programs on Windows write it, hides neither a tsconfig nor a package.json (#724)', (t) => {
  const files = { 'src/money.ts': '', 'packages/ui/index.ts': '' };
  const resolve = (specifier, tsconfig, manifest, from = 'src/cart.ts') => {
    const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const all = { ...files, 'tsconfig.json': tsconfig, 'packages/ui/package.json': manifest };
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return resolveAmong(from, specifier, new Set(Object.keys(all)), loadAliases(root, Object.keys(all)));
  };
  const tsconfig = '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }';
  const manifest = '{ "name": "@acme/ui", "imports": { "#money": "./index.ts" } }';
  for (const mark of ['', '\uFEFF']) {
    assert.equal(resolve('@/money', mark + tsconfig, mark + manifest), 'src/money.ts');
    assert.equal(resolve('@acme/ui', mark + tsconfig, mark + manifest), 'packages/ui/index.ts');
    assert.equal(resolve('#money', mark + tsconfig, mark + manifest, 'packages/ui/cart.ts'), 'packages/ui/index.ts');
    assert.equal(resolve('@/money', `${mark}{${tsconfig}`, mark + manifest), null, 'not valid JSON');
    assert.equal(resolve('@acme/ui', mark + tsconfig, `${mark}{${manifest}`), null, 'not valid JSON');
    assert.equal(resolve('@/money', `${mark}/* paths */${tsconfig}`, mark + manifest), 'src/money.ts');
  }
});

test('an import by the name of a package of the repository leads to its sources (#217)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    'package.json': '{ "name": "acme", "main": "index.js" }',
    'index.js': '',
    'packages/ui/package.json': '{ "name": "@acme/ui", "exports": { ".": { "types": "./dist/index.d.ts", "import": "./src/main.ts" }, "./theme": "./src/styles/theme.ts", "./icons/*": "./src/svg/*.tsx" } }',
    'packages/ui/src/main.ts': '',
    'packages/ui/src/index.ts': '',
    'packages/ui/src/button.tsx': '',
    'packages/ui/src/styles/theme.ts': '',
    'packages/ui/src/svg/plus.tsx': '',
    'packages/built/package.json': '{ "name": "built", "main": "dist/index.js", "exports": "./dist/index.js" }',
    'packages/built/src/index.ts': '',
    'packages/plain/package.json': '{ "name": "@acme/plain" }',
    'packages/plain/index.js': '',
    'packages/odd/package.json': '{ "name": 3, "exports": null }',
    'packages/broken/package.json': '{{ name }}',
    'examples/deep/ui/package.json': '{ "name": "@acme/ui" }',
    'examples/deep/ui/index.ts': '',
    'apps/web/tsconfig.json': '{ "compilerOptions": { "paths": { "built": ["./src/mine.ts"] } } }',
    'apps/web/src/mine.ts': '',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const aliases = loadAliases(root, Object.keys(files));
  const resolve = (specifier, from = 'apps/web/src/a.ts') => resolveAmong(from, specifier, new Set(Object.keys(files)), aliases);
  assert.equal(resolve('@acme/ui'), 'packages/ui/src/main.ts');
  assert.equal(resolve('@acme/ui/button'), 'packages/ui/src/button.tsx');
  assert.equal(resolve('@acme/ui/theme'), 'packages/ui/src/styles/theme.ts');
  assert.equal(resolve('@acme/ui/icons/plus'), 'packages/ui/src/svg/plus.tsx');
  assert.equal(resolve('@acme/plain'), 'packages/plain/index.js');
  assert.equal(resolve('built', 'packages/ui/src/main.ts'), 'packages/built/src/index.ts', 'dist is not in git');
  assert.equal(resolve('built'), 'apps/web/src/mine.ts', 'the paths of a tsconfig come first');
  for (const other of ['@acme/ui-kit', '@acme', 'acme', 'react', 'constructor', '3']) assert.equal(resolve(other), null, other);
});

test('an import of a package whose package.json names a built file leads to what that file is named after (#843)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    'packages/money/package.json': JSON.stringify({
      name: '@shop/money',
      main: 'dist/money.js',
      exports: {
        '.': './dist/money.js',
        './format': { types: './dist/text/format.d.ts', import: './dist/text/format.mjs', default: './dist/text/format.cjs' },
        './_internal/*': './dist/internal/*.js',
        './_any/*': './dist/internal/*',
        './kept': './dist/made/kept.js',
        './near': './dist/far/near.js',
        './agent': './dist/agent/index.js',
        './both': './dist/two/both.js',
        './gone': './dist/gone.js',
      },
    }),
    'packages/money/src/money.ts': '',
    'packages/money/src/text/format.ts': '',
    'packages/money/src/internal/a/round.ts': '',
    'packages/money/dist/made/kept.js': '',
    'packages/money/src/made/kept.ts': '',
    'packages/money/src/near.ts': '',
    'packages/money/src/far/near.ts': '',
    'packages/money/agent/index.ts': "export * from '../src/agent';\n",
    'packages/money/src/agent/index.ts': '',
    'packages/money/src/two/both.ts': '',
    'packages/money/two/both.ts': '',
    'packages/utils/package.json': '{ "name": "@shop/utils", "exports": { ".": "./dist/shared/index.js" } }',
    'packages/utils/shared/index.ts': '',
    'packages/index/package.json': '{ "name": "@shop/index", "main": "dist/start.js" }',
    'packages/index/src/index.ts': '',
    'packages/index/src/start.ts': '',
    'packages/types/package.json': '{ "name": "@shop/types", "types": "dist/all.d.ts" }',
    'packages/types/src/all.ts': '',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const aliases = loadAliases(root, Object.keys(files));
  const all = new Set(Object.keys(files));
  const leads = {
    '@shop/money': 'packages/money/src/money.ts',
    '@shop/money/format': 'packages/money/src/text/format.ts',
    '@shop/money/_internal/a/round': 'packages/money/src/internal/a/round.ts',
    '@shop/money/_any/a/round.js': 'packages/money/src/internal/a/round.ts',
    '@shop/utils': 'packages/utils/shared/index.ts',
    '@shop/types': 'packages/types/src/all.ts',
    // Before what the built file is named after: that file when it is in git, the package's index, and the same name at the package's root.
    '@shop/money/kept': 'packages/money/dist/made/kept.js',
    '@shop/index': 'packages/index/src/index.ts',
    '@shop/money/agent': 'packages/money/agent/index.ts',
    // After it: the same name in `src/`.
    '@shop/money/near': 'packages/money/src/far/near.ts',
    // A build takes its sources from `src/` where there is one.
    '@shop/money/both': 'packages/money/src/two/both.ts',
    '@shop/money/gone': null,
  };
  for (const [name, file] of Object.entries(leads)) assert.equal(resolveAmong('apps/web/cart.ts', name, all, aliases), file, name);
  // Only package.json knows for sure: a source that moved with its build is no loss (#333).
  for (const name of ['@shop/money', '@shop/money/format', '@shop/utils']) assert.equal(resolveAmong('apps/web/cart.ts', name, all, aliases, all, true), null, name);
  assert.equal(resolveAmong('apps/web/cart.ts', '@shop/money/kept', all, aliases, all, true), 'packages/money/dist/made/kept.js');
});

test('a name with a # leads to the file that imports in the nearest package.json names (#717)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const imports = {
    '#*': './src/any/*.ts',
    '#lib/*': './src/lib/*.ts',
    '#lib/old/*': null,
    '#lib/cash': './src/lib/money.ts',
    '#money': './src/lib/money.ts',
    '#js/*': './src/lib/*.js',
    '#env': { development: './src/env.dev.ts', default: './src/env.ts' },
    '#built': { node: { import: './dist/env.js' }, default: './src/env.ts' },
    '#log': 'pino',
  };
  const files = {
    'package.json': JSON.stringify({ name: 'shop', imports }),
    'src/lib/money.ts': '',
    'src/lib/cash.ts': '',
    'src/lib/old/tax.ts': '',
    'src/any/cart.ts': '',
    'src/any/lib/gone.ts': '',
    'src/env.ts': '',
    'pino.ts': '',
    'packages/ui/package.json': '{ "imports": { "#lib/*": "./lib/*.ts" } }',
    'packages/ui/lib/money.ts': '',
    'packages/ui/plain/package.json': '{ "type": "module" }',
    'packages/broken/package.json': '{{ name }}',
    'packages/odd/package.json': '{ "imports": "./src/*" }',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const aliases = loadAliases(root, Object.keys(files));
  const resolve = (specifier, from = 'src/cart.ts') => resolveAmong(from, specifier, new Set(Object.keys(files)), aliases);
  assert.equal(resolve('#lib/money'), 'src/lib/money.ts');
  assert.equal(resolve('#money'), 'src/lib/money.ts');
  assert.equal(resolve('#js/money'), 'src/lib/money.ts', 'the source of a .js that is built beside it');
  assert.equal(resolve('#env'), 'src/env.ts', 'the first of the conditions that the repository has');
  assert.equal(resolve('#built'), 'src/env.ts', 'conditions in conditions');
  assert.equal(resolve('#lib/cash'), 'src/lib/money.ts', 'a name without a * comes before a pattern');
  assert.equal(resolve('#cart'), 'src/any/cart.ts');
  for (const none of ['#lib/old/tax', '#lib/gone', '#log', '#moneys']) assert.equal(resolve(none), null, none);
  assert.equal(resolve('#lib/money', 'packages/ui/Button.tsx'), 'packages/ui/lib/money.ts');
  for (const from of ['packages/ui/Button.tsx', 'packages/ui/plain/a.ts', 'packages/broken/a.ts', 'packages/odd/a.ts']) assert.equal(resolve('#money', from), null, `${from}: not those of the root`);
  assert.equal(resolveAmong('src/cart.ts', '#lib/money', new Set(Object.keys(files)), loadAliases(root)), 'src/lib/money.ts', 'the one in the root is not among the files');
});

const GO = {
  'go.mod': 'module example.com/shed // ours\n\ngo 1.24\n',
  'stock/ledger.go': [
    'package stock',
    '',
    'import "errors"',
    '',
    'var ErrEmpty, errOther = errors.New("empty"), errors.New("other")',
    '',
    'const (',
    '\tKindIn = iota',
    '\tkindOut',
    ')',
    '',
    '// Ledger counts.',
    'type Ledger struct {',
    '\tLevels map[string]*Level',
    '\tname, note string',
    '\tLevel',
    '}',
    '',
    'func New(size int) (*Ledger, error) {',
    '\treturn &Ledger{name: clean("x")}, ErrEmpty',
    '}',
    '',
  ].join('\n'),
  'stock/level.go': 'package stock\n\ntype Level struct{ OnHand int }\n\ntype Counter interface {\n\tCount(n int) int\n}\n\ntype List[T any] []T\n',
  'stock/ledger_methods.go': 'package stock\n\nfunc (l *Ledger) Find(sku string) *Level {\n\treturn l.Levels[sku]\n}\n\nfunc (l List[T]) Len() int { return len(l) }\n\nfunc clean(s string) string { return s }\n',
  'stock/ledger_test.go': 'package stock_test\n\nimport "example.com/shed/stock"\n\nfunc helper() { stock.New(1) }\n',
  'cmd/main.go': 'package main\n\nimport (\n\t"fmt"\n\tst "example.com/shed/stock"\n)\n\nfunc main() {\n\tl, _ := st.New(3)\n\tfmt.Println(l.Find("a").OnHand, st.KindIn)\n}\n',
};
const goAliases = [{ dir: '.', sees: [['example.com/shed', '.']] }];

test('Go: declarations by their type, uses through the package a folder is (#114)', () => {
  const go = new CodeGraph();
  const paths = Object.keys(GO).filter((path) => path.endsWith('.go'));
  go.setUniverse(paths);
  go.setAliases({ baseUrl: null, paths: [], modules: goAliases });
  for (const path of paths) go.set(path, extract(path, GO[path]));
  const names = (path) => go.file(path).symbols.map((s) => `${s.kind} ${s.name} ${s.startLine}-${s.endLine}${s.exported ? ' exported' : ''}`);
  assert.deepEqual(names('stock/ledger.go'), [
    'variable ErrEmpty 5-5 exported', 'variable errOther 5-5', 'variable KindIn 8-8 exported', 'variable kindOut 9-9',
    'type Ledger 13-17 exported', 'field Ledger.Levels 14-14 exported', 'field Ledger.name 15-15', 'field Ledger.note 15-15', 'field Ledger.Level 16-16 exported',
    'function New 19-21 exported',
  ]);
  assert.deepEqual(names('stock/level.go'), ['type Level 3-3 exported', 'field Level.OnHand 3-3 exported', 'interface Counter 5-7 exported', 'method Counter.Count 6-6 exported', 'type List 9-9 exported']);
  assert.deepEqual(names('stock/ledger_methods.go'), ['method Ledger.Find 3-5 exported', 'method List.Len 7-7 exported', 'function clean 9-9']);
  assert.deepEqual(symbolsAt(go.file('stock/ledger_methods.go'), [[4, 4]]), ['Ledger.Find']);
  assert.deepEqual(outermost(go.file('stock/ledger_methods.go')), ['Ledger.Find', 'List.Len', 'clean'], 'a new file of methods names them');
  assert.deepEqual(outermost(go.file('stock/level.go')), ['Level', 'Counter', 'List']);

  assert.deepEqual(go.uses('stock/ledger.go#New'), ['stock/ledger.go#ErrEmpty', 'stock/ledger.go#Ledger', 'stock/ledger_methods.go#clean'], 'a file next to it needs no import');
  assert.deepEqual(go.uses('stock/ledger_methods.go#Ledger.Find'), ['stock/ledger.go#Ledger', 'stock/level.go#Level'], 'a method is near its type');
  assert.deepEqual(go.uses('cmd/main.go#main'), ['stock/ledger.go#KindIn', 'stock/ledger.go#New']);
  assert.deepEqual(go.usedBy('stock/ledger.go#New'), ['cmd/main.go#main', 'stock/ledger_test.go#helper']);
  assert.deepEqual(go.usedBy('stock/level.go'), ['stock/ledger.go#Ledger', 'stock/ledger.go#Ledger.Level', 'stock/ledger.go#Ledger.Levels', 'stock/ledger_methods.go#Ledger.Find', 'stock/ledger_methods.go#List.Len']);
  assert.equal(go.reaches('cmd/main.go', new Set(['stock/level.go'])), true);
  assert.equal(go.reaches('stock/level.go', new Set(['cmd/main.go'])), false);
  // The declaration moves to another file: the edges follow.
  go.set('stock/ledger_methods.go', extract('stock/ledger_methods.go', 'package stock\n'));
  go.set('stock/level.go', extract('stock/level.go', `${GO['stock/level.go']}\nfunc clean(s string) string { return s }\n`));
  assert(go.uses('stock/ledger.go#New').includes('stock/level.go#clean'));
  assert.equal(isSupported('vendor/x/y.go'), false);
});

test('Go: a value given to new, as from Go 1.26, does not hide the file (#217)', () => {
  const read = (body, check) => extract('a.go', `package a\n\ntype I interface { new(a int) int }\n\nfunc (t *T) new(a int) *[]int { return new([]int) }\n${body}\n`, check);
  for (const value of ['3', '-1', '"a"', '`a`', 'limit + 1', 'time.Now()', 'a.b.c', 'f(new(3))', 'T{A: 1}', '&T{}', '[]int{1}', 'map[string]int{}', '\n\tlimit * 2,\n']) {
    const info = read(`var Limit = use(t.new(1), new(map[string]*T), new(T), new(${value}))`);
    assert.equal(info.broken, undefined, value);
    assert.deepEqual(info.symbols.map((s) => s.name), ['I', 'I.new', 'T.new', 'Limit'], value);
  }
  assert.deepEqual(read('var Limit = new(old + 1)').symbols.at(-1).refs, ['old']);
  assert.deepEqual(read('var Limit = new(old + 1)', 'imports').uses.at(-1), { of: '', name: 'old' });
  assert(read('var Limit = new(3)', 'exports').namedExports.has('Limit'));
  assert.equal(read('var Limit = new(3').broken, true, 'half written is still broken');
});

test('Python: a lazy import, as from Python 3.15, does not hide the file (#777)', () => {
  const read = (code, check) => extract('app/report.py', code, check);
  const plain = 'import json\nimport app.tax as tax\nfrom app.tax import rate\nif T:\n    from app.tax import (\n        a,\n        b as c,\n    )\nlazy = 1\nprint(lazy)\n';
  const lazy = plain.replace(/^(\s*)(import|from)\b/gm, '$1lazy $2');
  assert.deepEqual(read(lazy), read(plain));
  assert.deepEqual(read(lazy, 'imports'), read(plain, 'imports'));
  assert.notEqual(read(lazy, 'imports'), null);
  assert.notEqual(read('lazy = 1\nprint(lazy)\n', 'imports'), null);
  assert.equal(read('lazy import json\nx = 1 +\n', 'imports'), null, 'half written is still unreadable');
});

test('Go: modules, go.work and replace say which import paths are of this repository (#114)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-modules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    'go.mod': 'module example.com/shed\n\nrequire example.com/lib v1.0.0\nreplace (\n\texample.com/lib v1.0.0 => ./lib // local\n\texample.com/far => example.com/fork v1.0.0\n)\n',
    'lib/go.mod': 'module example.com/lib\n',
    'tools/go.mod': 'module example.com/shed/tools/v2\n',
    'w/go.work': 'go 1.24\n\nuse (\n\t./a\n\t./b\n)\n',
    'w/a/go.mod': 'module example.com/a\n',
    'w/b/go.mod': 'module example.com/b\n',
    'w/c/go.mod': 'module example.com/c\nreplace example.com/a => ../a\nreplace example.com/out => ../../../out\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const { modules } = loadAliases(root, Object.keys(files));
  const at = (from, specifier) => goPackage(from, specifier, modules);
  assert.equal(at('main.go', 'example.com/shed'), './');
  assert.equal(at('cmd/x/main.go', 'example.com/shed/stock'), 'stock/');
  assert.equal(at('main.go', 'example.com/lib/deep'), 'lib/deep/', 'replaced by a folder');
  assert.equal(at('main.go', 'example.com/shedding'), null);
  assert.equal(at('main.go', 'example.com/shed/tools/x'), null, 'another module, of which a published version is built');
  assert.equal(at('main.go', 'example.com/far'), null);
  assert.equal(at('main.go', 'fmt'), null);
  assert.equal(at('tools/x/main.go', 'example.com/shed/tools/v2/gen'), 'tools/gen/');
  assert.equal(at('tools/main.go', 'example.com/shed/stock'), null, 'not required from here');
  assert.equal(at('w/a/main.go', 'example.com/b/x'), 'w/b/x/', 'side by side in go.work');
  assert.equal(at('w/c/main.go', 'example.com/b'), null, 'not in go.work');
  assert.equal(at('w/c/main.go', 'example.com/a'), 'w/a/');
  assert.equal(at('w/c/main.go', 'example.com/out'), null, 'out of the repository');
});

test('Go: what a file uses, by scope and by type; silent where the syntax does not tell (#114)', () => {
  const head = 'package app\n\nimport (\n\t"fmt"\n\t"example.com/shed/stock"\n\tm "example.com/shed/models"\n)\n\n';
  const used = (code) => (extract('app/use.go', head + code, 'imports').uses ?? []).map((u) => `${u.of && `${u.of}.`}${u.name}${u.held ? '!' : ''}${(u.steps ?? []).map((s) => ` ${s}`).join('')}${u.calls ? `(${u.calls})` : ''}`).filter((u) => !/^(stock|m|fmt)$/.test(u));
  assert.deepEqual(used('func f(l *stock.Ledger, all []m.Loan) { l.Add(1, 2); for _, x := range all { fmt.Println(x.Due) } }'), ['stock.Ledger', 'm.Loan', 'stock.Ledger.Add(2)', 'fmt.Println(1)', 'm.Loan.Due']);
  assert.deepEqual(used('func f() { l, err := stock.New(3); l.Name = err.Error() }'), ['stock.New(1)', 'stock.New! () Name']);
  assert.deepEqual(used('func (s *Server) f() { s.app.Orders()[0].ID++ }'), ['Server', 'Server app Orders () [] ID', 'Server app Orders(0)', 'Server.app'], 'a chain is followed by the declarations');
  assert.deepEqual(used('var x = m.Loan{Due: due, Items: []m.Item{{SKU: 1}}}'), ['m.Loan', 'm.Loan.Due', 'due', 'm.Loan.Items', 'm.Item', 'm.Item.SKU']);
  assert.deepEqual(used('var x = map[string]int{key: 1}'), ['key']);
  // Not known: what the name is bound to, or whether it is a field.
  for (const code of [
    'func f(stock box) { stock.New(1) }',
    'func f[Ledger any](l Ledger) { l.Add() }',
    'func f() { type Ledger struct{ A int }; var l Ledger; l.A = 1 }',
    'func f(v any) { switch l := v.(type) { case *m.Loan, *m.Item: l.Due() } }',
    'func f(l *m.Loan) { { l := other(); l.Due = 1 } }',
    'func f(l *m.Loan) { g := func(l any) { l.Due() } }',
    'func f(l **m.Loan) { l.Due() }',
    'var h = Headers{key: 1}',
  ]) assert(!used(code).some((u) => /^stock\.|^Ledger|^m\.\w+\.|^key/.test(u)), `${code}: ${used(code)}`);
  assert.deepEqual(used('func f() { fmt.Println(g()); g(xs...) }'), ['fmt.Println', 'g(0)', 'xs'], 'as many arguments as g returns');
  assert.deepEqual(extract('gen.go', '//go:build ignore\n\npackage main\n\nfunc main() { gone() }\n', 'imports').uses, []);
  assert.equal(extract('a.go', 'package a\nfunc f( {\n', 'imports'), null);

  const api = extract('a.go', 'package a\ntype T struct { A, B int }\nfunc F(a, b int, _ string, rest ...int) {}\nfunc (t T) M(x int) {}\nfunc G(int, string) {}\n', 'exports');
  assert.deepEqual([...api.namedExports.keys()], ['T', 'T.A', 'T.B', 'F', 'T.M', 'G']);
  assert.deepEqual([...api.signatures].map(([name, { params, shape }]) => [name, shape ? [...shape.required] : params]), [['T', ['A', 'B']], ['F', ['a', 'b', 'argument 3']], ['T.M', ['x']], ['G', ['argument 1', 'argument 2']]]);
  assert.deepEqual([...api.signatures.values()].map(({ max }) => max), [undefined, Infinity, 1, 2]);
  assert.deepEqual(extract('a.go', 'package a\ntype A struct { io.Reader }\ntype B = C\ntype D C\ntype E interface { F; G() }\ntype H int\ntype I []C\n').open, ['A', 'B', 'D', 'E']);
});

test('Go: with ten names or more of one type, the first are names as well (#1069)', async (t) => {
  const used = (code) => extract('use.go', `package shop\n\n${code}\n`, 'imports').uses.map((u) => [u.name, ...(u.steps ?? [])].join(' '));
  for (const count of [9, 10, 40]) {
    const all = Array.from({ length: count }, (_, i) => `a${i}`);
    const list = all.join(', ');
    for (const code of [
      `func f(${list} Box) { _ = a0 }`,
      `func f(x string, ${list} Box, more ...int) { _ = a0 }`,
      `func f() (${list} Box) { a0 = 1; return }`,
      `type F func(${list} Box)`,
      `type I interface { F(${list} Box) }`,
      `var f = func(/* of one size */ ${list} Box) { _ = a0 }`,
      `type S struct { ${list} Box }`,
      `var ${list} Box`,
      `func f[${list} Box]() { var _ a0 }`,
    ]) assert.deepEqual(used(code), ['Box'], `${count}: ${code}`);
    assert.deepEqual(used(`func f(${list} *Box) { a0.Open() }`), ['Box', 'Box.Open'], 'the first has the type too');
    assert.deepEqual(used(`func f(${list}) {}`), all, 'types alone are types');
    const api = extract('a.go', `package shop\nfunc F(${list.replace('a1,', '_,')} int) (${list} *Box) { return }\n`, 'exports');
    assert.deepEqual(api.signatures.get('F'), { params: all.with(1, 'argument 2'), props: null, max: count });
    assert.equal(api.symbols[0].result, '*Box');
  }
  const files = { 'go.mod': 'module shop\n', 'stock.go': 'package shop\n\nfunc low() int { return 1 }\n' };
  const run = (body) => told(t, files, { 'stock.go': files['stock.go'].replace('low', 'least') }, 'sum.go', `package shop\n\nfunc sum(low, b, c, d, e, f, g, h, i, j int) int { return ${body} }\n\nfunc half() int { return 2 }\n`);
  assert.deepEqual(await run('low + j'), []);
  assert.deepEqual(await run('low + j }\n\nfunc twice() int { return low()'), ['low']);
});

test('Go: members of values received from channels (#898)', async (t) => {
  const job = 'package shop\n\ntype Job struct { ID int }\nfunc (j Job) Run() {}\n';
  const files = {
    'go.mod': 'module shop\n\ngo 1.24\n',
    'job.go': job,
    'queue.go': 'package shop\n\nvar queue = make(chan Job, 4)\nvar pending <-chan *Job\nvar items = make([]Job, 4)\nvar index = make(map[string]Job)\n',
    'worker.go': 'package shop\n\ntype Worker struct { jobs <-chan *Job; all []Job; byID map[string]Job }\nfunc (w Worker) Jobs() <-chan Job { return nil }\nfunc (w Worker) All() []Job { return nil }\nfunc (w Worker) ByID() map[string]Job { return nil }\nfunc Jobs() chan Job { return nil }\ntype Other struct {}\nfunc (o Other) Run() {}\n',
    'stock/job.go': job.replace('package shop', 'package stock'),
  };
  const run = (body, changed = job.replace('Run', 'Start'), imports = '', path = 'job.go') =>
    told(t, files, { [path]: path === 'job.go' ? changed : changed.replace('package shop', 'package stock') }, 'work.go', `package shop\n${imports}\n${body}`);
  for (const body of [
    'func work(jobs <-chan Job) { for job := range jobs { job.Run() } }',
    'func work(jobs chan Job) { job := <-jobs; job.Run() }',
    'func work(jobs chan Job) { job, ok := <-jobs; if ok { job.Run() } }',
    'func work(jobs chan Job) { select { case job := <-jobs: job.Run() } }',
    'func work(jobs chan Job) { select { case job, ok := <-jobs: if ok { job.Run() } } }',
    'func work(jobs chan *Job) { (<-jobs).Run() }',
    'func work() { var jobs chan Job; job := <-jobs; job.Run() }',
    'func work() { jobs := make(chan Job); for job := range jobs { job.Run() } }',
    'func work() { for job := range queue { job.Run() } }',
    'func work() { (<-pending).Run() }',
    'func work(w Worker) { for job := range w.jobs { job.Run() } }',
    'func work(w Worker) { job := <-w.jobs; job.Run() }',
    'func work(w Worker) { for job := range w.Jobs() { job.Run() } }',
    'func work(w Worker) { select { case job := <-w.Jobs(): job.Run() } }',
    'func work() { (<-Jobs()).Run() }',
    'func work() { for job := range Jobs() { job.Run() } }',
    'func work(jobs []Job) { for _, job := range jobs { job.Run() } }',
    'func work(jobs map[string]Job) { for _, job := range jobs { job.Run() } }',
  ]) {
    assert.deepEqual(await run(body), ['Job.Run'], body);
    assert.deepEqual(await run(body, job.replace('func (j Job) Run() {}', '')), ['Job.Run'], `${body}: removed`);
  }
  assert.deepEqual(await run('func work(jobs chan stock.Job) { for job := range jobs { job.Run() } }', undefined, 'import "shop/stock"', 'stock/job.go'), ['Job.Run']);
  const field = 'func work(w Worker) { job := <-w.Jobs(); _ = job.ID }';
  assert.deepEqual(await run(field, job.replace('ID int', 'Key int')), ['Job.ID']);
  assert.deepEqual(await run(field, job.replace('ID int', '')), ['Job.ID']);
  for (const body of [
    'func work(jobs []Job) { for job := range jobs { job.Run() } }',
    'func work(jobs map[string]Job) { for job := range jobs { job.Run() } }',
    'func work() { for job := range items { job.Run() } }',
    'func work() { for job := range index { job.Run() } }',
    'func work(jobs chan Job) { _, ok := <-jobs; ok.Run() }',
    'func work(w Worker) { _, ok := <-w.Jobs(); ok.Run() }',
    'func work(w Worker) { for job := range w.all { job.Run() } }',
    'func work(w Worker) { for job := range w.byID { job.Run() } }',
    'func work(w Worker) { for job := range w.All() { job.Run() } }',
    'func work(w Worker) { for job := range w.ByID() { job.Run() } }',
    'func work(jobs chan Job) { { jobs := make(chan Other); job := <-jobs; job.Run() } }',
    'func work(jobs chan<- Job) { jobs <- Job{} }',
  ]) assert.deepEqual(await run(body), [], body);
});

test('Go: a test that has its package by `import .` uses its own helper, not one of the same name in there', async (t) => {
  const level = 'package stock\n\ntype Level struct{ OnHand int }\n\nfunc Open() Level { return newLevel() }\n\nfunc newLevel() Level { return Level{} }\n\nvar limit = 3\n';
  const files = { 'go.mod': 'module shop\n\ngo 1.24\n', 'stock/level.go': level };
  const test = (code) => `package stock_test\n\nimport (\n\t"testing"\n\n\t. "shop/stock"\n)\n\n${code}\n`;
  const use = (code, from, to, more = {}) => told(t, { ...files, ...more }, { 'stock/level.go': level.replaceAll(from, to) }, 'stock/level_test.go', test(code));
  const helper = 'func newLevel() Level { return Level{OnHand: 1} }\n\n';
  assert.deepEqual(await use(`${helper}func TestOpen(t *testing.T) { _ = newLevel() }`, 'newLevel', 'emptyLevel'), [], 'a function');
  assert.deepEqual(await use('const limit = 1\n\nfunc TestOpen(t *testing.T) { _ = limit }', 'limit', 'most'), [], 'a constant');
  assert.deepEqual(await use('var limit = 1\n\nfunc TestOpen(t *testing.T) { _ = limit }', 'limit', 'most'), [], 'a variable');
  // A helper in the file next to it.
  const beside = { 'stock/helper_test.go': `package stock_test\n\nimport . "shop/stock"\n\n${helper}` };
  assert.deepEqual(await use('func TestOpen(t *testing.T) { _ = newLevel() }', 'newLevel', 'emptyLevel', beside), [], 'a function of the file next to it');
  // An exported name that the test has itself, once theirs is gone from the package: both would not build.
  assert.deepEqual(await use('func Open() int { return 1 }\n\nfunc TestOpen(t *testing.T) { _ = Open() }', 'Open', 'Load'), [], 'an exported function');
  const opens = { 'stock/helper_test.go': 'package stock_test\n\nfunc Open() int { return 1 }\n' };
  assert.deepEqual(await use('func TestOpen(t *testing.T) { _ = Open() }', 'Open', 'Load', opens), [], 'an exported function of the file next to it');
  // An unexported field does not come with the import either.
  assert.deepEqual(await use('func TestOpen(t *testing.T) { var l Level; _ = l.onHand }', 'OnHand', 'onHand'), [], 'an unexported field');

  // What does come with the import is told as before.
  assert.deepEqual(await use('func TestOpen(t *testing.T) { _ = Open() }', 'Open', 'Load'), ['Open']);
  assert.deepEqual(await use('func TestOpen(t *testing.T) { _ = Level{OnHand: 1} }', 'OnHand', 'Count'), ['Level.OnHand']);
  assert.deepEqual(await use(`${helper}func TestOpen(t *testing.T) { _ = newLevel(); _ = Open() }`, 'Open', 'Load'), ['Open']);
});

/** A graph of these files, with `kind name lines` of each declaration. */
const graphOf = (files, aliases = { baseUrl: null, paths: [] }) => {
  const code = new CodeGraph();
  code.setUniverse(Object.keys(files));
  code.setAliases(aliases);
  for (const [path, text] of Object.entries(files)) code.set(path, extract(path, text));
  return { code, names: (path) => code.file(path).symbols.map((s) => `${s.kind} ${s.name} ${s.startLine}-${s.endLine}`) };
};
/** What a check of a Java or C# file asks for: `Type.member(arguments)`. */
const usedTypes = (path, text) => extract(path, text, 'imports').uses.filter((u) => !u.heir).map((u) => `${[u.name, ...(u.steps ?? [])].join(' ')}${u.bare ? '?' : ''}${u.calls ? `(${u.calls})` : ''}`);
const asked = (path, text) => Object.fromEntries([...extract(path, text, 'exports').signatures].map(([name, { params }]) => [name, params.join()]));

const JAVA = {
  'src/main/java/shed/stock/Ledger.java': [
    'package shed.stock;',
    '',
    'import java.util.List;',
    '',
    '@Deprecated',
    'public class Ledger<T extends Level> implements Counter {',
    '  private final List<Level> levels = List.of(), spare;',
    '',
    '  public Ledger(int size) { }',
    '',
    '  /** Finds. */',
    '  @Override',
    '  public Level find(String sku) {',
    '    return new Level(1);',
    '  }',
    '',
    '  public Level find(int at) { return Kind.IN.level(); }',
    '',
    '  static class Page { int at; void turn() { new Kind(); } }',
    '',
    '  enum Kind { IN(1) { void go() {} }, OUT; int code; }',
    '}',
    '',
    'interface Counter { int MAX = 1; int count(int n); }',
    '',
  ].join('\n'),
  'src/main/java/shed/stock/Level.java': 'package shed.stock;\n\npublic record Level(int onHand) {\n  public Level { }\n\n  int free() { return onHand; }\n}\n',
  'src/main/java/shed/other/Level.java': 'package shed.other;\n\npublic @interface Level { int value() default 1; }\n',
  'src/main/java/shed/report/Report.java': 'package shed.report;\n\nimport shed.stock.Ledger;\nimport static shed.stock.Counter.MAX;\nimport shed.other.*;\n\nclass Report {\n  Ledger ledger;\n  @Level int max() { return MAX; }\n}\n',
  'src/test/java/shed/stock/LedgerTest.java': 'package shed.stock;\n\nclass LedgerTest { void finds() { new Ledger(1).find("a"); } }\n',
};

test('Java: declarations by their type, uses through the package whatever its folder (#140)', () => {
  const { code, names } = graphOf(JAVA);
  const [ledger, level, report] = ['stock/Ledger', 'stock/Level', 'report/Report'].map((name) => `src/main/java/shed/${name}.java`);
  assert.deepEqual(names(ledger), [
    'class Ledger 5-22', 'field Ledger.levels 7-7', 'field Ledger.spare 7-7', 'method Ledger.Ledger 9-9', 'method Ledger.find 12-15', 'method Ledger.find 17-17',
    'class Ledger.Page 19-19', 'field Ledger.Page.at 19-19', 'method Ledger.Page.turn 19-19',
    'enum Ledger.Kind 21-21', 'field Ledger.Kind.IN 21-21', 'field Ledger.Kind.OUT 21-21', 'field Ledger.Kind.code 21-21',
    'interface Counter 24-24', 'field Counter.MAX 24-24', 'method Counter.count 24-24',
  ]);
  assert.deepEqual(names(level), ['class Level 3-7', 'field Level.onHand 3-3', 'method Level.Level 4-4', 'method Level.free 6-6']);
  assert.deepEqual(symbolsAt(code.file(ledger), [[14, 14], [17, 17]]), ['Ledger.find']);
  assert.deepEqual(outermost(code.file(ledger)), ['Ledger', 'Counter']);

  assert.deepEqual(code.uses(`${ledger}#Ledger.find`), [`${ledger}#Ledger.Kind`, `${level}#Level`], 'a file of the package needs no import; a type inside is its own');
  assert.deepEqual(code.uses(`${report}#Report`), ['src/main/java/shed/other/Level.java#Level', `${ledger}#Counter`, `${ledger}#Ledger`], 'by name, by a static import and by all of a package');
  assert.deepEqual(code.usedBy(`${ledger}#Ledger.find`), [`${report}#Report`, `${report}#Report.ledger`, 'src/test/java/shed/stock/LedgerTest.java#LedgerTest', 'src/test/java/shed/stock/LedgerTest.java#LedgerTest.finds']);
  assert.deepEqual(code.usedBy('src/main/java/shed/other/Level.java'), [`${report}#Report`, `${report}#Report.max`]);
  assert.equal(code.reaches(report, new Set([level])), true);
  // Declared by another file of the package: the edges follow.
  code.delete(level);
  code.set('src/main/java/shed/stock/Sizes.java', extract('Sizes.java', 'package shed.stock;\nclass Level { }\n'));
  assert(code.uses(`${ledger}#Ledger`).includes('src/main/java/shed/stock/Sizes.java#Level'));
});

test('Java: an import of a module, as from Java 25, does not hide the file (#725)', () => {
  const body = 'public class Cart {\n  int total(List<Integer> items) { int module = Prices.twice(1); return items.size() + module; }\n}\n';
  const read = (imports, check, rest = body) => extract('Cart.java', `package shop;\n${imports}\n${rest}`, check);
  const plain = read('import java.util.List;', 'imports');
  assert(plain.uses.some((use) => use.name === 'Prices.twice'));
  for (const line of ['import module java.base;', 'import  module\tjava.base ;', 'import module shop;', 'import module java.base; // List']) {
    const info = read(line, 'imports');
    assert.deepEqual(info?.uses, plain.uses, line);
    assert.deepEqual(info.symbols, plain.symbols, line);
    assert.deepEqual([info.imports, info.sees], [[], ['shop']], `${line} brings no type`);
    assert.equal(read(line).broken, undefined, line);
  }
  // Around other imports, on one line and on two: what comes after keeps its number.
  const among = (first, second) => read(`${first}\nimport java.util.List;\n${second}\nimport static shop.Rates.rate;`, 'imports');
  assert.deepEqual(among('import module java.base;', 'import module\r\n  java.sql;'), among('', '\n'));
  // `module` as the name of a package.
  assert.deepEqual(read('import module.Cart;', 'imports').imports, [{ local: 'Cart', imported: 'Cart', from: 'module' }]);
  assert.deepEqual(read('import module java.base;\nimport module.Rates;\nimport module.*;', 'imports').imports, [{ local: 'Rates', imported: 'Rates', from: 'module' }]);
  // Half-written.
  for (const line of ['import module java.base', 'import module java.base;\nimport java.util.', 'import java.util.List\nimport module java.base;']) assert.equal(read(line, 'imports'), null, line);
  assert.equal(read('import module java.base;', 'imports', body.slice(0, -2)), null);
  for (const line of ['import module java.;', 'import module java..base;']) assert.equal(read(line, 'imports'), null, line);
  assert.equal(read('', 'imports', 'class A { import module java.base; }\n'), null, 'an import inside a type');
  // Words of a comment or a string are not an import, and a type can be called `module`.
  const odd = '/* { */\npublic class Cart { // import\n  module price;\n  String s = "import module a;";\n}\n';
  assert.deepEqual(read('import module java.base; // import\n', 'imports', odd), read('\n', 'imports', odd));
  assert(read('import module java.base;', 'imports', odd).symbols.some((symbol) => symbol.name === 'Cart.price'));
});

test('Java: a type-use annotation before varargs, as in JSpecify, does not hide the file (#799)', () => {
  const read = (rest, check = 'imports') => extract('Labels.java', `package shop;\n${rest}`, check);
  const pairs = [
    ['a method', 'public class Labels { public static String all(String @Nullable ... names) { return Names.join("a"); } }', 'public class Labels { public static String all(String... names) { return Names.join("a"); } }'],
    ['annotated type and varargs', 'public class Labels { public static @Nullable Object all(@Nullable Object @Nullable ... args) { return Names.join(args); } }', 'public class Labels { public static Object all(Object... args) { return Names.join(args); } }'],
    ['wildcard and no space', 'public class Labels { public static Class<?> all(Class<?> @Nullable... types) { return Names.get(types); } }', 'public class Labels { public static Class<?> all(Class<?>... types) { return Names.get(types); } }'],
    ['full name', 'public class Labels { public static String all(String @org.jspecify.annotations.Nullable ... names) { return Names.join("a"); } }', 'public class Labels { public static String all(String... names) { return Names.join("a"); } }'],
    ['a chain of annotations', 'public class Labels { public static String all(String @Nullable @ReadOnly ... names) { return Names.join("a"); } }', 'public class Labels { public static String all(String... names) { return Names.join("a"); } }'],
    ['a constructor', 'public class Labels { public Labels(String @Nullable ... names) { this.names = names; } }', 'public class Labels { public Labels(String... names) { this.names = names; } }'],
    ['a record', 'public record Labels(String @Nullable ... names) { public String all() { return Names.join("a"); } }', 'public record Labels(String... names) { public String all() { return Names.join("a"); } }'],
  ];
  for (const [label, annotated, plain] of pairs) {
    assert.deepEqual(read(annotated, 'imports'), read(plain, 'imports'), `${label}: what it uses`);
    assert.deepEqual(read(annotated, 'exports'), read(plain, 'exports'), `${label}: what it exports`);
  }
  const called = read('public class Labels { public static String all(String @Nullable ... names) { return Names.join("a"); } void go() { Labels.all("a", "b", "c"); } }', 'exports');
  assert.deepEqual(called.takes.get('Labels.all'), [{ params: ['...'], min: 0, max: Infinity }]);
  assert.deepEqual(read('public class Labels { public static String all(String @Nullable ... names) { return Names.join("a"); }', 'imports'), null, 'half written');
  assert.equal(extract('Labels.java', 'package shop;\npublic class Labels { public static String all(String @Nullable ... names) { return Names.join("a"); }', undefined).broken, true, 'half written');
});

test('Java: what a file uses, by the types it declares; silent where the text does not tell (#140)', () => {
  const inside = (body, head = 'class Desk') => usedTypes('Desk.java', `package app;\nimport shed.stock.Ledger;\nimport static shed.stock.Sizes.max;\n${head} {\n${body}\n}\n`).filter((name) => !/^(Ledger|Sizes|Sizes\.max)$/.test(name));
  assert.deepEqual(inside('int f(Ledger l) { return l.find("a").free() + Ledger.Kind.IN.code + max(1, 2); }'), ['Ledger find() free(0)', 'Ledger.find(1)', 'Ledger Kind IN code', 'Ledger.Kind.IN', 'Ledger.Kind.IN.code', 'Ledger Kind IN', 'Ledger.Kind', 'max(2)']);
  assert.deepEqual(inside('Ledger own; void f(Object o) { own.a(); this.own.b(1); var l = new Ledger(1); l.c = 1; if (o instanceof Ledger m) m.d(); ((Ledger) o).e(); }'), ['Object', 'Ledger.a(0)', 'Ledger.b(1)', 'Ledger.Ledger(1)', 'Ledger.c', 'Ledger.d(0)', 'Ledger.e(0)']);
  const cases = (body) => inside(`int f(Object o) { return switch (o) { ${body} default -> 0; }; }`).filter((name) => name !== 'Object');
  assert.deepEqual(cases('case Ledger l -> l.a();'), ['Ledger.a(0)']);
  assert.deepEqual(cases('case Ledger l when l.a() > 1 -> l.b(1);'), ['Ledger.a(0)', 'Ledger.b(1)'], 'with a guard');
  assert.deepEqual(cases('case Ledger.Kind k -> k.a();'), ['Ledger.Kind', 'Ledger.Kind.a(0)'], 'a type inside another');
  assert.deepEqual(cases('case Box<Ledger> b -> b.a();'), ['Box', 'Box.a(0)']);
  assert.deepEqual(inside('void f(Object o) { switch (o) { case Ledger l: l.a(); break; default: } }'), ['Object', 'Ledger.a(0)'], 'the old form');
  assert.deepEqual(cases('case Order(Ledger l, var total, Page(Box b, int n)) -> l.a() + total.x() + b.c() + n;'), ['Box', 'Ledger.a(0)', 'Box.c(0)'], 'the parts of a record, `var` without a type');
  assert.deepEqual(inside('void f(Object o) { if (o instanceof Order(Ledger l, var total)) l.a(); }'), ['Object', 'Ledger.a(0)']);
  for (const body of ['case Ledger s -> s.x(); case Box s -> s.x();', 'case Order(Ledger s, var n) -> s.x(); case Box s -> s.x();', 'case Ledger[] s -> s.x();']) assert(!cases(body).some((name) => name.includes('.x')), `${body}: ${cases(body)}`);
  for (const [body, head] of [
    ['void f(Ledger[] ls, Ledger... more) { ls.x(); more.x(); }'],
    ['Ledger own; void f() { all.forEach(own -> own.x()); }'],
    ['Ledger own; void f(Box own) { own.x(); }'],
    ['void f() { { Ledger l = a(); } { Box l = b(); l.x(); } }'],
    ['void f() { var l = open(); l.x(); }'],
    ['Ledger own; static class Page extends Book { void f() { own.x(); } }'],
    ['<Ledger> void f(Ledger l) { l.x(); }'],
    ['void f() { max(1); }', 'class Desk extends Table'],
    ['void max(int a, int b, int c) { max(1); }'],
  ]) assert(!inside(body, head).some((name) => /Ledger\.x|max\(/.test(name)), `${body}: ${inside(body, head)}`);
  assert.equal(extract('A.java', 'class A { void f( }', 'imports'), null);

  assert.deepEqual(asked('A.java', 'class A { A(int a) {} void f(int b, String... c) {} void g(int d) {} void g() {} int h(final int e, A i) { return 1; } record R(int j, int k) {} }'), { 'A.A': 'a', 'A.h': 'e,i', 'A.R.R': 'j,k', 'A.R.j': '', 'A.R.k': '' });
  assert.deepEqual(extract('A.java', 'class A extends b.B<C> implements D { } @Data class E { } interface F extends G, H { }').bases, { A: ['b.B', 'D', 'java.lang.Object'], E: ['?', 'java.lang.Object'], F: ['G', 'H', 'java.lang.Object'] });
  assert.deepEqual(extract('A.java', 'enum A { B }').bases, { A: ['java.lang.Object', 'java.lang.Enum'] });
});

test('Java and C#: var in a loop takes the element type, not the collection type (#951)', async (t) => {
  const files = {
    'Line.cs': 'namespace Shop; public class Line { public int Count { get; } }',
    'Order.cs': 'namespace Shop; public class Order { public List<Line>? Lines { get; } public Task<Line[]> Load() => null; }',
    'shop/Line.java': 'package shop; public class Line { public int count() { return 1; } }',
    'shop/Order.java': 'package shop; public class Order { public List<Line> lines() { return null; } }',
  };
  const renamed = {
    'Line.cs': files['Line.cs'].replace('Count', 'Quantity'),
    'shop/Line.java': files['shop/Line.java'].replace('count', 'quantity'),
  };
  const cs = (body, changes = renamed) => told(t, files, changes, 'Report.cs', `namespace Shop; class Report { ${body} }`);
  const java = (body) => told(t, files, renamed, 'shop/Report.java', `package shop; class Report { ${body} }`);
  for (const source of ['order.Lines', 'await order.Load()', 'lines', 'this.Lines', 'array']) {
    assert.deepEqual(await cs(`List<Line>? Lines { get; } async void Print(Order order, IReadOnlyList<Line> lines) {
      Line[] array = null; foreach (var line in ${source}) { var n = line.Count; } }`), ['Line.Count'], source);
  }
  for (const source of ['order.lines()', 'lines', 'this.lines', 'array']) {
    assert.deepEqual(await java(`List<Line> lines; void print(Order order, Line[] array) {
      for (var line : ${source}) { int n = line.count(); } }`), ['Line.count'], source);
  }
  assert.deepEqual(await cs('void F(Order o) { var a = o.Lines; foreach (var line in a) { var n = line.Count; } }'), ['Line.Count']);
  assert.deepEqual(await cs('void F(List<Line> lines) { var n = lines.Count; }'), []);
  assert.deepEqual(await cs('void F(Dictionary<string, Line> map) { foreach (var line in map) { var n = line.Count; } }'), []);
  assert.deepEqual(await java('void f(Map<String, Line> map) { for (var line : map.entrySet()) line.count(); }'), []);
  assert.deepEqual(await cs('void F(Line[] a, Other[] b) { foreach (var line in a) { var n = line.Count; } foreach (var line in b) {} }'), []);
  assert.deepEqual(await cs('void F(Order o) { foreach (var line in o.Lines) { var n = line.Count; } }', {
    ...renamed, 'Order.cs': files['Order.cs'].replace('List<Line>', 'List<Other>'),
  }), []);
  assert.deepEqual(await java('void f(Order order) { for (Line line : order.lines()) line.count(); }'), ['Line.count']);
});


test('C#: ConfigureAwait gives the same value as without it (#1246)', async (t) => {
  const files = { 'Order.cs': 'namespace Shop; public class Level { public int Free() => 1; } public class Ledger { public Task<Level> FindAsync(string sku) => null; public Task<List<Level>> AllAsync() => null; public ValueTask<Level> ValueAsync() => default; public Level FindSync() => null; public Other Wrapped() => null; } public class Other { public Task<Level> ConfigureAwait(bool keep) => null; }' };
  const renamed = { 'Order.cs': files['Order.cs'].replace('Free', 'Available') };
  // Subtests keep the controls visible and report each regression even when one fails.
  for (const [body, expected] of [
    ['var level = await ledger.FindAsync("a"); level.Free();', ['Level.Free']],
    ['(await ledger.FindAsync("a")).Free();', ['Level.Free']],
    ['foreach (var level in await ledger.AllAsync()) level.Free();', ['Level.Free']],
    ['var level = await ledger.FindAsync("a").ConfigureAwait(false); level.Free();', ['Level.Free']],
    ['(await ledger.FindAsync("a").ConfigureAwait(false)).Free();', ['Level.Free']],
    ['var level = await (ledger.FindAsync("a").ConfigureAwait(false)); level.Free();', ['Level.Free']],
    ['foreach (var level in await ledger.AllAsync().ConfigureAwait(false)) level.Free();', ['Level.Free']],
    ['var level = await ledger.ValueAsync().ConfigureAwait(true); level.Free();', ['Level.Free']],
    ['var task = ledger.FindAsync("a").ConfigureAwait(false); task.Free();', []],
    ['var level = await ledger.Other().ConfigureAwait(false); level.Free();', []],
    ['var level = await ledger.FindAsync("a").ConfigureAwaited(false); level.Free();', []],
    ['var level = await ledger.FindSync().ConfigureAwait(false); level.Free();', []],
    ['var level = await ledger.Wrapped().ConfigureAwait(false); level.Free();', ['Level.Free']],
  ]) await t.test(body, async (sub) => {
    assert.deepEqual(await told(sub, files, renamed, 'Shelf.cs', `namespace Shop; class Shelf { async Task Run(Ledger ledger) { ${body} } }`), expected);
  });
});

test('Java: ConfigureAwait is an ordinary method name', async (t) => {
  const files = { 'shop/Level.java': 'package shop; public class Level { public int Free() { return 1; } }', 'shop/Ledger.java': 'package shop; public class Ledger { public Level ConfigureAwait(boolean keep) { return null; } }' };
  const renamed = { 'shop/Level.java': files['shop/Level.java'].replace('Free', 'Available') };
  assert.deepEqual(await told(t, files, renamed, 'shop/Shelf.java', 'package shop; class Shelf { void run(Ledger ledger) { ledger.ConfigureAwait(false).Free(); } }'), ['Level.Free']);
});

test('Java: unqualified enum constants in switch labels follow the selector type (#923)', async (t) => {
  const base = {
    'shop/Kind.java': 'package shop;\npublic enum Kind { IN, OUT }\n',
    'shop/Crate.java': 'package shop;\npublic class Crate { public Kind getKind() { return Kind.IN; } }\n',
    'shop/Order.java': 'package shop;\npublic class Order { public enum Status { OPEN, CLOSED } }\n',
  };
  const renamed = {
    'shop/Kind.java': 'package shop;\npublic enum Kind { RECEIVED, OUT }\n',
    'shop/Order.java': 'package shop;\npublic class Order { public enum Status { NEW, CLOSED } }\n',
  };
  const check = (body) => told(t, base, renamed, 'shop/Row.java', `package shop;\nclass Row { ${body} }\n`);
  assert.deepEqual(await check('void f(Kind k) { switch (k) { case IN: break; default: break; } }'), ['Kind.IN']);
  assert.deepEqual(await check('void f(Kind k) { Kind v = k; switch (v) { case OUT, IN -> {} } }'), ['Kind.IN']);
  for (const value of ['kind', 'this.kind', 'crate.getKind()']) {
    assert.deepEqual(await check(`Kind kind; int f(Crate crate) { return switch (${value}) { case IN -> 1; default -> 0; }; }`), ['Kind.IN'], value);
  }
  assert.deepEqual(await check('void f(Order.Status s) { switch (s) { case OPEN -> {} } }'), ['Order.Status.OPEN']);
  assert.deepEqual(await check('enum Kind { IN } void f(Kind k) { switch (k) { case IN -> {} } }'), []);
  assert.deepEqual(await check('static final int IN = 1; void f(int k) { switch (k) { case IN -> {} } }'), []);
  assert.deepEqual(await check('void f(Kind k) { switch (k) { case OUT -> {} } }'), []);
});


test('Java: members after one or more record components are followed, while class fields stay silent (#909)', async (t) => {
  assert.deepEqual(extract('A.java', 'record A(int x) { }').bases, { A: ['java.lang.Object', 'java.lang.Record'] });

  const base = {
    'shop/Buyer.java': 'package shop;\npublic class Buyer { public String getName() { return ""; } }\n',
    'shop/Other.java': 'package shop;\npublic class Other { public String getName() { return ""; } }\n',
    'shop/Priced.java': 'package shop;\npublic interface Priced { int cents(); }\n',
    'shop/Order.java': 'package shop;\npublic record Order(Buyer buyer) implements Priced { public int cents() { return 0; } }\n',
    'shop/CustomOrder.java': 'package shop;\npublic record CustomOrder(Buyer buyer) { public Buyer buyer() { return buyer; } }\n',
    'shop/Cart.java': 'package shop;\npublic record Cart(Order order) { public Order first() { return order; } }\n',
    'shop/Plain.java': 'package shop;\npublic class Plain { private Buyer buyer; }\n',
    'shop/Base.java': 'package shop;\npublic class Base { public Other buyer() { return null; } }\n',
    'shop/Sub.java': 'package shop;\npublic class Sub extends Base { private Buyer buyer; }\n',
  };
  const renamed = {
    'shop/Buyer.java': 'package shop;\npublic class Buyer { public String fullName() { return ""; } }\n',
  };
  const use = (body) => told(t, base, renamed, 'shop/Mail.java', `package shop;\nclass Mail {\n${body}\n}\n`);

  assert.deepEqual(await use('String to(Order order) { return order.buyer().getName(); }'), ['Buyer.getName']);
  assert.deepEqual(await use('String to(Order order) { var buyer = order.buyer(); return buyer.getName(); }'), ['Buyer.getName']);
  assert.deepEqual(await use('String to(Cart cart) { return cart.order().buyer().getName(); }'), ['Buyer.getName']);
  assert.deepEqual(await use('String to(Cart cart) { return cart.first().buyer().getName(); }'), ['Buyer.getName']);
  assert.deepEqual(await use('String to(CustomOrder order) { return order.buyer().getName(); }'), ['Buyer.getName']);

  // A class with a field of that name and no such method stays silent, even when its base class defines a method returning another type.
  assert.deepEqual(await use('String to(Plain plain) { return plain.buyer().getName(); }'), []);
  assert.deepEqual(await use('String to(Sub sub) { return sub.buyer().getName(); }'), []);

  // Renaming the record component itself is still reported.
  assert.deepEqual(
    await told(t, base, { 'shop/Order.java': 'package shop;\npublic record Order(Buyer customer) implements Priced { public int cents() { return 0; } }\n' }, 'shop/Mail.java', 'package shop;\nclass Mail { Buyer to(Order order) { return order.buyer(); } }\n'),
    ['Order.buyer'],
  );
});

const SHARP = {
  'src/Stock/Ledger.cs': [
    'using System;',
    'namespace Shed.Stock',
    '{',
    '    [Serializable]',
    '    public partial class Ledger<T> : ICounter where T : Level',
    '    {',
    '        private readonly int size, spare;',
    '        public Ledger(int size) { }',
    '        public Level Best { get; set; }',
    '        public event Action Changed;',
    '        public Level this[int at] => Best;',
    '#if DEBUG',
    '        public Level Find(string sku)',
    '        {',
    '            return new Level(1);',
    '        }',
    '#endif',
    '        enum Kind { In = 1, Out }',
    '    }',
    '    public delegate void Moved(Level level);',
    '}',
    '',
  ].join('\n'),
  'src/Stock/Ledger.Text.cs': 'namespace Shed.Stock;\n\npublic partial class Ledger<T>\n{\n    public string Name(Level level) => level.Kind;\n}\n',
  'src/Stock/Level.cs': 'namespace Shed.Stock;\n\npublic record struct Level(int OnHand);\n\ninterface ICounter { int Count(); }\n',
  'src/Kind.cs': 'namespace Shed;\n\nenum Kind { A }\n',
  'src/Web/Globals.cs': 'global using Shed.Stock;\n',
  'src/Web/Page.cs': 'using L = Shed.Stock.Level;\n\nclass Page { Ledger<L> ledger; }\n',
  'src/Far/Page.cs': 'namespace Far;\n\nclass Page { Level level; }\n',
};

test('C#: declarations by their type, uses through the namespaces a file sees (#140)', () => {
  const { code, names } = graphOf(SHARP);
  assert.deepEqual(names('src/Stock/Ledger.cs'), [
    'class Ledger 4-19', 'field Ledger.size 7-7', 'field Ledger.spare 7-7', 'method Ledger.Ledger 8-8', 'field Ledger.Best 9-9', 'field Ledger.Changed 10-10', 'method Ledger.this 11-11',
    'method Ledger.Find 13-16', 'enum Ledger.Kind 18-18', 'field Ledger.Kind.In 18-18', 'field Ledger.Kind.Out 18-18', 'type Moved 20-20',
  ]);
  assert.deepEqual(names('src/Stock/Level.cs'), ['class Level 3-3', 'field Level.OnHand 3-3', 'interface ICounter 5-5', 'method ICounter.Count 5-5']);
  assert.deepEqual(code.uses('src/Stock/Ledger.cs#Ledger.Find'), ['src/Stock/Level.cs#Level']);
  assert.deepEqual(code.uses('src/Stock/Ledger.Text.cs#Ledger.Name'), ['src/Stock/Level.cs#Level'], 'the property `Kind` is not the enum around');
  assert.deepEqual(code.uses('src/Web/Page.cs#Page'), ['src/Stock/Ledger.Text.cs#Ledger', 'src/Stock/Ledger.cs#Ledger', 'src/Stock/Level.cs#Level'], 'a global using, an alias, and both parts of the class');
  assert.deepEqual(code.uses('src/Far/Page.cs#Page'), [], 'a namespace it does not see');
  assert.deepEqual(code.usedBy('src/Stock/Level.cs#Level').filter((id) => !id.startsWith('src/Stock/')), ['src/Web/Page.cs#Page', 'src/Web/Page.cs#Page.ledger']);
});

test('C#: what a file uses, by the types it declares; silent where the text does not tell (#140)', () => {
  const inside = (body, head = 'class Desk') => usedTypes('Desk.cs', `using Shed.Stock;\nnamespace App;\n${head} {\n${body}\n}\n`).filter((name) => name !== 'Ledger');
  assert.deepEqual(inside('Ledger own; Ledger? Prop { get; } void F(Ledger l) { l.A(1); own.B = 1; Prop?.C(); this.own.D(); l!.E<int>(); }'), ['Ledger.A(1)', 'Ledger.B', 'Ledger.C(0)', 'Ledger.D(0)', 'Ledger.E(0)']);
  assert.deepEqual(inside('void F(object o) { var l = new Ledger(1) { A = 2 }; l.B(); if (o is Ledger m) m.C(); (o as Ledger).D(); foreach (Ledger n in o) n.E(); G(out Ledger p); p.H(); }'), ['Ledger.Ledger(1)', 'Ledger.A', 'Ledger.B(0)', 'Ledger.C(0)', 'Ledger.D(0)', 'Ledger.E(0)', 'Ledger.H(0)']);
  assert.deepEqual(inside('void F() { Kind.In.X(); }', 'class Desk : Table'), ['Table.Table(0)', 'Table', 'Kind.In?', 'Kind.In.X?(0)', 'Kind?'], 'in a class with a base `Kind` may be a property of it');
  for (const body of [
    'void F(Ledger[] ls, List<Ledger> all, params Ledger[] more) { ls.X(); all.X(); more.X(); }',
    'Ledger own; void F() { all.ForEach(own => own.X()); }',
    'Ledger own; Func<int, int> F = own => own.X();',
    'void F() { foreach (var l in all) l.X(); var (a, b) = c; a.X(); }',
    'Ledger l; void F() { var r = from l in all select l.X(); }',
  ]) assert(!inside(body).some((name) => name.startsWith('Ledger.')), `${body}: ${inside(body)}`);

  assert.deepEqual(asked('A.cs', 'class A(int a) { void F(int b, int c = 1) {} void G(params int[] d) {} void H(out int e, [X] A f) {} } record R(int G);'), { 'A.A': 'a', 'A.F': 'b', 'A.H': 'e,f', 'R.R': 'G' });
  const api = extract('A.cs', 'class A : B, IC { } partial class D { } static class E { static int Sum(this A a) => 1; }', 'exports');
  assert.deepEqual([api.bases, api.extensions], [{ A: ['B', 'IC', 'System.Object'], D: ['?', 'System.Object'], E: ['System.Object'] }, ['Sum']]);
  assert.deepEqual(extract('A.cs', 'class A {\n#if X\n  int F;\n#else\n  int G;\n#endif\n}\n', 'exports').extensions, ['else', 'int', 'G'], 'not parsed, so only known to be there');
  assert.deepEqual(extract('A.cs', 'struct A { } enum B { C } record D(int E); record struct F(int G);').bases, { A: ['System.Object', 'System.Nullable'], B: ['System.Object', 'System.Enum', 'System.Nullable'], D: ['System.Object', 'record'], F: ['System.Object', 'System.Nullable', 'record'] });
});

test('C#: a type in a type test (is, as, case, switch) is a use, unless declared as a constant (#842)', async (t) => {
  const files = { 'Folder.cs': 'namespace Shop;\npublic class Folder { }\n' };
  const renamed = { 'Folder.cs': 'namespace Shop;\npublic class Directory { }\n' };
  const check = (body, head = 'public class Cleaner') => told(t, files, renamed, 'Cleaner.cs', `namespace Shop;\n${head} { ${body} }\n`);
  for (const [body, head] of [
    ['bool Keep(object item) => item is Folder;'],
    ['bool Keep(object item) => item is not Folder;'],
    ['bool Keep(object item) => item is Folder or File;'],
    ['object Keep(object item) => item as Folder;'],
    ['void Keep(object item) { switch (item) { case Folder: break; } }'],
    ['int Keep(object item) => item switch { Folder => 1, _ => 0 };'],
    ['bool Keep(object item) => item is Folder;', 'public class Cleaner : Base'],
    ['int Keep(object item) => item switch { Folder => 1, _ => 0 };', 'public class Cleaner : Base'],
  ]) assert.deepEqual(await check(body, head), ['Folder'], `${head ?? 'class Cleaner'}: ${body}`);
  assert.deepEqual(await check('const int Folder = 1; bool Keep(object item) => item is Folder;'), []);
  assert.deepEqual(await check('bool Keep(object item) { const int Folder = 1; return item is Folder; }'), []);
  assert.deepEqual(usedTypes('Cleaner.cs', 'class Cleaner { void Keep(object item) { _ = item is null; _ = item is 3; switch (item) { case Kind.Open: break; } } }'), ['Kind', 'Kind.Open']);
  assert.deepEqual(usedTypes('Cleaner.java', 'class Cleaner { boolean keep(Object item) { return item instanceof Folder; } }'), ['Object', 'Folder']);
});

test('Java and C#: a type that a class has from its base is nearer than one of the package', async (t) => {
  const files = {
    'shop/Base.java': 'package shop;\npublic class Base extends Root implements Named {\n  public Base() { }\n  public static class Line { public int count() { return 1; } }\n  private static class Row { }\n}\n',
    'shop/Root.java': 'package shop;\npublic class Root { public enum Kind { NEW } }\n',
    'shop/Named.java': 'package shop;\npublic interface Named { interface Label { } }\n',
    'shop/Line.java': 'package shop;\npublic class Line { public int count() { return 1; } }\n',
    'shop/Row.java': 'package shop;\npublic class Row { }\n',
    'shop/Kind.java': 'package shop;\npublic enum Kind { NEW }\n',
    'shop/Label.java': 'package shop;\npublic interface Label { }\n',
    'shop/Ring.java': 'package shop;\npublic class Ring extends Loop { }\n',
    'shop/Loop.java': 'package shop;\npublic class Loop extends Ring { }\n',
  };
  const java = (code, file, from, to, head = 'package shop;') => told(t, files, { [file]: files[file].replaceAll(from, to) }, 'shop/Report.java', `${head}\n${code}\n`);
  const heir = 'class Report extends Base { Line line = new Line(); int f() { return line.count(); } Kind kind = Kind.NEW; Label label; Row row; }';
  assert.deepEqual(await java(heir, 'shop/Line.java', 'Line', 'Item'), [], 'from the base class');
  assert.deepEqual(await java(heir, 'shop/Line.java', 'count', 'size'), [], 'a member of it');
  assert.deepEqual(await java(heir, 'shop/Kind.java', 'Kind', 'Sort'), [], 'from the base of the base');
  assert.deepEqual(await java(heir, 'shop/Label.java', 'Label', 'Title'), [], 'from an interface');
  assert.deepEqual(await java(heir, 'shop/Line.java', 'Line {', 'Line { public Line(int count) { }'), [], 'its constructor');
  for (const code of ['class Report extends Base { static class Total extends Line { } }', 'class Report { static class Page extends Base { } static class Last extends Page { Line line; } }']) {
    assert.deepEqual(await java(code, 'shop/Line.java', 'Line', 'Item'), [], code);
  }

  // The one of the package is meant.
  assert.deepEqual(await java(heir, 'shop/Row.java', 'Row', 'Tier'), ['Row'], 'the base has one for itself only');
  assert.deepEqual(await java('class Report { Line line; }', 'shop/Line.java', 'Line', 'Item'), ['Line'], 'no base');
  assert.deepEqual(await java('class Report extends Base { Base base = new Base(); }', 'shop/Base.java', 'Base', 'Floor'), ['Base'], 'the base itself');
  assert.deepEqual(await java('class Report extends Base { Line line; }', 'shop/Line.java', 'Line', 'Item', 'package app;\nimport shop.Base;\nimport shop.Line;'), ['Line'], 'an import that leads nowhere');
  assert.deepEqual(await java('class Report extends Base { Line line; }', 'shop/Base.java', 'Line', 'Item', 'package shop;\nimport shop.Base.Line;'), ['Base.Line'], 'imported and inherited, the same one');
  for (const base of ['Ring', 'java.util.ArrayList<String>']) assert.deepEqual(await java(`class Report extends ${base} { Line line; }`, 'shop/Line.java', 'Line', 'Item'), ['Line'], base);

  const line = 'namespace Shop;\npublic class Line { public int Count; }\n';
  const sharp = { 'Shop.csproj': '<Project/>', 'Base.cs': 'namespace Shop;\npublic class Base { public class Line { public int Count; } }\n', 'Line.cs': line, 'Part.cs': 'namespace Shop;\npublic partial class Part : Base { }\n' };
  const cs = (code) => told(t, sharp, { 'Line.cs': line.replace('Line', 'Item') }, 'Report.cs', `namespace Shop;\n${code}\n`);
  assert.deepEqual(await cs('class Report : Base { Line line = new Line { Count = 1 }; }'), [], 'C#');
  assert.deepEqual(await cs('partial class Part { Line line; }'), [], 'C#, the other part has the base');
  assert.deepEqual(await cs('class Report { Line line; }'), ['Line'], 'C#, no base');
});

test('Java: a method is not one of the base class when the place, the language or a static import gives it', async (t) => {
  const files = {
    'shop/Base.java': 'package shop;\npublic class Base { void check(int a) { } int size() { return 1; } String name() { return ""; } protected Object clone() { return null; } }\n',
    'shop/Tools.java': 'package shop;\npublic class Tools { public static void check(int a) { } }\n',
  };
  const use = (body, name = 'check', imports = '', head = 'class Report extends Base') => told(t, files, { 'shop/Base.java': files['shop/Base.java'].replace(name, 'gone') }, 'shop/Report.java', `package shop;\n${imports}${head} { ${body} }\n`);
  const own = '{ void check(int a) { } void g() { check(1); } }';
  for (const [body, ...more] of [
    [`void f() { class In ${own} }`],
    [`void f() { class In extends Base ${own} }`, 'check', '', 'class Report'],
    ['void f() { record In(int size) { int g() { return size(); } } }', 'size'],
    [`enum In { A ${own}; }`],
    ['enum In { A; String g() { return name(); } }', 'name'],
    ['Object f() { return super.clone(); }', 'clone'],
    ['@Override protected Object clone() { return null; }', 'clone'],
    ['void f() { check(1); }', 'check', 'import static shop.Tools.*;\n'],
    ['int f() { return size(); }', 'size', 'import static org.junit.Assert.*;\n'],
  ]) assert.deepEqual(await use(body, ...more), [], body);

  assert.deepEqual(await use('void f() { check(1); } class In { void check(int a) { } }'), ['Base.check'], 'a class beside the place has one');
  assert.deepEqual(await use('void f() { this.check(1); }', 'check', 'import static shop.Tools.*;\n'), ['Base.check'], 'a static import is not of this');
  assert.deepEqual(await use('int f() { return size(); }', 'size', 'import static shop.Tools.*;\n'), ['Base.size'], 'the class of the static import has none');
  assert.deepEqual(await use('Object f(Base base) { return base.clone(); }', 'clone'), ['Base.clone'], 'what Object has is not for a value');

  // The base of the base has it: also where the class writes over it, and when that one is the file itself and another has its name.
  const heirs = { 'shop/Base.java': 'package shop;\npublic class Base extends Root { void check(int a) { } }\n', 'other/Root.java': 'package other;\npublic class Root { }\n' };
  const root = 'package shop;\npublic class Root { void check(int a) { } void f(Base base) { base.check(1); } }\n';
  const change = (to) => ({ 'shop/Base.java': heirs['shop/Base.java'].replace('check(int a)', to) });
  assert.deepEqual(await told(t, { ...heirs, 'shop/Root.java': root }, change('check(int a, int b)'), 'shop/Report.java', 'package shop;\nclass Report extends Base { @Override void check(int a) { super.check(a); } }\n'), []);
  assert.deepEqual(await told(t, heirs, change('gone(int a)'), 'shop/Root.java', root), []);
});

test('Java: of two types of one name, the one that the file means says what a class has from elsewhere', async (t) => {
  const java = (path, code, imports = '') => [`${path}.java`, `package ${path.slice(0, path.indexOf('/'))};\n${imports}${code}\n`];
  const check = '{ public void check(int a) { } }';
  const files = Object.fromEntries([
    java('shop/Base', `public class Base extends Root ${check}`),
    java('shop/Far', `public class Far extends Root ${check}`, 'import far.Root;\n'),
    java('shop/Hall', `public class Hall extends Up { public static class Base extends Line ${check} }`),
    java('shop/Twin', `public class Twin extends Root { public static class Base extends Root ${check} }`),
    java('shop/Up', `public class Up { public static class Line ${check} public interface Plan { void check(int a); } }`),
    java('shop/Asks', 'public interface Asks { }'),
    ...['Root', 'Line', 'Mid'].map((name) => java(`shop/${name}`, `public class ${name} { public ${name}() { } }`)),
    ...['Checks', 'Plan'].map((name) => java(`shop/${name}`, `public interface ${name} { }`)),
    java('far/Root', `public class Root ${check}`),
    java('far/Mid', 'public class Mid { public void send() { } }'),
    java('far/Checks', 'public interface Checks { default void check(int a) { } }'),
  ]);
  const use = (code, imports = '', of = 'Base', more = {}) => told(t, files, { [`shop/${of}.java`]: files[`shop/${of}.java`].replace('check', 'gone').replace('Asks { }', 'Asks { void send(); }'), ...more }, 'shop/Report.java', `package shop;\n${imports}${code}\n`);
  const calls = (head, call = 'check(1)') => `class Report extends ${head} { void f() { ${call}; } }`;

  for (const head of ['Base', 'Base implements Checks', 'Base implements Checks, Runnable', 'Base implements shop.Checks']) assert.deepEqual(await use(calls(head)), ['Base.check'], head);
  assert.deepEqual(await use(calls('Base implements Checks', 'super.check(1)'), 'import far.Checks;\n'), ['Base.check'], 'super is the base alone');
  // It may come from the one that is meant, or from one that is not here.
  for (const imports of ['import far.Checks;\n', 'import lib.Checks;\n']) assert.deepEqual(await use(calls('Base implements Checks'), imports), [], imports);
  for (const name of ['far.Checks', 'lib.Checks', 'Comparator<String>']) assert.deepEqual(await use(calls(`Base implements ${name}`)), [], name);
  assert.deepEqual(await use(calls('Far'), '', 'Far'), [], 'the base of the base, by its import');
  assert.deepEqual(await use(calls('Hall.Base'), '', 'Hall'), [], 'a type that the outer class has from its base');
  assert.deepEqual(await use(calls('Twin.Base'), '', 'Twin'), ['Twin.Base.check'], 'a constructor is not such a type');
  assert.deepEqual(await use(calls('Base implements Checks'), '', 'Base', { 'shop/Checks.java': files['far/Checks.java'].replace('far', 'shop') }), [], 'it is in the interface by now');

  // What `@Override` is for, and what an interface asks.
  const over = (head, before = '') => `class Report${head} { ${before}static class In extends Base implements Plan { @Override public void check(int a) { } } }`;
  assert.deepEqual(await use(over('')), ['Base.check']);
  assert.deepEqual(await use(over('', 'interface Plan { void check(int a); } ')), [], 'an interface of the file');
  assert.deepEqual(await use(over(' extends Up')), [], 'one that the outer class has from its base');
  assert.deepEqual(await use('class Report extends Mid implements Asks { }', '', 'Asks'), ['Asks without send()']);
  assert.deepEqual(await use('class Report extends Mid implements Asks { }', 'import far.Mid;\n', 'Asks'), [], 'the base has it');
});

test('Java: what a type asks is asked of a class made on it through another, up to one that is not abstract', async (t) => {
  const java = (path, code, imports = '') => [`${path}.java`, `package ${path.slice(0, path.indexOf('/'))};\n${imports}${code}\n`];
  const files = Object.fromEntries([
    java('shop/Plugin', 'public interface Plugin { void start(int a); default void stop() { } }'),
    java('base/Plugin', 'public interface Plugin { }'),
    java('base/Basic', 'public abstract class Basic implements Plugin { public void log() { } }', 'import shop.Plugin;\n'),
    java('base/Timed', 'public abstract class Timed extends Basic { }'),
    java('base/Remote', 'public interface Remote extends shop.Plugin { }'),
    java('base/Near', 'public interface Near extends Plugin { }', 'import shop.Plugin;\n'),
    java('base/Whole', 'public class Whole implements Plugin { public void start(int a) { } }', 'import shop.Plugin;\n'),
    java('base/Old', 'public abstract class Old extends Object implements Plugin { }', 'import shop.Plugin;\n'),
    java('base/Other', 'public abstract class Other extends lib.Thing implements Plugin { }', 'import shop.Plugin;\n'),
    java('base/Starts', 'public interface Starts { default void stop() { } }'),
  ]);
  const use = (head, body, from, to, more = {}) => told(t, files, { 'shop/Plugin.java': files['shop/Plugin.java'].replace(from, to), ...more }, 'web/Zip.java', `package web;\nimport base.*;\n${head} { ${body} }\n`);
  const start = '@Override public void start(int a) { }';
  const begun = (head, body = 'public void start(int a) { }', more) => use(head, body, 'start', 'begin', more);

  for (const base of ['extends Basic', 'extends Timed', 'implements Near', 'extends Old', 'extends Basic implements Near']) {
    assert.deepEqual(await begun(`class Zip ${base}`), ['Plugin without begin(a)'], base);
    assert.deepEqual(await begun(`class Zip ${base}`, start), ['Plugin.start', 'Plugin without begin(a)'], base);
  }
  assert.deepEqual(await use('class Zip extends Timed', '@Override public void stop() { }', 'stop', 'end'), ['Plugin.stop'], 'one that is not asked');
  assert.deepEqual(await begun('class Zip { Object a = new Timed()', 'public void start(int a) { } }; '), ['Plugin without begin(a)'], 'a class without a name');
  assert.deepEqual(await use('class Zip extends Timed', start, 'start(int a)', 'start(int a, int b)'), ['Plugin without start(a, b)'], 'one more parameter');

  // It has it, or may have it, or is not asked.
  assert.deepEqual(await begun('class Zip extends Timed', 'public void begin(int a) { }'), []);
  assert.deepEqual(await begun('abstract class Zip extends Timed'), []);
  assert.deepEqual(await begun('class Zip extends Whole'), [], 'Whole has to have it itself');
  assert.deepEqual(await begun('class Zip extends Other'), [], 'a base that is not here');
  assert.deepEqual(await use('class Zip extends Timed implements Starts', '@Override public void stop() { }', 'stop', 'end'), [], 'an interface beside it');
  assert.deepEqual(await use('class Zip extends Timed', 'public void start(int a) { }', 'interface Plugin', 'interface Addon'), [], 'it does not name that one');
  const basic = files['base/Basic.java'];
  assert.deepEqual(await begun('class Zip extends Timed', undefined, { 'base/Basic.java': basic.replace('log()', 'begin(int a)') }), [], 'a class in between by now');
  assert.deepEqual(await begun('class Zip extends Timed', undefined, { 'base/Basic.java': basic.replace('implements Plugin', '') }), [], 'nothing leads to it any more');
});

test('Java: a method that is gone is told when a field of its name is left', async (t) => {
  const files = { 'shop/Order.java': 'package shop;\npublic class Order { private final int total; Order next; Order(int total) { this.total = total; } public int total() { return total; } }\n' };
  const use = (body, to) => told(t, files, { 'shop/Order.java': files['shop/Order.java'].replace(/public int total.*/, to) }, 'shop/Report.java', `package shop;\nclass Report { int f(Order order) { return ${body}; } }\n`);
  const sum = 'public int sum() { return total; } }';
  for (const body of ['order.total()', 'order.next.total()']) assert.deepEqual(await use(body, sum), ['Order.total()'], body);
  assert.deepEqual(await use('order.total', sum), [], 'the field');
  assert.deepEqual(await use('order.total()', 'public int total() { return 2 * total; } }'), []);
  assert.deepEqual(await told(t, files, { 'shop/Order.java': 'package shop;\npublic record Order(int total, Order next) { }\n' }, 'shop/Report.java', 'package shop;\nclass Report { int f(Order order) { return order.total(); } }\n'), [], 'a record gives it');
});

test('C#: the statements of a file without a class are read as a method, apart from the types below them (#897)', async (t) => {
  const files = { 'Ledger.cs': 'namespace Shop;\n\npublic class Ledger\n{\n    public int Count() => 1;\n}\n', 'Other.cs': 'namespace Shop;\n\npublic class Other\n{\n    public int Count() => 1;\n}\n' };
  const his = { 'Ledger.cs': files['Ledger.cs'].replace('Count', 'Total') };
  const use = (text) => told(t, files, his, 'Program.cs', `using Shop;\n\n${text}\n`);

  for (const text of [
    'var ledger = new Ledger();\nConsole.WriteLine(ledger.Count());',
    'Ledger ledger = Make();\nledger.Count();',
    'using var ledger = new Ledger();\nif (args.Length > 0) { ledger.Count(); }',
    'foreach (Ledger ledger in all) ledger.Count();',
    'app.MapGet("/", (Ledger ledger) => ledger.Count());',
    'app.MapGet("/", async (int id, Ledger ledger) => { return ledger.Count(); });',
    'int Sum(Ledger ledger) => ledger.Count();',
    'var ledger = new Ledger();\nledger.Count();\n\nclass Desk { Other ledger; }',
  ]) assert.deepEqual(await use(text), ['Ledger.Count'], text);

  for (const text of [
    'app.MapGet("/a", (Ledger it) => it.Count());\napp.MapGet("/b", (Other it) => it.Count());',
    'var ledger = Make();\nledger.Count();',
    'var ledger = new Ledger();\n\nclass Desk { Other ledger; int F() => ledger.Count(); }',
    'var ledger = new Ledger();\n\nclass Desk { int F() { Other ledger = new(); return ledger.Count(); } }',
    'var ledger = new Ledger();\n\nclass Desk : Table { int F() => ledger.Count(); int size = ledger.Count(); }',
    'var ledger = new Ledger();\n\nclass Desk() : Table(ledger.Count()) { }',
  ]) assert.deepEqual(await use(text), [], text);
});

test('C#: a static class and its members are told in a class with a base class, unless that one may have a property of the name (#865)', async (t) => {
  const policies = 'namespace Shop;\n\npublic static class Policies\n{\n    public const string Admin = "a";\n    public static readonly int Max = 1;\n    public static int Now { get; set; }\n    public static bool Has(string role) => true;\n}\n';
  const files = { 'Policies.cs': policies, 'Kind.cs': 'namespace Shop;\n\npublic enum Kind { In }\n' };
  const page = (body, base = 'ControllerBase') => `namespace Shop;\n\npublic class Orders : ${base}\n{\n    ${body}\n}\n`;
  const use = (text, from, to, more = {}) => told(t, { ...files, ...more }, { 'Policies.cs': (more['Policies.cs'] ?? policies).replace(from, to), 'Kind.cs': files['Kind.cs'].replace(from, to) }, 'Orders.cs', text);
  const admin = page('string F() => Policies.Admin;');

  for (const [member, call] of [['Admin', ''], ['Max', ''], ['Now', ''], ['Has', '("a")']]) assert.deepEqual(await use(page(`object F() => Policies.${member}${call};`), member, 'Other'), [`Policies.${member}`]);
  assert.deepEqual(await use(admin, /.*Admin.*\n/, ''), ['Policies.Admin'], 'removed');
  for (const text of [admin, page('[Authorize(Policy = Policies.Admin)] void F() { }'), `namespace Shop;\n\n[Authorize(Policies.Admin)]\npublic class Orders : ControllerBase { }\n`]) {
    assert.deepEqual(await use(text, 'Admin', 'Owner'), ['Policies.Admin'], text);
    assert.deepEqual(await use(text, 'class Policies', 'class Rules'), ['Policies'], text);
  }
  assert.deepEqual(await use(page('bool F() => Policies.Has("a");'), 'string role', 'string role, int at'), ['Policies.Has without at']);

  const silent = async (text, more, why) => {
    for (const [from, to] of [['Admin', 'Owner'], ['class Policies', 'class Rules']]) assert.deepEqual(await use(text, from, to, more), [], `${why}: ${from}`);
  };
  await silent(page('int F() => Policies.Count;'), {}, 'a member it does not have');
  await silent(page('Names Policies { get; } string F() => Policies.Admin;'), {}, 'a property of the file');
  await silent(admin, { 'Policies.cs': policies.replace('static class', 'class') }, 'not a static class');
  // Of a base in the repository it is known; the nearest may have it from another.
  const names = { 'Names.cs': 'namespace Shop;\n\npublic class Names { public string Admin; }\n\npublic class Page\n{\n    protected Names Policies { get; }\n}\n' };
  await silent(page('string F() => Policies.Admin;', 'Page'), names, 'a property of its base');
  await silent(page('string F() => Policies.Admin;', 'Wide<int>'), { ...names, 'Wide.cs': 'namespace Shop;\n\npublic class Wide<T> : Page { }\n' }, 'a property of the base of its base');
  await silent('namespace Shop;\n\npublic partial class Orders\n{\n    string F() => Policies.Admin;\n}\n', { 'Orders.Names.cs': 'namespace Shop;\n\npublic partial class Orders\n{\n    Names Policies { get; }\n}\n' }, 'a property of its other part');
  assert.deepEqual(await use(page('string F() => Policies.Admin;', 'Page'), 'Admin', 'Owner', { 'Page.cs': 'namespace Shop;\n\npublic class Page { protected int Size; }\n' }), ['Policies.Admin'], 'a base without one');
  // One name made on itself 16 times is followed once: each time again takes half a minute.
  const stores = Array.from({ length: 16 }, (_, i) => `public class Store<${'T'.repeat(i + 1)}> : Store<${'T'.repeat(i + 2)}> { }`).join('\n');
  const from = performance.now();
  assert.deepEqual(await use(page('string F() => Policies.Admin;', 'Store<int>'), 'Admin', 'Owner', { 'Store.cs': `namespace Shop;\n\n${stores}\n` }), ['Policies.Admin']);
  assert(performance.now() - from < 5000, `${performance.now() - from} ms`);

  // Enums as before, and Java, where such a name is always the type.
  assert.deepEqual(await use(page('object F() => Kind.In;'), 'In', 'Out'), ['Kind.In']);
  const java = 'package shop;\n\npublic final class Policies { public static final String ADMIN = "a"; }\n';
  assert.deepEqual(await told(t, { 'shop/Policies.java': java }, { 'shop/Policies.java': java.replace('ADMIN', 'OWNER') }, 'shop/Orders.java', 'package shop;\n\nclass Orders extends Page { String f() { return Policies.ADMIN; } }\n'), ['Policies.ADMIN']);
});

const RUST = {
  'Cargo.toml': '[package]\nname = "shed-app"\n\n[dependencies]\nserde = "1"\n',
  'stock/Cargo.toml': '[package]\nname = "shed-stock" # ours\nversion = "0.1.0"\n[lib]\npath = "src/stock.rs"\n',
  'src/main.rs': 'mod desk;\nmod store;\n\nuse store::{self as st, Loan};\n\nfn main() {\n    st::ledger::open(Loan::new(1));\n    shed_stock::count();\n}\n',
  'src/store/mod.rs': 'pub mod ledger;\npub use self::ledger::{Loan, Kind as LoanKind};\n',
  'src/store/ledger.rs': [
    'use std::fmt;',
    '',
    '/// A loan.',
    '#[derive(Debug)]',
    '#[repr(C)]',
    'pub struct Loan {',
    '    #[doc(hidden)]',
    '    pub due: u32,',
    '    kind: Kind,',
    '}',
    '',
    'pub enum Kind { In, Out(u32) }',
    '',
    'impl Loan {',
    '    pub const MAX: u32 = 1;',
    '    pub fn new(due: u32) -> Self { limit(due) }',
    '}',
    '',
    'impl fmt::Display for Loan {',
    '    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result { Ok(()) }',
    '}',
    '',
    'pub trait Count { fn count(&self) -> u32; }',
    '',
    'pub fn open(loan: Loan) {}',
    'fn limit(due: u32) -> Loan { todo!() }',
    'macro_rules! loan { () => {} }',
    '',
    '#[cfg(test)]',
    'mod tests {',
    '    use super::*;',
    '    #[test]',
    '    fn opens() { open(Loan::new(1)) }',
    '}',
    '',
  ].join('\n'),
  'src/desk.rs': 'use crate::store::*;\n\nimpl Loan {\n    fn sign(&self) -> LoanKind { super::store::ledger::open(1) }\n}\n',
  'stock/src/stock.rs': 'pub fn count() {}\n',
};

test('Rust: declarations by their type, uses by the paths of modules (#140)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-crates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(RUST)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const aliases = loadAliases(root, Object.keys(RUST));
  assert.deepEqual(aliases.crates, [['shed_app', 'src/lib.rs'], ['shed_stock', 'stock/src/stock.rs']]);
  const { code, names } = graphOf(Object.fromEntries(Object.entries(RUST).filter(([path]) => path.endsWith('.rs'))), aliases);
  const ledger = 'src/store/ledger.rs';
  assert.deepEqual(names(ledger), [
    'class Loan 4-10', 'field Loan.due 7-8', 'field Loan.kind 9-9', 'enum Kind 12-12', 'field Kind.In 12-12', 'field Kind.Out 12-12',
    'class Loan 14-17', 'variable Loan.MAX 15-15', 'method Loan.new 16-16', 'class Loan 19-21', 'method Loan.fmt 20-20',
    'interface Count 23-23', 'method Count.count 23-23', 'function open 25-25', 'function limit 26-26', 'function loan 27-27',
    'namespace tests 29-34', 'function tests.opens 32-33',
  ]);
  assert.deepEqual(names('src/desk.rs'), ['method Loan.sign 4-4']);
  assert.deepEqual(code.uses(`${ledger}#Loan.new`), [`${ledger}#limit`]);
  assert.deepEqual(code.uses('src/main.rs#main'), [`${ledger}#Loan`, `${ledger}#open`, 'stock/src/stock.rs#count'], 'through a re-export, a module and another crate');
  assert.deepEqual(code.uses('src/desk.rs#Loan.sign'), [`${ledger}#Kind`, `${ledger}#Loan`, `${ledger}#open`], 'near its type, by `*`');
  assert.deepEqual(code.usedBy(`${ledger}#Loan.due`), ['src/desk.rs#Loan.sign', 'src/main.rs#main', `${ledger}#limit`, `${ledger}#open`, `${ledger}#tests`, `${ledger}#tests.opens`]);
  const at = (from, path) => code.resolve(from, path);
  assert.equal(at(ledger, 'super'), 'src/store/mod.rs');
  assert.equal(at(ledger, 'super::super::desk'), 'src/desk.rs');
  assert.equal(at('src/desk.rs', 'crate'), 'src/main.rs');
  assert.equal(at('src/desk.rs', 'store'), null, 'a path starts from the module it is in');
  assert.equal(at('src/desk.rs', 'crate::store::Loan'), null);
  assert.equal(at('src/desk.rs', 'std::fmt'), null);
});

test('Rust: tests under src are modules, tests beside src are programs (#841)', () => {
  for (const desk of ['src/desk.rs', 'src/desk/mod.rs']) {
    for (const dir of ['src/tests', 'src/desk/tests', 'src/desk/examples', 'src/desk/benches', 'src/desk/bin']) {
      const from = `${dir}/level.rs`;
      const files = new Set(['src/lib.rs', 'src/store.rs', desk, from, `${dir}/mod.rs`, `${dir}/store.rs`, `${dir}/level/inner.rs`]);
      const at = (path) => resolveAmong(from, path, files, { paths: [] });
      assert.equal(at('crate::store'), 'src/store.rs', from);
      assert.equal(at('self::inner'), `${dir}/level/inner.rs`, from);
      assert.equal(at('super::store'), `${dir}/store.rs`, from);
      assert.equal(at('super::super'), dir === 'src/tests' ? 'src/lib.rs' : desk, from);
    }
  }
  for (const prefix of ['', 'crates/shed/']) {
    for (const dir of ['tests', 'examples', 'benches', 'src/bin']) {
      const from = `${prefix}${dir}/shop.rs`;
      const files = new Set([from, `${prefix}src/lib.rs`, `${prefix}src/store.rs`]);
      assert.equal(resolveAmong(from, 'crate', files, { paths: [] }), from);
      assert.equal(resolveAmong(from, 'super', files, { paths: [] }), null);
    }
  }
});

test('Rust: what a file uses, and what it gives; silent where the text does not tell (#140)', () => {
  const inside = (code) => extract('src/use.rs', `use crate::store::{self, open, Loan, Kind};\n${code}\n`, 'imports').imports.map((i) => `${i.imported}${i.calls ? `(${i.calls})` : ''}`).filter((name) => !/^(store|open|Loan|Kind)$/.test(name));
  assert.deepEqual(inside('fn f(l: &mut Loan, b: Box<Loan>) { l.sign(1); b.due; open(1, 2); store::close(); Loan::new(1); if let Kind::Out(x) = k {} let Loan { kind, .. } = l; }'), ['Loan.sign(2)', 'Loan.due', 'open(2)', 'close(0)', 'Loan.new(1)', 'Kind.Out', 'Loan.kind']);
  assert.deepEqual(inside('struct Desk { loan: Loan }\nimpl Desk { fn f(&self) { self.loan.sign(); let l = Loan { due: 1 }; l.kind; } }'), ['Loan.sign(1)', 'Loan.due', 'Loan.kind']);
  for (const code of [
    'fn f(l: Vec<Loan>) { l.x(); }',
    'fn f(l: Loan) { let l = other(); l.x(); }',
    'fn f(l: Loan) { all.map(|l| l.x()); }',
    'fn f(open: fn(u32)) { open(1); }',
    'fn f() { println!("{}", Loan::x()); }',
    'mod tests { fn f(l: Loan) { l.x(); } }',
  ]) assert.deepEqual(inside(code), [], code);

  const api = extract('a.rs', '#[derive(Debug, Builder)]\nstruct A { a: u32 }\nenum B { C }\nimpl B { fn f(&self, a: u32) {} }\nimpl D for B { fn g() {} }\nfn h(a: u32, _: u32) {}\n#[cfg(unix)]\nfn i() {}\n#[cfg(windows)]\nfn i(a: u32) {}\npub use x::Y;\n', 'exports');
  assert.deepEqual([...api.namedExports.keys()], ['Y', 'A', 'A.a', 'B', 'B.C', 'B.f', 'h', 'i'], 'not what a trait gives');
  assert.deepEqual([...api.signatures].map(([name, { params }]) => [name, params.join()]), [['B.f', 'self,a'], ['h', 'a,_']]);
  assert.deepEqual(api.open, ['A'], 'a derive that may add to it');
  assert(extract('a.rs', 'cfg_rt! { fn a() {} }', 'exports').namedExports.has('*'));
  for (const [prefix, visible] of [['', false], ['pub ', true]]) {
    const glob = extract('a.rs', `${prefix}use x::*;`, 'exports');
    assert(!glob.namedExports.has('*'));
    assert.deepEqual(glob.rustGlobs, [{ from: 'x', public: visible }]);
  }
});

test('Rust: members of values bound by Some and Ok patterns (#924)', async (t) => {
  const stock = [
    'pub struct Level { pub on_hand: u32 }',
    'impl Level { pub fn free(&self) -> u32 { self.on_hand } }',
    'pub struct Other; impl Other { pub fn free(&self) -> u32 { 0 } }',
    'pub enum Kind { Out(Level) }',
    'pub enum Custom { Some(Level), Ok(Level) }',
    'pub struct Wrapper { pub inner: Level }',
    'pub mod custom;',
    'pub struct Ledger;',
    'impl Ledger {',
    '    pub fn find(&self) -> Option<Level> { None }',
    '    pub fn checked(&self) -> Result<Level, ()> { Err(()) }',
    '    pub async fn later(&self) -> Option<Level> { None }',
    '    pub fn other(&self) -> Option<Other> { None }',
    '    pub fn error(&self) -> Result<(), Level> { Ok(()) }',
    '    pub fn kind(&self) -> Kind { todo!() }',
    '    pub fn custom(&self) -> Custom { todo!() }',
    '    pub fn pair(&self) -> Option<(Level, Level)> { None }',
    '    pub fn wrapped(&self) -> Option<Wrapper> { None }',
    '    pub fn fake(&self) -> custom::Option<Level> { todo!() }',
    '    pub fn open() -> Option<Level> { None }',
    '}',
    'pub fn open() -> Result<Level, ()> { Err(()) }',
  ].join('\n');
  const files = {
    'Cargo.toml': '[package]\nname = "shop"\n',
    'src/lib.rs': 'pub mod stock;\npub mod cart;\n',
    'src/stock.rs': stock,
    'src/stock/custom.rs': 'use super::Other; pub enum Option<T> { Some(Other), Phantom(T) }\n',
    'src/cart.rs': '\n',
  };
  const changed = { 'src/stock.rs': stock.replace('pub fn free(&self)', 'pub fn available(&self)').replaceAll('self.on_hand', 'self.available_count').replace('pub on_hand:', 'pub available_count:') };
  const run = (text, after = changed) => told(t, files, after, 'src/cart.rs', 'use crate::stock::{Ledger, Kind, Other, Level, open};\n' + text);
  const fn = (body) => `fn f(ledger: &Ledger) { ${body} }`;
  for (const [label, body, expected] of [
    ['if let Some', fn('if let Some(level) = ledger.find() { level.free(); }'), ['Level.free']],
    ['mutable binding', fn('if let Some(mut level) = ledger.find() { level.free(); }'), ['Level.free']],
    ['reference binding', fn('if let Some(ref level) = ledger.find() { level.free(); }'), ['Level.free']],
    ['standard glob', 'use std::option::Option::*; ' + fn('if let Some(level) = ledger.find() { level.free(); }'), ['Level.free']],
    ['if let Ok', fn('if let Ok(level) = ledger.checked() { level.free(); }'), ['Level.free']],
    ['while let', fn('while let Some(level) = ledger.find() { level.free(); }'), ['Level.free']],
    ['while let Ok', fn('while let Ok(level) = ledger.checked() { level.free(); }'), ['Level.free']],
    ['let else', fn('let Some(level) = ledger.find() else { return }; level.free();'), ['Level.free']],
    ['let else Ok', fn('let Ok(level) = ledger.checked() else { return }; level.free();'), ['Level.free']],
    ['match Some', fn('match ledger.find() { Some(level) => { level.free(); }, None => {} };'), ['Level.free']],
    ['match Ok guard', fn('match ledger.checked() { Ok(level) if level.on_hand > 0 => { level.free(); }, _ => {} };'), ['Level.free', 'Level.on_hand']],
    ['let chain', fn('if let Some(level) = ledger.find() && level.on_hand > 1 { level.free(); }'), ['Level.free', 'Level.on_hand']],
    ['guard has its own typed parameter', 'fn f(ledger: &Ledger, gate: &crate::stock::Level) { match ledger.find() { Some(level) if gate.on_hand > 0 => { level.free(); }, _ => {} }; }', ['Level.free', 'Level.on_hand']],
    ['same binding in separate functions', fn('if let Some(level) = ledger.find() { level.free(); }') + ' fn g(ledger: &Ledger) { if let Some(level) = ledger.other() { level.free(); } }', ['Level.free']],
    ['self field', 'struct Desk { ledger: Ledger } impl Desk { fn f(&self) { if let Some(level) = self.ledger.find() { level.free(); } } }', ['Level.free']],
    ['associated function', fn('if let Some(level) = Ledger::open() { level.free(); }'), ['Level.free']],
    ['free function', fn('if let Ok(level) = open() { level.free(); }'), ['Level.free']],
    ['await', 'async fn f(ledger: &Ledger) { if let Some(level) = ledger.later().await { level.free(); } }', ['Level.free']],
    ['unwrap', fn('let level = ledger.find().unwrap(); level.free();'), ['Level.free']],
    ['expect', fn('let level = ledger.find().expect("level"); level.free();'), ['Level.free']],
    ['try', 'fn f(ledger: &Ledger) -> Option<()> { let level = ledger.find()?; level.free(); Some(()) }', ['Level.free']],
  ]) await t.test(label, async () => {
    assert.deepEqual((await run(body)).sort(), expected, body);
    assert.deepEqual(await run(body, { 'src/stock.rs': stock }), [], 'unchanged: ' + body);
  });
  for (const [label, body] of [
    ['Err', fn('if let Err(level) = ledger.error() { level.free(); }')],
    ['custom variant', fn('if let Kind::Out(level) = ledger.kind() { level.free(); }')],
    ['imported custom Some', 'use crate::stock::Custom::Some; ' + fn('if let Some(level) = ledger.custom() { level.free(); }')],
    ['nested tuple', fn('if let Some((a, b)) = ledger.pair() { a.free(); b.free(); }')],
    ['nested struct', fn('let Some(crate::stock::Wrapper { inner: level }) = ledger.wrapped() else { return }; level.free();')],
    ['custom Option', 'use crate::stock::custom::Option::Some; ' + fn('if let Some(level) = ledger.fake() { level.free(); }')],
    ['custom Option glob', 'use crate::stock::custom::Option::*; ' + fn('if let Some(level) = ledger.fake() { level.free(); }')],
    ['same binding in Ok and Err', fn('match ledger.checked() { Ok(level) => { level.free(); }, Err(level) => { let _ = level; } };')],
    ['or pattern', fn('match ledger.find() { Some(level) | Some(level) => { level.free(); }, _ => {} };')],
    ['same name different type', fn('if let Some(level) = ledger.find() { level.free(); } if let Some(level) = ledger.other() { level.free(); }')],
    ['shadowed', fn('if let Some(level) = ledger.find() { let level = Other; level.free(); }')],
  ]) await t.test(label, async () => {
    assert.deepEqual(await run(body, { 'src/stock.rs': stock.replace('pub fn free(&self)', 'pub fn available(&self)') }), [], body);
  });
});

test('Rust: a path through super tells as much as one from crate, unless it stays in the file (#895)', async (t) => {
  const files = {
    'Cargo.toml': '[package]\nname = "shop"\n',
    'src/lib.rs': 'pub mod stock;\npub mod cart;\n',
    'src/stock.rs': 'pub struct Level { pub on_hand: u32 }\nimpl Level { pub fn free(&self) {} pub fn new() -> Self { todo!() } }\npub enum Kind { In, Out }\npub fn count() {}\n',
    'src/cart.rs': 'mod line;\n',
    'src/cart/line.rs': '\n',
  };
  const changed = { 'src/stock.rs': 'pub struct Level;\npub enum Kind { Out }\npub fn count(n: u32) {}\n' };
  const cart = (text) => told(t, files, changed, 'src/cart.rs', text);
  for (const start of ['crate', 'super']) {
    const head = `use ${start}::stock::{count, Kind, Level};\n`;
    assert.deepEqual((await cart(`${head}fn f(l: &Level) { l.free(); l.on_hand; Kind::In; Level::new(); count(); }\n`)).sort(), ['Kind.In', 'Level.free', 'Level.new', 'Level.on_hand', 'count without n'], start);
    assert.deepEqual(await cart(`${head}fn f() { Level { on_hand: 1 }; }\n`), ['Level.on_hand'], start);
  }
  assert.deepEqual(await told(t, files, changed, 'src/cart/line.rs', 'use super::super::stock::Level;\nfn f(l: &Level) { l.free(); }\n'), ['Level.free']);
  assert.deepEqual(await cart('fn f() { super::stock::Level::new(); }\n'), ['Level.new']);
  const own = 'pub struct Level;\nimpl Level { pub fn free(&self) {} }\n';
  assert.deepEqual(await told(t, { ...files, 'src/lib.rs': files['src/lib.rs'] + own }, { 'src/lib.rs': files['src/lib.rs'] }, 'src/cart.rs', `${own}mod tests { use super::Level; fn f(l: &Level) { l.free(); } }\n`), []);
  assert.deepEqual(await cart('mod stock { pub struct Level; impl Level { pub fn free(&self) {} } }\nmod tests { use super::stock::Level; fn f(l: &Level) { l.free(); } }\n'), []);

  const wire = 'pub struct Item; impl Item { pub fn free(&self) {} }\npub const ITEM: Item = Item;\npub fn fetch() -> Item { Item }\npub struct Desk { pub item: Item } impl Desk { pub fn fetch(&self) -> Item { Item } }\n';
  const shop = { ...files, 'src/lib.rs': files['src/lib.rs'] + 'pub mod wire;\n', 'src/wire.rs': wire };
  // The fields and return types of namesakes in an inline module are not those of the file.
  const stock = 'mod stock { pub struct Level; }\n';
  const inner = 'mod tests { struct Desk { item: super::stock::Level } impl Desk { fn fetch(&self) -> super::stock::Level { todo!() } } fn fetch() -> super::stock::Level { todo!() } }\n';
  const body = 'impl Desk { fn f(&self) { self.item.free(); self.fetch().free(); fetch().free(); } }\n';
  assert.deepEqual(await told(t, shop, changed, 'src/cart.rs', `use crate::wire::{Desk, fetch};\n${stock}${inner}${body}`), []);
  const local = 'fn f() { mod tests { const ITEM: super::stock::Level = super::stock::Level; } use crate::wire::ITEM; ITEM.free(); }\n';
  assert.deepEqual(await told(t, shop, changed, 'src/cart.rs', stock + local), []);
});

test('Rust: borrowing a variable called `raw`, or `unsafe extern`, does not hide the file (#778)', () => {
  const head = 'use crate::config::parse;\nuse crate::store::Loan;\n';
  const read = (code, check) => extract('a.rs', `${head}${code}\n`, check);
  const plain = read('fn f(text: String) -> usize { parse(&text) }', 'imports');
  assert(plain.imports.some((item) => item.imported === 'parse' && item.calls?.includes(1)));
  for (const [withRaw, withOther] of [
    ['fn f(raw: String) -> usize { parse(&raw) }', 'fn f(text: String) -> usize { parse(&text) }'],
    ['fn f(raw: &[u8]) { parse(&raw[1..]); }', 'fn f(text: &[u8]) { parse(&text[1..]); }'],
    ['fn f(raw: Loan) { parse(&raw.name); }', 'fn f(text: Loan) { parse(&text.name); }'],
    ['fn f(raw: Loan) { let _ = &raw; (&raw).sign(); }', 'fn f(text: Loan) { let _ = &text; (&text).sign(); }'],
    ['fn f(raw: Loan) { let _ = (&raw,); let _ = &raw\n.name; let _ = &&raw; }', 'fn f(text: Loan) { let _ = (&text,); let _ = &text\n.name; let _ = &&text; }'],
    ["fn f<'a>(raw: &'a str) -> usize { let _ = '&'; parse(&raw) }", "fn f<'a>(text: &'a str) -> usize { let _ = '&'; parse(&text) }"],
    ['fn f(raw: String) -> usize { parse(&raw) }\nfn g(raw: u8) { let _ = &raw_data; let _ = &mut raw; let _ = &raw const raw; let _ = &raw mut raw; }', 'fn f(text: String) -> usize { parse(&text) }\nfn g(text: u8) { let _ = &raw_data; let _ = &mut text; let _ = &raw const text; let _ = &raw mut text; }'],
    ['fn f(a: u32, raw: u32) -> usize { let _ = a & raw; parse(&raw) }', 'fn f(a: u32, text: u32) -> usize { let _ = a & text; parse(&text) }'],
    ['fn f(raw: String) -> usize { return parse(&raw); }\nfn g(raw: &str) -> &str { return &raw; }', 'fn f(text: String) -> usize { return parse(&text); }\nfn g(text: &str) -> &str { return &text; }'],
    ['fn f(raw: String) -> usize {\n  parse(\n    // the whole text\n    &raw,\n  )\n}', 'fn f(text: String) -> usize {\n  parse(\n    // the whole text\n    &text,\n  )\n}'],
    ['fn f(x: bool, raw: String) -> &String {\n  if x { parse(1); }\n  &raw\n}', 'fn f(x: bool, text: String) -> &String {\n  if x { parse(1); }\n  &text\n}'],
    [`fn f(raw: String) -> usize {\n  let _ = &raw\n  ${'/'.repeat(60)}\n  ;\n  parse(&raw)\n}`, `fn f(text: String) -> usize {\n  let _ = &text\n  ${'/'.repeat(60)}\n  ;\n  parse(&text)\n}`],
    ['fn f(raw: Loan) { let _ = &raw\n  mut y; parse(&raw); }', 'fn f(text: Loan) { let _ = &raw\n  mut y; parse(&text); }'],
    ['fn f(raw: String) -> usize { let _ = "unsafe extern \\"C\\" { safe fn ext(); &raw }"; let _ = r#"&raw"#; parse(&raw) }', 'fn f(text: String) -> usize { let _ = "unsafe extern \\"C\\" { safe fn ext(); &raw }"; let _ = r#"&raw"#; parse(&text) }'],
    ['unsafe extern "C" { fn ext(); safe fn ok(); safe static VAL: i32; }\nfn f(raw: String) -> usize { parse(&raw) }', 'extern "C" { fn ext(); fn ok(); static VAL: i32; }\nfn f(text: String) -> usize { parse(&text) }'],
    ['unsafe extern { fn ext(); }\npub unsafe extern "system" { pub safe fn sys(); }\nfn f() { parse(1); }', 'extern { fn ext(); }\npub extern "system" { pub fn sys(); }\nfn f() { parse(1); }'],
  ]) {
    assert.deepEqual(read(withRaw, 'imports'), read(withOther, 'imports'), withRaw);
    assert.equal(read(withRaw).broken, undefined, withRaw);
  }
  const ptrs = 'fn f(x: u8) {\n  let a = &raw const x;\n  let b = &raw mut x;\n}\n';
  assert.equal(read(ptrs).broken, undefined);
  assert.deepEqual(read(ptrs).symbols.map((s) => [s.name, s.startLine, s.endLine]), [['f', 3, 6]]);
  const lines = 'unsafe extern "C" {\n  fn ext();\n}\nfn f(raw: String) -> usize {\n  parse(&raw)\n}\n';
  assert.deepEqual(read(lines).symbols.map((s) => [s.name, s.startLine, s.endLine]), [['ext', 4, 4], ['f', 6, 8]]);
  assert(read(lines, 'exports').namedExports.has('ext'));
  for (const broken of [
    'fn f(raw: String) -> usize { parse(&raw',
    'fn f(raw: String) -> usize { let _ = &raw',
    'fn f(x: u8) { let _ = &raw const; }',
    'fn f(x: u8) { let _ = &raw mut; }',
    'unsafe extern "C" { fn ext(',
    'unsafe extern "C" { fn ext() }',
    'fn f(raw: String) { parse(&raw); } fn g(',
  ]) assert.equal(read(broken, 'imports'), null, broken);
});

test('what a file has twice, and the names it uses without binding them (#202)', () => {
  const twice = (path, text) => extract(path, text, 'exports').repeated;
  const ts = (text) => twice('a.ts', text);
  assert.deepEqual(ts("import { a } from './a';\nimport a from './b';\nexport function f() {}\nconst f = 1;\nclass C {}\ntype C = 1;\nexport { x };\nexport { y as x } from './y';\ninterface I { p: 1; q: 2; p: 3 }\n"), ['a', 'f', 'C', 'x', 'I.p']);
  assert.deepEqual(ts('function f(a: 1): 1;\nfunction f(a: 2): 2;\nfunction f(a: unknown) { return a; }\ninterface I { p: 1 }\ninterface I { p: 1 }\nclass I {}\nnamespace f {}\nenum E { A }\nenum E { B }\ntype T = 1;\nconst T = 1;\nvar v = 1;\nvar v = 2;\ndeclare function g(): 1;\ndeclare function g(a: 1): 2;\n'), []);
  assert.deepEqual(twice('a.go', 'package a\n\nimport "fmt"\nimport "fmt"\nimport _ "x"\nimport _ "x"\n\ntype T struct { A int; A string }\n\nfunc (T) M() {}\nfunc (*T) M() {}\nfunc init() {}\nfunc init() {}\nvar _ = 1\nvar _ = 2\nfunc f() {}\nconst f = 1\n'), ['T.A', 'T.M', 'f', '"fmt"']);
  const free = extract('a.tsx', "import { z } from './z';\nconst a = (b: B, { c, d: e }: P) => { for (const f of g) h(f, b, c, e); };\ntry { i(); } catch (j) { k(j); }\nexport const l = <M n={o}>{p.q}</M>;\ntype R<S> = S extends infer U ? React.T<U> : { v: w };\n", 'names').free;
  assert.deepEqual(free.sort(), ['B', 'M', 'P', 'g', 'h', 'i', 'k', 'o', 'p', 'w']);
  assert.deepEqual(extract('a.tsx', 'const a = <label><form.Bar /><Foo /><input x={title} /></label>;\n', 'names').free, ['form', 'Foo', 'title'], 'a tag of HTML is no name');
  assert.equal(extract('a.go', 'package a\n', 'names'), null);
  const python = extract('a.py', 'from b import c\n\n@d\ndef e(f: g, h=i, *j, k: l = m):\n    n, (o, p) = q\n    r += s.t(u=v)\n    for w in x:\n        with y() as z:\n            global aa\n    return [bb for bb in cc if (dd := f"{ee}")]\n\nmatch ff:\n    case {"a": gg}:\n        lambda hh: hh\n', 'names').free;
  assert.deepEqual(python.sort(), ['cc', 'd', 'ee', 'ff', 'g', 'i', 'l', 'm', 'q', 's', 'v', 'x', 'y']);
});

test('a name that one side took out of a file and the other uses anew there is told, and one that anything still gives is not (#600)', async () => {
  const graph = new LocalGraph({ root: tmpdir() }, graphModule, extract, () => {});
  const FAR = '\nexport const a = 1;\n\nexport const b = 2;\n\nexport const c = 3;\n';
  /** `was` becomes `now` on their side, and here `use` is added at the end. */
  const lost = async (was, now, use, path = 'a.tsx') => {
    const [base, theirs] = [was, now].map((top) => `import x from 'x';\n\n${top}\n${FAR}`);
    const mine = `${base}\n${use}\n`;
    const { merged } = await trialMerge(mine, base, theirs);
    assert(merged, `git merges ${use}`);
    assert.deepEqual(graph.undeclared(path, merged, theirs, mine), [], 'theirs uses nothing that is gone here');
    return graph.undeclared(path, merged, mine, theirs).join();
  };
  const LOAD = 'function load() {}';
  for (const [was, now, use, path] of [
    [LOAD, 'function fetchAll() {}', 'export const d = load();'],
    [LOAD, '', 'export const d = { load };'],
    [LOAD, '', 'module.exports = { load, d: 1 };', 'a.cjs'],
    [LOAD, 'function fetchAll() {}\nexport { fetchAll as load };', 'load();'],
    [LOAD, '', 'export { load };'],
    ['const load = () => 1;', 'const other = () => 1;', 'export const d = [1].map(load);'],
    ['let load, more;', 'let more;', 'export const d = () => load?.();'],
    ['class load {}', 'class Loader {}', 'export class D extends load {}'],
    ['enum load { A }', 'enum Load { A }', 'export const d = load.A;'],
    ['type load = 1;', 'type Load = 1;', 'export const d: load = 1;'],
    ['interface load { a: 1 }', 'interface Load { a: 1 }', 'export const d = (e: load) => e.a;'],
    [LOAD, '', 'export type D = ReturnType<typeof load>;'],
    ['const { load, more } = x;', 'const { load: fetchAll, more } = x;', 'export const d = load();'],
    ['export const { more, a: { b: [load = 1] }, ...rest } = x;', 'export const { more } = x;', 'export const d = load;'],
    ['namespace load { export const e = 1; }', '', 'export const d = load.e;', 'a.ts'],
    ['declare function load(): void;', '', 'load();', 'a.ts'],
  ]) assert.equal(await lost(was, now, use, path), 'load', use);
  assert.equal(await lost('const Load = () => <i />;', 'const Other = () => <i />;', 'export const d = <Load />;'), 'Load');

  for (const [use, now = '', path] of [
    ['export const d = (load: () => void) => load();'],
    ['export const d = load => load();', '', 'a.js'],
    ['export const d = ({ load, ...e }) => load(e);'],
    ['export const d = ({ e: [load = 1] }) => load;'],
    ['export function d() { const load = 1; return load; }'],
    ['export function d(e) { if (e) { var load = 1; } return load; }'],
    ['export function d() { return load(); function load() {} }'],
    ['export const d = function load() { return load; };'],
    ['for (const load of [1]) x(load);'],
    ['try { x(); } catch (load) { x(load); }'],
    ['load: for (;;) { break load; }'],
    ['export const d = { load: 1, e: x.load, f: x?.load() };'],
    ['export class D { load() { return this.load; } }'],
    ['export const d = <x load={1} load:e="1"><load /></x>;'],
    ['export interface D { load: 1; e(load: 1): void; f: [load: 1]; [load: string]: 1 }'],
    ['export type D<load> = load | { [load in "a"]: load };'],
    ["export type D = 'load' | `load`; // load()"],
    ["if (typeof load === 'function') load();"],
    ["if ('load' in globalThis) load();"],
    ['/* global load */\nload();'],
    ['load();', "import load from './load';"],
    ['load();', "import { fetchAll as load } from './load';"],
    ['load();', "import * as load from './load';"],
    ['load();', "import load = require('./load');", 'a.ts'],
    ['load();', "const load = require('./load');"],
    ['load();', "const { load } = x;"],
    ['load();', "const [, load] = x;"],
    ['load();', 'const load = () => 1;'],
    ['load();', 'declare function load(): void;', 'a.ts'],
    ['load();', 'window.load = () => 1;'],
    ['load();', 'declare global { var load: () => void }', 'a.ts'],
    ['load();', 'load();'],
    ['load.a;', 'enum load { a }'],
    ['load.a;', 'namespace load { export const a = 1; }', 'a.ts'],
    ['export const d: load = 1;', 'type load = 1;'],
    ['export const d: load = 1;', 'interface load {}'],
    ['export const d: load = 1;', "import type { load } from './load';"],
    ['load(;'],
  ]) assert.equal(await lost(LOAD, now, use, path), '', `${now} ${use}`);
  for (const [was, use] of [['const fetch = x.fetch;', 'fetch();'], ['const document = x.document;', 'document.title;'], ['const expect = x.expect;', 'expect(1);'], ['type Awaited<T> = T;', 'export type D = Awaited<1>;']]) assert.equal(await lost(was, '', use), '', use);
  // A plain script may have it from another one.
  const script = (more) => `${LOAD}\n\nvar a = 1;\n\nvar b = 2;\n${more}`;
  assert.deepEqual(graph.undeclared('a.js', script('load();\n').replace(LOAD, ''), script('load();\n'), script('').replace(LOAD, '')), []);
});

test("Python: an absolute import of a standard module is Python's own, and any other name still the repository's (#217)", () => {
  const files = new Set(['ns/typing.py', 'ns/money.py', 'ns/code/utils.py', 'ns/email/mime.py', 'ns/inner/a.py']);
  const resolve = (specifier, from = 'ns/inner/a.py') => resolveAmong(from, specifier, files, { baseUrl: null, paths: [] });
  assert.equal(resolve('typing'), null);
  assert.equal(resolve('email/mime'), null, 'a module inside one');
  assert.equal(resolve('money'), 'ns/money.py');
  assert.equal(resolve('code/utils'), 'ns/code/utils.py', "Python's code has no modules inside");
  assert.equal(resolve('ns/typing'), 'ns/typing.py');
  assert.equal(resolve('../typing'), 'ns/typing.py');
  assert.equal(resolve('./typing', 'ns/b.py'), 'ns/typing.py');
  // Next to a script, a file that declares the name comes before Python's own.
  const beside = (specifier, from = 'ns/a.py', ...more) => besideScript(from, specifier, (path) => files.has(path) || more.includes(path), (path, name) => path === 'ns/typing.py' && name === 'Money');
  assert.equal(beside('typing/Money'), 'ns/typing.py');
  assert.equal(beside('typing/TypeVar'), null, 'a name that file only has from elsewhere');
  assert.equal(beside('typing/Money', 'ns/a.py', 'ns/__init__.py'), null, 'in a package, by its bare name');
  assert.equal(beside('typing/Money', 'ns/inner/a.py'), null, 'in another folder');
});

/** What someone whose new file is `text` is told, when a teammate's checkout has `his` in place of what is in `files` (null: deleted). `most`: as in `gained`. */
async function told(t, files, his, path, text, most) {
  const root = mkdtempSync(join(tmpdir(), 'coop-told-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  const graph = new LocalGraph({ root }, await import('../packages/graph/src/index.ts'), extract, () => {});
  await graph.sync();
  while (graph.progress.indexing) await new Promise((done) => setTimeout(done, 5));
  const said = [];
  for (const [source, uses] of graph.imports(path, text, [], false, new Set(Object.keys(his)))) {
    if (his[source] === undefined) continue;
    const now = his[source] ?? '';
    const [gone, gained] = [graph.removed(source, files[source], now, uses), graph.gained(source, files[source], now, uses, most)];
    // As the daemon does: a file with an `export *` may have the name from there.
    const versions = async (file) => [his[file] ?? files[file]].filter((text) => text !== undefined);
    const isGiven = async (name) => graph.isOpen(source, now) && uses.some((item) => item.imported === name) && (await graph.gives({ path: source, name }, versions, Object.keys(his)));
    const given = await Promise.all(gone.map(isGiven));
    const inherited = await Promise.all(gone.map((name) => graph.inheritsField(source, name, uses, versions)));
    const removed = gone.filter((_, i) => !given[i] && !inherited[i]);
    const settled = (names, asks) => (/\.(java|cs|rs)$/.test(source) ? graph.settled(path, text, source, names, uses, new Map(Object.entries(his)), new Set(), asks) : names);
    said.push(...settled(removed), ...settled([...gained.keys()], gained).map((name) => `${name} without ${gained.get(name)}`));
  }
  return said;
}

test('an import of a directory itself resolves only its index, while a named import stays file first (#1003)', () => {
  const files = new Set(['src/cart.ts', 'src/cart/index.ts', 'src/cart/index.js', 'index.ts']);
  const resolve = (from, specifier, among = files) => resolveAmong(from, specifier, among, { baseUrl: null, paths: [] });
  for (const [from, specifier] of [
    ['src/cart/line.ts', '.'], ['src/cart/line.ts', './'], ['src/cart/line.ts', '../cart/'],
    ['src/cart/rows/row.ts', '..'], ['src/cart/rows/row.ts', '../'], ['src/cart/rows/row.ts', './..'],
    ['src/page.ts', './cart/'], ['src/page.js', './cart/'], ['src/page.ts', './cart/.'], ['src/page.ts', './cart/rows/..'],
  ]) {
    assert.equal(resolve(from, specifier), 'src/cart/index.ts', `${specifier} in ${from}`);
    assert.equal(resolve(from, specifier, new Set(['src/cart.ts'])), null, 'without an index, never the file beside the folder');
  }
  for (const [from, specifier] of [['src/page.ts', './cart'], ['src/cart/line.ts', '../cart'], ['src/page.ts', './cart.js']]) {
    assert.equal(resolve(from, specifier), 'src/cart.ts', specifier);
  }
  const withoutFile = new Set(['src/cart/index.ts', 'src/cart/index.js']);
  assert.equal(resolve('src/page.ts', './cart', withoutFile), 'src/cart/index.ts');
  assert.equal(resolve('src/cart/line.ts', '../cart', withoutFile), 'src/cart/index.ts');
  assert.equal(resolve('src/page.ts', './cart/index'), 'src/cart/index.ts');
  for (const [from, specifier] of [['page.ts', '.'], ['page.ts', './'], ['src/page.ts', '..'], ['src/page.ts', '../'], ['src/page.ts', './..']]) {
    assert.equal(resolve(from, specifier), 'index.ts', `${specifier} at the repository root`);
  }
  assert.equal(resolve('page.ts', '..', new Set(['../index.ts'])), null, 'not above the repository root');
});

test('a change of the sibling file does not remove an export from an explicitly imported directory (#1003)', async (t) => {
  const cart = 'export function total() {}\n';
  const files = { 'src/cart.ts': cart, 'src/cart/index.ts': cart, 'src/cart/line.ts': '', 'src/cart/rows/row.ts': '', 'src/page.ts': '' };
  const use = (path, from, his, among = files) => told(t, among, { [his]: 'export function sum() {}\n' }, path, `import { total } from '${from}';\ntotal();\n`);
  for (const [path, from] of [['src/cart/line.ts', '.'], ['src/cart/line.ts', './'], ['src/cart/line.ts', '../cart/'], ['src/cart/rows/row.ts', '..'], ['src/cart/rows/row.ts', '../'], ['src/cart/rows/row.ts', './..'], ['src/page.ts', './cart/']]) {
    assert.deepEqual(await use(path, from, 'src/cart.ts'), [], `${from} in ${path}`);
    assert.deepEqual(await use(path, from, 'src/cart/index.ts'), ['total'], `${from} in ${path}`);
  }
  for (const [path, from] of [['src/page.ts', './cart'], ['src/cart/line.ts', '../cart'], ['src/page.ts', './cart.js']]) {
    assert.deepEqual(await use(path, from, 'src/cart.ts'), ['total'], `${from} in ${path}`);
    assert.deepEqual(await use(path, from, 'src/cart/index.ts'), [], `${from} in ${path}`);
  }
  const { 'src/cart.ts': _, ...withoutFile } = files;
  assert.deepEqual(await use('src/page.ts', './cart', 'src/cart/index.ts', withoutFile), ['total']);
  assert.deepEqual(await use('src/page.ts', './cart/index', 'src/cart/index.ts'), ['total']);
});

test('Rust: a type that became an alias, a crate or a macro that moved, and a `use` of its own in a test or a function are no break', async (t) => {
  const app = { 'src/lib.rs': 'pub mod desk;\npub mod store;\npub mod fake;\n', 'src/desk.rs': '\n', 'src/store.rs': 'pub struct Level { pub on_hand: u32 }\nimpl Level {\n    pub fn new() -> Self { todo!() }\n    pub fn free(&self) {}\n}\npub fn open(a: u32) {}\n', 'src/fake.rs': 'pub fn open(a: u32) {}\n', 'Cargo.toml': '[package]\nname = "shed"\n' };
  const level = 'use crate::store::Level;\nfn f(l: Level) { Level::new(); l.free(); l.on_hand; }\n';
  const stock = 'pub struct Stock<T> { pub on_hand: T }\nimpl Stock<u32> {\n    pub fn new() -> Self { todo!() }\n    pub fn free(&self) {}\n}\n';
  assert.deepEqual(await told(t, app, { 'src/store.rs': `${stock}pub type Level = Stock<u32>;\n` }, 'src/desk.rs', level), []);
  assert.deepEqual(await told(t, app, { 'src/store.rs': 'use crate::stock::Stock;\npub type Level = Stock<u32>;\n', 'src/stock.rs': stock }, 'src/desk.rs', level), []);
  assert.deepEqual((await told(t, app, { 'src/store.rs': 'pub struct Level;\n' }, 'src/desk.rs', level)).sort(), ['Level.free', 'Level.new', 'Level.on_hand']);

  const crates = { 'Cargo.toml': '[workspace]\nmembers = ["app", "store"]\n', 'app/Cargo.toml': '[package]\nname = "app"\n', 'app/src/lib.rs': '\n', 'store/Cargo.toml': '[package]\nname = "store"\n', 'store/src/lib.rs': 'pub mod level;\npub fn open(a: u32) {}\n', 'store/src/level.rs': 'pub struct Level;\n' };
  const moved = Object.fromEntries(Object.entries(crates).filter(([path]) => path.startsWith('store/')).flatMap(([path, text]) => [[path, null], [`crates/${path}`, text]]));
  assert.deepEqual(await told(t, crates, moved, 'app/src/lib.rs', 'use store::level::Level;\nfn f(l: Level) { store::open(1); }\n'), []);

  const macro = '#[macro_export]\nmacro_rules! open { ($a:expr) => { $a }; }\n';
  const exported = { ...app, 'src/lib.rs': `pub mod desk;\n${macro}` };
  for (const use of ['fn f() { crate::open!(1); }\n', 'use crate::open;\nfn f() { open!(1); }\n']) assert.deepEqual(await told(t, exported, { 'src/lib.rs': 'pub mod desk;\nmod macros;\n', 'src/macros.rs': macro }, 'src/desk.rs', use), [], use);

  const asks = { 'src/store.rs': app['src/store.rs'].replace('open(a: u32)', 'open(a: u32, b: u32)') };
  const inTest = (top, test) => `use crate::${top}::open;\nfn f() { open(1); }\nmod tests {\n    use crate::${test}::open;\n    fn g() { open(1, 2); }\n}\n`;
  assert.deepEqual(await told(t, app, asks, 'src/desk.rs', inTest('fake', 'store')), []);
  assert.deepEqual(await told(t, app, asks, 'src/desk.rs', inTest('store', 'fake')), ['open without b']);
  assert.deepEqual(await told(t, app, asks, 'src/desk.rs', 'fn f() { use crate::fake::open; open(1); }\nfn g() { use crate::store::open; open(1, 2); }\n'), []);
});

test('Rust: a field, a variant, a method or an associated type does not hide what the file brings by that name', async (t) => {
  const app = { 'src/lib.rs': 'pub mod desk;\npub mod level;\n', 'src/desk.rs': '\n', 'src/level.rs': 'pub enum Level { Low, High }\npub fn load(a: u32) {}\n' };
  const his = { 'src/level.rs': 'pub enum Level { Low, Top }\npub fn load(a: u32, b: u32) {}\n' };
  const uses = 'fn f() { g(Level::High); level::load(1); }\n';
  const desk = (own, more = '') => told(t, app, his, 'src/desk.rs', `use crate::level::{self, Level};\n${more}${own}\n${uses}`);
  for (const own of ['enum Shelf { Level(Level) }', 'struct Shelf { level: Level }', 'impl Shelf { fn level(&self) {} }', 'impl Rack for Shelf { type Level = Level; }']) assert.deepEqual(await desk(own), ['Level.High', 'load without b'], own);
  assert.deepEqual(await desk('enum Shelf { Level(Level) }', 'use Shelf::*;\n'), ['load without b'], 'here the variant is a name of the file');
  assert.deepEqual(await told(t, app, his, 'src/desk.rs', 'enum Level { High }\nfn f() { g(Level::High); }\n'), []);
});

test('Java, C#: what a record or a class gives by itself beside what is written, and an extension block, are no break', async (t) => {
  const java = (type) => ({ 'shed/Level.java': `package shed;\n\npublic ${type}\n` });
  const total = 'package shed;\n\nclass Desk { int f(Level l) { return l.total(); } }\n';
  const both = java('class Level { int total() { return 1; } int total(int less) { return 1; } }');
  const record = java('record Level(int total) { int total(int less) { return 1; } }');
  assert.deepEqual(await told(t, both, record, 'shed/Desk.java', total), []);
  assert.deepEqual(await told(t, java('class Level { int total() { return 1; } }'), record, 'shed/Desk.java', total), []);
  assert.deepEqual(await told(t, both, java('record Level(int size) { int total(int less) { return 1; } }'), 'shed/Desk.java', total), ['Level.total()']);

  const cs = (text) => ({ 'Shed.cs': `namespace Shed;\n\n${text}\n` });
  const result = 'public class Result { public bool Ok; }';
  const made = 'namespace Shed;\n\nclass Desk { void F() { new Result(); } }\n';
  for (const generic of ['public class Result<T> { public Result(T v) { } }', 'public record Result<T>(T Value);']) for (const text of [`${generic}\n${result}`, `${result}\n${generic}`]) assert.deepEqual(await told(t, cs(result), cs(text), 'Desk.cs', made), [], text);
  assert.deepEqual(await told(t, cs(result), cs('public class Result { public Result(int a) { } }'), 'Desk.cs', made), ['Result.Result()']);

  const level = cs('public class Level { public int Free() => 1; }');
  const free = 'namespace Shed;\n\nclass Desk { int F(Level l) => l.Free(); }\n';
  const block = 'public static class LevelX { extension(Level l) { public int Free() => 1; } }';
  assert.deepEqual(await told(t, level, cs(`public class Level { }\n${block}`), 'Desk.cs', free), []);
  assert.deepEqual(await told(t, level, { ...cs('public class Level { }'), 'LevelX.cs': `namespace Shed;\n\n${block}\n` }, 'Desk.cs', free), []);
  assert.deepEqual(await told(t, level, cs('public class Level { }'), 'Desk.cs', free), ['Level.Free']);
});

test('TypeScript: a name bound again by a pattern, a catch or a generator is not the typed one around it', async (t) => {
  const files = { 'types.ts': 'export interface Item { kind: string }\nexport function Icon({ name }: { name: string }) { return null; }\n' };
  const his = { 'types.ts': files['types.ts'].replace('kind', 'type').replace('name: string', 'name: string; size: number') };
  const use = (code) => told(t, files, his, 'page.tsx', `import { Item, Icon } from './types';\n${code}\n`);
  for (const code of [
    'const item: Item = make();\nfunction Row({ item }: { item: Tag }) { return <i>{item.kind}</i>; }',
    'const item: Item = make();\nfor (const [i, item] of tags.entries()) item.kind;',
    'function f(item: Item) { const { a: [item = 1] } = other; return item.kind; }',
    'function f(e: Item) { try { g(); } catch (e) { e.kind; } }',
    'function* walk(node: Item) { yield 1; }\nconst a = ({ node }) => node.kind;\nnode.kind;',
    'const Row = ({ icon: Icon }) => <Icon name="x" />;',
    'const row = (Icon) => <Icon name="x" />;',
  ]) assert.deepEqual(await use(code), [], code);
  assert.deepEqual(await use('function f(item: Item) { try { g(); } catch { item.kind; } }\nconst a = <Icon name="x" />;'), ['Item.kind', 'Icon without size']);
  assert.deepEqual(await use('function* walk(node: Item) { yield node.kind; }'), ['Item.kind']);
  assert.deepEqual(await use('function f(e: Item) { try { g(); } catch (e) {} return e.kind; }'), ['Item.kind']);
  // A default value uses the names in it, it does not bind them.
  assert.deepEqual(await use('function Bar({ icon = <Icon name="x" /> }) { return icon; }'), ['Icon without size']);
  assert.deepEqual(await use('function f(item: Item, { k: [k = item.kind] }) { return k; }'), ['Item.kind']);
  assert.deepEqual(await use('function f(item: Item) { const { a = item } = g(); return item.kind; }'), ['Item.kind']);
});

test('TypeScript: a field a teammate renamed is told where the file takes the value out of its props, a pattern or React state', async (t) => {
  const files = { 'types.ts': 'export interface Item { id: string; kind: string; owner: Tag }\nexport interface Tag { kind: string }\n' };
  const his = { 'types.ts': files['types.ts'].replace('kind', 'type') };
  const use = (code) => told(t, files, his, 'page.tsx', `import type { Item, Tag } from './types';\n${code}\n`);
  for (const code of [
    'function Row({ item }: { item: Item }) { return <i>{item.kind}</i>; }',
    'interface Props { item: Item | null; wide: boolean }\nexport const Row = ({ item, wide }: Props) => <i>{item?.kind}</i>;',
    'type Props = React.HTMLAttributes<HTMLElement> & { items: Item[] };\nexport const List = ({ items }: Props) => items.map((item) => <i>{item.kind}</i>);',
    'interface Props { items: Array<Item> }\nfunction List(props: Readonly<Props>) { for (const { kind } of props.items) log(kind); }',
    'interface Tree { item: Item; next: Tree }\nconst f = (tree: Tree) => tree.next.next.item.kind;',
    'const label = ({ id, kind: k = "x" }: Item) => k;',
    'function label(item: Item) { const { kind } = item; return kind; }',
    'function List() { const [items, setItems] = useState<Item[]>([]); return items.map(({ kind }) => kind); }',
  ]) assert.deepEqual(await use(code), ['Item.kind'], code);
  assert.deepEqual(await use('async function load(): Promise<Item> { return { id, kind: "a", owner }; }'), ['Item.kind', 'Item without type']);
  for (const code of [
    'interface Props { item: Item; kind: string }\nconst Row = ({ item, kind }: Props) => kind + item.id;\nconst Cell = (p: Props) => p.kind + p.item.id;',
    'const Row = ({ item: { owner } }: { item: Item }) => owner.kind;\nconst Cell = ({ owner: { kind } }: Item) => kind;\nconst f = (p: { item: Item }) => p.item.owner.kind;',
    'const List = ({ item, tags }: { item: Item; tags: { kind: string }[] }) => tags.map((item) => item.kind);',
    'const f = ({ item }: { item: Item | Tag }) => item.kind;\nconst g = ({ item }: { item: Item & Tag }) => item.kind;',
    'interface Page<T> { items: T[]; kind: string }\nconst f = (page: Page<Item>, by: Map<string, Item>) => page.kind + by.kind;',
    'function f(item: Item) { const [tag, kind] = useState<Tag>(); const { id, ...rest } = item; return tag.kind + rest.kind; }',
    'function f([item]: [Tag, Item], items: Item[]) { const [first] = items; return item.kind + items.kind; }',
  ]) assert.deepEqual(await use(code), [], code);
});

test('TypeScript: a field a teammate renamed is told after filter, slice, sort, toSorted, reverse and toReversed, and in reduce (#935)', async (t) => {
  const files = { 'order.ts': 'export interface Order { id: string; open: boolean; total: number }\n' };
  const his = { 'order.ts': files['order.ts'].replace('total', 'amount') };
  const use = (code) => told(t, files, his, 'list.ts', `import type { Order } from './order';\n${code}\n`);
  for (const code of [
    'export const f = (orders: Order[]) => orders.filter((order) => order.open).map((order) => order.total);',
    'export const f = (orders: Order[]) => orders.slice(0, 3).map((order) => order.total);',
    'export const f = (orders: Order[]) => orders.sort((a, b) => a.open ? 1 : -1).map((order) => order.total);',
    'export const f = (orders: Order[]) => orders.toSorted((a, b) => a.open ? 1 : -1).map((order) => order.total);',
    'export const f = (orders: Order[]) => orders.reverse().map((order) => order.total);',
    'export const f = (orders: Order[]) => orders.toReversed().map((order) => order.total);',
    'export const f = (orders: Order[]) => orders.filter((order) => order.open).slice(0, 3).toSorted((a, b) => a.id.localeCompare(b.id)).toReversed().map((order) => order.total);',
    'export function f(orders: Order[]) { for (const order of orders.filter((o) => o.open).slice(0, 2)) log(order.total); }',
    'export const f = (orders: Order[]) => { const open = orders.filter((order) => order.open); return open.map((order) => order.total); };',
    'export const f = (orders: Order[]) => orders.sort((a, b) => a.total - b.id.length);',
    'export const f = (orders: Order[]) => orders.sort((a, b) => a.id.length - b.total);',
    'export const f = (orders: Order[]) => orders.toSorted((a, b) => a.id.length - b.total);',
    'export const f = (orders: Order[]) => orders.reduce((sum, order) => sum + order.total, 0);',
  ]) assert.deepEqual(await use(code), ['Order.total'], code);
  for (const code of [
    'export const f = (orders: Order[]) => orders.reduce((sum, order) => sum.total + order.id.length, 0);',
    'export const f = (orders: Order[]) => orders.reduce((sum) => sum.total, 0);',
    'export const f = (orders: Order[]) => orders.map((order) => order.id).map((id) => id.total);',
    'export const f = (order: Order) => order.filter((item) => item.total);',
  ]) assert.deepEqual(await use(code), [], code);
});

test('TypeScript: a member of a class that a teammate renamed is told, and never where the class or the value may have it in another way (#938)', async (t) => {
  const was = [
    'export class Cart implements Priced {',
    '  public items: number[] = []; // all',
    "  'note'?: string;",
    '  #secret = 1;',
    '  private cache = 1;',
    '  constructor(readonly owner: string, protected db: string) {}',
    '  get size(): number { return 1; }',
    '  total(): number;',
    '  total(vat?: number): number { return 1; }',
    '  static of(): Cart { return new Cart("a", "b"); }',
    '  static { Cart.of(); }',
    '  *[Symbol.iterator]() {}',
    '}',
    '',
  ].join('\n');
  const use = (code, his, { from = "import { Cart } from './cart';", before = was, more = {} } = {}) => told(t, { 'cart.ts': before, ...more }, { 'cart.ts': his }, 'use.ts', `${from}\n${code}\n`);
  const sum = was.replaceAll('total', 'sum');
  const typed = 'export const f = (cart: Cart) => cart.total();';
  for (const code of [
    typed,
    'const cart = new Cart("a", "b");\ncart.total();',
    'new Cart("a", "b").total();',
    'const { total } = new Cart<string>("a", "b");',
    'interface Props { carts: Cart[] }\nconst f = ({ carts }: Props) => carts.map((cart) => cart?.total());',
    'const f = (cart: Cart | null, more: unknown) => (more instanceof Date ? 0 : cart!.total());',
    'const f = (carts: Cart[]) => Array.isArray(carts) && carts.map((cart) => cart.total());',
    'const f = (cart: Cart) => cart.items instanceof List && cart.total();',
    'const cart: Cart = { total: () => 1 };',
  ]) assert.deepEqual(await use(code, sum), ['Cart.total'], code);
  for (const name of ['items', 'note', 'size', 'owner']) assert.deepEqual(await use(typed.replace('total()', name), was.replace(name, 'other')), [`Cart.${name}`], name);
  assert.deepEqual(await use('const f = (basket: Basket) => basket.total() + Basket.of();', sum.replace('of()', 'make()'), { from: "import { Cart as Basket } from './cart';" }), ['Cart.of', 'Cart.total']);
  assert.deepEqual(await use(typed, sum, { from: "import { Cart } from './all';", more: { 'all.ts': "export * from './cart';\n" } }), ['Cart.total']);
  assert.deepEqual(await use(typed.replace('Cart)', 'Basket)'), sum.replace('export ', '').concat('export { Cart as Basket };\n'), { from: "import { Basket } from './cart';", before: was.replace('export ', '').concat('export { Cart as Basket };\n') }), ['Basket.total']);
  assert.deepEqual(await use(typed, was.replaceAll('total', '#total')), ['Cart.total']);
  const shape = was.replace('class', 'abstract class').replace('  total(): number;\n', '').replace(/total\(vat.*/, 'abstract total(): number;');
  assert.deepEqual(await use(typed, shape.replace('total', 'sum'), { before: shape }), ['Cart.total']);
  // What every object and every function has.
  const text = was.replace('total(): number;', 'toString(): string;').replace('static of', 'static bind');
  assert.deepEqual(await use('const f = (cart: Cart) => cart.toString() + Cart.bind();', was, { before: text }), []);
  assert.deepEqual(await use(typed, `${sum}Object.create(Cart.prototype);\n`), ['Cart.total']);
  // The compiler sees of a class what it says, whatever a decorator does.
  for (const decorated of [
    (text) => `@priced\n${text}`,
    (text) => text.replace('export class', '@priced() export class'),
    (text) => text.replace('export class', 'export @priced class'),
    (text) => text.replace('  public items', '  @Column({ name: "total" }) public items').replace('  get size', '  @cached()\n  get size').replace('readonly owner', '@Inject(TOTAL) readonly owner'),
  ]) {
    assert.deepEqual(await use(typed, decorated(sum), { before: decorated(was) }), ['Cart.total'], decorated(''));
    for (const name of ['items', 'size', 'owner']) assert.deepEqual(await use(typed.replace('total()', name), decorated(was).replace(new RegExp(`\\b${name}\\b`), 'other'), { before: decorated(was) }), [`Cart.${name}`], name);
  }
  // Nobody else can use these.
  for (const name of ['cache', 'db']) assert.deepEqual(await use(typed.replace('total()', name), was.replace(name, 'other')), [], name);

  const both = `${typed}\nCart.total();`;
  const old = was.replace('static of', 'static total');
  const end = (more) => sum.replace(/\}\n$/, `  ${more}\n}\n`);
  assert.deepEqual(await use(both, sum, { before: old }), ['Cart.total']);
  // It is there in another way.
  for (const his of [
    end('get total() { return 1; }').replace('of()', 'total()'),
    end('total = () => 1; static total = 1;'),
    end("'total'() {} static 'total'() {}"),
    end('private total() {} private static total() {}'),
    "export { Cart } from './other';\n",
    'export const Cart = make();\nexport type Cart = ReturnType<typeof make>;\n',
    `${sum}export class Other {`,
  ]) assert.deepEqual(await use(both, his, { before: old }), [], his);
  // It may be: the text does not tell.
  for (const his of [
    sum.replace('class Cart', 'class Cart extends Base'),
    sum.replace('class Cart', 'class Cart extends mixin(Base)'),
    `class Base { total() {} static total() {} }\n${sum.replace('class Cart', 'class Cart extends Base')}`,
    end('[key: string]: any;'),
    end('[TOTAL]() {}'),
    end('isFull(): this is Full { return true; }'),
    sum.replace('export class', 'export declare class'),
    `${sum}export interface Cart { total(): number }\n`,
    `export interface Cart { extra: number }\n${sum}`,
    `${sum}export namespace Cart { export const total = 1; }\n`,
    `${sum}export declare interface Cart { total(): number }\n`,
    `${sum}Object.assign(Cart.prototype, priced);\n`,
    `${sum}Object.assign(Cart, priced);\n`,
    `${sum}Cart.prototype.total = total;\n`,
    `${sum}Object.defineProperty(Cart.prototype, 'total', { get });\n`,
  ]) {
    assert.deepEqual(await use(both, his, { before: old }), [], his);
    // The new one tells all that it has, whatever base it had.
    assert.deepEqual(await use(both, sum, { before: his.replaceAll('sum', 'total') }), /extends Base/.test(his) ? ['Cart.total'] : [], `before: ${his}`);
  }
  assert.deepEqual(await use('const f = (cart: Cart) => cart.owner;', was.replace('readonly owner: string, ', '').replace('size', 'owner')), []);
  assert.deepEqual(await use('const f = (cart: Cart) => cart.size;', was.replace('get size', 'get count').replace('readonly owner', 'public size: number, readonly owner')), []);
  for (const code of [
    'const f = (cart: Cart) => cart instanceof Order && cart.total();',
    'function f(cart: Cart) { if (!(cart instanceof Order)) return; cart.total(); }',
    'const f = ({ cart }: { cart: Cart }) => isOrder(cart) && cart.total();',
    'function f(props: { cart: Cart }) { if (props.cart instanceof Order) props.cart.total(); }',
    'const f = (props: { cart: Cart }) => isOrder(props.cart) && props.cart.total();',
    'function f(cart: Cart) { check.assertOrder(cart); cart.total(); }',
    'const f = (cart: Cart) => (cart as Order).total();',
    'const f = (cart: Cart & Priced, other: Cart | Order) => cart.total() + other.total();',
    'const f = (cart: typeof Cart) => cart.total();',
    'class Order extends Cart { f() { return this.total(); } }\nnew Order().total();',
    'function f() { class Cart { total() {} } return new Cart().total(); }',
    'const f = (Cart) => new Cart().total();',
    'function f<Cart extends Priced>(cart: Cart) { return cart.total(); }',
    'const f = (cart: Cart) => { const g = (cart) => cart.total(); return g; };',
    "declare module './cart' { interface Cart { total(): number } }\nconst f = (cart: Cart) => cart.total();",
  ]) assert.deepEqual(await use(code, sum), [], code);
  // A check says nothing more of a module.
  for (const api of ["import * as api from './cart';", "const api = require('./cart');"]) assert.deepEqual(await told(t, { 'cart.ts': 'export function total() {}\n' }, { 'cart.ts': 'export function sum() {}\n' }, 'use.ts', `${api}\nexport const f = () => isReady(api) && api.total();\n`), ['total'], api);
  // Through a list, and a variable with a name that the grammar takes for a keyword (#948, #881).
  for (const code of ['const f = (carts: Cart[]) => carts.filter((cart) => cart.items).toSorted((a, b) => a.size - b.size).map((cart) => cart.total());', 'const f = (carts: Cart[]) => carts.reduce((sum, cart) => sum + cart.total(), 0);', 'const f = (using: Cart) => using.total();', 'const f = (carts: Cart[]) => carts.slice(1).map((using) => using.total());']) assert.deepEqual(await use(code, sum), ['Cart.total'], code);
  // Nor is a member of that name gone when such a variable comes into its file (#881).
  for (const [his, names] of [['using = 1; static using = 1; f(using: number) {}', []], ['constructor(readonly using: number) {} static using<T>(a: T) {}', []], ['with = 1; f(using: number) {}', ['Cart.using']]]) assert.deepEqual(await use('const f = (cart: Cart) => cart.using;\nCart.using;', `export class Cart { ${his} }\n`, { before: 'export class Cart { using = 1; static using = 1; }\n' }), names, his);
  const whole = "const Cart = require('./cart');\nnew Cart().total();\n";
  assert.deepEqual(await told(t, { 'cart.ts': 'export function total() {}\n' }, { 'cart.ts': 'export function sum() {}\n' }, 'use.ts', whole), []);
  // In JavaScript its code gives it more than its text lists.
  assert.deepEqual(await told(t, { 'cart.js': 'export class Cart { total() {} }\n' }, { 'cart.js': 'export class Cart { constructor() { this.total = () => 1; } }\n' }, 'use.js', "import { Cart } from './cart';\nnew Cart().total();\n"), []);
});

test('TypeScript: a method of an interface or an object type is a member like its fields, and one that it asks for is missed (#945)', async (t) => {
  const members = ['id: string;', 'total(): number;', 'total(vat: number): number;', 'map<T>(f: (cart: Cart) => T): T[];', 'note?(): string;', 'get size(): number;', 'toString(): string;'];
  const forms = [(list) => `export interface Cart { ${list.join(' ')} }\n`, (list) => `export type Cart = { ${list.join(' ')} };\n`];
  const use = (was, his, code) => told(t, { 'cart.ts': was }, { 'cart.ts': his }, 'use.tsx', `import { Cart, Row } from './cart';\n${code}\n`);
  const reads = (name) => `const f = (cart: Cart) => cart.${name};`;
  const other = (name) => members.map((one) => one.replace(new RegExp(`^(get )?${name}\\b`), '$1other'));
  for (const form of forms) {
    const was = form(members);
    for (const name of ['id', 'total', 'map', 'note', 'size']) assert.deepEqual(await use(was, form(other(name)), reads(name)), [`Cart.${name}`], `${name} ${was}`);
    // Every object has it.
    assert.deepEqual(await use(was, form(other('toString')), reads('toString()')), []);
    // One of two forms is left, and a function in a field is called in the same way.
    for (const his of [members.toSpliced(1, 1), [...members.toSpliced(1, 2), 'total: () => number;'], [...members.toSpliced(1, 2), 'total?(): number;']]) assert.deepEqual(await use(was, form(his), reads('total()')), [], his.join(' '));
    const plain = form(members.toSpliced(1, 2));
    for (const more of ['[key: string]: unknown;', '(vat: number): number;', 'new (): Cart;', '[TOTAL](): number;', 'isOrder(): this is Order;', 'check(): asserts this is Order;']) {
      assert.deepEqual(await use(was, form([...members.toSpliced(1, 2), more]), reads('total()')), [], more);
      assert.deepEqual(await use(form([...members, more]), plain, reads('total()')), [], `before: ${more}`);
    }
    // An object written by hand gives it in any form, and has to give what is asked for now.
    const [asks, sums] = [['id: string;', 'total(): number;'], ['id: string;', 'sum(): number;']].map(form);
    for (const total of ['total() { return 1; }', 'total: () => 1', 'get total() { return () => 1; }', 'total']) assert.deepEqual(await use(asks, sums, `const cart: Cart = { id: 'a', ${total} };`), ['Cart.total', 'Cart without sum'], total);
    assert.deepEqual(await use(form(['id: string;']), asks, "const cart: Cart = { id: 'a' };"), ['Cart without total']);
    // A mock that lacks something already is no news.
    assert.deepEqual(await use(asks, form(['id: string;', 'total(): number;', 'sum(): number;']), "const cart: Cart = { id: 'a' };"), []);
    for (const his of [['id: string;', 'total?(): number;'], ['id: string;', 'toString(): string;']]) assert.deepEqual(await use(form(['id: string;']), form(his), "const cart: Cart = { id: 'a' };"), [], his.join(' '));
    for (const cart of ["{ id: 'a', total() {} }", "{ ...rest, id: 'a' }", "{ id: 'a' } as Cart"]) assert.deepEqual(await use(form(['id: string;']), asks, `const cart${cart.endsWith('Cart') ? '' : ': Cart'} = ${cart};`), [], cart);
    // So does a component, with its props in a type of its own or in place.
    for (const row of [(list) => `${form(list)}export function Row({ id }: Cart) { return id; }\n`, (list) => `export const Row = ({ id }: { ${list.join(' ')} }) => id;\n`]) {
      const [had, has] = [row(['id: string;', 'onOpen(): void;']), row(['id: string;', 'onOpen(): void;', 'onClose(): void;'])];
      const drawn = '<Row id="a" onOpen={open} />';
      assert.deepEqual(await use(had, has, `const a = ${drawn};`), ['Row without onClose'], has);
      assert.deepEqual(await use(had, has.replace('onClose()', 'onClose?()'), `const a = ${drawn};`), []);
      assert.deepEqual(await use(had, has, `const a = ${drawn.replace('/>', 'onClose={close} />')};`), []);
    }
  }
  const [was, his] = [members, other('total')].map(forms[0]);
  for (const more of ['export interface Cart { total(): number }\n', 'export class Cart { total() {} }\n']) assert.deepEqual(await use(was, `${his}${more}`, reads('total()')), [], more);
  assert.deepEqual(await use(was, his.replace('Cart {', 'Cart extends Priced {'), reads('total()')), []);
  // A check may have any name, and only what runs on its answer is under it.
  const checks = ["supportsVat(cart) && cart.total()", "!store.takes(cart, 1) || cart.total()", "(check(cart)) ? cart.total() : 0", "'vat' in cart && cart.total()", "{ if (!(valid(cart))) return; cart.total(); }", "{ while (more(cart)) cart.total(); }", "{ const ok = hasVat(cart); if (ok) cart.total(); }"];
  for (const check of checks) assert.deepEqual(await use(was, his, `const f = (cart: Cart) => ${check};`), [], check);
  for (const check of ["{ save(cart); cart.total(); }", "{ const sent = send(cart); if (sent) cart.total(); }", "async () => { if (await save(cart)) cart.total(); }", "cart.total() + (open ? add(cart) : 1)", "key in names && cart.total()"]) assert.deepEqual(await use(was, his, `const f = (cart: Cart) => ${check};`), ['Cart.total'], check);
  // `in` says something of the values of a type, and of a module only that it has that name.
  for (const [code, names] of [["'vat' in api && api.total()", ['total']], ["'total' in api && api.total()", []]]) assert.deepEqual(await told(t, { 'cart.ts': 'export function total() {}\n' }, { 'cart.ts': 'export function sum() {}\n' }, 'use.ts', `import * as api from './cart';\nexport const f = () => ${code};\n`), names, code);
  // A method keeps its name where a variable called `using` comes into the file, its type's or the object's (#881).
  const named = (mark) => `export interface Cart { using${mark}<T>(a: T): void }\n`;
  assert.deepEqual(await use(named(''), `${named('')}function f(using: number) {}\n`, 'const f = (cart: Cart) => cart.using(1);'), []);
  assert.deepEqual(await use(named('?'), named(''), 'const cart: Cart = { using<T,>(a: T) {} };\nfunction f(using: number) {}'), []);
  assert.deepEqual(await use(named('?'), named(''), 'const cart: Cart = {};\nfunction f(using: number) {}'), ['Cart without using']);
  // Through a list (#948).
  assert.deepEqual(await use(was, his, 'const f = (carts: Cart[]) => carts.filter((cart) => cart.id).map((cart) => cart.total());'), ['Cart.total']);
  assert.deepEqual(await use(was, his, "const f = (carts: Cart[]) => carts.slice(1).map((cart) => supportsVat(cart) && cart.total());"), []);
  // A type with a method leads to those inside it.
  const lines = { 'quote.ts': "import type { Line } from './line';\nexport interface Quote { lines: Line[]; total(): number }\n", 'line.ts': 'export interface Line { sku: string; count: number }\n' };
  assert.deepEqual(await told(t, lines, { 'line.ts': lines['line.ts'].replace('count', 'quantity') }, 'use.ts', "import type { Quote } from './quote';\nconst quote: Quote = { lines: [{ sku: 'a', count: 1 }], total: () => 1 };\n"), ['Line.count', 'Line without quantity']);
});

test('Vue, Svelte: the script parts of a component are read, each on its lines, and nothing around them', async (t) => {
  const read = (path, text, check) => extract(path, text, check);
  const names = (path, text) => read(path, text, 'imports').imports.map((item) => item.local);
  const vue = [
    '<docs>', '<script>', "import { example } from './docs';", '</script>', '</docs>', // 1-5
    '  <!--', '<script>', "import { old } from './old';", '</script>', '  -->', // 6-10
    '<template>', '  <p v-for="load in rows">{{ save(load) }}</p>', '</template>', // 11-13
    '<script lang="ts">', 'export const kind = 1;', '</script>', // 14-16
    '<script setup lang="ts" generic="T extends Map<string, string>">', "import { save } from './save';", 'const kind = 2;', 'function load(x: T) {', "  return '</p>';", '}', '</script>', // 17-23
    '<style>', 'p { color: red; }', '</style>', '', // 24-26
  ].join('\n');
  const info = read('Card.vue', vue);
  assert.deepEqual(info.symbols.map(({ name, startLine, endLine }) => [name, startLine, endLine]), [['kind', 15, 15], ['kind', 19, 19], ['load', 20, 22]]);
  assert.deepEqual([names('Card.vue', vue), names('Card.vue', vue.replaceAll('\n', '\r\n'))], [['save'], ['save']]);
  const exported = read('Card.vue', vue, 'exports');
  assert.deepEqual([exported.repeated, [...exported.namedExports.keys()]], [[], ['kind', 'default']]);
  assert.deepEqual(read('Card.vue', "<script setup>\nimport { a } from './a';\nimport { a } from './a';\nconst b = 1;\nconst b = 2;\n</script>\n", 'exports').repeated, ['b'], 'Vue takes the same import twice');
  assert.deepEqual(names('App.svelte', "<svelte:head>\n<script>\nimport { no } from './no';\n</script>\n</svelte:head>\n<script>\nimport { yes } from './yes';\n</script>\n"), ['yes']);
  assert.equal(read('App.svelte', "<script>\n  import { a } from './a';\n  const end = '</script>';\n  import { b } from './b';\n</script>\n", 'imports'), null, 'it ends in the string, as in a browser: nothing is judged of what does not parse');
  assert.deepEqual(read('Card.vue', '<script\n  src="./card.ts"\n  lang="ts"\n/>\n<template />\n', 'imports').modules, [{ from: './card.ts', names: [] }]);
  assert.deepEqual(names('Card.vue', '<script lang="tsx">\nimport { A } from \'./a\';\nconst x = <A />;\n</script>\n'), ['A']);
  assert.deepEqual([read('Card.vue', '<template>\n</template>\n').symbols, read('Card.vue', '<script>\nconst a = 1;\n').symbols], [[], []], 'no script, or one without an end');

  // What an edit and a change are at.
  const root = mkdtempSync(join(tmpdir(), 'coop-graph-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'Card.vue'), vue);
  writeFileSync(join(root, 'Bare.vue'), '<template>\n  <p>hi</p>\n</template>\n');
  const graph = new LocalGraph({ root }, graphModule, extract, () => {});
  const targets = (from, to) => graph.editTargets('Edit', { old_string: from, new_string: to }, 'Card.vue');
  assert.deepEqual(targets("return '</p>'", "return ''"), ['load']);
  assert.deepEqual(targets('red', 'blue'), [], 'the style has no names');
  assert.deepEqual(targets('</script>\n<style>', '</script>\n\n<style>'), null, 'in both');
  const changed = (path, ...newRanges) => graph.changedSymbols(path, null, newRanges.length ? { areas: [], oldRanges: [], newRanges, added: newRanges } : undefined);
  assert.deepEqual([await changed('Card.vue', [12, 12]), await changed('Card.vue', [24, 25]), await changed('Bare.vue')], [undefined, undefined, undefined]);
  assert.deepEqual([await changed('Card.vue', [12, 12], [21, 21]), await changed('Card.vue', [18, 18])], [['load'], [TOP_LEVEL]]);
  // `./data` led to data.ts, and may lead to data.vue now.
  graph.known = ['data.ts', 'Card.vue'];
  graph.graph.setUniverse(graph.known);
  assert.deepEqual([...graph.lost('Card.vue', "<script>\nimport data from './data';\n</script>\n", new Set(['data.ts']), ['data.ts', 'data.vue'])], []);
});

test('TypeScript: what an imported function takes and gives is followed by the types it is declared with, and never where the text does not name them', async (t) => {
  const files = {
    'doc.ts': 'export interface Doc { title: string; size: number }\nexport interface Ask { page: number; sort?: string }\nexport interface Query { title: string; filter(by: string): Page }\n',
    'load.ts': [
      "import type { Ask, Doc, Query } from './doc';",
      'export function query(): Query { return find(); }',
      'export function load(id: string, ask?: Ask): Doc { return find(id); }',
      'export const later = async (ask: Ask): Promise<Doc | null> => null;',
      'export function all(this: Doc, asks: Ask[]): Doc[] { return []; }',
      'export class Store { constructor(private readonly ask: Ask) {} }',
      'export function guess(ask) { return find(ask); }',
      'export function pick<T>(ask: T): T { return ask; }',
      'export function either(ask: Ask | string): Doc | string { return ask; }',
      'export function twice(ask: Ask): Doc;',
      'export function twice(ask: string): string;',
      'export function twice(ask: any): any { return ask; }',
      'export class Many { constructor(ask: Ask); constructor(ask: string); constructor(ask: any) {} }',
      '',
    ].join('\n'),
  };
  const his = { 'doc.ts': files['doc.ts'].replaceAll('title', 'name').replace('page', 'from') };
  const use = (code, path = 'use.ts') => told(t, files, his, path, `import { Many, Store, all, either, guess, later, load, pick, query, twice } from './load';\n${code}\n`);
  const given = ['Ask.page', 'Ask without from'];
  for (const code of ["load('a', { page: 1 });", 'new Store({ page: 1 });', 'later({ page: 1 });', 'all([{ page: 1 }]);', 'all([{ page: 1, sort }]);']) assert.deepEqual(await use(code), given, code);
  for (const code of [
    "const doc = load('a');\ndoc.title;",
    "load('a').title;",
    "const { title } = load('a');",
    'const f = async () => { const doc = await later(ask); return doc?.title; };',
    'for (const doc of all(asks)) doc.title;',
    'all(asks).filter((doc) => doc.size).map((doc) => doc.title);',
  ]) assert.deepEqual(await use(code), ['Doc.title'], code);
  for (const code of [
    "const doc = load('a');\ndoc.size;",
    "load('a', { ...ask, sort });",
    "load('a', { from: 1 });",
    "load({ page: 1 }, 'a');",
    "load(...['a'], { page: 1 });",
    'guess({ page: 1 }).title;',
    'pick({ page: 1 }).title;',
    'either({ page: 1 }).title;',
    'twice({ page: 1 }).title;',
    'new Many({ page: 1 });',
    'all(asks).title;',
    "query().filter('a').title;",
    "const f = (load: any) => load('a', { page: 1 }).title;",
    "const doc = load('a');\nconst f = (doc: any) => doc.title;",
    "const doc = load('a');\nif (isOld(doc)) doc.title;",
  ]) assert.deepEqual(await use(code), [], code);
  // In a component as in a file of its language.
  const component = (lang) => told(t, files, his, 'Use.vue', `<script setup${lang}>\nimport { load } from './load';\nload('a', { page: 1 });\n</script>\n`);
  assert.deepEqual([await component(' lang="ts"'), await component('')], [given, []]);
  assert.deepEqual(await use('query().title;'), ['Query.title']);
  assert.deepEqual(await use("load('a', { page: 1 }).title;", 'use.js'), [], 'JavaScript may give and read anything');
});

test('TypeScript: a field that a type has from the one it is made on is told, and never while either may still have it', async (t) => {
  const files = {
    'row.ts': 'export interface Row { id: string; due: string }\nexport interface Box<T> { inner: T }\nexport class Model { label = 1; save() {} }\n',
    'loan.ts': [
      "import { Model, type Box, type Row } from './row';",
      'export interface Loan extends Row { total: number }',
      'export type Both = Row & { note: string };',
      'export type Short = Omit<Row, "id">;',
      'export interface Listed extends Pick<Row, "due"> { total: number }',
      'export interface Crate extends Box<string> { size: number }',
      'export class Order extends Model { ship() {} }',
      'export interface Strict extends Row { due: "now" }',
      'interface Near { near: string }',
      'export interface Close extends Near { total: number }',
      'export interface Tag extends HTMLElement { total: number }',
      'export interface Plain { total: number }',
      '',
    ].join('\n'),
    'late.ts': "import type { Loan } from './loan';\nexport interface Late extends Loan { days: number }\n",
    'other.ts': 'export interface Row { id: string; due: string }\nexport interface Extra { total: number }\n',
  };
  const use = (his, code) => told(t, files, his, 'use.ts', `import { Order, type Both, type Close, type Crate, type Listed, type Loan, type Plain, type Short, type Strict, type Tag } from './loan';\nimport type { Late } from './late';\n${code}\n`);
  const read = (type, field) => `export const f = (one: ${type}) => one.${field};`;
  const row = { 'row.ts': files['row.ts'].replace('due', 'until').replace('inner', 'content').replace('label', 'title') };
  const loan = (from, to) => ({ 'loan.ts': files['loan.ts'].replaceAll(from, to) });
  for (const [his, code, ...names] of [
    [row, read('Loan', 'due'), 'Row.due'],
    [row, read('Late', 'due'), 'Row.due'],
    [row, read('Both', 'due'), 'Row.due'],
    [row, read('Short', 'due'), 'Row.due'],
    [row, read('Crate', 'inner'), 'Box.inner'],
    [row, 'new Order().label;', 'Model.label'],
    [row, "const one: Loan = { id: 'a', due: 'b', total: 1 };", 'Row.due'],
    [loan('total', 'sum'), read('Loan', 'total'), 'Loan.total'],
    [loan('total', 'sum'), read('Late', 'total'), 'Loan.total'],
    [loan('near:', 'far:'), read('Close', 'near'), 'Close.near'],
    [loan('ship', 'send'), 'new Order().ship();', 'Order.ship'],
    [loan('total', 'sum'), "const one: Close = { near: 'a', total: 1 };", 'Close.total', 'Close without sum'],
  ]) assert.deepEqual(await use(his, code), names, code);
  for (const [what, his, code] of [
    ['its own', row, read('Strict', 'due')],
    ['what its `Pick` lists', row, read('Listed', 'due')],
    ['a base that is not here', loan('total', 'sum'), read('Tag', 'total')],
    ['moved up', { 'row.ts': files['row.ts'].replace('due:', 'total: number; due:'), ...loan('total: number', '') }, read('Loan', 'total')],
    ['moved up by one that had no base', { 'row.ts': files['row.ts'].replace('due:', 'total: number; due:'), ...loan('Plain { total: number', 'Plain extends Row { ') }, read('Plain', 'total')],
    ['moved down', { ...row, ...loan('Loan extends Row {', 'Loan extends Row { due: string;') }, read('Loan', 'due')],
    ['moved down, read further below', { ...row, ...loan('Loan extends Row {', 'Loan extends Row { due: string;') }, read('Late', 'due')],
    ['another base beside it', { ...loan('Loan extends Row { total: number', 'Loan extends Row, Extra { ') }, read('Loan', 'total')],
    ['another base in its place', { ...row, ...loan('Loan extends Row', 'Loan extends Base') }, read('Loan', 'due')],
    ['a base of that name in another file', { ...row, 'loan.ts': `import type { Row } from './other';\n${files['loan.ts'].replace(', type Row }', ' }')}` }, read('Loan', 'due')],
  ]) assert.deepEqual(await use(his, code), [], what);
});

test('TypeScript: a prop given to a component, and a field named as `Row["title"]`, are told when a teammate renamed them, and never where the type may have another', async (t) => {
  const row = (title) => `export interface Row { ${title}: string; 'aria-label'?: string; size?: number }\n`;
  const use = (card, code, his = {}) => {
    const was = { 'row.ts': row('title'), 'card.tsx': `import type { Row } from './row';\n${card}\n` };
    return told(t, was, { 'row.ts': row('name'), ...his }, 'page.tsx', `import { Card } from './card';\nimport type { Row } from './row';\n${code}\n`);
  };
  const card = 'export function Card({ size }: Row) { return <i>{size}</i>; }';
  const page = 'export const page = <Card title="a" />;';
  for (const form of [card, 'export const Card = (props: Row) => <i />;', 'export const Card: FC<Row> = () => <i />;', 'export const Card: React.FC<Row> = (props) => <i />;', 'export const Card = ({ size }: Props) => <i />;\nexport interface Props extends Row { big?: boolean }']) assert.deepEqual(await use(form, page), ['Row.title'], form);
  assert.deepEqual(await use(card, 'export const page = <Card title="a">b</Card>;'), ['Row.title']);
  for (const code of ["type Title = Row['title'];", "const f = (title: Row['title'][]) => title;"]) assert.deepEqual(await use(card, code), ['Row.title'], code);

  // The type is beside the component.
  const own = (title) => `export interface Props { ${title}: string; "data-id"?: string }\nexport const Card = (props: Props) => <i />;\n`;
  const beside = (code, his = own('name')) => told(t, { 'card.tsx': own('title') }, { 'card.tsx': his }, 'page.tsx', `import { Card } from './card';\n${code}\n`);
  assert.deepEqual(await beside(page), ['Props.title', 'Card without name']);
  assert.deepEqual(await beside(page, own('"title"')), [], 'the same name in quotes');

  for (const code of ['<Card size={1} />', '<Card key="title" ref={title} data-title="a">title</Card>', '<Card {...title} />', '<Card.Title title="a" />', '<card title="a" />', '<Card size={<b title="a" />} />']) assert.deepEqual(await use(card, `export const page = ${code};`), [], code);
  for (const code of ['export const page = (Card: Other) => <Card title="a" />;', "type Size = Row['size'];", 'type One = Row[number];', 'type Some<K extends string> = Row[K];', "type Own<Row> = Row['title'];"]) assert.deepEqual(await use(card, code), [], code);
  for (const form of [
    'export const Card = memo((props: Row) => <i />);',
    'export const Card = (props: Row | Other) => <i />;',
    'export const Card = (props: Row & Other) => <i />;',
    'export const Card = (props: Partial<Row>) => <i />;',
    'export const Card = <T,>(props: T) => <i />;',
    'export const Card: Wrapped<Other, Row> = (props) => <i />;',
    'export function Card(props: Row): Node;\nexport function Card(props: Other): Node;\nexport function Card(props: any) { return <i />; }',
  ]) assert.deepEqual(await use(form, page), [], form);
  assert.deepEqual(await use(card, page, { 'row.ts': `${row('name').replace(' }', '; [more: string]: unknown }')}` }), [], 'any name will do');
});

test('TypeScript: a member read on a field of the class that the code is in is told, and never where `this` or the field may be another (#946)', async (t) => {
  const cart = (kind) => `export ${kind} Cart { total(): number${kind === 'class' ? ' { return 1; }' : ';'} items: string[]; }\n`;
  const use = (code, kind = 'class') => told(t, { 'cart.ts': cart(kind) }, { 'cart.ts': cart(kind).replace('total', 'sum') }, 'use.ts', `import { Cart } from './cart';\n${code}\n`);
  const reads = 'f() { return this.cart.total(); }';
  for (const code of [
    `class S { constructor(private readonly cart: Cart) {} ${reads} }`,
    `class S { constructor(@Inject() protected cart: Cart) { this.cart.total(); } }`,
    `class S { cart: Cart; ${reads} }`,
    `class S { ${reads} private cart?: Cart | null; }`,
    `export default class extends Base { declare cart: Cart; get size() { return this.cart.total(); } }`,
    `const S = class { #cart: Cart; f = async () => { if (a) return [1].map(() => this.#cart?.total()); }; }`,
    `class S { carts: Cart[]; f() { for (const cart of this.carts) cart.total(); } }`,
    `class S { carts: Cart[]; f() { return this.carts.map((cart) => cart.total()); } }`,
    `class S { carts: Cart[]; f() { return this.carts.filter((c) => c.items).map((cart) => cart.total()); } }`,
    `class S { carts: Cart[]; f() { return this.carts.filter((c) => c.total()).length; } }`,
    `class S { constructor(private readonly carts: Cart[]) {} f() { return this.carts.toSorted((a, b) => a.items.length - b.total()).slice(1); } }`,
    `class S { carts: Cart[]; f() { const open = this.carts.filter((using) => using.items); return open.reduce((sum, using) => sum + using.total(), 0); } }`,
    `class S { cart: Cart; f() { const { cart } = this; return cart.total(); } }`,
    `class S { cart: Cart; f() { const self = this; return function () { return self.cart.total(); }; } }`,
    `class S { cart: Cart; f() { class T { cart: Order; } return this.cart.total(); } }`,
    `class S { cart: Cart; static cart: Order; g() { return this.cart instanceof Order; } ${reads} }`,
    'function f(this: Cart) { return this.total(); }',
  ]) for (const kind of ['class', 'interface']) assert.deepEqual(await use(code, kind), ['Cart.total'], `${kind} ${code}`);
  assert.deepEqual(await use(`class S { cart = new Cart(); ${reads} }`), ['Cart.total']);
  for (const code of [
    // `this` is another.
    `class S { cart: Cart; f() { return function () { return this.cart.total(); }; } }`,
    `class S { cart: Cart; f() { return { cart: order, ${reads} }; } }`,
    `class S { cart: Cart; static ${reads} static { this.cart.total(); } static g = () => this.cart.total(); }`,
    `class S { cart: Cart; f() { return class T { cart: Order; ${reads} }; } }`,
    `class S { cart: Cart; f() { return class T extends Base { ${reads} }; } }`,
    `class S { cart: Cart; f() { return class T { static { this.cart.total(); } }; } }`,
    `class S { cart: Cart; f() { function g(this: Order) { return this.cart.total(); } } }`,
    `class S { cart: Cart; }\nthis.cart.total();\nfunction f() { return this.cart.total(); }`,
    // The field is, or may be.
    `class S { static cart: Cart; ${reads} }`,
    `class S { cart; constructor(cart: Cart) { this.cart = cart; } ${reads} }`,
    `class S { constructor(cart: Cart) { super(cart); } ${reads} }`,
    `class S { cart: Cart | Order; ${reads} }`,
    `class S { cart = new Cart() as Order; ${reads} }`,
    `class S<Cart> { cart: Cart; ${reads} }`,
    `class S { cart: Cart; f() { return this.cart instanceof Order && this.cart.total(); } }`,
    `class S { cart: Cart; f() { if (!isOrder(this.cart)) return; this.cart.total(); } }`,
    `class S { cart: Cart; f() { return supportsVat(this) && this.cart.total(); } }`,
    `class S { carts: Cart; f() { return this.carts.filter((c) => c.total()).length; } }`,
    `class S { carts: Cart[]; f() { return this.carts.filter((c) => c.items).map((c) => isOrder(c) && c.total()); } }`,
    `class S { carts: Cart[]; f() { return this.carts.map((c) => c.items).filter((c) => c.total()); } }`,
    `class S { cart: Cart; f() { return this.cart.items; } }`,
  ]) assert.deepEqual(await use(code), [], code);
});

test('TypeScript: what a default export now requires is told, by the name the file that imports it gives it (#790)', async (t) => {
  const [was, his] = ['title: string', 'title: string; onDelete: () => void'].map((props) => (form) => `interface Props { ${props} }\n${form}\n`);
  const list = "import Row from './Row';\nexport const List = () => <Row title=\"a\" />;\n";
  const use = (form, text = list, more = {}) => told(t, { 'Row.tsx': was(form), ...more }, { 'Row.tsx': his(form) }, 'List.tsx', text);
  const plain = 'export default function Row({ title }: Props) { return <b>{title}</b>; }';
  for (const form of [
    plain,
    'export default function ({ title }: Props) { return <b>{title}</b>; }',
    'export default async ({ title }: Props) => <b>{title}</b>;',
    'const Row = ({ title }: Props) => <b>{title}</b>;\nexport default Row;',
    'export default Row;\nfunction Row({ title }: Props) { return <b>{title}</b>; }',
    'const Row: React.FC<Props> = ({ title }) => <b>{title}</b>;\nexport default Row;',
    'const Row = ({ title }: Props) => <b>{title}</b>;\nexport { Row as default };',
    'export const Row = ({ title }: Props) => <b>{title}</b>;\nexport default Row;',
  ]) assert.deepEqual(await use(form), ['Row without onDelete'], form);
  assert.deepEqual(await use(plain, list.replaceAll('Row ', 'Card ')), ['Card without onDelete']);
  assert.deepEqual(await use(plain, list.replace('Row', '{ default as Row }')), ['Row without onDelete']);
  assert.deepEqual(await use(plain, list.replace("Row from './Row'", "{ Row } from './parts'"), { 'parts.ts': "export { default as Row } from './Row';\n" }), ['Row without onDelete']);
  assert.deepEqual(await told(t, { 'price.ts': 'export default function price(amount: number) {}\n' }, { 'price.ts': 'export default function price(amount: number, vat: number) {}\n' }, 'total.ts', "import total from './price';\ntotal(1);\n"), ['total without vat']);

  for (const form of ['const Row = ({ title }: Props) => <b>{title}</b>;\nexport default memo(Row);', 'export default class Row extends Component<Props> {}', plain.replace('Props', 'Props & Other')]) assert.deepEqual(await use(form), [], form);
  for (const text of [list.replace('/>', 'onDelete={go} />'), list.replace('title="a"', '{...row}'), list.replace('()', '(Row: Other)')]) assert.deepEqual(await use(plain, text), [], text);
  assert.deepEqual(await told(t, { 'Row.tsx': was(plain) }, { 'Row.tsx': his(plain).replace('onDelete', 'onDelete?') }, 'List.tsx', list), []);
  // Another thing has that name among the exports.
  const other = 'const Cell = (a: string) => a;\nexport { Cell as Row };\nconst Row = ({ title }: Props) => <b>{title}</b>;\nexport default Row;';
  assert.deepEqual(await use(other, list.replace('Row from', '{ Row } from')), []);
  // An index that passed it on holds the component itself now.
  const index = { 'Row/index.tsx': "export { default } from './Row';\n", 'Row/Row.tsx': was(plain) };
  assert.deepEqual(await told(t, index, { 'Row/index.tsx': was(plain) }, 'List.tsx', list), []);
  assert.deepEqual(await told(t, index, { 'Row/Row.tsx': his(plain) }, 'List.tsx', list), ['Row without onDelete']);
});

test('TypeScript: a member of an enum that a teammate renamed is told, and never when the name may be something else (#740)', async (t) => {
  const use = (was, his, code, from = "import { Status } from './status';") => told(t, { 'status.ts': was }, { 'status.ts': his }, 'list.ts', `${from}\n${code}\n`);
  const was = "export enum Status {\n  Active = 'active', // on\n  Paused = 'paused',\n}\n";
  const his = was.replace('Active', 'Enabled');
  const code = 'const isOpen = (s: Status) => s === Status.Active;';
  assert.deepEqual(await use(was, his, code), ['Status.Active']);
  assert.deepEqual(await use(was.replace('enum', 'const enum'), his.replace('enum', 'const enum'), code), ['Status.Active']);
  assert.deepEqual(await use('export enum Status { Active, Paused }\n', 'export enum Status { Enabled, Paused }\n', code), ['Status.Active']);
  assert.deepEqual(await use('enum S { Active }\nexport { S as Status };\n', 'enum S { Enabled }\nexport { S as Status };\n', code), ['Status.Active']);
  assert.deepEqual(await use(was, his, 'log(S.Active);', "import { Status as S } from './status';"), ['Status.Active']);
  assert.deepEqual(await use(was, his, 'log(api.Status.Active);', "import * as api from './status';"), []);
  assert.deepEqual(await use(was, was.replace('Paused', 'Held'), 'log(Status[Status.Active]);'), []);
  for (const other of [
    "export const Status: Other = { Enabled: 'enabled' };\n",
    "export type Status = 'enabled' | 'paused';\n",
    "export { Status } from './other';\n",
    was.replace('Active', "'Active'"),
    was.replace('Active', "['Active']"),
    `${his}export enum Status { Active = 'on' }\n`,
    `${his}namespace Status { export const Active = Status.Enabled; }\n`,
    `export namespace Status { export const Active = 1; }\n${his}`,
    `${his}export declare namespace Status { const Active: 1; }\n`,
    his.replace('enum', 'declare enum'),
  ]) assert.deepEqual(await use(was, other, code), [], other);
  assert.deepEqual(await use(was, "export const Status = { Enabled: 'enabled' } as const;\n", code), ['Status.Active'], 'an object that is all there (#1079)');
  assert.deepEqual(await use(was.replace('enum', 'declare enum'), his.replace('enum', 'declare enum'), code), []);
  for (const hidden of [
    'function f(Status: any) { return Status.Active; }',
    'const f = Status => Status.Active;',
    'const f = ({ a: Status = 1 }) => Status.Active;',
    'function f() { log(Status.Active); { var Status = g(); } }',
    'function f() { class Status { static Active = 1 } return Status.Active; }',
    'function f() { enum Status { Active } return Status.Active; }',
    'const f = function Status() { return Status.Active; };',
    'for (const Status of all) log(Status.Active);',
    'for (let Status = g(); ;) log(Status.Active);',
    'try {} catch (Status) { log(Status.Active); }',
    'namespace A { import Status = B.Status; log(Status.Active); }',
  ]) assert.deepEqual(await use(was, his, hidden), [], hidden);
  // Of an interface and a constant of one name, `Item.parse` is the constant's.
  const item = 'export interface Item { parse: string }\nexport const Item = { parse() {} };\n';
  assert.deepEqual(await use(item, item.replace('parse:', 'text:'), 'Item.parse();', "import { Item } from './status';"), []);
  assert.deepEqual(await use(item, item.replace('parse:', 'text:'), 'const f = (i: Item) => i.parse;', "import { Item } from './status';"), ['Item.parse']);
});

test('TypeScript: a member of an enum used as a type that a teammate renamed is told, and never when shadowed (#814)', async (t) => {
  const use = (was, his, code, from = "import { Status } from './status';") => told(t, { 'status.ts': was }, { 'status.ts': his }, 'list.ts', `${from}\n${code}\n`);
  const was = "export enum Status {\n  Active = 'active', // on\n  Paused = 'paused',\n}\n";
  const his = was.replace('Active', 'Enabled');
  for (const code of [
    'type OpenOrder = { status: Status.Active };',
    'type State = Status.Active | Status.Paused;',
    'const f = (order: { status: Status.Active }) => order;',
    'type Labels = Record<Status.Active, string>;',
  ]) assert.deepEqual(await use(was, his, code), ['Status.Active'], code);
  assert.deepEqual(await use(was, his, 'type OpenOrder = { status: Status.Active };', "import type { Status } from './status';"), ['Status.Active']);
  assert.deepEqual(await use(was, his, 'type OpenOrder = { status: S.Active };', "import { Status as S } from './status';"), ['Status.Active']);
  assert.deepEqual(await use(was, was.replace('Paused', 'Held'), 'type OpenOrder = { status: Status.Active };'), []);
  assert.deepEqual(await use(was, his, 'type OpenOrder = { status: api.Status.Active };', "import * as api from './status';"), []);
  assert.deepEqual(await use(was, his, 'type OpenOrder = { status: api.Status };', "import * as api from './status';"), []);
  for (const hidden of [
    'namespace Status { export type Active = 1; } type X = Status.Active;',
    'type Status = { Active: 1 }; type X = Status.Active;',
    'interface Status { Active: 1 } type X = Status.Active;',
    'function f() { type Status = { Active: 1 }; type X = Status.Active; }',
    'function f() { enum Status { Active } type X = Status.Active; }',
    'function f<Status>(x: Status.Active) {}',
    'type F<Status> = Status.Active;',
    'class C<Status> { x: Status.Active; }',
    'interface I<Status> { x: Status.Active; }',
    'const f = <Status>(x: Status.Active) => x;',
    'type X = Status extends infer Status ? Status.Active : never;',
    'namespace A { import Status = B.Status; type X = Status.Active; }',
  ]) assert.deepEqual(await use(was, his, hidden), [], hidden);
});

test('TypeScript, JavaScript: a name exported with a pattern is told when a teammate removed it, as is any other name of that file (#739)', async (t) => {
  const use = (name, slice, his) => told(t, { 'slice.ts': slice }, { 'slice.ts': his }, 'Cart.tsx', `import { ${name} } from './slice';\n${name};\n`);
  for (const pattern of ['{ addItem, clear }', '{ a: addItem }', '{ addItem = 1 }', '{ a: addItem = 1 }', '{ a: { addItem } }', '{ [key]: addItem }', '{ a, ...addItem }', '[Provider, addItem]', '[, { addItem }]', '[addItem = 1]', '[a, ...addItem]']) {
    const slice = `export const ${pattern} = cart.actions;\nexport function selectTotal() {}\n`;
    assert.deepEqual(await use('addItem', slice, slice.replace('addItem', 'addToCart')), ['addItem'], pattern);
    assert.deepEqual(await use('selectTotal', slice, slice.replace('selectTotal', 'selectSum')), ['selectTotal'], pattern);
    assert.deepEqual(await use('selectTotal', slice, slice.replace('addItem', 'addToCart')), [], pattern);
  }
  const slice = 'export const { addItem } = cart.actions;\n';
  for (const his of ['export const addItem = cart.actions.addItem;\n', 'const { addItem } = cart.actions;\nexport { addItem };\n', "export { addItem } from './cart';\n", "export * from 'cart';\n", 'export const { addToCart, = cart.actions;\n']) assert.deepEqual(await use('addItem', slice, his), [], his);
  const own = extract('slice.ts', "const { load } = store;\nconst { save } = require('./api');\nexport const { all } = store;\n", 'exports');
  assert.deepEqual(own.symbols.map((symbol) => `${symbol.name} ${symbol.exported}`), ['load false', 'all true']);
  assert.deepEqual([own.imports.map((item) => `${item.local} ${item.from}`), [...own.namedExports.keys()]], [['save ./api'], ['all']]);
});

test('TypeScript, Go: an argument too many is told where it is asked for, and only where the compiler would (#369)', async (t) => {
  const ts = (was, now, code) => told(t, { 'fmt.ts': `export ${was}\n` }, { 'fmt.ts': `export ${now}\n` }, 'show.ts', `import { fmt } from './fmt';\n${code}\n`, true);
  const [one, two] = ['function fmt(v: number) {}', 'function fmt(v: number, unit?: string) {}'];
  for (const was of [two, two.replace('?', ''), 'const fmt = (v: number, unit = "") => {}', 'function fmt(v: number, ...units: string[]) {}']) assert.deepEqual(await ts(was, one, 'fmt(1, "kg");'), ['fmt without argument 2'], was);
  for (const now of [
    'function fmt(v: number, ...more: string[]) {}',
    'function fmt(v: number): void;\nexport function fmt(v: number, unit: string): void;\nexport function fmt(v: number, unit?: string) {}',
    'const fmt: Fmt = (v) => {}',
    'const fmt = ((v: number) => {}) as Fmt',
    'function fmt(this: void, v: number, unit: string) {}',
  ]) assert.deepEqual(await ts(two, now, 'fmt(1, "kg");'), [], now);
  for (const code of [
    'fmt(...xs);',
    '[1].map(fmt);',
    'fmt(1 /* one */, /* "kg" */);',
    'api.fmt(1, "kg");',
    'const f = (fmt: Fmt) => fmt(1, "kg");',
    'function f() { return fmt(1, "kg"); function fmt(v: number, unit: string) {} }',
    'function f() { const go = () => fmt(1, "kg"); const fmt = (v: number, unit: string) => {}; }',
    'fmt(1, "kg", 3);',
  ]) assert.deepEqual(await ts(two, one, code), [], code);

  const go = (was, now, code) => told(t, { 'go.mod': 'module m\n', 'fmt.go': `package m\n\n${was}\n` }, { 'fmt.go': `package m\n\n${now}\n` }, 'show.go', `package m\n\n${code}\n`, true);
  const [few, any] = ['func Fmt(v int) {}', 'func Fmt(v int, unit ...string) {}'];
  for (const was of [any, 'func Fmt(v int, unit string) {}']) assert.deepEqual(await go(was, few, 'func f() { Fmt(1, "kg") }'), ['Fmt without argument 2'], was);
  assert.deepEqual(await go('func Fmt(v int, unit string) {}', any, 'func f() { Fmt(1, "kg") }'), []);
  for (const code of ['Fmt(pair())', 'Fmt(1, units...)', 'Fmt := other; Fmt(1, "kg")', 'box.Fmt(1, "kg")']) assert.deepEqual(await go(any, few, `func f() { ${code} }`), [], code);
  const methods = [any, few].map((fn) => `type Ledger struct{}\n\n${fn.replace('func ', 'func (l Ledger) ')}`);
  assert.deepEqual(await go(...methods, 'func f(l Ledger) { l.Fmt(1, "kg") }'), ['Ledger.Fmt without argument 2']);
  // What it is called on is the first argument.
  assert.deepEqual(await go(...methods, 'func f(l Ledger) { Ledger.Fmt(l, 1) }'), []);
  assert.deepEqual(await go(...methods, 'func f(l Ledger) { Ledger.Fmt(l, 1, "kg") }'), ['Ledger.Fmt without argument 2']);
});

test('Python: an import whose absence the file handles is no break', async (t) => {
  const files = { 'app/m.py': 'def fast():\n    pass\n', 'app/slow.py': 'def fast():\n    pass\n' };
  const use = (code) => told(t, files, { 'app/m.py': 'x = 1\n' }, 'app/u.py', `${code}\n`);
  const guarded = (except) => `try:\n    from app.m import fast\nexcept${except}`;
  for (const except of [' ImportError:\n    from app.slow import fast', ' (ValueError, ImportError) as e:\n    fast = None', ' Exception:\n    fast = None', ':\n    fast = None', ':  # any\n    fast = None', ' ImportError:\n    raise SystemExit(1)\nfast()']) assert.deepEqual(await use(guarded(except)), [], except);
  for (const code of ['from app.m import fast', guarded(' ValueError:\n    pass'), guarded(' ValueError:  # not an ImportError\n    pass'), 'try:\n    pass\nexcept ImportError:\n    from app.m import fast']) assert.deepEqual(await use(code), ['fast'], code);
  // The name is still there and takes another argument: no except says what to do then.
  assert.deepEqual(await told(t, files, { 'app/m.py': 'def fast(a):\n    pass\n' }, 'app/u.py', `${guarded(' ImportError:\n    raise SystemExit(1)')}\nfast()\n`), ['fast without a']);
  const modules = extract('app/u.py', 'try:\n    from ._version import version\nexcept ImportError:\n    version = "dev"\nfrom .a import b\n', 'imports').modules;
  assert.deepEqual(modules.map((item) => item.from), ['./a']);
});

test('Python: an import inside a function counts for that function, and is told when a teammate removed the name', async (t) => {
  const files = {
    'shop/cart.py': 'def total():\n    return 1\n\ndef empty():\n    return 0\n',
    'shop/tax.py': 'def rate():\n    return 2\n',
    'shop/view.py': [
      'def show():',
      '    from .cart import total as sum_up',
      '    from . import tax',
      '    return sum_up() + tax.rate()',
      '',
      'def other(total, tax):',
      '    return total + tax.rate',
      '',
      'class Page:',
      '    def body(self):',
      '        import shop.cart as cart',
      '        return cart.empty()',
      '',
    ].join('\n'),
  };
  const py = new CodeGraph();
  py.setUniverse(Object.keys(files));
  for (const [path, source] of Object.entries(files)) py.set(path, extract(path, source));
  assert.deepEqual(py.uses('shop/view.py#show'), ['shop/cart.py#total', 'shop/tax.py#rate']);
  assert.deepEqual(py.uses('shop/view.py#other'), [], 'the name is of that function only');
  assert.deepEqual(py.uses('shop/view.py#Page.body'), ['shop/cart.py#empty']);
  assert.deepEqual(py.usedBy('shop/cart.py#total'), ['shop/view.py#show']);

  const use = (code) => told(t, files, { 'shop/cart.py': 'def amount():\n    return 1\n' }, 'shop/new.py', `${code}\n`);
  assert.deepEqual(await use('def f():\n    from .cart import total\n    return total()'), ['total']);
  assert.deepEqual(await use('class A:\n    def f(self):\n        if self.x:\n            from shop.cart import total as t, amount'), ['total']);
  for (const code of [
    'def f():\n    try:\n        from .cart import total\n    except ImportError:\n        total = None',
    'def f():\n    from .cart import amount',
    'def f():\n    from other.cart import total',
    'def f():\n    from . import cart',
  ]) assert.deepEqual(await use(code), [], code);
});

test("TypeScript: const { load } = await import('./api') inside a function is told when a teammate removed the name (#840)", async (t) => {
  const base = { 'api.ts': 'export function load() { return 1; }\n', 'other.ts': 'export function load() { return 2; }\n' };
  const after = { ...base, 'api.ts': 'export function fetchAll() { return 1; }\n' };
  const use = (code) => told(t, base, after, 'page.ts', `${code}\n`, true);

  for (const code of [
    "export async function page() { const { load } = await import('./api'); return load(); }",
    "class Page { async open() { const { load } = await import('./api'); return load(); } }",
    "const open = async () => { const { load } = await import('./api'); return load(); };",
    "if (ready) { const { load } = await import('./api'); load(); }",
    "test('loads', async () => { const { load } = await import('./api'); load(); });",
    "export async function page() { const { load: get } = await import('./api'); return get(); }",
    "import { load } from './other';\nexport async function page() { const { load: get } = await import('./api'); return load() + get(); }",
  ]) assert.deepEqual(await use(code), ['load'], code);

  // Top-level await import is still reported once
  assert.deepEqual(await use("const { load } = await import('./api');\nexport { load };"), ['load']);

  // Silent where code handles a missing name, uses nested require(), or is out of scope
  for (const code of [
    "export async function page() { const { load = null } = await import('./api'); return load; }",
    "export async function page() { const { load: get = null } = await import('./api'); return get; }",
    "export async function page() { const { load } = await import('./api').catch(() => ({})); return load; }",
    "export async function page() { const { ...all } = await import('./api'); return all; }",
    "export function page() { const { load } = require('./api'); return load(); }",
    "export async function page() { const api = await import('./api'); return api; }",
  ]) assert.deepEqual(await use(code), [], code);

  // Top-level import from './other' and nested await import from './api' stay apart
  const mixed = extract('page.ts', "import { load } from './other';\nexport async function page() { const { load } = await import('./api'); return load(); }\n", 'imports');
  assert.deepEqual(mixed.imports.map((i) => `${i.local}=${i.imported}@${i.from}`), ['load=load@./other', 'import ./api load=load@./api']);
});

test('Python: a name used through its module is told when a teammate removed it', async (t) => {
  const files = {
    'shop/__init__.py': 'from .app import app\nfrom . import views\n',
    'shop/app.py': 'config = 1\n\nclass App:\n    pass\n\napp = App()\n',
    'shop/views.py': 'def index():\n    return 1\n\ndef cart(id):\n    return id\n',
    'shop/models/__init__.py': '',
    'shop/models/loan.py': 'class Loan:\n    due: str\n\ndef find():\n    return 1\n',
  };
  const his = { 'shop/views.py': 'def home():\n    return 1\n\ndef cart(id):\n    return id\n', 'shop/app.py': files['shop/app.py'].replace('config', 'options'), 'shop/models/loan.py': files['shop/models/loan.py'].replaceAll('Loan', 'Rental') };
  const use = (code) => told(t, files, his, 'shop/urls.py', `${code}\n`);
  assert.deepEqual(await use('from . import views\nurls = [path("", views.index), path("cart", views.cart)]'), ['index']);
  assert.deepEqual(await use('import shop.views as v\nv.index()'), ['index']);
  assert.deepEqual(await use('import shop.views\nshop.views.index()'), ['index']);
  assert.deepEqual(await use('from shop.models import loan\ndef f(one: loan.Loan):\n    return loan.find()'), ['Loan']);
  for (const code of [
    'from . import views\ndef f(views):\n    return views.index',
    'from . import views\nviews = make()\nviews.index',
    'from . import views\nif hasattr(views, "index"):\n    views.index()',
    'from . import views\nviews.other()\nrow.views.index',
    'from shop import app\napp.config.update({})\napp.config()',
    'from shop.models.loan import find\nfind.Loan',
    'from other import views\nviews.index',
  ]) assert.deepEqual(await use(code), [], code);
});

test('Python: a renamed member of an enum is told, and only where the class can no longer have it (#899)', async (t) => {
  const body = '    ACTIVE = "active"\n    PAUSED = "paused"\n';
  const status = (base = 'Enum', head = 'from enum import Enum, IntEnum, StrEnum, Flag, IntFlag\nimport enum\n') => `${head}\n\nclass Status(${base}):\n${body}`;
  const renamed = (text) => text.replace('ACTIVE', 'ENABLED');
  const ask = (code, was = status(), now = renamed(was)) =>
    told(t, { 'shop/__init__.py': 'from .status import Status\n', 'shop/status.py': was }, { 'shop/status.py': now }, 'shop/orders.py', `${code.includes('import') ? '' : 'from .status import Status\n'}${code}\n`);

  for (const code of [
    'def is_open(status: Status) -> bool:\n    return status == Status.ACTIVE',
    'print(Status.ACTIVE.value)',
    'def f(status=Status.ACTIVE): pass',
    'from .status import Status as S\nS.ACTIVE',
    'from shop import Status\nStatus.ACTIVE',
  ]) assert.deepEqual(await ask(code), ['Status.ACTIVE'], code);
  for (const code of [
    'Status.PAUSED, Status.__members__, Status.OTHER',
    'def f(Status): return Status.ACTIVE',
    'def f():\n    Status = load()\n    return Status.ACTIVE',
    'def f(all: set[Status]): return all.ACTIVE',
    'if hasattr(Status, "ACTIVE"):\n    Status.ACTIVE',
    'from other import Status\nStatus.ACTIVE',
  ]) assert.deepEqual(await ask(code), [], code);

  for (const base of ['Enum', 'IntEnum', 'StrEnum', 'Flag', 'IntFlag', 'enum.Enum', 'str, Enum', 'int, enum.Enum']) assert.deepEqual(await ask('Status.ACTIVE', status(base)), ['Status.ACTIVE'], base);
  for (const [base, head] of [['E', 'from enum import Enum as E\n'], ['Enum', 'from enum import Enum\nfrom enum import Enum\n'], ['Enum', 'from enum import Enum\nsetattr(Kind, "NEW", 1)\n']]) assert.deepEqual(await ask('Status.ACTIVE', status(base, head)), ['Status.ACTIVE'], head);
  // The class may have it from elsewhere, in both versions.
  for (const was of [
    status('Base'),
    status('Base, Enum'),
    status('Enum, metaclass=Meta'),
    status('Enum', 'from .base import Enum\n'),
    status('Enum', 'from .enum import Enum\n'),
    status('str, Enum', 'from enum import Enum\nfrom .text import str\n'),
    status('StrEnum', 'from enum import Enum\ntry:\n    from enum import StrEnum\nexcept ImportError:\n    class StrEnum(str, Enum): pass\n'),
    status().replace('class', '@enum.unique\nclass'),
    `${status()}    if DEBUG:\n        TRACE = "trace"\n`,
    `${status()}    locals().update(more)\n`,
    `${status()}\nfor name in names:\n    setattr(Status, name, name)\n`,
    `${status()}\nStatus = extend(Status)\n`,
    `${status()}\nStatus.ACTIVE = Status.PAUSED\n`,
  ]) assert.deepEqual(await ask('Status.ACTIVE', was), [], was);
  // It has it in another way now, or no longer says what it has.
  for (const now of [
    `${renamed(status())}    ACTIVE = ENABLED\n`,
    `${renamed(status())}    def ACTIVE(self): return 1\n`,
    `${renamed(status())}    @property\n    def ACTIVE(self): return 1\n`,
    renamed(status('Base, Enum')),
    'from enum import Enum\nStatus = Enum("Status", "ACTIVE PAUSED")\n',
    'from .states import Status\n',
  ]) assert.deepEqual(await ask('Status.ACTIVE', status(), now), [], now);
  assert.deepEqual(await ask('Status.ACTIVE', status('Base, Enum'), renamed(status())), [], 'the version before');
  // `str` has a `title` of its own.
  const titled = status('str, Enum').replace('ACTIVE', 'title');
  assert.deepEqual(await ask('Status.title', titled, titled.replace('title', 'heading')), []);
});

test('Python: an enum member or module name named in a case pattern is told (#1208)', async (t) => {
  const statusWas = 'from enum import Enum\n\nclass Status(Enum):\n    OPEN = "open"\n    DONE = "done"\n';
  const statusNow = statusWas.replace('DONE', 'CLOSED');
  const orderWas = 'LIMIT = 10\nKEEP = 1\n\nclass Status:\n    DONE = "other"\n';
  const orderNow = orderWas.replace('LIMIT', 'MOST');
  const files = {
    'shop/__init__.py': '',
    'shop/status.py': statusWas,
    'shop/order.py': orderWas,
  };
  const his = { 'shop/status.py': statusNow, 'shop/order.py': orderNow };
  const head = 'from .status import Status\nfrom . import order\n';
  const ask = (code, imports = head) => told(t, files, his, 'shop/use.py', `${imports}${code}\n`);
  const wrap = (clause, imports) => ask(`def f(x):\n    match x:\n        case ${clause}:\n            pass`, imports);

  for (const [clause, expected, note, imports] of [
    ['Status.DONE', ['Status.DONE'], 'value pattern'],
    ['Status.DONE | Status.OPEN', ['Status.DONE'], 'union pattern'],
    ['[Status.DONE]', ['Status.DONE'], 'list pattern'],
    ['(Status.DONE,)', ['Status.DONE'], 'tuple pattern'],
    ['{Status.DONE: value}', ['Status.DONE'], 'dict key pattern'],
    ['{"k": Status.DONE}', ['Status.DONE'], 'dict value pattern'],
    ['Box(Status.DONE)', ['Status.DONE'], 'class positional pattern'],
    ['Box(status=Status.DONE)', ['Status.DONE'], 'class keyword pattern'],
    ['Status.DONE as state', ['Status.DONE'], 'as pattern'],
    ['Status.DONE if x == order.LIMIT', ['Status.DONE', 'LIMIT'], 'pattern with guard'],
    ['Status() if x == order.LIMIT', ['LIMIT'], 'class pattern with guarded module name'],
    ['order.LIMIT', ['LIMIT'], 'module-qualified name in pattern'],
    ['S.DONE', ['Status.DONE'], 'aliased enum import', 'from .status import Status as S\n'],
  ]) {
    assert.deepEqual(await wrap(clause, imports), expected, note);
  }

  for (const [clause, note, imports] of [
    ['Status()', 'class pattern'],
    ['done', 'capture pattern'],
    ['_', 'wildcard pattern'],
    ['order.Status.DONE', 'three-part dotted name'],
    ['Status.OPEN', 'unchanged member'],
    ['Status.DONE', 'unrelated import', 'from other import Status\nfrom . import order\n'],
  ]) {
    assert.deepEqual(await wrap(clause, imports), [], note);
  }

  for (const [code, note] of [
    ['pass', 'imports only'],
    ['def f(Status, x):\n    match x:\n        case Status.DONE:\n            pass', 'parameter shadows enum'],
    ['def f(x):\n    Status = load()\n    match x:\n        case Status.DONE:\n            pass', 'assignment shadows enum'],
    ['def f(order, x):\n    match x:\n        case order.LIMIT:\n            pass', 'parameter shadows module'],
  ]) {
    assert.deepEqual(await ask(code), [], note);
  }
});

test('Python: a renamed field of a pydantic model is told, and only where the model can no longer have it (#918)', async (t) => {
  const body = '    total: int\n    note: str = ""\n';
  const order = (base = 'BaseModel', head = 'from pydantic import BaseModel\n') => `${head}\n\nclass Order(${base}):\n${body}`;
  const renamed = (text) => text.replace('total', 'amount');
  const ask = (code, was = order(), now = renamed(was)) =>
    told(t, { 'shop/__init__.py': '', 'shop/order.py': was }, { 'shop/order.py': now }, 'shop/mail.py', `${code.includes('import') ? '' : 'from .order import Order\n'}${code}\n`);

  for (const code of [
    'def line(order: Order) -> str:\n    return f"{order.total} EUR"',
    'def lines(orders: list[Order]) -> list[int]:\n    return [order.total for order in orders]',
    'def lines(orders: list[Order]):\n    for order in orders:\n        print(order.total)',
    'def make() -> int:\n    order = Order(1)\n    return order.total',
    'def make():\n    return Order(total=1)',
  ]) assert.deepEqual(await ask(code), ['Order.total'], code);

  // What the base gives, and untouched fields, are never told.
  for (const code of [
    'def line(order: Order):\n    return order.note, order.model_dump(), order.json()',
    'def line(order: Order):\n    return order.model_validate({})',
  ]) assert.deepEqual(await ask(code), [], code);

  // Import aliases and qualified module imports.
  for (const [base, head] of [
    ['BM', 'from pydantic import BaseModel as BM\n'],
    ['pydantic.BaseModel', 'import pydantic\n'],
    ['pd.BaseModel', 'import pydantic as pd\n'],
    ['BaseModel', 'from pydantic import BaseModel\nfrom pydantic import BaseModel\n'],
  ]) assert.deepEqual(await ask('def line(order: Order): return order.total', order(base, head)), ['Order.total'], head);

  // Safe configuration and non-alias Field() options still tell.
  for (const was of [
    'from pydantic import BaseModel, ConfigDict\n\nclass Order(BaseModel):\n    model_config = ConfigDict(extra="forbid")\n' + body,
    'from pydantic import BaseModel, ConfigDict\n\nclass Order(BaseModel):\n    model_config = ConfigDict(extra="ignore")\n' + body,
    'from pydantic import BaseModel, ConfigDict\n\nclass Order(BaseModel):\n    model_config = ConfigDict(extra=\'forbid\')\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    model_config = dict(extra="forbid")\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    model_config = {"extra": "forbid"}\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    model_config = {"extra": "ignore"}\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    class Config:\n        extra = "forbid"\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    class Config:\n        extra = "ignore"\n' + body,
    'from pydantic import BaseModel, Extra\n\nclass Order(BaseModel):\n    class Config:\n        extra = Extra.forbid\n' + body,
    'from pydantic import BaseModel, Extra\n\nclass Order(BaseModel):\n    class Config:\n        extra = Extra.ignore\n' + body,
    'import pydantic\n\nclass Order(pydantic.BaseModel):\n    class Config:\n        extra = pydantic.Extra.forbid\n' + body,
    'from pydantic import BaseModel, ConfigDict\n\nclass Order(BaseModel):\n    model_config = ConfigDict(frozen=True)\n' + body,
    'from pydantic import BaseModel, Field\n\nclass Order(BaseModel):\n    total: int = Field(default=0, description="alias of sum")\n    note: str = ""\n',
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    class Config:\n        orm_mode = True\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    total: int\n    alias: str = ""\n    extra: str = ""\n',
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    total: int\n    note: str = ""\n    @property\n    def label(self): return self.note\n',
  ]) assert.deepEqual(await ask('def line(order: Order): return order.total', was), ['Order.total'], was);

  // Silent when base is not solely pydantic.BaseModel, decorated, or has aliases / open or unknown extra / alias_generator.
  for (const was of [
    order('Base'),
    order('BaseModel, Mixin'),
    order('Mixin, BaseModel'),
    order('BaseModel, metaclass=Meta'),
    order('BaseModel', 'from .base import BaseModel\n'),
    order('BaseModel', 'from .pydantic import BaseModel\n'),
    order('BaseModel', 'try:\n    from pydantic import BaseModel\nexcept ImportError:\n    class BaseModel: pass\n'),
    order('BaseModel', 'from .base import BaseModel\nfrom pydantic import BaseModel\n'),
    order().replace('class', '@wrap\nclass'),
    'from pydantic import BaseModel, Field\n\nclass Order(BaseModel):\n    total: int = Field(alias="t")\n',
    'from typing import Annotated\nfrom pydantic import BaseModel, Field\n\nclass Order(BaseModel):\n    total: Annotated[int, Field(alias="t")]\n',
    'from pydantic import BaseModel, Field\n\nclass Order(BaseModel):\n    total: int = Field(validation_alias="t")\n',
    'from pydantic import BaseModel, Field\n\nclass Order(BaseModel):\n    total: int = Field(serialization_alias="t")\n',
    'from pydantic import BaseModel, ConfigDict\n\nclass Order(BaseModel):\n    model_config = ConfigDict(extra="allow")\n' + body,
    'from pydantic import BaseModel, ConfigDict\n\nclass Order(BaseModel):\n    model_config = ConfigDict(extra=MODE)\n' + body,
    'from pydantic import BaseModel, ConfigDict\n\nclass Order(BaseModel):\n    model_config = ConfigDict(alias_generator=str)\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    model_config = {"extra": MODE}\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    model_config: dict = {"extra": "allow"}\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    model_config = SHARED_CONFIG\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    model_config = load_config()\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    class Config:\n        extra = "allow"\n' + body,
    'from pydantic import BaseModel, Extra\n\nclass Order(BaseModel):\n    class Config:\n        extra = Extra.allow\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    class Config:\n        extra = MODE\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    class Config:\n        alias_generator = str\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    class Config:\n        fields = {"total": {"alias": "t"}}\n' + body,
    'from pydantic import BaseModel\n\nclass Order(BaseModel):\n    class Config(BaseConfig):\n        pass\n' + body,
    `${order()}\nOrder.model_config = {"extra": "allow"}\n`,
    `${order()}\nOrder = wrap(Order)\n`,
  ]) assert.deepEqual(await ask('def line(order: Order): return order.total', was), [], was);

  // Silent when the renamed version has an alias, extra, or keeps the field as a method or property.
  for (const now of [
    'from pydantic import BaseModel, Field\n\nclass Order(BaseModel):\n    amount: int = Field(alias="total")\n    note: str = ""\n',
    'from typing import Annotated\nfrom pydantic import BaseModel, Field\n\nclass Order(BaseModel):\n    amount: Annotated[int, Field(alias="total")]\n    note: str = ""\n',
    'from pydantic import BaseModel, ConfigDict\n\nclass Order(BaseModel):\n    model_config = ConfigDict(extra="allow")\n    amount: int\n    note: str = ""\n',
    `${renamed(order())}    @property\n    def total(self): return self.amount\n`,
    `${renamed(order())}    def total(self): return self.amount\n`,
    renamed(order('BaseModel, Mixin')),
  ]) assert.deepEqual(await ask('def line(order: Order): return order.total', order(), now), [], now);
  assert.deepEqual(await ask('def line(order: Order): return order.total', order('BaseModel, Mixin'), renamed(order())), [], 'the version before');
});

test('Python: a renamed method of a class is told, and an attribute that it sets on self, and only where the class can no longer have it (#940)', async (t) => {
  const body = `    LIMIT = 3

    def __init__(self, due, note=''):
        self.due = due
        self.note = note

    def renew(self):
        return self.due

    @property
    def late(self):
        return self.due > 1

    @staticmethod
    def parse(text):
        return Loan(text)
`;
  const loan = (head = 'class Loan:', more = '') => `${head}\n${body}${more}`;
  const renamed = (text) => text.replace('def renew', 'def extend').replaceAll('self.due', 'self.end').replace('def late', 'def overdue').replace('def parse', 'def read').replace('LIMIT', 'MOST');
  const local = new LocalGraph({ root: tmpdir() }, graphModule, extract, () => {});
  const ask = (code, was = loan(), now = renamed(was)) => local.removed('loan.py', was, now, extract('use.py', `${code.includes('import') ? '' : 'from .loan import Loan\n'}${code}\n`, 'imports').imports);
  const renew = 'def f(loan: Loan):\n    loan.renew()';
  const due = 'def f(loan: Loan):\n    return loan.due';

  for (const [code, name] of [
    [renew, 'renew'],
    [due, 'due'],
    ['def f(loan: "Loan | None"):\n    return loan.late', 'late'],
    ['loan = Loan(1)\nloan.renew()', 'renew'],
    ['def f(loans: list[Loan]):\n    for loan in loans:\n        loan.renew()', 'renew'],
    ['def f(loans: list[Loan]):\n    return [loan.due for loan in loans]', 'due'],
    ['Loan.parse("a")', 'parse'],
    ['print(Loan.LIMIT)', 'LIMIT'],
    ['from .loan import Loan as L\nL.parse("a")', 'parse'],
    ['import shop.loan as lib\ndef f(loan: lib.Loan):\n    loan.renew()', 'renew'],
    // What it asks there is about another value.
    [`def g(loan):\n    return isinstance(loan, int)\n${renew}`, 'renew'],
    ['def f(loan: Loan):\n    try:\n        loan.renew()\n    except ValueError:\n        pass', 'renew'],
    ['def f(loan: Loan):\n    try:\n        g()\n    except AttributeError:\n        pass\n    loan.renew()', 'renew'],
  ]) assert.deepEqual(ask(code), [`Loan.${name}`], code);
  const files = { 'shop/__init__.py': 'from .loan import Loan\n', 'shop/loan.py': loan() };
  assert.deepEqual(await told(t, files, { 'shop/loan.py': renamed(loan()) }, 'use.py', `from shop import Loan\n${renew}\nLoan.parse("a")\n`), ['Loan.renew', 'Loan.parse'], 'through an index');

  for (const code of [
    'def f(loan: Loan):\n    return loan.note, loan.other, loan.__class__',
    'def f(loan):\n    loan.renew()',
    // The parameter is still called so.
    'Loan(due=1)',
    'def f(loan: Loan):\n    if hasattr(loan, "renew"):\n        loan.renew()',
    'if hasattr(Loan, "renew"):\n    loan = Loan(1)\n    loan.renew()',
    'def f(loan: Loan):\n    if getattr(loan, "renew", None):\n        loan.renew()',
    'def f(loan: Loan):\n    if isinstance(loan, LongLoan):\n        loan.renew()',
    'def f(loan: Loan):\n    setattr(loan, "renew", g)\n    loan.renew()',
    'setattr(Loan, "renew", g)\nloan = Loan(1)\nloan.renew()',
    'def f(loan: Loan):\n    try:\n        loan.renew()\n    except (TypeError, AttributeError):\n        loan.extend()',
    'def f(loan: Loan):\n    with suppress(AttributeError):\n        loan.renew()',
  ]) assert.deepEqual(ask(code), [], code);
  assert.deepEqual(ask('def f(loan: Loan):\n    loan._close()', loan('class Loan:', '    def _close(self): pass\n'), loan()), [], 'its own');

  // The class may have it from elsewhere, in both versions.
  for (const was of [
    loan('class Loan(Base):'),
    loan('class Loan(metaclass=Meta):'),
    loan('@wrap\nclass Loan:'),
    loan('class Loan:', '    def __getattr__(self, name): return 1\n'),
    loan('class Loan:', '    __slots__ = ("due",)\n'),
    loan('class Loan:', '    def load(self, data): self.__dict__.update(data)\n'),
    loan('class Loan:', '    def load(self, data): vars(self).update(data)\n'),
    loan('class Loan:', '    def load(self, data):\n        for key in data: setattr(self, key, 1)\n'),
    loan('class Loan:', '    def turn(self): self.__class__ = LongLoan\n'),
    loan('class Loan:', '    if NEW:\n        def more(self): pass\n'),
    loan('class Loan:', '    for name in names: locals()[name] = 1\n'),
    `${loan()}\nLoan = wrap(Loan)\n`,
    `${loan()}\nfor name in names:\n    setattr(Loan, name, 1)\n`,
    `${loan()}\ndef load(data):\n    loan = Loan(1)\n    loan.__dict__.update(data)\n    return loan\n`,
    `if NEW:\n    from .next import Loan\nelse:\n${loan().replace(/^/gm, '    ')}`,
  ]) for (const code of [renew, due]) assert.deepEqual(ask(code, was), [], was);
  // Others in the file do that to themselves.
  assert.deepEqual(ask(renew, `${loan()}\nclass Bag:\n    def load(self, key):\n        setattr(self, key, 1)\n        self.renew = 1\n`), ['Loan.renew']);

  // It has it in another way now, or no longer says what it has.
  const now = renamed(loan());
  for (const text of [
    `${now}\n    renew = extend\n    due = property(extend)\n`,
    `${now}\n    def renew(self): pass\n    @functools.cached_property\n    def due(self): return 1\n`,
    `${now}\n    def open(self):\n        self.renew, self.due = 1, 2\n`,
    `${now}\n    def open(self):\n        with self.lock as self.due: self.renew()\n`,
    `${now}\n    @classmethod\n    def patch(cls):\n        cls.renew = cls.due = cls.extend\n`,
    `${now}\ndef patch():\n    Loan.renew = Loan.extend\n    Loan.due = None\n`,
    `${now}\ndef make():\n    loan = Loan(1)\n    loan.renew = loan.due = None\n    return loan\n`,
    `${now}\nalias(Loan, "renew", "extend")\nalias(Loan, 'due', 'end')\n`,
    now.replace('Loan:', 'Loan(Base):'),
    'from .loans import Loan\n',
    'Loan = make()\n',
  ]) for (const code of [renew, due]) assert.deepEqual(ask(code, loan(), text), [], text);
  // Only used on self, as in a mixin: it never said that it has it.
  const mixin = 'class Loan:\n    def at(self):\n        return self.clock\n';
  assert.deepEqual(ask('def f(loan: Loan):\n    return loan.clock', mixin, mixin.replace('clock', 'time')), []);
  // As before: of these only the fields and the members.
  for (const head of ['@dataclass\nclass Loan:\n    day: int', 'from pydantic import BaseModel\nclass Loan(BaseModel):\n    day: int', 'from enum import Enum\nclass Loan(Enum):\n    DAY = 1']) {
    const was = `${head}\n    def renew(self): pass\n`;
    assert.deepEqual(ask(renew, was), [], head);
  }
});

test('Python: what is in a class is told also when its file has an `import *` or a `__getattr__`, a name that is gone is not (#1033)', () => {
  const body = `from dataclasses import dataclass
from enum import Enum
from pydantic import BaseModel
OPEN

class Status(Enum):
    PAID = 1

class Order:
    def __init__(self):
        self.due = 1

    def total(self):
        return 1

@dataclass
class Line:
    price: int

class Mail(BaseModel):
    subject: str

def send(a, b): pass
`;
  const star = body.replace('OPEN', 'from .base import *');
  const renamed = (text) => text.replaceAll(/\b(PAID|due|total|price|subject)\b/g, '$1_2');
  const local = new LocalGraph({ root: tmpdir() }, graphModule, extract, () => {});
  const use = `from .shop import Status, Order, Line, Mail, send
def f(order: Order, line: Line, mail: Mail):
    return Status.PAID, order.total(), order.due, line.price, mail.subject, send(1, b=2)
`;
  const ask = (was, now = renamed(was), code = use) => local.removed('shop.py', was, now, extract('use.py', code, 'imports').imports);
  const all = ['Status.PAID', 'Order.total', 'Order.due', 'Line.price', 'Mail.subject'];
  for (const text of [
    star,
    body.replace('OPEN', 'try:\n    from .fast import *\nexcept ImportError:\n    from .slow import *'),
    body.replace('OPEN', 'def __getattr__(name): raise AttributeError(name)'),
    body.replace('OPEN', '__getattr__ = partial(deprecated, module_globals=globals())'),
    `${body.replace('OPEN', '')}\ndef __getattr__(name): raise AttributeError(name)\n`,
  ]) {
    assert.deepEqual(ask(text), all, text);
    // What is gone from the file itself may come from elsewhere, and with it all that is in it.
    assert.deepEqual(ask(text, text.replaceAll(/\b(Status|Order|Line|Mail|send)\b/g, '$1_2')), [], 'the class');
    for (const now of [text, `${text}\nclass More: pass\n`, text.replace('send(a, b)', 'send(a)')]) assert.deepEqual(ask(text, now), [], 'still there, or no class');
  }
  assert.deepEqual(ask(star, renamed(star), 'from .shop import Status, Order, Line\nStatus.OTHER, Order.other, Line(other=1)\n'), []);

  // Each class may be another one by the end of the file, before or after his change.
  for (const text of [
    `${body.replace('OPEN', '')}\nfrom .base import *\n`,
    `${body.replace('OPEN', '')}\ntry:\n    from .fast import *\nexcept ImportError:\n    pass\n`,
    `${star}\nStatus = Order = Line = Mail = make()\n`,
    `${star}\nfrom .next import Status, Order, Line, Mail\n`,
    `${star}\ndel Status, Order, Line, Mail\n`,
    `${star}\nif OLD:\n    del Status\n    del (Order, Line)\n    del Mail\n`,
    star.replace(/^(@dataclass\n)?class .*\n( .*\n|\n)+/gm, (text) => `if NEW:\n${text.replace(/^(?=.)/gm, '    ')}`),
    `${star}\nfor name in names:\n    globals()[name] = make(name)\n`,
    `${star}\nglobals()["Status"] = make()\n`,
    `${star}\nglobals().update(more)\n`,
    `${star}\nfor name in names:\n    setattr(sys.modules[__name__], name, make(name))\n`,
    `${star}\nhere = sys.modules[__name__]\nsetattr(here, "Status", make())\n`,
  ]) for (const [was, now] of [[text, renamed(text)], [star, renamed(text)], [text, renamed(star)]]) assert.deepEqual(ask(was, now), [], text);
  // Its base may be one that the star brings.
  const bases = body.replace(/^from .*\n/gm, '').replace('OPEN', 'from .base import *').replace('class Order:', 'class Order(Base):').replace('@dataclass\nclass Line:', 'class Line(Base):');
  assert.deepEqual(ask(bases), []);
});

test('TypeScript: what is in a type is told also when its file has an `export *`, and a name that is gone unless it may come from there (#1033)', async (t) => {
  const shop = "export * from './base';\nexport enum Status { Paid }\nexport class Cart { total() { return 1; } }\nexport interface Line { price: number }\n";
  const use = "import { Status, Cart, Line } from './shop';\nexport const f = (cart: Cart, line: Line) => [Status.Paid, cart.total(), line.price];\nexport const line: Line = { price: 1 };\n";
  const ask = (now, base = 'export const a = 1;\n') => told(t, { 'base.ts': 'export const a = 1;\n', 'shop.ts': shop }, { 'shop.ts': now, 'base.ts': base }, 'use.ts', use);
  assert.deepEqual((await ask(shop.replace('Paid', 'Settled').replace('total', 'sum').replace('price:', 'cost?:'))).sort(), ['Cart.total', 'Line.price', 'Status.Paid']);
  assert.deepEqual(await ask(shop), []);
  for (const now of [shop.replaceAll(/\b(Status|Cart|Line)\b/g, '$1s'), "export * from './base';\n"]) assert.deepEqual(await ask(now), ['Status', 'Cart', 'Line'], now);
  assert.deepEqual(await ask("export * from './base';\n", shop.replace(/^.*\n/, '').replace('enum Status', 'enum State')), ['Status']);
  for (const more of ["export * from 'some-package';\n", "export * from './not-here';\n", 'exports.more = 1;\n']) assert.deepEqual(await ask(`export * from './base';\n${more}`), [], more);
});

test('TypeScript, JavaScript: a lone & in the text of a component, or `export type *`, does not hide the file', async (t) => {
  const page = (jsx) => `import { Row } from './Row';\nimport type { A, B } from './Row';\ntype Both = A & B;\nexport function Page() {\n  return n > 0 && ${jsx};\n}\nexport const last = () => <Row />;\n`;
  const files = { 'Row.tsx': 'export const Row = () => <p>Terms & conditions</p>;\n' };
  const his = { 'Row.tsx': 'export const Line = () => <p>Terms & conditions</p>;\n' };
  for (const jsx of ['<p>Terms & conditions, R&D &amp; more</p>', '<a href="/list?by=name&up=1" title="Q&A">all</a>', "<a href='?a=1&b=2' />"]) {
    assert.deepEqual(extract('Page.jsx', page(jsx)).symbols.map((symbol) => symbol.name), ['Both', 'Page', 'last'], jsx);
    assert.deepEqual(await told(t, files, his, 'Page.tsx', page(jsx)), ['Row'], jsx);
  }
  assert.equal(extract('Page.tsx', page('<p>Terms & conditions'), 'imports'), null, 'half-written');
  const index = extract('index.ts', "export type * from './types';\nexport type * as ui from './ui';\nexport * from './lib';\n", 'exports');
  assert.deepEqual(index.reexports.map((item) => `${item.exported} ${item.from}`), ['* ./types', 'ui ./ui', '* ./lib']);
});

test('TypeScript: a type in front of a backtick, or that of a module in front of a call, does not hide the file', async (t) => {
  const files = { 'theme.ts': 'export const space = (n: number) => n;\nexport interface User { id: number }\n' };
  const his = { 'theme.ts': 'export const spacing = (n: number) => n;\nexport interface Person { id: number }\n' };
  const tab = (type) => `import { space } from './theme';\n\nexport const Tab = styled.button<${type}>\`\n  padding: \${space(2)};\n  opacity: \${({ $active }) => ($active ? 1 : 0.6)};\n\`;\nexport const last = () => space(1);\n`;
  /** What it declares; nothing when the file counts as half-written. */
  const symbols = (path, code) => extract(path, code, 'imports') && extract(path, code).symbols;
  for (const ext of ['ts', 'tsx']) {
    for (const type of ['TabProps', '{ $active?: boolean }', '{\n  $active?: boolean; // it\'s "on" >\n  kind: \'>\' | "<";\n  on: (a: string[]) => void;\n}', 'Props & { a: 1 }', '{}', 'string[], [1, 2]']) {
      const code = tab(type);
      const line = code.split('\n').indexOf('export const last = () => space(1);') + 1;
      assert.deepEqual(symbols(`Tab.${ext}`, code)?.map((symbol) => [symbol.name, symbol.startLine, symbol.endLine]), [['Tab', 3, line - 1], ['last', line, line]], type);
      assert.deepEqual(await told(t, files, his, `Tab.${ext}`, code), ['space'], type);
    }
    // What stands between `<` and `>` is used.
    for (const type of ['User[]', '{ of: User[]; by: Map<string, User> }', "Pick<User, 'id'>[]", '[User, string]', '(user: User) => void']) {
      const code = `import type { User } from './theme';\nexport const all = () => sql<${type}>\`select \${1}\`.execute();\n`;
      assert.deepEqual(await told(t, files, his, `all.${ext}`, code), ['User'], type);
      const all = symbols(`all.${ext}`, code.replace('{ User }', '* as theme').replaceAll('User', 'theme.User'));
      assert(all?.[0].memberRefs.includes('theme.User'), `theme. ${type}`);
    }
    // Beside one: an arrow function that returns a text, a comparison, a component inside the text of another.
    const beside = `import { space } from './theme';\nexport const a = (x) => \`a\${x}\`;\nexport const b = (x: number[]): Array<string> => \`b\`;\nexport const less = (n: number) => n < space(1) && n > 0;\nexport const B = styled.div<{ a: 1 }>\`\n  \${css<{ b: User[] }>\`x\`}\n\`;\nexport const last = 1;\n`;
    assert.deepEqual(symbols(`beside.${ext}`, beside)?.map((symbol) => `${symbol.name} ${symbol.startLine}`), ['a 2', 'b 3', 'less 4', 'B 5', 'last 8'], ext);
    assert(extract(`beside.${ext}`, beside).symbols.find((symbol) => symbol.name === 'B').refs.includes('User'));
    for (const type of ["typeof import('./theme')", "import('./theme').User", "\n  typeof import('./theme'),\n  string\n"]) {
      const mock = `vi.mock('./theme', async (importOriginal) => ({\n  ...(await importOriginal<${type}>()),\n  save: vi.fn(),\n}));\nexport const after = 1;\n`;
      const read = extract(`a.test.${ext}`, mock, 'imports');
      assert.equal(symbols(`a.test.${ext}`, mock)?.find((symbol) => symbol.name === 'after')?.startLine, mock.split('\n').length - 1, type);
      assert(read.modules.some((item) => item.from === './theme'), type);
    }
    for (const half of ['styled.div<{ a: }>`x`', 'styled.div<{ a: 1 }>`x', 'styled.div<{ a: 1 >`x`', 'styled.div<>`x`', 'sql<User[]>`x`; const', "f<typeof import('./theme')>("]) assert.equal(extract(`half.${ext}`, `export const a = ${half}`, 'imports'), null, half);
  }
  const page = 'export const Page = () => <p title="a">`code` is <b>`b`</b> or<i className="c">`d`</i></p>;\nexport const T = styled.p<{ a: 1 }>`x`;\n';
  assert.deepEqual(symbols('Page.tsx', page)?.map((symbol) => symbol.name), ['Page', 'T']);
});

test('TypeScript: one optional element in a tuple type argument does not hide the file (#1241)', () => {
  const sample = (args, call = 'f') => `import type { Order } from './orders';\ndeclare function f<T>(): void;\nconst x = ${call}<${args}>();\n`;
  for (const ext of ['ts', 'tsx']) {
    for (const args of ['[string?]', '[(string)?]', '[Order?]', '[string]', '[string, string?]', '[string?, string?]']) {
      assert(extract(`sample.${ext}`, sample(args), 'imports'), `${ext} ${args}`);
    }
    const info = extract(`sample.${ext}`, sample('[Order?]'));
    assert.deepEqual(info.symbols.map((symbol) => [symbol.name, symbol.startLine, symbol.endLine]), [['f', 2, 2], ['x', 3, 3]]);
    assert.deepEqual(info.symbols.find((symbol) => symbol.name === 'x').refs, ['f', 'Order']);
  }

  const temporal = "import * as wf from '@temporalio/workflow';\nconst aaSignal = wf.defineSignal<[string?]>('aaSignal');\n";
  assert(extract('signals.ts', temporal, 'imports'));
  assert.deepEqual(extract('signals.ts', temporal).symbols.map((symbol) => symbol.name), ['aaSignal']);

  const edges = extract(
    'edges.ts',
    "declare function f<T>(): void;\n" +
      "const x = f<[/* lead */ Order /* tail */ ?]>();\n" +
      "const s = 'f<[string?]>()';\n" +
      "const r = /f<[string?]>()/;\n" +
      "const y = a < b ? 1 : 2;\n" +
      'const t = `prefix ${f<[string?]>()} suffix`;\n' +
      'const u = `literal f<[string?]>()`;\n' +
      'const n = f<Map<string, [Order?]>>();\n' +
      'const deep = outer<[[string?]]>();\n' +
      'const spaced = f<[string?]>\n  ();\n',
  );
  const refs = Object.fromEntries(edges.symbols.map((symbol) => [symbol.name, symbol.refs]));
  assert.deepEqual(refs, {
    f: ['T'],
    x: ['f', 'Order'],
    s: [],
    r: [],
    y: ['a', 'b'],
    t: ['f'],
    u: [],
    n: ['f', 'Map', 'Order'],
    deep: ['outer'],
    spaced: ['f'],
  });
  assert.deepEqual(edges.symbols.find((symbol) => symbol.name === 'spaced').startLine, 10);
  assert.deepEqual(edges.symbols.find((symbol) => symbol.name === 'spaced').endLine, 11);

  assert.equal(extract('half.ts', 'const x = f<[string?]>();\nexport function broken(', 'imports'), null);
});

test('TypeScript, JavaScript: a variable, parameter or property called using does not hide the file (#876)', async (t) => {
  const files = { 'theme.ts': 'export const space = (n: number) => n;\n' };
  const his = { 'theme.ts': 'export const spacing = (n: number) => n;\n' };
  const forms = [
    'const using: string[] = [];',
    "using.push('a');",
    '[...using];',
    'f(using);',
    'using = [];',
    'const x = using.length;',
    'function g() { return using; }',
    'if (using) f();',
    'function h(using) { return using; }',
    'using file = open();',
    'await using file = open();',
    'for (using x of y) {}',
    'for (await using x of y) {}',
    'const o = { using: 1 }; a.using; const usingCache = 1;',
    '// using\n/* using */\nconst s = "using"; const tpl = `using ${using.length}`;',
  ];
  for (const ext of ['ts', 'tsx', 'js', 'mjs']) {
    for (const line of forms) {
      if (ext === 'js' || ext === 'mjs') {
        if (line.includes(': string[]')) continue;
      }
      const code = `import { space } from './theme';\n${line}\nexport const after = () => space(1);\n`;
      const read = extract(`file.${ext}`, code, 'imports');
      assert(read, `${ext}: ${line}`);
    }
    const both = `import { space } from './theme';\nconst using = [];\nusing.push('a');\nusing file = open();\nawait using handle = open();\nfor (using item of items) {}\nexport const after = () => space(1);\n`;
    assert.deepEqual(await told(t, files, his, `both.${ext}`, both), ['space'], ext);
  }
  // After a comma it is the variable between `(` and `[`, and a name between braces.
  for (const line of [
    'f(a, using, b);',
    '[a, using, b];',
    'function g(a, using, b) {}',
    'const h = (a: string, using: string) => 1;',
    'using(1);',
    'function k() { f(); using(1); }',
    'const s = `${f(a, using)} using`; f({ using, b });',
    'const { b, using } = x;',
    'class A { a = 1; using(n: number) {} }',
    'const open = /[(]/; f({ using, b });',
  ]) {
    assert(extract('list.ts', `import { space } from './theme';\n${line}\nexport const after = () => space(1);\n`, 'imports'), line);
  }
  const names = extract('names.ts', "import { using } from './a';\nexport { using };\nexport interface Row { id: number; using?: string }\n", 'exports');
  assert(names?.namedExports?.has('using') && names.namedExports.get('Row')?.has('using'), 'the names stay');
  const exported = extract('fn.ts', 'export function using() {}\n', 'exports');
  assert(exported?.namedExports?.has('using'));
  assert(exported?.symbols.some((symbol) => symbol.name === 'using' && symbol.exported));
  assert.equal(extract('half.ts', 'using.push("a");\nexport function broken(', 'imports'), null);
});

test('TypeScript: a prop called using is there under its own name, also in a file with a variable of that name (#876)', async (t) => {
  const row = (props) => ({ 'Row.tsx': `export function Row({ title, using }: { title: string; ${props} }) { return title + using; }\n` });
  for (const variable of ['', 'export const f = (using: string[]) => using.length;\n']) {
    const use = (his, tag) => told(t, row('using?: string'), row(his), 'List.tsx', `import { Row } from './Row';\n${variable}export const list = (b: string, a: {}) => ${tag};\n`);
    for (const given of ['using="b"', 'using={b}', 'using = {b}', 'using', 'id="1" using={b} key={b}']) {
      assert.deepEqual(await use('using: string', `<Row title="a" ${given} />`), [], variable + given);
      assert.deepEqual(await use('using: string', `<Row title="a" ${given}>b</Row>`), [], variable + given);
      assert.deepEqual(await use('using?: string; size: number', `<Row title="a" ${given} />`), ['Row without size'], variable + given);
    }
    assert.deepEqual(await use('using: string', '<Row title="a" />'), ['Row without using'], variable);
    assert.deepEqual(await use('using: string', '<Row title="a" {...a} />'), [], variable);
  }
});

test('TypeScript: a line that starts with <T>, after one without a semicolon, does not hide the file (#867)', async (t) => {
  /** An interface and a type with these two lines, and what comes after them. */
  const get = (first, second, between = '\n  ') => `import type { Row } from './row'\n\nexport interface Get {\n  ${first}${between}${second}\n}\n\nexport type Load = Row & {\n  of: {\n    ${first}${between}  ${second}\n  }\n}\n\nexport const timeout = 1000\n`;
  const first = '(key: string): Promise<string>';
  const second = '<T>(key: string, parse: (text: string) => T): Promise<T>';
  /** What it declares; nothing when the file counts as half-written. */
  const symbols = (path, code) => extract(path, code, 'imports') && extract(path, code).symbols.map((symbol) => `${symbol.name} ${symbol.startLine}`);
  for (const ext of ['ts', 'tsx']) {
    /** The same as with a semicolon between the two. */
    const same = (one, two, between = '\n  ') => {
      const [without, withOne] = [get(one, two, between), get(`${one};`, two, between)].map((code) => extract(`get.${ext}`, code, 'imports') && extract(`get.${ext}`, code));
      assert(withOne, `${ext} with a semicolon: ${one}${between}${two}`);
      assert.deepEqual(without, withOne, `${ext} ${one}${between}${two}`);
    };
    for (const end of ['Row', 'void', 'Promise<string>', 'Row[]', "Row['id']", '{ of: Row }', '(Row | null)', "'a>'", '`a${string}`', '1', '() => void', 'string // it\'s "on" {', 'string /* < */']) same(`(key: string): ${end}`, second);
    same('of: Row', second);
    same('new (key: string): Row', second);
    same(first, `${second}\n  <K>(key: K): K\n  <K, V>(key: K, value: V): V`);
    for (const start of ['<T extends Row<string>, K = string>', "<\n    T extends Row<'>'>, // one, >\n    K = (key: string) => Row,\n  >", '<T> /* any */ ', '<T> // any\n  ']) same(first, `${start}(key: string): T`);
    for (const between of ['\n\n  ', '\r\n  ', '\n\t', '\n  // one <\n  ', '\n  /* one\n     { two */\n  ', '\n  /* one */ ', ' // one\n', ' \n', '\n/* one */\n', '\n/* one */']) same(first, second, between);
    // Beside one where no type ends before the `<`, or a `,` ends it.
    for (const on of ['of:\n  <T>(key: T) => T', 'of: (key: string) =>\n  <T>(key: T) => T', 'of: Row |\n  (<T>(key: T) => T)', 'of: Row extends\n  <T>(key: T) => T ? 1 : 2', 'of\n  <T>(key: T): T', 'of?\n  <T>(key: T): T', 'new\n  <T>(key: T): Row', '<T>(key: T): T', 'of: Row,\n  <T>(key: T): T'])
      assert(extract(`on.${ext}`, get(on, `${first}\n  ${second}`), 'imports'), `${ext} ${on}`);
    // And what is no type, which comes after one.
    const after = `type Row = A & B\nconst a = {\n  b: c\n  <T>(d),\n}\ntype Of<T = { a: 1 }> = T\nfoo({\n  b: c\n  <T>(d),\n})\nexport const last = () => (a) < (b)\n`;
    assert.deepEqual(symbols(`after.${ext}`, `${get(first, second)}${after}`), symbols(`after.${ext}`, `${get(`${first};`, second)}${after}`), ext);
    for (const half of [`${second.slice(0, -3)}<`, '<T', '<T>', '<T>(key: string', '<>(key: string): T', '<T,,>(key: string): T', '<string>', `${second}\n  of: {`]) assert.equal(extract(`half.${ext}`, get(first, half), 'imports'), null, `${ext} ${half}`);
    // A teammate renames what is beside it, and what it names.
    const files = { [`get.${ext}`]: get(first, '<T extends Row>(key: T): T'), 'row.ts': 'export interface Row { id: number }\n' };
    const his = { [`get.${ext}`]: files[`get.${ext}`].replace('timeout', 'limit'), 'row.ts': 'export interface Line { id: number }\n' };
    assert.deepEqual(await told(t, files, his, 'use.ts', "import { timeout } from './get'\nexport const twice = timeout * 2\n"), ['timeout']);
    assert.deepEqual(await told(t, files, his, `get.${ext}`, files[`get.${ext}`]), ['Row']);
  }
  const page = (text) => `type Props = { of: string }\nexport const Page = ({ of }: Props) => (\n  <p title="a&b">\n    The interface of {of}${text}\n    <b>(one)</b> it's\n    {of &&\n      <b>(two)</b>}\n    <b>(three)</b>\n  </p>\n)\nexport const last = 1\n`;
  for (const text of ['', ' & type a = {of}']) assert.deepEqual(symbols('Page.tsx', page(text)), ['Props 1', 'Page 2', 'last 11'], text);
  // One pass: a pattern that looks back over what stands before a `<` takes minutes here.
  const before = process.cpuUsage();
  for (const long of ['/', ' ', '/ ', "\\'", '`', '<', '\n', '\n<', '{\n<', 'type '])
    for (const start of ['', 'export interface Get {\n  (key: string): string']) extract('long.ts', `let broken = ;\n${start}${long.repeat(100_000 / long.length)}\n  <T>(key: T): T\n}\n`, 'imports');
  // The fix is a single pass (about a second); the pattern it replaced took minutes. A slow machine takes seven (#1105).
  assert(process.cpuUsage(before).user < 15e6, `${process.cpuUsage(before).user / 1000} ms`);
});

test("TypeScript: what follows import('./row').Row in a type does not hide the file (#844)", async (t) => {
  const page = (type) => `import type { Item, Key } from './row';\nimport { total } from './money';\n\nexport function page(rows: ${type}, more = total) {\n  return (await import('./list')).list[0] ?? import('./more').then((m) => m.rows[0]);\n}\nexport const last = 1;\n`;
  const types = {
    "import('./a').Row[]": [],
    "import('./a').Row[][]": [],
    'import("./a").Row[\'id\'][]': [],
    "import('./a').Row[Key]": ['Key'],
    "import('./a').Page<string>": [],
    "import('./a').Page<Item, Key>[]": ['Item', 'Key'],
    "import('./a').Page<import('./b').Page<{ of: Item }>, (key: Key) => '>'>": ['Item', 'Key'],
    "import('./a').ui.Page<\n  Item, // one, >\n  Map<string, Key>\n>": ['Item', 'Key'],
    "keyof import('./a').Row": [],
    "readonly import('./a').Row[]": [],
    "Promise<import('./a').Row[]> | import('./a').P<Item>['id']": ['Item'],
  };
  for (const ext of ['ts', 'tsx']) {
    for (const [type, used] of Object.entries(types)) {
      const code = page(type);
      const read = extract(`page.${ext}`, code, 'imports');
      assert(read, `${ext} ${type}`);
      for (const from of ['./a', './list', './more']) assert(read.modules.some((item) => item.from === from), `${type} ${from}`);
      const { symbols } = extract(`page.${ext}`, code);
      const end = code.split('\n').length - 2;
      assert.deepEqual(symbols.map((symbol) => [symbol.name, symbol.startLine, symbol.endLine]), [['page', 4, end], ['last', end + 1, end + 1]], type);
      assert.deepEqual(symbols[0].refs.filter((ref) => /^(Item|Key)$/.test(ref)).sort(), used, type);
    }
    // Of the file that has such a type, and of what it takes from another.
    const files = { [`page.${ext}`]: page("import('./a').Page<Item>[]"), 'money.ts': 'export const total = 1;\n' };
    const his = { [`page.${ext}`]: files[`page.${ext}`].replace('function page', 'function list'), 'money.ts': 'export const sum = 1;\n' };
    assert.deepEqual(await told(t, files, his, 'use.ts', "import { page } from './page';\npage([]);\n"), ['page']);
    assert.deepEqual(await told(t, files, his, `page.${ext}`, files[`page.${ext}`]), ['total']);
    for (const half of ['Row[', "Row['id'", 'Row<Item', 'Row<Item)', 'Row<Item]', 'Row<>', 'Row<Item, >', 'Row<\n  Item\n  Key\n>', 'Row<Map<Item, >>', 'Row<{ of: }>', 'Row<(Item>)'])
      assert.equal(extract(`half.${ext}`, `export let rows: import('./a').${half};\n`, 'imports'), null, half);
  }
  // One pass, however deep: with one that starts again at each, this takes longer than anybody waits.
  const before = process.cpuUsage();
  for (const [open, close] of [["import('./a').B<", '>'], ["import('./a').B<1 2, ", '>'], ["import('./a').B<", ''], ["import('./a').B[", ''], ['[', ''], [' ', '']])
    extract('deep.ts', `let broken = ;\nlet a: import('./a').B${open.repeat(1000)}C${close.repeat(1000)};\n`, 'imports');
  assert(process.cpuUsage(before).user < 2e6, `${process.cpuUsage(before).user / 1000} ms`);
});

test('the graph keeps the names of a file in memory, not its text', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-heap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 40; i++) writeFileSync(join(root, `m${i}.ts`), `/* ${'x'.repeat(400_000)} */\nexport function aNameThatIsNotShort${i}() {}\n`);
  execFileSync('git', ['init', '-q'], { cwd: root });
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc');
  const graph = new LocalGraph({ root }, graphModule, extract, () => {});
  gc();
  const before = process.memoryUsage().heapUsed;
  await graph.sync();
  while (graph.progress.indexing) await new Promise((done) => setTimeout(done, 5));
  gc();
  assert(graph.code.symbol('m7.ts#aNameThatIsNotShort7'));
  const grown = (process.memoryUsage().heapUsed - before) / 1e6;
  assert(grown < 5, `${grown.toFixed(1)} MB for 40 names`);
});

test('while files are still to be read, no name is called gone that one of them may have, and no type is taken for one of the same name', async (t) => {
  const price = 'namespace Shop;\npublic class Price {\n  public int N;\n  public int Doubled() { return N * 2; }\n}\n';
  const order = 'using Far;\nnamespace Shop;\nclass Order {\n  int Total(Price p) { return p.Doubled(); }\n  int Vat() { return Tax.Of(); }\n}\n';
  const tax = (space) => `namespace ${space};\npublic class Tax {\n  public static int Of() { return 1; }\n}\n`;
  const stock = 'pub struct Stock;\nimpl Stock {\n    pub fn total(&self) -> i32 { 1 }\n}\n';
  const shop = 'use crate::stock::Stock;\npub fn all(stock: &Stock) -> i32 { Stock::total(stock) }\n';
  const files = {
    'Order.cs': order, 'Price.cs': price, 'Far.cs': tax('Far'), 'Near.cs': tax('Shop'),
    'Extra.cs': 'namespace Shop;\npublic static class Extra {\n  public static int Doubled(this Price p) { return p.N * 2; }\n}\n',
    'src/lib.rs': 'pub mod stock;\npub mod shop;\npub mod extra;\n', 'src/stock.rs': stock, 'src/shop.rs': shop,
    'src/extra.rs': 'use crate::stock::Stock;\nimpl Stock {\n    pub fn total(&self) -> i32 { 2 }\n}\n',
  };
  const gone = (graph) => [['Order.cs', order, 'Price.cs', 'Price.Doubled', /  public int Doubled.*\n/], ['src/shop.rs', shop, 'src/stock.rs', 'Stock.total', /    pub fn total.*\n/]].flatMap(([path, text, source, name, line]) =>
    graph.settled(path, text, source, [name], graph.imports(path, text).get(source) ?? [], new Map([[source, files[source].replace(line, '')]]), new Set()));
  const uses = (graph) => graph.relations('Order.cs', ['Order.Vat']).flatMap((relation) => [...relation.uses].map((id) => id.split('#')[0]));
  for (const without of [[], ['Extra.cs', 'src/extra.rs']]) {
    const root = mkdtempSync(join(tmpdir(), 'coop-part-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'src'));
    for (const [file, text] of Object.entries(files)) if (!without.includes(file)) writeFileSync(join(root, file), text);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const graph = new LocalGraph({ root }, graphModule, extract, () => {});
    await graph.sync();
    // The rest is read from the next turn of the event loop on.
    for (const path of ['Order.cs', 'Price.cs', 'Far.cs', 'src/shop.rs', 'src/stock.rs']) graph.refresh(path);
    assert.deepEqual([gone(graph), uses(graph)], [[], []]);
    assert.ok(graph.progress.indexing && graph.progress.indexed < graph.progress.total, 'coop status and coop graph say that it is still reading');
    while (!graph.complete) await new Promise((done) => setTimeout(done, 5));
    assert.deepEqual([gone(graph), uses(graph)], [without.length ? ['Price.Doubled', 'Stock.total'] : [], ['Near.cs']]);
  }
});

test('what an edit is about is read before the rest: its file, those it imports, then the others, for no longer than it may take', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-first-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = { 'order.ts': "import { price } from './index';\nexport const total = () => price;\n", 'index.ts': "export * from './price';\n", 'price.ts': 'export const price = 1;\n', 'z.ts': 'export const z = 1;\n' };
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [until, first] of [[Date.now() + 60_000, ['order.ts', 'index.ts', 'price.ts']], [0, ['order.ts']]]) {
    const graph = new LocalGraph({ root }, graphModule, extract, () => {});
    await graph.sync();
    const read = [];
    graph.refresh = (path) => (read.push(path), LocalGraph.prototype.refresh.call(graph, path));
    await graph.readFirst(['order.ts'], ['price.ts', '../elsewhere.ts', 'README.md'], until);
    assert.deepEqual(read, first);
    assert.deepEqual([...graph.relations('order.ts', ['total'])[0].uses], until ? ['price.ts#price'] : ['index.ts']);
  }
});

test('past the number of files that are read, an import still leads to the file it names (#1074)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-many-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  // In git's index only: they take every place, and there is nothing to read.
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: '' }).toString().trim();
  execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: Array.from({ length: 8000 }, (_, i) => `100644 ${blob}\ta/f${i}.ts\n`).join('') });
  mkdirSync(join(root, 'z'));
  const use = "import { price } from './price';\nexport const total = () => price;\n";
  writeFileSync(join(root, 'z/price.ts'), 'export const price = 1;\n');
  writeFileSync(join(root, 'z/use.ts'), use);
  // git lists what it does not track first.
  execFileSync('git', ['add', 'z'], { cwd: root });
  const graph = new LocalGraph({ root }, graphModule, extract, () => {});
  const sync = async () => {
    await graph.sync();
    while (graph.progress.indexing) await new Promise((done) => setTimeout(done, 5));
  };
  await sync();
  assert.equal(graph.progress.leftOut, 2);
  assert.equal(graph.code.has('z/price.ts'), false);
  const uses = graph.imports('z/use.ts', use).get('z/price.ts');
  assert.deepEqual(graph.removed('z/price.ts', 'export const price = 1;\n', 'export const cost = 1;\n', uses), ['price']);
  assert.deepEqual([...graph.lost('z/use.ts', use, new Set(['z/price.ts']), ['z/price.ts'])], ['z/price.ts']);
  // One that was read because it was edited is not kept as it was then.
  graph.refresh('z/price.ts');
  assert(graph.code.symbol('z/price.ts#price'));
  writeFileSync(join(root, 'z/price.ts'), 'export const cost = 1;\n');
  await sync();
  assert.equal(graph.code.symbol('z/price.ts#price'), null);
});

test('a file that is again as it was before its last change, as after a switch of branch and back, is not parsed again (#1081)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-again-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const [one, two] = ['export const one = 1;\n', 'export const two = 2;\n'];
  const parsed = [];
  let loaded = false;
  const loadGrammars = async () => {
    const first = !loaded;
    loaded = true;
    return first;
  };
  const graph = new LocalGraph({ root }, { ...graphModule, loadGrammars }, (path, text) => (parsed.push(text), loaded ? extract(path, text) : null), () => {});
  // A time of its own for each, as a switch of branch gives them.
  const names = (text, at) => {
    writeFileSync(join(root, 'a.ts'), text);
    utimesSync(join(root, 'a.ts'), at, at);
    graph.refresh('a.ts');
    return graph.code.file('a.ts')?.symbols.map((symbol) => symbol.name);
  };
  assert.equal(names(one, 1), undefined, 'its language is not there yet');
  await graph.sync();
  assert.deepEqual(names(one, 2), ['one']);
  assert.deepEqual(names(two, 3), ['two']);
  assert.deepEqual(names(one, 4), ['one']);
  assert.deepEqual(names(two, 5), ['two']);
  assert.deepEqual(parsed, [one, one, two]);
});

test('the files that say how imports resolve are read again only when one of them is another, comes or goes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => (mkdirSync(dirname(join(root, file)), { recursive: true }), writeFileSync(join(root, file), typeof text === 'string' ? text : JSON.stringify(text)));
  const paths = (to) => ({ compilerOptions: { paths: { '@/*': [`${to}/*`] } } });
  write('.gitignore', '.nuxt\n');
  write('.nuxt/tsconfig.json', paths('./a'));
  write('tsconfig.json', { extends: './.nuxt/tsconfig.json' });
  write('package.json', { imports: { '#lib/*': './a/*' } });
  write('go/go.mod', 'module shop\n');
  write('py/pyproject.toml', '');
  write('a/money.ts', 'export const cents = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const graph = new LocalGraph({ root }, graphModule, extract, assert.fail);
  await graph.sync();
  const set = t.mock.method(graph.code, 'setAliases');
  /** How often they were read for a change. */
  const readFor = async (change) => {
    const before = set.mock.callCount();
    change();
    await graph.sync();
    if (set.mock.callCount() > before) assert.deepEqual(set.mock.calls.at(-1).arguments[0], loadAliases(root, execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').filter((file) => existsSync(join(root, file)))));
    return set.mock.callCount() - before;
  };
  assert.equal(await readFor(() => {}), 0);
  assert.equal(await readFor(() => write('a/money.ts', 'export const euros = 100;\n')), 0);
  for (const [what, change] of Object.entries({
    'one that is read for a moved package first': () => (write('package.json', { imports: { '#lib/*': './other/*' } }), graph.inMovedPackage('a.ts', 'b.ts', [], new Map())),
    'one that git does not list': () => write('.nuxt/tsconfig.json', paths('./other')),
    'one that was not there': () => write('go/go.work', 'use .\n'),
    'a package': () => write('packages/ui/package.json', { name: '@shop/ui' }),
    'a Python module': () => write('py/src/shop.py', ''),
    'one that goes': () => rmSync(join(root, 'tsconfig.json')),
  })) assert.equal(await readFor(change), 1, what);
});

test('what one daemon read of the code is not parsed again by the next, in another worktree either, unless the text, the build or the file it is kept in is another', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-shared-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [main, tree] = [join(dir, 'main'), join(dir, 'tree')];
  const git = (...args) => execFileSync('git', ['-C', main, '-c', 'user.name=a', '-c', 'user.email=a@example.invalid', '-c', 'core.autocrlf=false', ...args]);
  mkdirSync(main);
  git('init', '-q');
  const names = Array.from({ length: 120 }, (_, i) => `f${i}.ts`);
  for (const [i, name] of names.entries()) writeFileSync(join(main, name), `import { v${i + 1} } from './f${i + 1}';\nexport const v${i} = () => v${i + 1};\n`);
  // The same text says another thing in another language.
  for (const name of ['same.ts', 'same.py']) names.push(name), writeFileSync(join(main, name), 'x = 1\n');
  git('add', '.');
  git('commit', '-qm', 'all');
  git('worktree', 'add', '-q', tree);
  const kept = join(main, '.git/coop/graph.jsonl');
  /** What the graph of a daemon that starts there has of each file, and which it parsed. */
  const start = async (root, gitDir, unread) => {
    const parsed = [];
    const graph = new LocalGraph({ root, gitDir }, graphModule, (path, text) => (parsed.push(path), path === unread ? null : extract(path, text)), assert.fail);
    await graph.sync();
    while (!graph.complete) await new Promise((done) => setTimeout(done, 5));
    return { parsed, read: names.map((name) => graph.code.file(name)) };
  };
  // First in a worktree, in whose clone co-op never ran.
  const own = join(main, '.git/worktrees/tree/coop');
  mkdirSync(own);
  // In a clone of another user it leaves nothing: the next one parses all. Windows does not tell whose it is.
  if (process.getuid) {
    const user = t.mock.method(process, 'getuid', () => -1);
    await start(tree, dirname(own));
    user.mock.restore();
  }
  const first = await start(tree, dirname(own));
  assert.equal(first.parsed.length, 122);
  assert.notDeepEqual(first.read[120].symbols, first.read[121].symbols);
  while (!existsSync(kept)) await new Promise((done) => setTimeout(done, 5));
  const second = await start(main, join(main, '.git'));
  assert.deepEqual(second, { parsed: [], read: first.read });

  writeFileSync(join(tree, 'f7.ts'), 'export const other = 1;\n');
  const third = await start(tree, dirname(own));
  assert.deepEqual([third.parsed, third.read[7].symbols.map(({ name }) => name), third.read[8]], [['f7.ts'], ['other'], first.read[8]]);

  const whole = readFileSync(kept, 'utf8');
  for (const broken of [whole.slice(0, whole.length / 2), whole.replace(/^.*/, 'another build')]) {
    writeFileSync(kept, broken);
    // One that could not be read is not taken for read by the next.
    const again = await start(main, join(main, '.git'), 'f5.ts');
    assert.deepEqual([again.parsed.length, again.read[5], again.read[6]], [122, null, first.read[6]]);
    while (readFileSync(kept, 'utf8') === broken) await new Promise((done) => setTimeout(done, 5));
    assert.deepEqual(await start(main, join(main, '.git')), { parsed: ['f5.ts'], read: first.read });
  }
  assert.deepEqual([own, dirname(kept)].map((folder) => readdirSync(folder)), [[], ['graph.jsonl']]);
});

test('a name behind `export *` is gone when no file the index leads to gives it, and never when one cannot be told', async (t) => {
  const given = async (files, name = 'total') => {
    const root = mkdtempSync(join(tmpdir(), 'coop-index-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const graph = new LocalGraph({ root }, graphModule, extract, () => {});
    await graph.sync();
    return graph.gives({ path: Object.keys(files)[0], name }, async (path) => (files[path] === undefined ? null : [files[path]]), []);
  };
  const index = { 'index.ts': "export * from './a';\nexport * from './b';\n", 'a.ts': 'export const sum = 1;\n' };
  assert.equal(await given({ ...index, 'b.ts': 'export const other = 1;\n' }), false);
  assert.equal(await given({ ...index, 'b.ts': "export * from './index';\nexport { sum as all } from './a';\n" }), false, 'a circle');
  for (const text of ["// eslint-disable-next-line no-restricted-exports\nexport { sum as default } from './a';\n", "export { sum as all } from './lib/exports/sum';\n", '/** Used by all exports, also of SVG. */\nexport const x = (pkg) => pkg.exports;\n']) assert.equal(await given({ ...index, 'b.ts': text }), false, text);
  for (const [file, text] of [
    ['b.ts', 'export function total() {}\n'],
    ['b.ts', 'const x = 1;\nexport { x as total };\n'],
    ['b.ts', "export { sum as total } from './a';\n"],
    ['b.ts', 'export const { total } = make();\n'],
    ['b.ts', 'export const total = ;\n'],
    ['b.ts', "export * from 'some-package';\n"],
    ['b.js', 'module.exports = { total: 1 };\n'],
    ['b.js', 'module.exports = { ...rest };\n'],
    ['b.js', 'exports.total = 1;\n'],
    ['b.ts', 'export const x = 1;\nexports.total = 1;\n'],
    ['b.ts', 'export const x = 1;\nmodule.exports = { ...rest };\n'],
    ['b.ts', 'export const x = 1;\nObject.assign(exports, rest);\n'],
    ['b.ts', 'class Api {}\nexport = Api;\n'],
    ['b.d.ts', 'declare const total: number;\n'],
    ['c.ts', ''],
  ]) assert.equal(await given({ ...index, [file]: text }), true, `${file} ${text}`);
  const python = { '__init__.py': 'from .a import *\nfrom .b import *\n', 'a.py': 'sum = 1\n' };
  assert.equal(await given({ ...python, 'b.py': 'x = 1\n' }), false);
  assert.equal(await given({ ...python, 'b.py': 'x = 1  # what the package exports\n' }), false);
  for (const text of ['def total(): pass\n', 'from .a import sum as total\n', 'def __getattr__(name): ...\n', 'from package import *\n']) assert.equal(await given({ ...python, 'b.py': text }), true, text);
});

test('CommonJS: a name that no file gives any more is told, and never when one cannot tell what the file gives', async (t) => {
  const files = { 'api.js': 'const load = () => 1;\nconst save = () => 2;\nmodule.exports = { load, save };\n', 'old.js': 'exports.load = () => 1;\nmodule.exports.save = 2;\n' };
  const says = (file, now, use) => told(t, files, { [file]: now }, 'use.js', use);
  const whole = (file) => `const api = require('./${file}');\nmodule.exports = () => api.load(api.save);\n`;
  for (const [file, now] of [
    ['api.js', files['api.js'].replace('{ load,', '{ read: load,')],
    ['api.js', 'exports = module.exports = { save() {} };\nif (require.main === module) module.exports.save();\n'],
    ['old.js', files['old.js'].replace('exports.load', 'exports.read')],
    ['old.js', "module.exports = { 'save': 2, read: exports.save };\n"],
    ['old.js', 'module.exports = open;\nmodule.exports.save = 2;\nasync function open() { return open("open"); } // open it\n'],
  ]) {
    assert.deepEqual(await says(file, now, whole(file)), ['load'], now);
    assert.deepEqual(await says(file, now, `const { load: l, save } = require('./${file}');\nl(save);\n`), ['load'], now);
    assert.deepEqual(await says(file, now, `const api = require('./${file}');\nconst { load, save } = api;\n`), ['load'], now);
    assert.deepEqual(await says(file, now, `module.exports = () => api.load(api.save);\nvar api = require('./${file}');\n`), ['load'], `${now} required below its use`);
  }
  for (const now of [
    'module.exports = { save, ...rest };\n',
    'module.exports = { save, [name]: 1 };\n',
    "module.exports = { save, get 'load'() {} };\n",
    'module.exports = make({ save });\n',
    'module.exports = Api;\nmodule.exports.save = 1;\n',
    'module.exports = open;\nexports.save = 1;\nfunction open() {}\nopen.load = 1;\n',
    'module.exports = open;\nexports.save = 1;\nfunction open() {}\nObject.assign(open, more);\n',
    'module.exports = Api;\nmodule.exports.save = 1;\nclass Api { static load() {} }\n',
    "module.exports = require('./new');\n",
    'const api = module.exports = { save };\napi.load = 1;\n',
    'module.exports = { save };\nObject.assign(module.exports, more);\n',
    "exports.save = 1;\nObject.defineProperty(exports, 'load', {});\n",
    "exports.save = 1;\nexports['load'] = 1;\n",
    'exports.save = 1;\nadd(module);\n',
    'exports.save = 1;\nif (old) exports.load = 1;\n',
    'exports.save = 1;\nexports.load ||= 1;\n',
    '(function (module, exports) { exports.save = 1; })(module, exports);\n',
    'export const load = 1;\nexport const save = 1;\n',
  ]) assert.deepEqual(await says('api.js', now, whole('api.js')), [], now);
  for (const use of [
    'function f(api) { return api.load; }\nconst g = (api) => api.load;\nconst h = api => api.load;\n',
    'if (api.load) api.load();\n',
    'api.load?.();\n',
    'api?.load();\n',
    'api.load?.name;\napi.load?.[0];\n',
    'let other = api;\nother = { load };\nother.load();\n',
    'const other = api;\nif (other.load) other.load();\n',
    'api.load && api.load();\n',
    'const l = api.load ? api.load() : 1;\n',
    'if (typeof api.load === "function") api.load();\n',
    'if (api.load !== undefined) api.load();\n',
    'if ("load" in api) api.load();\n',
    'const { load = 1 } = api;\n',
    'jest.mock("./api", () => ({ load: jest.fn() }));\napi.load();\n',
    'api.load = () => 1;\napi.load();\n',
  ]) assert.deepEqual(await says('api.js', 'exports.save = 1;\n', `const api = require('./api');\n${use}`), [], use);
  assert.deepEqual(await says('api.js', 'exports.save = 1;\n', "const f = (api) => api.load;\nif (api.load) f(api);\nconst api = require('./api');\n"), []);
  for (const use of ["const l = require('./api').load;\nl();\n", "require('./api').load(require('./api').save);\n", "module.exports = { read: require('./api').load };\n", "exports.read = require('./api').load;\n"]) {
    assert.deepEqual(await says('api.js', 'exports.save = 1;\n', use), ['load'], use);
    assert.deepEqual(await says('api.js', 'exports.save = 1;\nmodule.exports = { ...rest };\n', use), [], use);
  }
  for (const use of [
    "function f() {\n  return require('./api').load();\n}\n",
    "const g = () => require('./api').load;\n",
    "class A {\n  b = require('./api').load;\n}\n",
    "if (x) require('./api').load();\n",
    "try {\n  require('./api').load();\n} catch {}\n",
    "const l = x ? require('./api').load : 1;\n",
    "const m = x && require('./api').load;\n",
    "const l = require('./api').load || 1;\n",
    "if (require('./api').load) go();\n",
    "require('./api').load?.();\n",
    "require('./api')?.load();\n",
    "require('./api').load = () => 1;\n",
    "const { load } = require('./other').api;\n",
  ]) assert.deepEqual(await says('api.js', 'exports.save = 1;\n', use), [], use);
  assert.deepEqual(await told(t, { 'own.js': 'exports.save = 1;\nexports.hasOwnProperty(1);\n' }, { 'own.js': 'exports.save = 1;\n' }, 'use.js', "const api = require('./own');\napi.hasOwnProperty(2);\n"), [], 'every object has it');
  assert.deepEqual(await says('api.js', 'exports.save = 1;\n', "let api = require('./api');\nif (x) api = { load };\napi.load();\n"), []);
  assert.deepEqual(await says('api.js', 'exports.save = 1;\n', "function f() {\n  const api = require('./api');\n  return api.load();\n}\n"), [], 'in a function: only when it runs');
});

test('TypeScript, JavaScript: a name used through `import * as api` is told when a teammate removed it, and never when it may be there or the code does without (#939)', async (t) => {
  const files = {
    'api.ts': 'export function load() {}\nexport const save = 1;\nexport interface Options { id: string }\nexport namespace sub { export type Props = 1 }\n',
    'index.ts': "export * from './api';\n",
    'ui.tsx': 'export const Button = () => <b />;\nexport const Card = () => <b />;\n',
    'parts.ts': "export * as ui from './ui';\n",
    'kit/index.ts': "export * from '../ui';\n",
    'all.ts': "export * as kit from './kit';\n",
  };
  const without = (file, name) => ({ [file]: files[file].replace(name, 'other') });
  const says = (code, his = without('api.ts', 'load'), from = "import * as api from './api';", path = 'use.tsx') => told(t, files, his, path, `${from}\n${code}\n`);
  for (const code of [
    'api.load();',
    'run(api.load);',
    'function f() { return () => api.load(); }',
    'type F = ReturnType<typeof api.load>;',
    'const { load, save } = api;',
    'const a = api;\na.load();',
    'log(api[name], { ...api }, api);\napi.load();',
    'export const now = () => api.load!();',
  ]) assert.deepEqual(await says(code), ['load'], code);
  for (const code of ['let o: api.Options;', 'class A implements api.Options {}', 'interface B extends api.Options {}', 'const f = (o: Partial<api.Options>[]) => o;']) {
    for (const from of ["import * as api from './api';", "import type * as api from './api';"]) assert.deepEqual(await says(code, without('api.ts', 'Options'), from), ['Options'], code);
  }
  assert.deepEqual(await says('let p: api.sub.Props;', without('api.ts', 'sub')), ['sub']);
  assert.deepEqual(await says('const a = <ui.Button />;\nconst b = <ui.Card>a</ui.Card>;', without('ui.tsx', 'Button'), "import * as ui from './ui';"), ['Button']);
  assert.deepEqual(await says('api.load();', without('api.ts', 'load'), "import * as api from './index';"), ['load'], 'through an index');

  for (const code of [
    'log(api[name], { ...api }, api, typeof api);\nexport { api };',
    "jest.spyOn(api, 'load');",
    'function f(api: Other) { return api.load; }\napi.save;',
    'const f = (list) => list.map((api) => api.load());',
    'const f = ({ api }) => api.load();',
    'for (let api = make(); ; ) api.load();',
    'try {} catch (api) { api.load(); }',
    'class A { b = class api { static load() {} }; c = api.load; }',
    'if (api.load) api.load();',
    'api.load?.();\napi?.load();',
    'api.load && api.load();',
    'if (typeof api.load === "function") api.load();',
    'if (api.load !== undefined) api.load();',
    "if ('load' in api) api.load();",
    'const { load = other, ...rest } = api;\nconst { load: l = other } = api;',
    'row.api.load();\nthis.api.load();\napi.save.load();',
    "vi.mock('./api', () => ({ load: vi.fn() }));\napi.load();",
    "jest.mock('./api', () => ({ load: jest.fn() }));\napi.load();",
    "vi.mock(import('./api'), async (original) => ({ ...(await original()), load: vi.fn() }));\napi.load();",
    "declare module './api' { export function load(): void }\napi.load();",
    'api.missing();\napi.default();',
  ]) assert.deepEqual(await says(code), [], code);
  for (const his of [
    "export * from 'some-package';\n",
    "export * from './new';\n",
    "export { load } from './new';\n",
    'const read = 1;\nexport { read as load };\n',
    'export const { load } = make();\n',
    'export const load = ;\n',
    'module.exports = { ...rest };\n',
    'module.exports = { load() {} };\n',
    'export namespace load { export const a = 1; }\n',
  ]) assert.deepEqual(await says('api.load();', { 'api.ts': his }), [], his);
  const merged = { 'api.ts': 'export interface Options { a: 1 }\nexport interface Options { b: 1 }\nexport const Options = 1;\n' };
  assert.deepEqual(await told(t, merged, { 'api.ts': merged['api.ts'].replace('Options', 'Other') }, 'use.ts', "import * as api from './api';\nlet o: api.Options;\n"), []);
  assert.deepEqual(await says('api.load();', undefined, "import * as api from 'api';"), [], 'a package');

  // `export * as ui` of an index, by what the index leads to.
  const [button, card] = ['const a = <ui.Button />;', "import { ui } from './parts';"];
  assert.deepEqual(await says(button, without('ui.tsx', 'Button'), card), ['Button']);
  assert.deepEqual(await says(button.replace('ui', 'View'), without('ui.tsx', 'Button'), card.replace('ui', 'ui as View')), ['Button']);
  assert.deepEqual(await says(button.replace('ui', 'kit'), without('ui.tsx', 'Button'), "import { kit } from './all';"), ['Button']);
  for (const code of ['const f = (ui) => ui.Button;', 'ui.Button && log(ui.Button);', "'Button' in ui && ui.Button();", 'log(ui, ui[name]);', "vi.mock('./parts', () => ({ ui: { Button } }));\nui.Button;"]) assert.deepEqual(await says(code, without('ui.tsx', 'Button'), card), [], code);
});

test('a name of `export * as ui` is gone when the file it stands for gives it no more, and never when that cannot be told (#939)', async (t) => {
  const gives = async (files) => {
    const root = mkdtempSync(join(tmpdir(), 'coop-space-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'ui'));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
    execFileSync('git', ['init', '-q'], { cwd: root });
    const graph = new LocalGraph({ root }, graphModule, extract, () => {});
    await graph.sync();
    return graph.gives({ path: 'index.ts', name: 'ui.Button' }, async (path) => (files[path] === undefined ? null : [files[path]]), []);
  };
  const index = "export * as ui from './ui';\n";
  assert.equal(await gives({ 'index.ts': index, 'ui.ts': 'export const Card = 1;\n' }), false);
  assert.equal(await gives({ 'index.ts': index, 'ui.ts': "export * from './card';\n", 'card.ts': 'export const Card = 1;\n' }), false);
  for (const files of [
    { 'index.ts': index, 'ui.ts': 'export const Button = 1;\n' },
    { 'index.ts': index, 'ui.ts': "export * from './button';\n", 'button.ts': 'export const Button = 1;\n' },
    { 'index.ts': `${index}export * from './b';\n`, 'ui.ts': "export * from './index';\n", 'b.ts': 'export const Button = 1;\n' },
    { 'index.ts': index, 'ui.ts': '', 'ui/index.ts': 'export const Button = 1;\n' },
    { 'index.ts': index },
    { 'index.ts': index.replace('./ui', 'ui-package'), 'ui.ts': '' },
    { 'index.ts': "import * as ui from './ui';\nexport { ui };\n", 'ui.ts': '' },
    { 'index.ts': 'export const ui = {};\n', 'ui.ts': '' },
  ]) assert.equal(await gives(files), true, JSON.stringify(files));
});

test('comments that are never closed do not hold the reading of a file (#900)', async (t) => {
  const before = { 'a.ts': 'export const a = 1;\n', 'a.tsx': 'export const a = <b>/*</b>;\n', 'a.go': 'package a\nfunc a() {}\n', 'a.cs': 'class a { }\n', 'a.java': 'class a { }\n', 'a.rs': 'fn a() { }\n' };
  const open = { '/* ': Object.keys(before), '/* x\n': Object.keys(before), 'r#" ': ['a.rs'], 'r##"\n': ['a.rs'] };
  for (const [start, paths] of Object.entries(open)) {
    for (const path of paths) {
      await t.test(`${path} ${JSON.stringify(start)}`, () => {
        // The parser looks for the end of each of them: 12 kB of Go took 12 seconds.
        const text = before[path] + start.repeat(12_000 / start.length);
        const from = process.cpuUsage();
        assert.equal(extract(path, text, 'imports'), null, 'it has an error');
        assert.deepEqual(extract(path, text).symbols.map((symbol) => symbol.name), ['a']);
        assert(process.cpuUsage(from).user < 5e5, `${process.cpuUsage(from).user / 1000} ms`);
      });
    }
  }
});

test('a file with many /* in its texts is read as it is written (#900)', () => {
  const many = (line) => Array.from({ length: 50 }, (_, i) => line(i)).join('');
  const files = {
    'a.ts': `import b from './b';\nexport const a = [${many((i) => `'src/*${i}', \`lib/*\`, /[/*]${i}/, `)}];\n`,
    'a.tsx': `import b from './b';\nexport const a = <p title="/*">${many(() => 'src/* ')}</p>;\n`,
    'a.go': `package a\n\nimport "b"\n\nvar a = []string{${many((i) => `"src/*${i}", \`lib/*\`, `)}}\n`,
    'a.java': `import b.B;\nclass a { String[] s = { ${many((i) => `"src/*${i}", `)} }; }\n`,
    'a.cs': `using B;\nclass a { string[] s = { ${many((i) => `"src/*${i}", @"lib/*", `)} }; }\n`,
    'a.rs': `use b::B;\nconst a: [&str; 100] = [${many((i) => `"src/*${i}", "r#", `)}];\n`,
  };
  for (const [path, text] of Object.entries(files)) {
    // The same file with a comment after them, so that each of them has an end.
    const closed = `${text}/* "# */\n`;
    for (const check of [undefined, 'imports', 'exports']) {
      const info = extract(path, text, check);
      assert(info, `${path} ${check}`);
      assert.deepEqual(info, extract(path, closed, check), `${path} ${check}`);
    }
  }
  // What the texts say counts: a path with such signs in it stays one.
  const paths = extract('a.ts', many((i) => `import a${i} from './*${i}';\n`)).imports.map((one) => one.from ?? one.source ?? one.path);
  assert.deepEqual(paths, Array.from({ length: 50 }, (_, i) => `./*${i}`));
});

test('a file eight times as large takes about eight times as long to read, whatever is written in it', async (t) => {
  const inside = (before, open, middle, close, after = '') => (n) => before + open.repeat(n) + middle + close.repeat(n) + after;
  const lines = (before, line, after = '') => (n) => before + Array.from({ length: n }, (_, i) => line(i)).join('') + after;
  const Q = "import { q, Q } from './b';\n";
  const members = lines('', (i) => ` x.a${i}\n`)(500);
  const shapes = {
    'a long chain of fields': ['a.ts', 'imports', 250, inside(`${Q}function f(x: Q) { return x`, '.b', '', '', '; }')],
    'a type declared many times': ['a.ts', 'imports', 2500, lines(Q, () => 'interface A { a: Q }\n')],
    'functions in functions': ['a.ts', 'imports', 500, inside(Q, 'function f(a: Q) { q(a.b);', '', '}')],
    'callbacks in callbacks': ['a.ts', 'imports', 250, inside(`${Q}function f(a: Q[]) { `, 'a.map(a => ', 'a.b', ')', '}')],
    'elements in elements': ['a.tsx', 'imports', 800, inside(`${Q}let a = `, '<Q a="1">', '', '</Q>')],
    'calls in calls': ['a.ts', 'names', 250, inside(`${Q}let a = `, 'q(', '1', ')')],
    'a TypeScript pattern with many names': ['a.ts', 'exports', 250, lines('export const { ', (i) => `a${i} = b${i}, `, '} = q;')],
    'a TypeScript class with many members': ['a.ts', 'exports', 250, lines('export class A {', (i) => ` private a${i}() {}\n`, '}')],
    'a TypeScript class that reads its many fields': ['a.ts', 'imports', 250, (n) => `${Q}class A { ${lines('', (i) => `a${i}: Q;\n`)(n)} f() { ${lines('', (i) => `this.a${i}.b;\n`)(n)} } }`],
    'a require in a require': ['a.ts', undefined, 400, inside('let a = ', "f(require('./a'), ", '1', ')')],
    'CommonJS exports set to one another': ['a.js', 'exports', 60, inside('', 'module.exports = exports = ', '{ a }', '')],
    'CommonJS exports in functions in functions': ['a.js', 'exports', 400, inside('', 'function f() { exports.a = 1; ', '', '}')],
    'CommonJS names on one line': ['a.js', 'exports', 400, lines('', (i) => `exports.a${i} = `, '1;')],
    'names read on a module in one list': ['a.js', 'imports', 150, lines("const api = require('./a');\nf(", (i) => `api.x${i}, `, '1);')],
    'calls on a module in one another': ['a.js', 'imports', 600, inside("const api = require('./a');\n", 'api.f(', '1', ')', ';')],
    'names read on a require in one list': ['a.js', 'imports', 150, lines('f(', (i) => `require('./a').x${i}, `, '1);')],
    'calls on a require in one another': ['a.js', 'imports', 60, inside('', "require('./a').f(", '1', ')', ';')],
    'import types in one another': ['a.ts', 'imports', 60, inside('let a: ', "import('./a').B<", 'C', '>', ';')],
    'a Python function with many imports': ['a.py', undefined, 80, lines(`def f():\n${members}`, () => ' import x\n')],
    'a Python function with many different imports': ['a.py', undefined, 60, lines(`def f():\n${members}`, (i) => ` import x${i} as x\n`)],
    'Python tuples in tuples': ['a.py', 'names', 60, inside('a = ', '(q, ', 'q', ')')],
    'a Python value with many names': ['a.py', undefined, 250, lines('a = ', (i) => `a${i} = `, '1\n')],
    'a Python try with many imports and clauses': ['a.py', 'imports', 60, (n) => `try:\n${' import x\n'.repeat(n)}${'except E: pass\n'.repeat(n)}`],
    'Python loops over what a loop gave': ['a.py', 'imports', 250, (n) => `from b import Q\n${lines('', (i) => `for a${i + 1} in a${i}: pass\n`)(n)}${`a${n}.b\n`.repeat(n)}`],
    'a Go var with many names': ['a.go', undefined, 250, lines('package a\nvar a', (i) => `, a${i}`, ' q.T\n')],
    'a Java field with many names': ['A.java', undefined, 250, lines('class A { Q a', (i) => `, a${i}`, '; }')],
    'Java classes in classes': ['A.java', undefined, 60, inside('', 'class A { Q a; void f() { a.b(); } ', '', '}')],
    'the uses of Java classes in classes': ['A.java', 'imports', 60, inside('', 'class A { Q a; void f() { a.b(); } ', '', '}')],
    'a Java class made on many types': ['A.java', 'imports', 250, lines('class A implements Q', (i) => `, Q${i}`, ' {}')],
    'C# namespaces in namespaces': ['A.cs', 'imports', 100, inside('', 'namespace A {', '', '}')],
    'Rust modules in modules': ['a.rs', undefined, 40, inside('', 'mod a { use super::q; ', '', '}')],
    'Rust functions in functions': ['a.rs', 'imports', 250, inside('mod a { ', 'fn f(a: Q) { a.b(); ', '', '}', '}')],
  };
  // The best of three, as another program may take the processor.
  const time = (path, text, check) => Math.min(...[1, 2, 3].map(() => {
    const from = performance.now();
    assert(extract(path, text, check));
    return performance.now() - from;
  }));
  for (const [what, [path, check, n, text]] of Object.entries(shapes)) {
    await t.test(what, () => {
      // Reading that grows with the square of the size takes 64 times as long, however often it is tried; a busy machine only now and then.
      let times = Infinity;
      for (let i = 0; i < 10 && times >= 20; i++) times = time(path, text(8 * n), check) / time(path, text(n), check);
      assert(times < 20, `${times.toFixed(1)} times as long`);
    });
  }
});

test('Go: a variable of the package has the type of the value it is made with (#953)', async (t) => {
  const ledger = 'package stock\n\ntype Ledger struct{ Name string }\n\nfunc (l *Ledger) Add(n int) {}\n\ntype Other struct{}\n\nfunc (o *Other) Add(n int) {}\n';
  const use = (vars, body, [from, to] = ['(l *Ledger) Add', '(l *Ledger) Put'], head = 'package app\n') =>
    told(t, { 'go.mod': 'module shop\n\ngo 1.24\n', 'stock/ledger.go': ledger, 'app/vars.go': `package app\n\nimport "shop/stock"\n\n${vars}\n` }, { 'stock/ledger.go': ledger.replace(from, to) }, head.startsWith('package app') ? 'app/use.go' : 'main.go', `${head}\n${body}\n`);
  const add = 'func f() { led.Add(1) }';
  for (const [vars, body] of [
    // As today.
    ['var led *stock.Ledger', add],

    ['var led = &stock.Ledger{}', add],
    ['var led = stock.Ledger{Name: "a"}', add],
    ['var led = new(stock.Ledger)', add],
    ['var (\n\tsize = 1\n\tled  = &stock.Ledger{}\n)', add],
    ['var all = map[string]*stock.Ledger{}', 'func f() { all["a"].Add(1) }'],
    ['var all = []*stock.Ledger{{Name: "a"}}', 'func f() { for _, led := range all { led.Add(1) } }'],
  ]) assert.deepEqual(await use(vars, body), ['Ledger.Add'], `${vars}: ${body}`);
  assert.deepEqual(await use('var led = &stock.Ledger{}', 'func f() { _ = led.Name }', ['Name string', 'Title string']), ['Ledger.Name'], 'a field');
  assert.deepEqual(await use('var Led = &stock.Ledger{}', 'func main() { app.Led.Add(1) }', undefined, 'package main\n\nimport "shop/app"\n'), ['Ledger.Add'], 'from another package');
  // Another value, or a type that is not a Ledger.
  for (const [vars, body] of [
    ['var led = &stock.Ledger{}', 'func f(led *other) { led.Add(1) }'],
    ['var led = &stock.Ledger{}', 'func f() { led := open(); led.Add(1) }'],
    ['var led = &stock.Other{}', add],
    ['var led = []stock.Ledger{}', add],
    ['var led = &struct{ stock.Other }{}', add],
    ['var led = stock.Ledger{}.Name', add],
  ]) assert.deepEqual(await use(vars, body), [], `${vars}: ${body}`);
});

test('Go: the elements of a slice or map type with a name of its own are followed to their type', async (t) => {
  const level = 'package stock\n\ntype Level struct{ OnHand int }\n\nfunc (l *Level) Free() int { return 0 }\n\ntype Other struct{ OnHand int }\n';
  const list = 'package stock\n\ntype Levels []*Level\n\ntype ByBin map[string]Level\n\ntype Rows []Levels\n\ntype Others []Other\n\ntype Best = Levels\n\ntype List[T any] []T\n\nfunc (l Levels) Len() int { return len(l) }\n\nfunc Load() Levels { return nil }\n';
  const sort = 'package app\n\nimport "shop/stock"\n\ntype byHand []stock.Level\n\ntype shelf struct{ levels stock.Levels }\n';
  const files = { 'go.mod': 'module shop\n\ngo 1.24\n', 'stock/level.go': level, 'stock/list.go': list, 'app/sort.go': sort };
  const use = (code, from = 'OnHand int }\n\nfunc', to = 'Count int }\n\nfunc', more = {}) => told(t, files, { 'stock/level.go': level.replace(from, to), ...more }, 'app/sort.go', `${sort}\n${code}\n`);
  for (const code of [
    // As today.
    'func f(ls []stock.Level) { _ = ls[0].OnHand }',

    'func f(ls stock.Levels) { _ = ls[0].OnHand }',
    'func f(ls stock.Levels) { for _, l := range ls { _ = l.OnHand } }',
    'func f(ls *stock.Levels) { _ = (*ls)[0].OnHand }',
    'func f(ls stock.Best) { _ = ls[0].OnHand }',
    'func f(all []stock.Levels) { _ = all[0][0].OnHand }',
    'func (b byHand) Less(i, j int) bool { return b[i].OnHand < b[j].OnHand }',
    'func f(m stock.ByBin) { _ = m["a"].OnHand }',
    'func f(m stock.ByBin) { for _, l := range m { _ = l.OnHand } }',
    'func f() { for _, l := range stock.Load() { _ = l.OnHand } }',
    'func (s shelf) f() { _ = s.levels[0].OnHand }',
    'func f(rows stock.Rows) { for _, ls := range rows { _ = ls[0].OnHand } }',
    'var ls = stock.Levels{{OnHand: 1}}',
    'var m = stock.ByBin{"a": {OnHand: 1}}',
  ]) assert.deepEqual(await use(code), ['Level.OnHand'], code);
  assert.deepEqual(await use('func f(ls stock.Levels) { ls[0].Free() }', 'Free()', 'Left()'), ['Level.Free'], 'a method');

  for (const code of [
    'func f(ls stock.Levels) { _ = ls.OnHand }',
    'func f(ls stock.Levels) { for l := range ls { _ = l.OnHand } }',
    'func f(ls stock.Others) { _ = ls[0].OnHand }',
    'func f(rows stock.Rows) { _ = rows[0].OnHand }',
    'func f(ls stock.List[stock.Other]) { _ = ls[0].OnHand }',
    'func f() { type Levels []stock.Other; var ls Levels; _ = ls[0].OnHand }',
    'func f(ls stock.Levels) { { ls := others(); _ = ls[0].OnHand } }',
  ]) assert.deepEqual(await use(code), [], code);
  // The file being written has another `byHand` than the one on disk.
  assert.deepEqual(await told(t, files, { 'stock/level.go': level.replace('OnHand', 'Count') }, 'app/sort.go', `${sort.replace('[]stock.Level', '[]stock.Other')}\nfunc f(b byHand) { _ = b[0].OnHand }\n`), []);

  // What the teammate's version of the types on the way says.
  const root = mkdtempSync(join(tmpdir(), 'coop-levels-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  const graph = new LocalGraph({ root }, await import('../packages/graph/src/index.ts'), extract, () => {});
  await graph.sync();
  while (graph.progress.indexing) await new Promise((done) => setTimeout(done, 5));
  const settled = (text, his) => {
    const uses = graph.imports('app/sort.go', text).get('stock/level.go') ?? [];
    return graph.settled('app/sort.go', text, 'stock/level.go', ['Level.OnHand'], uses, new Map(Object.entries({ 'stock/level.go': level.replace('OnHand', 'Count'), ...his })), new Set());
  };
  const rows = `${sort}\nfunc f(rows stock.Rows) { _ = rows[0][0].OnHand }\n`;
  assert.deepEqual(settled(rows, {}), ['Level.OnHand']);
  assert.deepEqual(settled(rows, { 'stock/list.go': `${list}\nvar size = 1\n` }), ['Level.OnHand'], 'a change beside them');
  for (const [from, to] of [['Levels []*Level', 'Levels []*Other'], ['Rows []Levels', 'Rows []Others'], ['type Rows []Levels', '']]) {
    assert.deepEqual(settled(rows, { 'stock/list.go': list.replace(from, to) }), [], to || 'gone');
  }
});

test('Go: a part of a list, and what append gives, have elements of the same type (#1129)', async (t) => {
  const level = 'package stock\n\ntype Level struct{ OnHand int }\n\nfunc (l Level) Free() int { return 0 }\n\ntype Other struct{ OnHand int }\n\ntype Levels []Level\n\nfunc Load() []Level { return nil }\nfunc Bins() map[string]Level { return nil }\n';
  const sort = 'package app\n\nimport "shop/stock"\n\ntype shelf struct{ levels []stock.Level; bins map[string]stock.Level }\n';
  const files = { 'go.mod': 'module shop\n\ngo 1.24\n', 'stock/level.go': level, 'app/sort.go': sort };
  const use = (code, [from, to] = ['OnHand int', 'Count int'], extra = {}) =>
    told(t, { ...files, ...extra }, { 'stock/level.go': level.replace(from, to) }, 'app/sort.go', `${sort}\n${code}\n`);
  for (const code of [
    // As today.
    'func f(ls []stock.Level) { for _, l := range ls { _ = l.OnHand } }',
    'func f(m map[string]stock.Level) { _ = m["a"].OnHand }',

    'func f(ls []stock.Level) { for _, l := range ls[1:] { _ = l.OnHand } }',
    'func f(ls []stock.Level) { _ = ls[1:][0].OnHand }',
    'func f(ls []stock.Level) { rest := ls[:2]; _ = rest[0].OnHand }',
    'func f(ls [3]stock.Level) { _ = ls[1:2:3][0].OnHand }',
    'func f(ls stock.Levels) { _ = ls[1:][0].OnHand }',
    'func (s shelf) f() { for _, l := range s.levels[1:] { _ = l.OnHand } }',
    'func f() { for _, l := range stock.Load()[1:] { _ = l.OnHand } }',
    'func f(ls []stock.Level) { all := append(ls, ls...); _ = all[0].OnHand }',
    'func f(ls []stock.Level) { for _, l := range append(ls, ls...) { _ = l.OnHand } }',
    'func f(ls stock.Levels) { _ = append(ls, ls...)[0].OnHand }',
    'func f(ls []stock.Level) { _ = append(ls[1:], ls...)[0].OnHand }',
    'func (s shelf) f() { all := append(s.levels, s.levels...); _ = all[0].OnHand }',
    'func f() { _ = append(stock.Load(), stock.Load()...)[0].OnHand }',
    'func f(ls []stock.Level) { _ = ls[0].OnHand; _ = append(ls, ls...)[0].OnHand }',
    'func f(ls []stock.Level) { _ = append(ls, ls...)[0].OnHand }; func g(append int) {}',
  ]) assert.deepEqual(await use(code), ['Level.OnHand'], code);
  assert.deepEqual(await use('func f(ls []stock.Level) { append(ls, ls...)[1:][0].Free() }', ['Free()', 'Left()']), ['Level.Free']);

  for (const code of [
    'func f(ls []stock.Level) { _ = ls[1:].OnHand }',
    'func f(ls []stock.Level) { _ = append(ls, ls...).OnHand }',
    'func f(ls []stock.Level) { for l := range ls[1:] { _ = l.OnHand } }',
    'func f(ls []stock.Other) { _ = ls[1:][0].OnHand }',
    'func f(ls []stock.Other) { _ = append(ls, ls...)[0].OnHand }',
    'func f(ls []stock.Level, append func(a, b []stock.Level) []stock.Other) { _ = append(ls, ls)[0].OnHand }',
    'func f(ls []stock.Level) { _ = append(ls, ls...)[0].OnHand }; func append(a []stock.Level, b ...stock.Level) []stock.Other { return nil }',
    // Invalid or unknown operands do not establish a slice: leave them to the compiler.
    'func f(m map[string]stock.Level) { _ = m[1:][0].OnHand }',
    'func (s shelf) f() { _ = s.bins[1:][0].OnHand }',
    'func f() { _ = stock.Bins()[1:][0].OnHand }',
    'func f(ls [3]stock.Level) { _ = append(ls, ls[1])[0].OnHand }',
    'func f(m map[string]stock.Level) { _ = append(m, m...)[0].OnHand }',
    'func f(ch chan stock.Level) { _ = ch[1:][0].OnHand }',
    'func f() { _ = unknown()[1:][0].OnHand }',
  ]) assert.deepEqual(await use(code), [], code);
  const shadow = { 'app/append.go': 'package app\n\nimport "shop/stock"\n\nfunc append(a []stock.Level, b ...stock.Level) []stock.Other { return nil }\n' };
  assert.deepEqual(await use('func f(ls []stock.Level) { _ = append(ls, ls...)[0].OnHand }', undefined, shadow), [], 'append from another file of the package');
  assert.deepEqual(await use('func f(ls []stock.Level) { _ = ls[0].OnHand; _ = append(ls, ls...)[0].OnHand }', undefined, shadow), ['Level.OnHand'], 'the ordinary use is still told');
});

test('Java: Level::new is a use of the class Level (#968)', async (t) => {
  const level = 'package shop;\npublic record Level(String sku) { public static Level of(String sku) { return null; } }\n';
  const files = { 'shop/Level.java': level, 'shop/Shelf.java': 'package shop;\npublic class Shelf { public static class Level { } }\n' };
  const use = (made, [from, to] = ['Level', 'Tier'], head = 'package shop;', more = '') =>
    told(t, files, Object.fromEntries(Object.entries(files).map(([path, text]) => [path, text.replaceAll(from, to)])), 'shop/Report.java', `${head}\nclass Report { Object all(java.util.List<String> skus) { return skus.stream().map(${made}).toList(); } ${more} }\n`);
  // As today.
  assert.deepEqual(await use('Level::of'), ['Level']);
  assert.deepEqual(await use('Level::of', ['of(', 'from(']), ['Level.of']);
  assert.deepEqual(await use('Level[]::new'), ['Level']);
  assert.deepEqual(await use('Shelf.Level::new'), ['Shelf.Level']);

  assert.deepEqual(await use('Level::new'), ['Level'], 'Level::new, of the same package');
  assert.deepEqual(await use('Level::new', undefined, 'package app;\nimport shop.*;'), ['Level'], 'import shop.*');
  // No use of it, or nothing that the text tells.
  assert.deepEqual(await use('Level::new', undefined, undefined, 'static class Level { Level(String sku) { } }'), [], 'a class of the file');
  assert.deepEqual(await use('Level::new', ['of(', 'from(']), [], 'only a method was renamed');
  assert.deepEqual(await use('Level::new', ['String sku) { public', 'String sku, int at) { public']), [], 'only the parameters changed');
});

test('Rust: what `use crate::stock::*` brings is told as if it were brought by its name', async (t) => {
  const stock = 'use std::collections::HashMap;\npub struct Item;\npub struct Level { pub on_hand: u32 }\nimpl Level { pub fn free(&self) -> u32 { 0 } pub fn new() -> Self { todo!() } }\npub enum Kind { In, Out }\npub const MAX: u32 = 1;\npub type Result<T, E = Level> = std::result::Result<T, E>;\npub fn open(a: u32) -> Level { todo!() }\n';
  const files = {
    'Cargo.toml': '[package]\nname = "shop"\n',
    'src/lib.rs': 'pub mod cart;\npub mod other;\npub mod prelude;\npub mod stock;\n',
    'src/other.rs': 'pub fn open(a: u32) {}\n',
    'src/prelude.rs': 'pub use crate::stock::Level;\n',
    'src/stock.rs': stock,
  };
  const use = (text, from, to, path = 'src/cart.rs') => told(t, files, { 'src/stock.rs': stock.replaceAll(from, to) }, path, text);
  const all = 'use crate::stock::*;\n';
  for (const [code, from, to, name = from] of [
    ['fn f() { let level = open(1); }', 'open', 'load'],
    ['fn f() { let level = open(1); }', 'a: u32', 'a: u32, b: u32', 'open without b'],
    ['fn f() { g(open); }', 'open', 'load'],
    ['fn f(level: &Level) { }', 'Level', 'Tier'],
    ['struct Desk { levels: Vec<Level> }', 'Level', 'Tier'],
    ['fn f() -> u32 { MAX }', 'MAX', 'MOST'],
    ['fn f() { Level::new(); }', 'new', 'empty', 'Level.new'],
    ['fn f(kind: Kind) { match kind { Kind::In => {} _ => {} } }', 'In', 'Inside', 'Kind.In'],
    ['fn f(level: &Level) { level.free(); }', 'free', 'left', 'Level.free'],
    ['fn f() { let level = open(1); level.on_hand; }', 'on_hand', 'count', 'Level.on_hand'],
  ]) {
    for (const head of ['use crate::stock::{open, Kind, Level, MAX};\n', all]) assert.deepEqual(await use(head + code, from, to), [name], head + code);
  }
  assert.deepEqual(await use('use super::*;\n#[test]\nfn opens() { let level = open(1); level.free(); }\n', 'open', 'load', 'src/stock/tests.rs'), ['open']);
  assert.deepEqual(await use('use crate::prelude::*;\nfn f(level: &Level) { level.free(); }\n', 'free', 'left'), ['Level.free']);

  // The name is another one, or may be.
  for (const [code, from = 'open', to = 'load'] of [
    [`${all}fn open(a: u32) {}\nfn f() { open(1); }`],
    [`${all}use crate::other::open;\nfn f() { open(1); }`],
    [`${all}use crate::other::*;\nfn f() { open(1); }`],
    [`${all}fn f(open: fn(u32)) { open(1); }`],
    [`${all}fn f() { let open = 1; g(open); }`],
    [`${all}fn f() { open!(1); assert!(door.open()); 'open: loop { break 'open; } }`],
    [`${all}static DOOR: fn(u32) = |open| { g(open); };`],
    [`${all}fn f<const MAX: usize>(all: [u32; MAX]) {}`, 'MAX', 'MOST'],
    [`${all}fn f(all: impl Iterator<Item = u32>) {}`, 'Item', 'Thing'],
    [`${all}use std::collections::*;\nfn f(all: HashMap<u32, u32>) {}`, 'use std::collections::HashMap;\n', ''],
    [`${all}use crate::stock::Kind::*;\nfn f(kind: Kind) { match kind { In => {} _ => {} } }`, 'In', 'Inside'],
    [`${all}fn f() -> Result<u32, u32> { Ok(1) }`, 'type Result', 'type Answer'],
    ['fn open(a: u32) {}\nmod tests { use super::*; fn f() { open(1); } }'],
    [`${all}fn f() { open(1); }`, 'MAX', 'MOST'],
    [`${all}fn f() { fn open(a: u32) {} open(1); }`],
    [`${all}fn f() { struct Level; let level = Level; }`, 'Level', 'Tier'],
    [`${all}thread_local! { static MAX: u32 = 1; }\nfn f() { g(MAX); }`, 'MAX', 'MOST'],
    [`${all}fn f(n: u32) { match n { open => g(open) } }`],
    [`${all}fn f() { assert_eq!(open(1).free(), 1); }`],
    [`${all}trait Door { fn swing(&self, open: bool); }`],
    [`${all}struct Door { swing: fn(open: bool) }`],
    [`${all}enum Part { Level, Other }`, 'Level', 'Tier'],
  ]) assert.deepEqual(await use(code, from, to), [], code);
});

test('Rust: a text before `&raw` or `unsafe extern` does not hide the file (#971)', async (t) => {
  const names = (text) => extract('src/a.rs', text, 'exports')?.symbols.map((symbol) => symbol.name) ?? null;
  const last = 'fn last() { log(&raw, "b"); }\n';
  for (const text of [
    // As today.
    'log(&raw);', 'log("a ", &raw);', 'log("a.");', 'log(r#"a " b"#);', 'let p = &raw const x;',

    'log("a", &raw, "b");', 'log("a");', 'log("// a");', 'log("http://a b ");', 'log("/* a");', 'log(b"a");', 'log(c"a");', 'log("a \\" b");', "log('a', \"b\");", "log('\"');", "log(b'\"', \"a\");", 'log(r"a\\\\");', 'log(r#"a" b"#);', "let a: &'a str = \"a\";", 'log("&raw ", "a");', 'log("a"); /* &raw " */',
  ]) assert.deepEqual(names(`fn first() { ${text} }\n${last}`), ['first', 'last'], text);
  assert.deepEqual(names('fn first() { log("a") }\nunsafe extern "C" { fn open(); }\nfn last() { log("unsafe extern \\"C\\" {") }\n'), ['first', 'open', 'last']);

  const stock = 'pub struct Level;\nimpl Level { pub fn free(&self) {} }\n';
  const files = { 'Cargo.toml': '[package]\nname = "shop"\n', 'src/lib.rs': 'pub mod desk;\npub mod stock;\n', 'src/desk.rs': '', 'src/stock.rs': stock };
  const desk = 'use crate::stock::Level;\npub fn show(level: &Level, raw: &str) {\n    log("found", &raw, "in the file");\n    level.free();\n}\n';
  assert.deepEqual(await told(t, files, { 'src/stock.rs': stock.replace('free', 'left') }, 'src/desk.rs', desk), ['Level.free']);
});

test('C# and Java: keep every component of a qualified base when dropping type arguments', () => {
  for (const [base, expected] of [
    ['Scene', 'Scene'], ['Scene<Request>', 'Scene'], ['Scene.Input', 'Scene.Input'],
    ['Input<Request>', 'Input'], ['Scene<Request>.Input', 'Scene.Input'],
    ['Scene.With<Request>.Result<Row>', 'Scene.With.Result'],
    ['Scene<Dictionary<string, Row>>.Input', 'Scene.Input'],
  ]) {
    assert.deepEqual(extract('Request.cs', `class Request : ${base}, IRow { }`).bases.Request, [expected, 'IRow', 'System.Object'], base);
  }
  assert.deepEqual(extract('Request.java', 'class Request extends Scene<Request>.Input implements Row { }').bases.Request,
    ['Scene.Input', 'Row', 'java.lang.Object']);
  const ctor = 'class Request extends Scene<Request>.Form implements Row { Request(Scene<Request> scene) { scene.super(1); } }';
  assert.deepEqual(extract('Request.java', ctor, 'imports').uses.find((use) => use.name === 'Scene.Form.Form')?.calls, [1]);
});

test('a teammate moves a member to a nested base of a generic type, or removes it', async (t) => {
  for (const present of [true, false]) {
    const property = 'public bool Required { get; set; }';
    const cs = {
      'Shop.csproj': '<Project/>',
      'Scene.cs': `namespace Shop; class Scene<T> { public class Input { ${present ? property : ''} } }`,
      'Request.cs': `namespace Shop; class Request { ${property} }`,
      'Report.cs': '',
    };
    const moved = { 'Request.cs': 'namespace Shop; class Request : Scene<Request>.Input { }' };
    const report = 'namespace Shop; class Report { bool Read(Request request) => request.Required; }';
    assert.deepEqual(await told(t, cs, moved, 'Report.cs', report), present ? [] : ['Request.Required']);

    const method = 'boolean required() { return true; }';
    const java = {
      'shop/Scene.java': `package shop; class Scene<T> { class Input { ${present ? method : ''} } }`,
      'shop/Request.java': `package shop; class Request { ${method} }`,
      'shop/Report.java': '',
    };
    const changed = { 'shop/Request.java': 'package shop; class Request extends Scene<Request>.Input { Request(Scene<Request> scene) { scene.super(); } }' };
    const use = 'package shop; class Report { boolean read(Request request) { return request.required(); } }';
    assert.deepEqual(await told(t, java, changed, 'shop/Report.java', use), present ? [] : ['Request.required']);
  }
});

test('Rust: a variant is told of an enum with a derive that is not known, and a function is not', async (t) => {
  const args = (attributes) => `${attributes}\npub enum Format { Json, Text }\nimpl Format { pub fn all() {} pub fn short(&self) {} }\n`;
  const files = { 'Cargo.toml': '[package]\nname = "shop"\n', 'src/lib.rs': 'pub mod args;\npub mod print;\n', 'src/print.rs': '' };
  const use = (attributes, from, to, body = 'match format { Format::Json => 1, _ => 2 };', more = '') =>
    told(t, { ...files, 'src/args.rs': args(attributes) }, { 'src/args.rs': args(attributes).replaceAll(from, to) + more }, 'src/print.rs', `use crate::args::Format;\nfn print(format: Format) { ${body} }\n`);
  const all = 'Format::all(); format.short();';
  // As today.
  assert.deepEqual(await use('#[derive(Debug)]', 'Json', 'Lines'), ['Format.Json']);
  assert.deepEqual(await use('#[derive(Debug)]', 'all', 'every', all), ['Format.all']);

  for (const attributes of ['#[derive(Debug, clap::ValueEnum)]', '#[derive(EnumIter)]', '/// How to print.\n#[derive(Debug)]\n#[derive(ToSchema)]\n#[non_exhaustive]']) {
    assert.deepEqual(await use(attributes, 'Json', 'Lines'), ['Format.Json'], attributes);
    assert.deepEqual(await use(attributes, 'all', 'every', all), [], `${attributes}: a function`);
    assert.deepEqual(await use(attributes, 'short', 'brief', all), [], `${attributes}: a method`);
    assert.deepEqual(await use(attributes, 'Text', 'Plain'), [], `${attributes}: another variant`);
    assert.deepEqual(await use(attributes, 'Json', 'Lines', undefined, 'impl Format { pub const Json: Format = Format::Lines; }\n'), [], `${attributes}: a constant in its place`);
  }
  for (const attributes of ['#[bitflags]', '#[derive(ValueEnum)]\n#[value(rename_all = "lower")]', '#[bitflags]\n#[derive(ValueEnum)]']) assert.deepEqual(await use(attributes, 'Json', 'Lines'), [], attributes);
  // The teammate gave it an attribute that may write it anew.
  assert.deepEqual(await told(t, { ...files, 'src/args.rs': args('#[derive(ValueEnum)]') }, { 'src/args.rs': args('#[bitflags]\n#[derive(ValueEnum)]').replace('Json', 'Lines') }, 'src/print.rs', 'use crate::args::Format;\nfn print(format: Format) { match format { Format::Json => 1, _ => 2 }; }\n'), []);
  // A struct: the field may come through a Deref.
  const level = '#[derive(Debug, Deref)]\npub struct Level { pub on_hand: u32 }\n';
  assert.deepEqual(await told(t, { ...files, 'src/args.rs': level }, { 'src/args.rs': level.replace('on_hand', 'left') }, 'src/print.rs', 'use crate::args::Level;\nfn print(level: &Level) { level.on_hand; }\n'), []);
});

test('an example that takes the published package is not told of a change to the one in the repository', async (t) => {
  const core = { 'packages/core/package.json': '{ "name": "@shop/core", "version": "2.1.0", "main": "src/index.ts" }', 'packages/core/src/index.ts': 'export function open() {}\n' };
  const his = { 'packages/core/src/index.ts': 'export function start() {}\n' };
  const asks = (version, where = 'dependencies') => JSON.stringify({ name: 'app', [where]: { '@shop/core': version } });
  const use = (files, path) => told(t, { ...core, ...files }, his, path, "import { open } from '@shop/core';\nopen();\n");
  const npm = (workspaces) => ({ 'package.json': JSON.stringify({ name: 'root', workspaces }) });
  const pnpm = (text) => ({ 'package.json': '{ "name": "root" }', 'pnpm-workspace.yaml': text });
  const roots = [npm(['packages/*', 'apps/**']), npm({ packages: ['./packages/*', 'apps/**/'] }), pnpm("packages:\n  # all of them\n  - 'packages/*'\n  - \"apps/**\"\n\ncatalog:\n  react: ^19.0.0\n")];
  for (const root of roots) {
    for (const version of ['latest', '^2.0.0', '2.1.0', '*']) {
      // No workspace has it: npm takes the package from the registry.
      assert.deepEqual(await use({ ...root, 'examples/cart/package.json': asks(version) }, 'examples/cart/src/page.ts'), [], version);
      // This one is in the workspace, and gets the folder itself.
      assert.deepEqual(await use({ ...root, 'apps/shop/web/package.json': asks(version) }, 'apps/shop/web/src/page.ts'), ['open'], version);
    }
    for (const version of ['file:../../packages/core', 'link:../../packages/core', 'workspace:*']) assert.deepEqual(await use({ ...root, 'examples/cart/package.json': asks(version) }, 'examples/cart/page.ts'), ['open'], version);
    assert.deepEqual(await use({ ...root, 'examples/cart/package.json': asks('latest', 'devDependencies') }, 'examples/cart/page.ts'), []);
    // It does not say where it has it from, or its tsconfig does.
    assert.deepEqual(await use({ ...root, 'examples/cart/package.json': '{ "name": "app" }' }, 'examples/cart/page.ts'), ['open']);
    assert.deepEqual(await use({ ...root, 'examples/cart/package.json': asks('latest'), 'examples/cart/tsconfig.json': '{ "compilerOptions": { "paths": { "@shop/core": ["../../packages/core/src/index.ts"] } } }' }, 'examples/cart/page.ts'), ['open']);
    assert.deepEqual(await use(root, 'packages/core/test/open.test.ts'), ['open'], 'a package by its own name');
  }
  // Left out of the workspace by a `!`.
  assert.deepEqual(await use({ ...npm(['packages/*', 'apps/*', '!apps/old']), 'apps/old/package.json': asks('^2.0.0') }, 'apps/old/page.ts'), []);
  // An example that is a workspace of its own.
  const own = { 'examples/cart/package.json': '{ "name": "cart", "workspaces": ["web"] }', 'examples/cart/web/package.json': asks('^2.0.0') };
  assert.deepEqual(await use({ ...roots[0], ...own }, 'examples/cart/web/page.ts'), []);
  const cart = (version, root, where) => use({ ...root, 'examples/cart/package.json': asks(version, where) }, 'examples/cart/page.ts');
  // No workspace at all: npm links no folder by itself, and takes what a peer asks for from the registry too.
  for (const where of ['dependencies', 'peerDependencies', 'optionalDependencies']) assert.deepEqual(await cart('^2.0.0', {}, where), [], where);
  assert.deepEqual(await cart('npm:@shop/core@^2.0.0', roots[0]), []);
  // A path is one without `file:` too, also as Windows writes it, and beside a version for those who install it.
  for (const path of ['../../packages/core', '..\\..\\packages\\core', '..', 'catalog:']) assert.deepEqual(await cart(path, roots[0]), ['open'], path);
  const both = JSON.stringify({ peerDependencies: { '@shop/core': '^2.0.0' }, devDependencies: { '@shop/core': 'link:../../packages/core' } });
  assert.deepEqual(await use({ ...roots[0], 'examples/cart/package.json': both }, 'examples/cart/page.ts'), ['open']);
  for (const where of ['resolutions', 'overrides']) assert.deepEqual(await use({ ...roots[0], 'examples/cart/package.json': JSON.stringify({ dependencies: { '@shop/core': '^2.0.0' }, [where]: { '@shop/core': 'link:../../packages/core' } }) }, 'examples/cart/page.ts'), ['open'], where);
  assert.deepEqual(await use({ 'examples/package.json': asks('file:../packages/core'), 'examples/cart/package.json': asks('^2.0.0') }, 'examples/cart/page.ts'), [], 'the nearest counts');
  assert.deepEqual(await use({ 'package.json': asks('^1.0.0', 'devDependencies') }, 'packages/core/test/open.test.ts'), ['open'], 'the package itself, under a root that builds with the last one');
  // npm has no private package.
  assert.deepEqual(await cart('*', { 'packages/core/package.json': core['packages/core/package.json'].replace('{', '{ "private": true,') }), ['open']);
  // Lines as Windows ends them, and a list that is not indented.
  assert.deepEqual(await cart('latest', pnpm("packages: # all\r\n- 'packages/*'\r\n# and\r\n- apps/*\r\nsaveExact: true\r\n")), []);
  // What is not read here is as if every folder were in the workspace.
  const unread = ['packages: ["packages/*"]\n', 'packages: &all\n  - packages/*\n', 'packages:\n  - packages/*\n  - *more\n', 'packages:\n  - "packages/{core,ui}"\n', 'saveExact: true\n', ''].map(pnpm);
  unread.push(npm({ nohoist: ['react'] }), npm(['packages/@(core|ui)']), { 'package.json': '<<<<<<< HEAD\n{}\n' }, { 'lerna.json': '{ "packages": ["packages/*"] }' }, { 'rush.json': '{}' });
  for (const root of unread) assert.deepEqual(await cart('^2.0.0', root), ['open'], JSON.stringify(root));
  assert.deepEqual(await use({ 'package.json': asks('^2.0.0'), 'examples/cart/package.json': '{{ name }}' }, 'examples/cart/page.ts'), ['open']);
  assert.deepEqual(await cart('^2.0.0', { ...roots[0], 'lerna.json': '{}' }), [], 'the workspaces say it');
  // This repository: its packages ask for each other, and nothing of it is from npm.
  const root = fileURLToPath(new URL('..', import.meta.url));
  assert.equal(loadAliases(root, ['packages/daemon/package.json', 'packages/graph/package.json', 'packages/protocol/package.json']).published, undefined);
  // Yarn: a workspace in one is of both. A workspace may also begin below the root, and take from above itself.
  const shop = { 'apps/shop/package.json': '{ "name": "shop", "workspaces": ["plugins/*"] }', 'apps/shop/plugins/pay/package.json': asks('^2.0.0') };
  assert.deepEqual(await use({ ...npm(['packages/*', 'apps/*']), ...shop }, 'apps/shop/plugins/pay/page.ts'), ['open']);
  assert.deepEqual(await cart('^2.0.0', { 'web/pnpm-workspace.yaml': "packages:\n  - '../packages/*'\n  - '../examples/**'\n" }), ['open']);
  assert.deepEqual(await cart('^2.0.0', { 'web/pnpm-workspace.yaml': "packages:\n  - '../packages/*'\n" }), []);
});

test('an example that changes where it takes a package from is seen at the next sync, while another still takes the published one', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'coop-aliases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const names = ['@shop/core', 'constructor'];
  const asks = (version) => `{ "dependencies": { ${names.map((name) => `"${name}": "${version}"`).join(', ')} } }`;
  names.forEach((name, i) => {
    put(`packages/p${i}/package.json`, `{ "name": "${name}", "main": "index.ts" }`);
    put(`packages/p${i}/index.ts`, 'export function open() {}\n');
  });
  // Folders with the names of what every object has: no package.json in them asks for anything.
  const pages = ['examples/cart/page.ts', 'examples/cart/constructor/page.ts', 'examples/cart/__proto__/page.ts'];
  for (const page of [...pages, 'examples/other/page.ts']) put(page, '');
  put('examples/other/package.json', asks('^2.0.0'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const graph = new LocalGraph({ root }, graphModule, extract, () => {});
  const leads = (page) => [...graph.imports(page, names.map((name, i) => `import { open as o${i} } from '${name}';\no${i}();\n`).join('')).keys()].sort();
  const here = names.map((_, i) => `packages/p${i}/index.ts`);
  for (const [version, to] of [['^2.0.0', []], ['file:../../packages/p0', here], ['latest', []], ['workspace:*', here]]) {
    put('examples/cart/package.json', asks(version));
    await graph.sync();
    while (graph.progress.indexing) await new Promise((done) => setTimeout(done, 5));
    for (const page of pages) assert.deepEqual(leads(page), to, `${page} ${version}`);
    assert.deepEqual(leads('examples/other/page.ts'), []);
  }
});

test('Python: app/openai.py that has openai from a library is not what `import openai` means beside it', async (t) => {
  const wrapper = 'from openai import OpenAI\n\n\ndef client():\n    return OpenAI()\n';
  const files = { 'app/openai.py': wrapper, 'app/prices.py': 'from decimal import Decimal\n\n\ndef total():\n    return Decimal(1)\n' };
  const his = { 'app/openai.py': wrapper.replaceAll('OpenAI', 'AsyncOpenAI'), 'app/prices.py': files['app/prices.py'].replace('total', 'amount') };
  const use = (code, path = 'app/chat.py', mine = files, other = his) => told(t, mine, other, path, `${code}\n`);
  for (const path of ['app/chat.py', 'app/routes/chat.py']) {
    assert.deepEqual(await use('from openai import OpenAI\n\nllm = OpenAI()', path), [], path);
    assert.deepEqual(await use('import openai\n\nllm = openai.OpenAI()', path), [], path);
  }
  // The library is named in another way in there.
  for (const head of ['import openai', 'import openai as ai', 'from openai.types import Model', 'def client():\n    from openai import OpenAI']) {
    const text = `${head}\n\nOpenAI = 1\n`;
    assert.deepEqual(await use('from openai import OpenAI', 'app/chat.py', { 'app/openai.py': text }, { 'app/openai.py': text.replace('OpenAI = 1', 'Other = 1') }), [], head);
  }

  // By its whole path, or from the folder it is in, the file is meant.
  for (const code of ['from app.openai import OpenAI', 'from .openai import OpenAI', 'from . import openai\n\nopenai.OpenAI()']) assert.deepEqual(await use(code), ['OpenAI'], code);
  assert.deepEqual(await use('from prices import total'), ['total'], 'a file beside a script');
  // What a package imports of itself says nothing of a library.
  const shop = { 'shop/__init__.py': 'from shop.cart import total\n\nVERSION = 1\n', 'shop/cart.py': 'def total():\n    return 1\n' };
  assert.deepEqual(await use('from shop import VERSION', 'run.py', shop, { 'shop/__init__.py': 'from shop.cart import total\n\nRELEASE = 1\n' }), ['VERSION']);

  // It can become such a file, and stop being one, while the daemon runs.
  const code = new CodeGraph();
  const set = (path, text) => code.set(path, extract(path, text));
  set('app/chat.py', 'from openai import OpenAI\n\nllm = OpenAI()\n');
  for (const [text, users] of [['class OpenAI:\n    pass\n', ['app/chat.py#llm']], [wrapper, []], ['class OpenAI:\n    pass\n', ['app/chat.py#llm']]]) {
    set('app/openai.py', text);
    assert.deepEqual(code.usedBy('app/openai.py'), users, text);
  }
});

test('Python: an absolute import leads to another project of the repository that has its packages in the same namespace', async (t) => {
  const resolve = (from, specifier, files, among = files) => resolveAmong(from, specifier, new Set(among), loadAliases('.', files), new Set(files));
  const price = 'packages/core/src/acme/core/price.py';
  const cart = 'packages/api/src/acme/api/cart.py';
  const files = ['pyproject.toml', 'packages/core/pyproject.toml', 'packages/core/src/acme/core/__init__.py', price, 'packages/core/tests/unit/test_price.py', 'packages/api/pyproject.toml', 'packages/api/src/acme/api/__init__.py', cart, 'packages/api/tests/unit/test_cart.py'];
  assert.equal(resolve(cart, 'acme/core/price', files), price);
  assert.equal(resolve(cart, 'acme/core', files), 'packages/core/src/acme/core/__init__.py');
  assert.equal(resolve('tools/run.py', 'acme/core/price', files), price, 'from a file of no project');
  assert.equal(resolve('packages/core/tests/unit/test_price.py', 'acme/api/cart', files), cart, 'and the other way');
  // The namespace has as many folders as it likes, and no src/.
  const cloud = ['storage/pyproject.toml', 'storage/acme/cloud/storage/blob.py', 'queue/pyproject.toml', 'queue/acme/cloud/queue/job.py'];
  assert.equal(resolve('queue/acme/cloud/queue/job.py', 'acme/cloud/storage/blob', cloud), 'storage/acme/cloud/storage/blob.py');
  const his = { [price]: 'def order_total(n): ...\n' };
  const texts = { ...Object.fromEntries(files.map((file) => [file, ''])), [price]: 'def total(n): ...\n' };
  assert.deepEqual(await told(t, texts, his, cart, 'from acme.core.price import total\n\ntotal(1)\n'), ['total']);

  // Two services with an `app` each: what one of them lacks is not the other's.
  const services = ['a/pyproject.toml', 'a/app/main.py', 'a/app/core/log.py', 'b/pyproject.toml', 'b/app/main.py', 'b/app/settings.py', 'b/app/core/config.py'];
  assert.equal(resolve('a/app/main.py', 'app/settings', services), null, 'a file that git does not have here');
  assert.equal(resolve('a/app/main.py', 'app/core/config', services), null, 'in a folder that both have');
  assert.equal(resolve('a/app/main.py', 'app/core/log', services), 'a/app/core/log.py');
  // `acme` is a package of its own here, and hides the others.
  assert.equal(resolve(cart, 'acme/core/price', [...files, 'packages/api/src/acme/__init__.py']), null);
  const twice = [...files, 'packages/old/pyproject.toml', 'packages/old/src/acme/core/price.py'];
  assert.equal(resolve(cart, 'acme/core/price', twice), null, 'two projects have it');
});

test('Rust: a file with a `use other::*` is told for what it declares itself', async (t) => {
  const stock = (glob, open, free) => `${glob}\npub mod inner;\npub struct Level;\nimpl Level { pub fn ${free}(&self) {} }\npub fn ${open}(id: u32) -> Level { todo!() }\n`;
  const files = { 'Cargo.toml': '[package]\nname = "shop"\n', 'src/lib.rs': 'pub mod base;\npub mod desk;\npub mod stock;\n', 'src/base.rs': 'pub struct Shelf;\npub enum Kind { In }\n', 'src/desk.rs': '', 'src/stock/inner.rs': '' };
  const use = (glob, his = {}, path = 'src/desk.rs', from = 'crate::stock') =>
    told(t, { ...files, 'src/stock.rs': stock(glob, 'open', 'free') }, { 'src/stock.rs': stock(glob, 'load', 'left'), ...his }, path, `use ${from}::{open, Level};\nfn show(level: &Level) { open(1); level.free(); }\n`);
  const all = ['open', 'Level.free'];
  // As today.
  assert.deepEqual(await use(''), all);

  for (const glob of ['use crate::base::*;', 'use bevy::prelude::*;', '#[cfg(test)]\nmod tests { use super::*; }', '#[cfg(test)]\nmod tests { use crate::base::*; }', 'pub use crate::base::*;']) assert.deepEqual(await use(glob), all, glob);
  assert.deepEqual(await use('use crate::base::*;', {}, 'src/stock/inner.rs', 'super'), all, 'inside, and the other file has no such name');
  // The name may still be there.
  const moved = { 'src/base.rs': 'pub fn open(id: u32) {}\n' };
  const without = (names) => names.filter((name) => name !== 'Level.free');
  assert.deepEqual(without(await use('pub use crate::base::*;', moved)), [], 'moved, and passed on');
  assert.deepEqual(without(await use('use crate::base::*;', moved)), ['open'], 'moved, and not passed on');
  assert.deepEqual(without(await use('use crate::base::*;', moved, 'src/stock/inner.rs', 'super')), [], 'moved, and seen from inside');
  for (const glob of ['pub use bevy::prelude::*;', 'pub use crate::base::Kind::*;', 'declare! { open }']) assert.deepEqual(without(await use(glob)), [], glob);
  assert.deepEqual(without(await use('use bevy::prelude::*;', {}, 'src/stock/inner.rs', 'super')), [], 'another crate, seen from inside');
  assert.deepEqual(without(await use('pub use crate::base::*;', { 'src/base.rs': 'pub use crate::stock::*;\n' })), [], 'each passes on the other');
});


test('Rust: a private wildcard sees children of a crate with a custom library path (#1007)', async (t) => {
  const stock = (name, glob = '') => `${glob}\npub mod inner;\npub struct ${name};\n`;
  const files = { 'stock/Cargo.toml': '[package]\nname = "stock"\n[lib]\npath = "src/stock.rs"\n', 'stock/src/inner.rs': '', 'desk/Cargo.toml': '[package]\nname = "desk"\n', 'desk/src/main.rs': '' };
  const source = 'stock/src/stock.rs';
  const use = (glob, path, from) => told(t, { ...files, [source]: stock('File', glob) }, { [source]: stock('Node', glob) }, path, `use ${from}::File;\nfn show(_: &File) {}\n`);
  assert.deepEqual(await use('use std::fs::*;', 'stock/src/inner.rs', 'super'), []);
  assert.deepEqual(await use('', 'stock/src/inner.rs', 'super'), ['File']);
  assert.deepEqual(await use('use std::fs::*;', 'desk/src/main.rs', 'stock'), ['File']);
});

test('C#: a union is a type, with what is written in it', async (t) => {
  const file = (pet) => `namespace Shop;\npublic record Cat(string Name);\npublic record Dog(string Name);\n${pet}\n`;
  const body = '{ public string Tag => ""; public static Pet Of(string name) => null; public class Box { } }';
  const use = (code, was, now) => told(t, { 'Shop.csproj': '<Project/>', 'Pet.cs': was }, { 'Pet.cs': now }, 'Report.cs', `namespace Shop;\n${code}\n`);
  const record = file(`public abstract record Pet ${body}`);
  const union = file(`public union Pet(Cat, Dog) ${body}`);

  // The type is still there, and so is what the code uses of it.
  const shows = 'class Report { string Show(Pet pet, Pet.Box box) => pet.Tag + Pet.Of("a"); }';
  assert.deepEqual(await use(shows, record, union), [], 'a record that became a union');
  assert.deepEqual(await use('class Report { object Show(Pet pet) => pet.Value; }', file('public record Pet(object Value);'), union), [], 'Value, which every union has');
  assert.deepEqual(await use('class Report { Pet Make(Cat cat) => new Pet(cat); }', file('public class Pet { public Pet(Cat cat) { } public Pet(Dog dog) { } }'), union), [], 'a constructor for each of its types');
  assert.deepEqual(await use('class Report { void Show(Zoo.Pet pet) { } }', file('public class Zoo { public class Pet { } }'), file('public class Zoo { public union Pet(Cat, Dog); }')), [], 'a union inside a class');

  // It is not.
  assert.deepEqual(await use('class Report { string Show(Pet pet) => pet.Tag; }', record, file('public union Pet(Cat, Dog);')), ['Pet.Tag']);
  assert.deepEqual(await use('class Report { string Show(Pet pet) => pet.Tag; }', union, union.replace('Tag', 'Label')), ['Pet.Tag']);
  assert.deepEqual(await use('class Report { void Show(Pet pet) { } }', union, union.replaceAll('Pet', 'Animal')), ['Pet']);

  // What a union uses.
  const hound = record.replace('record Dog', 'record Hound');
  for (const types of ['Cat, Dog', 'Dog?, Cat', 'Cat, List<Dog>']) assert.deepEqual(await use(`public union Mine(${types});`, record, hound), ['Dog'], types);
  assert.deepEqual(await use('public union Mine(Cat, int) { public string Show(Cat cat) => cat.Name; }', record, record.replace('Cat(string Name)', 'Cat(string Nick)')), ['Cat.Name']);
  assert.deepEqual(await use('public union Mine(Cat, Dog) : IPet { public string Speak() => ""; }', 'namespace Shop;\npublic interface IPet { string Speak(); }\n', 'namespace Shop;\npublic interface IPet { string Speak(); object? Value { get; } }\n'), [], 'Value satisfies an interface member');
});

test('Java: var between the parentheses of a try has the type of its value', async (t) => {
  const ledger = 'package shop;\npublic class Ledger implements AutoCloseable {\n  public static Ledger open() { return null; }\n  public int total() { return 1; }\n  public int due;\n  public void close() { }\n}\n';
  const files = { 'shop/Ledger.java': ledger, 'shop/Desk.java': 'package shop;\npublic class Desk implements AutoCloseable { public Ledger ledger() { return null; } public int total() { return 1; } public void close() { } }\n' };
  const use = (code, from = 'total', to = 'sum') => told(t, files, { 'shop/Ledger.java': ledger.replaceAll(from, to) }, 'shop/Report.java', `package shop;\nclass Report { Ledger own; void f(Desk desk, java.util.List<Ledger> all) { ${code} } }\n`);
  // As today.
  assert.deepEqual(await use('try (Ledger ledger = Ledger.open()) { ledger.total(); }'), ['Ledger.total']);
  assert.deepEqual(await use('var ledger = Ledger.open(); ledger.total();'), ['Ledger.total']);

  for (const resource of ['var ledger = Ledger.open()', 'var ledger = new Ledger()', 'final var ledger = desk.ledger()', 'var ledger = own', 'var other = new Desk(); var ledger = other.ledger()']) {
    assert.deepEqual(await use(`try (${resource}) { ledger.total(); }`), ['Ledger.total'], resource);
  }
  assert.deepEqual(await use('try (var ledger = Ledger.open()) { ledger.due = 1; }', 'due', 'owed'), ['Ledger.due']);

  // The text does not give the type, it is another, or nothing of it is gone.
  for (const code of [
    'try (var ledger = all.get(0)) { ledger.total(); }',
    'try (var ledger = new Desk()) { ledger.total(); }',
    'try (var one = Ledger.open()) { one.close(); } try (var one = new Desk()) { one.total(); }',
    'try (own) { own.close(); }',
  ]) assert.deepEqual(await use(code), [], code);
  assert.deepEqual(await use('try (var ledger = Ledger.open()) { ledger.total(); }', 'due', 'owed'), []);
});

test('Python: what a name is can be asked first with match, or with type', async (t) => {
  const order = 'class Order:\n    def total(self) -> int:\n        return 1\n\n\nclass Rush(Order):\n    def total(self) -> int:\n        return 2\n\n\nclass Bill:\n    def total(self) -> int:\n        return 3\n';
  const files = { 'shop/__init__.py': '', 'shop/order.py': order };
  const use = (body) => told(t, files, { 'shop/order.py': order.replace('total', 'amount') }, 'shop/report.py', `from shop.order import Bill, Order, Rush\n\n\ndef show(order: Order, other: object):\n${body.split('\n').map((line) => `    ${line}`).join('\n')}\n`);
  // As today.
  assert.deepEqual(await use('return order.total()'), ['Order.total']);
  assert.deepEqual(await use('if isinstance(order, Rush):\n    return order.total()'), []);

  for (const pattern of ['Rush()', 'Rush() as rush', 'Bill() | Rush()', 'Rush(fee=fee)']) {
    assert.deepEqual(await use(`match order:\n    case ${pattern}:\n        return order.total()`), [], pattern);
  }
  assert.deepEqual(await use('if type(order) is Rush:\n    return order.total()'), []);
  assert.deepEqual(await use('return order.total() if type(order) == Rush else 0'), []);

  // Nothing here asks what `order` is.
  for (const body of [
    'match order:\n    case 1:\n        return 0\n    case _:\n        return order.total()',
    'match order:\n    case [Rush()]:\n        return order.total()',
    'match order:\n    case {"k": Rush()}:\n        return order.total()',
    'match order, other:\n    case _, Rush():\n        return order.total()',
    'match other:\n    case Rush():\n        return order.total()',
    'if type(order) is not Rush == True:\n    return order.total()',
    'print(type(order).__name__)\nreturn order.total()',
  ]) {
    assert.deepEqual(await use(body), ['Order.total'], body);
  }
});

test("TypeScript, JavaScript: a name read straight on import('./api') is told when a teammate removed it", async (t) => {
  const api = 'export function load(id: string) {}\nexport interface Row { id: string }\nexport default 1;\n';
  const his = api.replace('load', 'fetchRow').replace('Row {', 'Line {');
  const use = (code) => told(t, { 'src/api.ts': api, 'src/other.ts': api, 'src/page.ts': '' }, { 'src/api.ts': his }, 'src/page.ts', `${code}\n`);
  for (const code of [
    "export let row: import('./api').Row | null;",
    "export function show(rows: Map<string, import('./api').Row>) {}",
    "export type Row = import('./api').Row;",
    "export type Row = import/* c */('./api').Row;",
    "export const row = {} as import('./api').Row;",
    "export const row = {} satisfies import('./api').Row;",
    "export function isRow(x: unknown): x is import('./api').Row { return true; }",
    "export function assertRow(x: unknown): asserts x is import('./api').Row {}",
    "export type Row<T extends import('./api').Row> = T;",
    "export type Row<T = import('./api').Row> = T;",
    "export class Row implements import('./api').Row {}",
  ]) assert.deepEqual(await use(code), ['Row'], code);
  for (const code of [
    "export let load: typeof import('./api').load;",
    "export async function page() { return (await import('./api')).load('a'); }",
    "export async function page() { return ((await import('./api'))).load('a'); }",
    "export async function page() { return (await (import('./api'))).load('a'); }",
    "export const load = (await import('./api')).load;",
    "export const open = async () => ({ open: (await import('./api')).load });",
    "export async function page() { return (await import('./api')).load('a').then((row) => row); }",
  ]) assert.deepEqual(await use(code), ['load'], code);
  for (const code of [
    // The code works without it.
    "export async function page() { return (await import('./api')).load?.('a'); }",
    "export async function page() { return (await import('./api')).load ?? null; }",
    "export async function page() { if ((await import('./api')).load) return 1; }",
    // Not a name of that file, or none that can be told.
    "export const page = () => import('./api').then(show).catch(show).finally(show);",
    "export const page = () => import('./api').load;",
    "export const page = import('./api').load as any;",
    "export async function page() { return (await import('./api')).default; }",
    "export async function page(load: string) { return (await import('./api'))[load]; }",
    "export async function page() { return (await import('./other')).load('a'); }",
    "export async function page() { return (await fetch('./api')).load; }",
    "// import('./api').Row\nexport const text = \"import('./api').Row\";",
  ]) assert.deepEqual(await use(code), [], code);
});

test('React Native: a name of a file that there is once for each platform is told, whichever of them lost it', async (t) => {
  const button = 'export function Button() { return null; }\n';
  const both = { 'src/Button.ios.tsx': button, 'src/Button.android.tsx': button };
  const use = (files, his, from = './Button') => told(t, { 'package.json': '{ "name": "app" }\n', ...files }, his, 'src/App.tsx', `import { Button } from '${from}';\nexport const App = () => <Button />;\n`);
  const without = (...files) => Object.fromEntries(files.map((file) => [file, button.replace('Button', 'Press')]));
  // As today.
  assert.deepEqual(await use({ 'src/Button.tsx': button }, without('src/Button.tsx')), ['Button']);
  assert.deepEqual(await use(both, without('src/Button.ios.tsx'), './Button.ios'), ['Button'], 'one platform by its name');
  assert.deepEqual(await use(both, without('src/Button.android.tsx'), './Button.ios'), [], 'the other one');

  assert.deepEqual([...new Set(await use(both, without('src/Button.ios.tsx', 'src/Button.android.tsx')))], ['Button'], 'both');
  assert.deepEqual(await use(both, without('src/Button.ios.tsx')), ['Button'], 'only on iOS');
  assert.deepEqual(await use(both, without('src/Button.android.tsx')), ['Button'], 'only on Android');
  assert.deepEqual(await use({ 'src/Button.tsx': button, 'src/Button.web.tsx': button }, without('src/Button.web.tsx')), ['Button'], 'one for the web beside the one for the rest');
  assert.deepEqual(await use({ 'src/Button/index.ios.tsx': button, 'src/Button/index.android.tsx': button }, without('src/Button/index.android.tsx')), ['Button'], 'in a folder');

  assert.deepEqual(await use({ ...both, 'src/Button.test.tsx': button, 'src/ButtonGroup.ios.tsx': button }, without('src/Button.test.tsx', 'src/ButtonGroup.ios.tsx')), [], 'files of another name');
});

test('Java: a member used on a constant of an enum is told', async (t) => {
  const status = 'package shop;\npublic enum Status implements Named {\n  OPEN, PAID { @Override public int rank() { return 2; } };\n  public int code;\n  public int rank() { return 1; }\n  public String label() { return ""; }\n  public Status next() { return PAID; }\n}\n';
  const files = { 'shop/Status.java': status, 'shop/Named.java': 'package shop;\npublic interface Named { default String title() { return ""; } }\n', 'shop/Order.java': 'package shop;\npublic class Order { public enum Kind { NEW; public int rank() { return 1; } } }\n' };
  const use = (code, file, from, to) => told(t, files, { [file]: files[file].replaceAll(from, to) }, 'shop/Report.java', `package shop;\nclass Report { Object f() { ${code} } }\n`);
  // As today.
  assert.deepEqual(await use('Status status = Status.PAID; return status.label();', 'shop/Status.java', 'label', 'text'), ['Status.label']);

  for (const code of ['return Status.PAID.label();', 'return Status.PAID.next().label();', 'var status = Status.PAID; return status.label();', 'return Status.PAID == null ? "" : Status.PAID.label();']) {
    assert.deepEqual(await use(code, 'shop/Status.java', 'label', 'text'), ['Status.label'], code);
  }
  assert.deepEqual(await use('return Status.PAID.code;', 'shop/Status.java', 'code', 'id'), ['Status.code']);
  assert.deepEqual(await use('return Order.Kind.NEW.rank();', 'shop/Order.java', 'rank', 'order'), ['Order.Kind.rank'], 'an enum inside a class');
  assert.deepEqual(await use('return Status.PAID.title();', 'shop/Named.java', 'title', 'text'), ['Named.title'], 'from an interface');

  // Nothing that the code uses is gone.
  assert.deepEqual(await use('return Status.PAID.label();', 'shop/Status.java', 'code', 'id'), []);
  assert.deepEqual(await use('return Status.PAID.name();', 'shop/Status.java', 'label', 'text'), []);
  const asClass = 'package shop;\npublic class Status { public static final Status OPEN = new Status(), PAID = new Status(); public String label() { return ""; } }\n';
  assert.deepEqual(await use('return Status.PAID.label();', 'shop/Status.java', status, asClass), [], 'a class by now');
});

test('TypeScript: a renamed key of a constant object is told, as a member of an enum is', async (t) => {
  const use = (was, now = was.replaceAll('cart', 'basket'), code = 'export const link = ROUTES.cart;') => told(t, { 'src/routes.ts': was }, { 'src/routes.ts': now }, 'src/menu.ts', `import { ROUTES } from './routes';\n${code}\n`);
  // As today.
  assert.deepEqual(await use("export enum ROUTES { home = '/', cart = '/cart' }"), ['ROUTES.cart']);

  const plain = "export const ROUTES = { home: '/', cart: '/c' };";
  for (const was of [
    "export const ROUTES = { home: '/', cart: '/c' } as const;",
    plain,
    "export const ROUTES = { cart: '/c' } satisfies Record<string, string>;",
    "export const ROUTES = { cart: '/c' } as const satisfies Record<string, string>;",
    "const ROUTES = { cart: '/c' };\nexport { ROUTES };",
    "export const ROUTES = {\n  // Where one pays.\n  'cart': '/c',\n};",
    'export const ROUTES = { cart() { return 1; }, home: () => 2 };',
    'const cart = 1;\nexport const ROUTES = { cart };',
  ]) assert.deepEqual(await use(was), ['ROUTES.cart'], was);
  assert.deepEqual(await use(plain, undefined, 'if (ROUTES.cart.length) ROUTES.home.trim();'), ['ROUTES.cart']);

  // The object may have more than the text says.
  for (const was of [
    "export const ROUTES = { ...more, cart: '/c' };",
    "export const ROUTES = { [key]: 1, cart: '/c' };",
    "export const ROUTES: Record<string, string> = { cart: '/c' };",
    "export const ROUTES = { cart: '/c' } as Routes;",
    "export const ROUTES = make({ cart: '/c' });",
    "export let ROUTES = { cart: '/c' };",
  ]) assert.deepEqual(await use(was), [], was);
  for (const now of ["{ home: '/', ...more };", 'make();', "{ home: '/' };\nROUTES.cart = '/c';", "{ home: '/' };\nROUTES['cart'] = '/c';", "{ home: '/' };\nObject.assign(ROUTES, more);"]) assert.deepEqual(await use(plain, `export const ROUTES = ${now}`), [], now);
  for (const later of ["(ROUTES as any).cart = '/c';", "(<any>ROUTES)['cart'] ??= '/c';", "Object.defineProperty(ROUTES, 'cart', { value: 1 });"]) assert.deepEqual(await use(plain, `export const ROUTES = { home: '/' };\n${later}`), [], later);
  for (const other of ["ROUTES.home.at = '/c';", 'const at = Object.values(ROUTES);', "const more = Object.assign({ cart: 1 }, ROUTES);", "MORE.cart = '/c';"]) assert.deepEqual(await use(plain, `export const ROUTES = { home: {} };\n${other}`), ['ROUTES.cart'], other);
  assert.deepEqual(await use(plain, "export const ROUTES = { home: '/', __proto__: more };"), [], '__proto__');
  // An object, then an enum.
  assert.deepEqual(await use(plain, "export enum ROUTES { home = '/' }"), ['ROUTES.cart']);
  // Another ROUTES, another key, and what every object has.
  for (const code of ['export const link = (ROUTES: any) => ROUTES.cart;', 'export function link() { const ROUTES = load(); return ROUTES.cart; }', 'export const link = ROUTES.home;']) assert.deepEqual(await use(plain, undefined, code), [], code);
  assert.deepEqual(await use('export const ROUTES = { toString: () => 1 };', 'export const ROUTES = { text: () => 1 };', 'ROUTES.toString();'), [], 'toString');
});

test('Java: a method that a class has from its base class is told when it is called', async (t) => {
  const [root, base] = ['shop/Root.java', 'shop/Base.java'];
  const files = {
    [root]: 'package shop;\npublic class Root { protected void open(int a) { } }\n',
    [base]: 'package shop;\npublic class Base<T> extends Root { protected void check(int a) { } }\n',
    'shop/Other.java': 'package shop;\npublic class Other { protected void check(int a) { } }\n',
    'shop/Checks.java': 'package shop;\npublic interface Checks { default void check(int a) { } }\n',
    'shop/Tools.java': 'package shop;\npublic class Tools { public static void check(int a) { } }\n',
  };
  const use = (body, his, head = 'class Report extends Base', imports = '') => told(t, files, his, 'shop/Report.java', `package shop;\n${imports}${head} { ${body} }\n`);
  const renamed = { [base]: files[base].replace('check', 'validate') };
  for (const body of ['void f() { check(1); }', 'void f() { this.check(1); }', 'void f() { super.check(1); }', 'void f() { run(() -> check(1)); }', 'void check(int a) { super.check(a); }']) {
    assert.deepEqual(await use(body, renamed), ['Base.check'], body);
  }
  assert.deepEqual(await use('void f() { check(1); }', renamed, 'class Report extends Base<String>'), ['Base.check']);
  assert.deepEqual(await use('void f() { open(1); }', { [root]: files[root].replace('open', 'start') }), ['Root.open'], 'from the base of the base');
  assert.deepEqual(await use('void f() { check(1); }', { [base]: files[base].replace('int a', 'int a, int b') }), ['Base.check without b'], 'it asks for more');

  // It is still there, further up.
  const moved = { [base]: files[base].replace('protected void check(int a) { }', ''), [root]: files[root].replace('{ protected', '{ protected void check(int a) { } protected') };
  assert.deepEqual(await use('void f() { check(1); }', moved), []);
  // It may be another one.
  for (const [body, head, imports] of [
    ['void check(String a) { } void f() { check(1); }'],
    ['void check(int a) { } void f() { this.check(1); }'],
    ['void f() { new Other() { void g() { check(1); } }; }'],
    ['class Inner extends Other { void f() { check(1); } }'],
    ['void f() { check(1); }', 'class Report extends Base implements Checks'],
    ['void f() { check(1); }', 'class Report'],
    ['void f() { check(1); }', undefined, 'import static shop.Tools.check;\n'],
  ]) assert.deepEqual(await use(body, renamed, head, imports), [], `${head ?? ''} ${body}`);
});

test('Java: verify of Mockito gives what it is given', async (t) => {
  const files = { 'shop/Mail.java': 'package shop; public class Mail { public void send(String to) { } }' };
  const renamed = { 'shop/Mail.java': files['shop/Mail.java'].replace('send', 'deliver') };
  const java = (body, brought = 'import static org.mockito.Mockito.*;', more = '') =>
    told(t, files, renamed, 'shop/OrderTest.java', `package shop; ${brought} class OrderTest { Mail mail; Other other; void sends(Mail given) { ${body} } ${more} }`);
  // As today.
  assert.deepEqual(await java('mail.send("bob");'), ['Mail.send']);

  for (const body of ['verify(mail).send("bob");', 'verify(given, times(2)).send("bob");', 'verify(this.mail, never()).send("bob");']) assert.deepEqual(await java(body), ['Mail.send'], body);
  assert.deepEqual(await java('verify(mail).send("bob");', 'import static org.mockito.Mockito.verify;'), ['Mail.send']);
  assert.deepEqual(await java('Mockito.verify(mail).send("bob");', 'import org.mockito.Mockito;'), ['Mail.send']);

  assert.deepEqual(await java('verify(other).send("bob");'), []);
  assert.deepEqual(await java('verify(mail).send("bob");', 'import static shop.Checks.verify;'), [], 'of another class');
  assert.deepEqual(await java('verify(mail).send("bob");', undefined, 'Other verify(Mail mail) { return null; }'), [], 'of its own');
});

test("TypeScript, JavaScript: a name used in import('./map').then(...) is told when a teammate removed it", async (t) => {
  const map = 'export function Map() {}\nexport default 1;\n';
  const files = { 'src/map.tsx': map, 'src/other.tsx': map, 'src/page.tsx': '' };
  const use = (code) => told(t, files, { 'src/map.tsx': map.replace('Map', 'WorldMap') }, 'src/page.tsx', `${code}\n`);
  for (const code of [
    "export const Page = lazy(() => import('./map').then((m) => ({ default: m.Map })));",
    "export const Page = lazy(() => import('./map').then(({ Map }) => ({ default: Map })));",
    "export const Page = lazy(() => import('./map').then(({ Map: Inner }) => ({ default: Inner })));",
    "export const Page = dynamic(() => import('./map').then((module) => module.Map), { ssr: false });",
    "export const routes = [{ path: 'map', loadComponent: () => import('./map').then(m => m.Map) }];",
    "export const open = () => import('./map').then(async (m) => { await m.Map(); });",
    "export const open = () => import('./map').then(function (m) { return m.Map(); });",
    "export const open = () =>\n  import('./map')\n    // the large one\n    .then((m) => m.Map())\n    .catch(() => null);",
    "export const open = (rows) => import('./map').then((m) => rows.map((row) => m.Map(row)));",
  ]) assert.deepEqual(await use(code), ['Map'], code);
  for (const code of [
    // The code works without it.
    "export const open = () => import('./map').then((m) => m.Map?.());",
    "export const open = () => import('./map').then((m) => m.Map ?? null);",
    "export const open = () => import('./map').then((m) => { if (m.Map) return 1; });",
    "export const open = () => import('./map').then(({ Map = null }) => Map);",
    // Another `m`, another `Map`, or another module.
    "export const open = (rows) => import('./map').then((m) => rows.map((m) => m.Map));",
    "export const open = (rows) => import('./map').then((m) => { for (const m of rows) m.Map(); });",
    "export const open = (row) => import('./map').then((m) => row.m.Map);",
    "export const open = (m) => import('./map').then(() => m.Map);",
    "export const open = () => import('./map').then((m) => m.default).then((m) => m.Map);",
    "export const open = () => import('./map').catch((m) => m.Map);",
    "export const open = () => import('./other').then((m) => m.Map);",
    "export const open = () => fetch('./map').then((m) => m.Map);",
    "export const open = (Map) => import('./map').then((m) => m[Map]);",
    "export const open = () => import('./map').then((m) => m.default);",
    "export const open = () => import('./map').then(show);",
    "vi.mock('./map', () => ({ Map: vi.fn() }));\nexport const open = () => import('./map').then((m) => m.Map());",
  ]) assert.deepEqual(await use(code), [], code);
});

test('Python: a field read on self.order is told, where the class body gives order its type', async (t) => {
  const order = 'from dataclasses import dataclass\n\n\n@dataclass\nclass Order:\n    total: int\n    note: str = ""\n';
  const files = { 'shop/__init__.py': '', 'shop/order.py': order, 'shop/other.py': 'class Other:\n    total: int\n' };
  const use = (text) => told(t, files, { 'shop/order.py': order.replace('total', 'amount') }, 'shop/mail.py', `from .order import Order\nfrom .other import Other\n\n\n${text}\n`);
  const mail = (body, line, decorator = '') => `class Mail:\n    ${body}\n\n    ${decorator ? decorator + '\n    ' : ''}def text(self):\n        ${line}`;
  // As today.
  assert.deepEqual(await use('def text(order: Order):\n    return order.total'), ['Order.total']);
  for (const text of [
    mail('order: Order', 'return self.order.total'),
    mail('order: Order', 'return self.order.total', '@property'),
    mail('order: Order | None = None', 'return self.order.total'),
    mail('order: Order', 'return [self.order.total + n for n in range(3)]'),
    mail('orders: list[Order]', 'return sum(one.total for one in self.orders)'),
    mail('orders: list[Order]', 'for one in self.orders:\n            print(one.total)'),
    `@dataclass\n${mail('order: Order', 'return self.order.total')}`,
  ]) assert.deepEqual(await use(text), ['Order.total'], text);
  // Another type, or one that the text does not tell.
  for (const text of [
    mail('order: Other', 'return self.order.total'),
    mail('order = None', 'return self.order.total'),
    mail('order = Order()', 'return self.order.total'),
    mail('order: Order', 'return [self.order.total for self in others]'),
    mail('order: Order', 'self = other\n        return self.order.total'),
    mail('order: Order', 'return self.order.total', '@staticmethod'),
    mail('order: Order', 'return self.order.total', '@classmethod'),
    mail('order: Order', 'return self.order.total', '@outer\n    @staticmethod'),
    mail('order: Order', 'return self.order.note'),
    mail('order: Order', 'return self.order.parent.total'),
    mail('orders: list[Order]', 'return self.orders.total'),
    mail('order: Order', 'return self.order.total if hasattr(self.order, "total") else 0'),
    mail('order: Order\n\n    @property\n    def order(self): ...', 'return self.order.total'),
    mail('order: Order', 'class Line:\n            def text(self):\n                return self.order.total'),
    `order: Order = load()\n\n\n${mail('size: int', 'return self.order.total')}`,
  ]) assert.deepEqual(await use(text), [], text);
});

test('Python: Annotated[Order, ...], tuple[Order, ...] and quotes inside an annotation say the type of a value', async (t) => {
  const order = 'from dataclasses import dataclass\n\n\n@dataclass\nclass Order:\n    total: int\n    note: str = ""\n';
  const use = (body) => told(t, { 'shop/__init__.py': '', 'shop/order.py': order }, { 'shop/order.py': order.replace('total', 'amount') }, 'shop/routes.py', `import typing\nfrom typing import Annotated, Literal, Optional, Tuple\n\nfrom .order import Order\n\n\n${body}\n`);
  const one = (type) => use(`def pay(order: ${type}):\n    return order.total`);
  const many = (type) => use(`def pay(orders: ${type}):\n    return [order.total for order in orders]`);
  // As today.
  for (const type of ['Order', '"Order"', 'Order | None', '"Order | None"', 'Optional[Order]']) assert.deepEqual(await one(type), ['Order.total'], type);
  for (const type of ['list[Order]', 'list[Order] | None']) assert.deepEqual(await many(type), ['Order.total'], type);

  for (const type of ['Annotated[Order, Depends(load)]', 'typing.Annotated[Order, Depends(load), "a, b"]', 'Annotated["Order", Depends(load)]', '"Annotated[Order, Depends(load)]"', 'Annotated[Order | None, Body(embed=True)]', 'Annotated[Optional[Order], Body()]', 'Optional["Order"]', 'Annotated[\n    Order,\n    Depends(load),\n]']) assert.deepEqual(await one(type), ['Order.total'], type);
  for (const type of ['tuple[Order, ...]', 'Tuple[Order, ...]', 'tuple["Order", ...]', 'list["Order"]', 'Annotated[list[Order], Body()]']) assert.deepEqual(await many(type), ['Order.total'], type);
  assert.deepEqual(await use('order: Annotated[Order, 1] = load()\nprint(order.total)'), ['Order.total'], 'a variable');

  for (const type of ['Annotated[str, Order]', 'Annotated[dict[str, Order], 1]', 'Annotated[list[Order], 1]', 'tuple[Order, ...]', 'type[Order]', 'Literal["Order"]']) assert.deepEqual(await one(type), [], type);
  for (const type of ['tuple[Order, str]', 'tuple[str, Order]', 'dict[str, Order]', 'Annotated[Order, 1]', 'list[tuple[Order, ...]]']) assert.deepEqual(await many(type), [], `${type}: its elements`);
  assert.deepEqual(await use('def pay(order: Annotated[Order, 1]):\n    return order.note'), [], 'another field');
});

test('Rust: of two lines with a `*`, the one whose module has the name is told', async (t) => {
  const stock = 'pub fn open(a: u32) {}\npub struct Level { pub on_hand: u32 }\n';
  const files = {
    'Cargo.toml': '[package]\nname = "shop"\n',
    'src/lib.rs': 'pub mod both;\npub mod cart;\npub mod far;\npub mod other;\npub mod stock;\n',
    'src/both.rs': 'pub fn open(a: u32) {}\n',
    'src/far.rs': 'pub use serde::*;\n',
    'src/other.rs': 'pub fn close() {}\npub enum Kind { In, Out }\n',
    'src/stock.rs': stock,
  };
  const use = (text, from = 'open', to = 'load', more = {}, here = {}) => {
    const all = { ...files, ...here };
    return told(t, all, { 'src/stock.rs': all['src/stock.rs'].replace(from, to), ...more }, 'src/cart.rs', text);
  };
  const open = 'fn f() { open(1); }\n';
  // As today.
  assert.deepEqual(await use(`use crate::stock::*;\n${open}`), ['open']);
  for (const head of ['use crate::stock::*;\nuse crate::other::*;\n', 'use crate::other::*;\nuse crate::stock::*;\n']) {
    assert.deepEqual(await use(head + open), ['open'], head);
    assert.deepEqual(await use(`${head}fn f(level: &Level) -> u32 { level.on_hand }\n`, 'on_hand', 'count'), ['Level.on_hand'], head);
  }
  // Another one has it too, or may have it.
  for (const line of ['use crate::both::*;', 'use crate::far::*;', 'use serde::*;', 'use crate::other::Kind::*;']) assert.deepEqual(await use(`use crate::stock::*;\n${line}\n${open}`), [], line);
  assert.deepEqual(await use(`use crate::stock::*;\nuse crate::other::*;\n${open}`, 'open', 'load', { 'src/other.rs': 'pub fn open(a: u32) {}\n' }), [], 'he moved it there');
  assert.deepEqual(await use(`use crate::stock::*;\nuse crate::other::*;\nfn open(a: u32) {}\n${open}`), [], 'its own');
  const two = 'use crate::stock::*;\nuse crate::other::*;\n';
  assert.deepEqual(await use(`${two}use crate::helpers::*;\n${open}`, 'open', 'load', {}, { 'src/helpers.rs': 'pub fn wait() {}\n' }), ['open'], 'three');
  assert.deepEqual(await use(two + open, 'a: u32', 'a: u32, b: u32'), ['open without b'], 'asks for more');
  assert.deepEqual(await use(two + open, 'a: u32', 'a: u32, b: u32', { 'src/other.rs': 'pub fn open(a: u32) {}\n' }), [], 'asks for more, and another one has it');
  assert.deepEqual(await use(`${two}fn f() { Level::new(1); }\n`, 'new', 'make', {}, { 'src/stock.rs': `${stock}impl Level { pub fn new(a: u32) {} }\n` }), ['Level.new'], 'a function of a type');
  assert.deepEqual(await use(two + open, 'open', 'load', { 'src/other.rs': 'pub use crate::stock::load as open;\n' }), [], 'he passes it on there');
  assert.deepEqual(await use(two + open, 'open', 'load', {}, { 'src/other.rs': 'make! { open }\n' }), [], 'a macro may write it');
  assert.deepEqual(await use(`use crate::stock::*;\nuse crate::gone::*;\n${open}`), [], 'a module that is not there');
  assert.deepEqual(await use(`${two}fn f() { print!("{}", open); }\n`), [], 'given to a macro');
});

test('Python: an import in `with suppress(ImportError)` is no break, nor one that a test wants to fail', async (t) => {
  const files = { 'shop/fast.py': 'def total():\n    return 1\n' };
  const use = (code) => told(t, files, { 'shop/fast.py': 'def sum_up():\n    return 1\n' }, 'shop/cart.py', `${code}\n`);
  const inside = (head) => `${head}\n    from .fast import total`;
  for (const head of [
    'with suppress(ImportError):',
    'with contextlib.suppress(ImportError):',
    'with contextlib.suppress(ImportError, AttributeError):',
    'with suppress(\n    AttributeError,\n    ModuleNotFoundError,\n):',
    'with suppress(Exception):',
    'with pytest.raises(ImportError):',
    'with pytest.raises(ImportError, match="total"):',
    'with lock, suppress(ImportError):',
    'with pytest.raises((ValueError, ImportError)) as error:',
  ]) assert.deepEqual(await use(inside(head)), [], head);
  assert.deepEqual(await use('class TestFast:\n    def test_gone(self):\n        with self.assertRaises(ImportError):\n            from .fast import total'), []);
  assert.deepEqual(await use('with suppress(ImportError):\n    if fast:\n        from .fast import total'), []);
  // A file that is gone is the same.
  const modules = (code) => extract('shop/cart.py', `${code}\n`, 'imports').modules.map((item) => item.from);
  assert.deepEqual(modules(`${inside('with suppress(ImportError):')}\nfrom .tax import rate`), ['./tax']);

  for (const code of [
    'from .fast import total',
    inside('with suppress(ValueError):'),
    inside('with suppress(ValueError):  # not an ImportError'),
    inside('with open("ImportError.txt") as file:'),
    inside('with pytest.raises(ValueError, match="ImportError"):'),
    'with suppress(ImportError):\n    import fastjson\nfrom .fast import total',
    'with suppress(ImportError):\n    import fastjson\n\ndef f():\n    from .fast import total',
  ]) assert.deepEqual(await use(code), ['total'], code);
});

test('an import of a built file by its path leads to what it is built from (#1038)', async (t) => {
  const set = 'export function run() {}\n';
  const files = {
    'packages/nodes/package.json': '{ "name": "@shop/nodes", "main": "dist/index.js" }',
    'packages/nodes/src/index.ts': '',
    'packages/nodes/src/items/set.ts': set,
    'packages/plain/package.json': '{ "name": "plain" }',
    'packages/plain/items/set.ts': set,
    // Here `dist` is in git.
    'packages/kept/package.json': '{ "name": "kept" }',
    'packages/kept/dist/set.js': set,
    'packages/kept/src/set.ts': set,
  };
  const use = (path, from, source) => told(t, files, { [source]: 'export function start() {}\n' }, path, `import { run } from '${from}';\nrun();\n`);
  const [nodes, plain] = ['packages/nodes/src/items/set.ts', 'packages/plain/items/set.ts'];
  for (const [path, from, source] of [
    ['packages/nodes/test/set.test.ts', '../dist/items/set.js', nodes],
    ['packages/nodes/test/set.test.ts', '../dist/items/set', nodes],
    ['packages/nodes/test/deep/set.test.ts', '../../dist/esm/items/set.js', nodes],
    ['packages/nodes/test/set.test.ts', '../dist/cjs/items/set.js', nodes],
    ['apps/web/page.ts', '@shop/nodes/dist/items/set', nodes],
    ['apps/web/page.ts', '@shop/nodes/dist/items/set.js', nodes],
    ['packages/plain/test/set.test.ts', '../dist/items/set.js', plain],
    ['apps/web/page.ts', 'plain/dist/items/set', plain],
    ['apps/web/page.ts', 'kept/dist/set.js', 'packages/kept/dist/set.js'],
  ]) assert.deepEqual(await use(path, from, source), ['run'], `${from} in ${path}`);
  assert.deepEqual(await use('apps/web/page.ts', 'kept/dist/set.js', 'packages/kept/src/set.ts'), [], 'the file that is there comes first');
  assert.deepEqual(await use('packages/nodes/test/set.test.ts', '../mydist/items/set.js', nodes), []);

  // A guess is never a reason to say that an import is broken: the build may take a file that moved from its new place.
  const resolve = (from, specifier, among = Object.keys(files), sure = false) => resolveAmong(from, specifier, new Set(among), { baseUrl: null, paths: [] }, undefined, sure);
  const sure = (specifier) => resolve('packages/nodes/test/set.test.ts', specifier, undefined, true);
  assert.equal(sure('../dist/items/set.js'), null);
  assert.equal(sure('../src/items/set.js'), nodes);

  for (const built of ['set.mjs', 'set.cjs', 'set.d.ts']) assert.equal(resolve('packages/nodes/test/set.test.ts', `../dist/items/${built}`), nodes, built);
  assert.equal(resolve('test/a.test.ts', '../dist/a.js', ['a.ts', 'src/a.ts']), 'src/a.ts', 'in the root, and `src/` first');
  assert.equal(resolve('test/a.test.ts', '../dist/esm/a.js', ['src/a.ts', 'src/esm/a.ts']), 'src/esm/a.ts', 'a folder of the sources with that name');
  assert.equal(resolve('test/a.py', '../dist/a', ['src/a.py']), null, 'not in Python');
});

test('Go: a table test names what it uses on the fields of its cases (#1211)', async (t) => {
  const files = { 'go.mod': 'module shop\n\ngo 1.24\n', 'stock/level.go': 'package stock\n\ntype Level struct{ OnHand int }\n\nfunc (l Level) Free() int { return 1 }\n' };
  const renamed = { 'stock/level.go': files['stock/level.go'].replace('OnHand', 'Count').replace('Free', 'Available') };
  const go = (body) => told(t, files, renamed, 'app/run_test.go', `package app\n\nimport (\n\t"testing"\n\n\t"shop/stock"\n)\n\nfunc TestFree(t *testing.T) {\n${body}\n}\n`);
  // As today.
  assert.deepEqual(await go('level := stock.Level{}\nlevel.Free()'), ['Level.Free']);

  for (const body of [
    'tests := []struct{ name string; level stock.Level }{{"a", stock.Level{}}}\nfor _, tt := range tests { tt.level.Free() }',
    'tests := []struct{ name string; level, other *stock.Level }{}\nfor _, tt := range tests { t.Run(tt.name, func(t *testing.T) { tt.other.Free() }) }',
    'tests := map[string]struct{ level stock.Level }{}\nfor name, tt := range tests { t.Log(name, tt.level.Free()) }',
    'for _, tt := range [...]struct{ levels []stock.Level }{} { for _, level := range tt.levels { level.Free() } }',
    'tests := []struct{ level stock.Level }{}\nfor i := range tests { tests[i].level.Free() }',
    'one := struct{ level stock.Level }{}\none.level.Free()',
    'var tests []struct{ level stock.Level }\nfor _, tt := range tests { tt.level.Free() }',
    'tests := [2]struct{ level stock.Level }{}\nfor _, tt := range tests { _ = tt.level.OnHand }',
    'run := func(tests []struct{ level stock.Level }) { for _, tt := range tests { tt.level.Free() } }\nrun(nil)',
    'one := new(struct{ level stock.Level })\none.level.Free()',
  ]) assert.deepEqual(await go(body), body.includes('OnHand') ? ['Level.OnHand'] : ['Level.Free'], body);

  for (const body of [
    'tests := []struct{ Free func() int }{}\nfor _, tt := range tests { tt.Free() }',
    'tests := []struct{ level Other }{}\nfor _, tt := range tests { tt.level.Free() }',
    'tests := []struct{ level stock.Level }{}\nfor _, tt := range tests { level := other(tt); level.Free() }',
    'stock := 1\ntests := []struct{ level stock.Level }{}\nfor _, tt := range tests { tt.level.Free() }',
  ]) assert.deepEqual(await go(body), [], body);
});

test('Rust: a loop over a list that is declared in the function gives its elements', async (t) => {
  const files = {
    'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\nedition = "2024"\n',
    'src/lib.rs': 'pub mod report;\npub mod stock;\n',
    'src/stock.rs': 'pub struct Level { pub on_hand: u32 }\nimpl Level { pub fn free(&self) -> u32 { 1 } }\n',
  };
  const renamed = { 'src/stock.rs': files['src/stock.rs'].replace('on_hand', 'count').replace('free', 'available') };
  const rust = (parameters, body, before = '') => told(t, files, renamed, 'src/report.rs', `use crate::stock::Level;\n${before}\nfn report(${parameters}) { ${body} }\n`);
  // As today.
  assert.deepEqual(await rust('level: &Level', 'level.on_hand;'), ['Level.on_hand']);

  for (const type of ['&[Level]', 'Vec<Level>', '&Vec<Level>', '&mut [Level]', '[Level; 3]', '&[&Level]']) assert.deepEqual(await rust(`levels: ${type}`, 'for level in levels { level.on_hand; }'), ['Level.on_hand'], type);
  for (const list of ['&levels', '&mut levels', 'levels.iter()', 'levels.iter_mut()', 'levels.into_iter()']) assert.deepEqual(await rust('mut levels: Vec<Level>', `for level in ${list} { level.free(); }`), ['Level.free'], list);
  assert.deepEqual(await rust('', 'let levels: Vec<Level> = Vec::new(); for level in &levels { level.free(); }'), ['Level.free']);

  for (const [parameters, body] of [
    ['levels: Vec<Other>', 'for level in levels { level.free(); }'],
    ['levels: Vec<Option<Level>>', 'for level in levels { level.free(); }'],
    ['levels: HashMap<String, Level>', 'for level in levels { level.free(); }'],
    ['levels: Vec<Level>', 'for (i, level) in levels.iter().enumerate() { level.free(); }'],
    ['levels: Vec<Level>', 'for level in levels.iter().map(other) { level.free(); }'],
    ['levels: Vec<Level>', 'levels.free();'],
    ['levels: Vec<Level>', 'let levels = other(levels); for level in levels { level.free(); }'],
    ['levels: Vec<Level>, level: Other', 'for level in levels { } level.free();'],
  ]) assert.deepEqual(await rust(parameters, body), [], `${parameters}: ${body}`);
  assert.deepEqual(await rust('levels: Vec<Level>', 'for level in levels { level.free(); }', 'struct Vec<T>(T);'), [], 'a Vec of its own');
});

test('a declaration is found with the end of its path, when one file only has it (#1210)', () => {
  const files = {
    'src/cart.ts': 'export function total() {}\n',
    'src/pay.ts': 'export function pay() {}\n',
    'web/pay.ts': 'export function pay() {}\n',
    'index.ts': 'export const a = 1;\n',
    'src/index.ts': 'export const b = 1;\n',
  };
  const code = new CodeGraph();
  code.setUniverse(Object.keys(files));
  for (const [path, source] of Object.entries(files)) code.set(path, extract(path, source));
  // As today.
  assert.deepEqual(code.find('cart.ts'), ['src/cart.ts']);
  assert.deepEqual(code.find('src/cart.ts#total'), ['src/cart.ts#total']);

  assert.deepEqual(code.find('cart.ts#total'), ['src/cart.ts#total']);
  assert.deepEqual(code.find('./cart.ts#total'), ['src/cart.ts#total']);

  assert.deepEqual(code.find('cart.ts#tax'), [], 'it declares no such thing');
  assert.deepEqual(code.find('pay.ts#pay'), [], 'two files end that way');
  assert.deepEqual(code.find('index.ts#a'), ['index.ts#a']);
  assert.deepEqual(code.find('index.ts#b'), [], 'index.ts is a file of its own, without a b');
});

test('C#: direct qualified constant or nested type after is is a use of it', async (t) => {
  const files = {
    'Order.cs': 'namespace Shop; public enum Status { Open, Done } public class Order { public Status Status { get; } public class Line { } }',
    'Folder.cs': 'namespace Shop; public class Folder { }',
  };
  const renamed = {
    'Order.cs': files['Order.cs'].replace('Done', 'Closed').replace('Line', 'Row'),
    'Folder.cs': files['Folder.cs'].replace('Folder', 'Directory'),
  };
  const removed = { 'Order.cs': files['Order.cs'].replace(', Done', '').replace('public class Line { }', '') };
  const cs = (body, changes = renamed) => told(t, files, changes, 'Report.cs', `namespace Shop; class Report { void Print(Order order, object item) { ${body} } }`);

  // Existing expression forms, and a single type, keep their current behavior.
  assert.deepEqual(await cs('var a = order.Status == Status.Done;'), ['Status.Done']);
  assert.deepEqual(await cs('var a = order.Status is not Status.Done;'), ['Status.Done']);
  assert.deepEqual(await cs('var a = order.Status is Status.Open or Status.Done;'), ['Status.Done']);
  assert.deepEqual(await cs('var a = item is Folder;'), ['Folder']);

  assert.deepEqual(await cs('var a = order.Status is Status.Done;'), ['Status.Done']);
  assert.deepEqual(await cs('if (order.Status is Status.Done) { }'), ['Status.Done']);
  assert.deepEqual(await cs('var a = item is Order.Line;'), ['Order.Line']);
  assert.deepEqual(await cs('var a = order.Status is Status.Done;', removed), ['Status.Done']);
  assert.deepEqual(await cs('var a = item is Order.Line;', removed), ['Order.Line']);

  for (const body of [
    'var a = order.Status is Status.Open;',
    'var a = item is Shop.Status;',
    'var a = item is Other.Done;',
    'var Status = new Other(); var a = item is Status.Done;',
  ]) assert.deepEqual(await cs(body), [], body);

  // A local named like a type does not make the qualified pattern a use of the local value's type either.
  const shadowFiles = { ...files, 'Other.cs': 'namespace Shop; public class Other { public const int Done = 1; }' };
  const shadowChanges = { ...renamed, 'Other.cs': shadowFiles['Other.cs'].replace('Done', 'Closed') };
  assert.deepEqual(await told(t, shadowFiles, shadowChanges, 'Report.cs', 'namespace Shop; class Report { void Print(object item) { var Status = new Other(); var a = item is Status.Done; } }'), []);
});

test('Java and C#: a member is told that comes with all of its class, by import static shop.Money.* or using static Shop.Money', async (t) => {
  const files = {
    'Money.cs': 'namespace Shop; public static class Money { public const int Max = 1; public static int Round(int n) => n; }',
    'Base.cs': 'namespace Shop; public class Base { protected int Round(int n) => n; }',
    'shop/Money.java': 'package shop; public class Money { public static final int MAX = 1; public static int round(int n) { return n; } }',
    'shop/Base.java': 'package shop; public class Base { protected int round(int n) { return n; } }',
    'shop/Kind.java': 'package shop; public enum Kind { OPEN, CLOSED }',
  };
  const renamed = {
    'Money.cs': files['Money.cs'].replace('Max', 'Limit').replace('Round', 'Whole'),
    'shop/Money.java': files['shop/Money.java'].replace('MAX', 'LIMIT').replace('round', 'whole'),
    'shop/Kind.java': files['shop/Kind.java'].replace('OPEN', 'OPENED'),
  };
  const java = (body, of = '', names = '*') => told(t, files, renamed, 'web/Page.java', `package web; import static shop.Money.${names}; import static shop.Kind.*; import shop.Base; class Page${of} { ${body} }`);
  const cs = (body, of = '') => told(t, files, renamed, 'Page.cs', `using static Shop.Money; using Shop; namespace Web; class Page${of} { ${body} }`);
  assert.deepEqual(await java('int a() { return round(2); }', '', 'round'), ['Money.round'], 'by its name, as today');
  const typeStars = { 'foreign/Outer.java': 'package foreign; public class Outer { public static final int VALUE = 1; public static class Inner { } }' };
  assert.deepEqual(await told(t, typeStars, { 'foreign/Outer.java': typeStars['foreign/Outer.java'].replace('VALUE', 'LIMIT') }, 'web/Page.java', 'package web; import foreign.Outer.*; class Page { int a() { return VALUE; } }'), [], 'a type import brings no member');
  const shadowed = { ...files, 'shop/Kind.java': 'package shop; public enum Kind { OPEN, MAX }' };
  assert.deepEqual(await told(t, shadowed, { 'shop/Kind.java': shadowed['shop/Kind.java'].replace('MAX', 'LIMIT') }, 'web/Page.java', 'package web; import static shop.Money.MAX; import static shop.Kind.*; class Page { int a() { return MAX; } }'), [], 'a named import is nearer');

  assert.deepEqual(await java('int a() { return round(2); }'), ['Money.round']);
  assert.deepEqual(await java('int a(int n) { return n > MAX ? 1 : n; }'), ['Money.MAX']);
  assert.deepEqual(await java('Object a() { return OPEN; }'), ['Kind.OPEN'], 'an enum');
  assert.deepEqual(await cs('int A() => Round(2);'), ['Money.Round']);
  assert.deepEqual(await cs('int A() { return 2 * Max; }'), ['Money.Max']);

  // Nearer than that class: what the file declares, and what its class may have from its base.
  for (const [body, of] of [
    ['int a() { return round(2); } int round(int n) { return n; }'], ['int a(int MAX) { return MAX; }'], ['int a() { int MAX = 2; return MAX; }'], ['static final int MAX = 2; int a() { return MAX; }'],
    ['int a() { return round(2); }', ' extends Base'], ['int a(Other other) { return other.round(2) + other.MAX; }'],
    ['int a(Door door) { switch (door) { case OPEN: return 1; default: return 0; } }'], ['int a(Door door) { return switch (door) { case OPEN -> 1; default -> 0; }; }'],
  ]) assert.deepEqual(await java(body, of), [], body + (of ?? ''));
  for (const [body, of] of [
    ['int A() => Round(2); int Round(int n) => n;'], ['int A(int Max) => Max;'], ['const int Max = 2; int A() => Max;'], ['int A() => Round(2);', ' : Base'],
    ['int A(Other other) => other.Round(2) + other.Max;'], ['int A() => F(Max: 1);'], ['Other A() => new Other { Max = 1 };'],
    ['object A() => new { Max = 1 };'], ['Other A(Other other) => other with { Max = 1 };'], ['bool A(Other other) => other is { Max: 1 };'], ['[Limit(Max = 1)] int A() => 1;'],
  ]) assert.deepEqual(await cs(body, of), [], body + (of ?? ''));
});

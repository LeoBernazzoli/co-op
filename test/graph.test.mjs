// The code graph, from source: extraction with tree-sitter, edges, and the rules that use symbols.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadAliases } from '../packages/daemon/src/codegraph.ts';
import { parseHunks } from '../packages/daemon/src/git.ts';
import { ACTIVE_WINDOW_MS, gateEdit, hitsOn, newSessionState, noteDecisions, noteNear, sameSpot } from '../packages/daemon/src/policy.ts';
import { CodeGraph, TOP_LEVEL, loadExtractor, symbolsAt } from '../packages/graph/src/index.ts';
import { sanitizePresenceUpdate } from '../packages/protocol/src/index.ts';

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
  graph = new CodeGraph();
  graph.setUniverse(Object.keys(FILES));
  graph.setAliases({ baseUrl: null, paths: [{ prefix: '@/', suffix: '', targets: ['src/*'] }] });
  for (const [path, source] of Object.entries(FILES)) graph.set(path, extract(path, source));
});

const names = (path) => graph.file(path).symbols.map((s) => `${s.kind} ${s.name} ${s.startLine}-${s.endLine}${s.exported ? ' exported' : ''}`);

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

test('a change is named after the innermost declaration on its lines', () => {
  const store = graph.file('src/store/Store.ts');
  assert.deepEqual(symbolsAt(store, [[8, 8]]), ['Store.add']);
  assert.deepEqual(symbolsAt(store, [[4, 8]]), ['Store.size', 'Store.add']);
  assert.deepEqual(symbolsAt(store, [[2, 2]]), ['Store'], 'the class line itself is the class');
  assert.deepEqual(symbolsAt(store, [[1, 3]]), ['Store', 'Store.count', TOP_LEVEL], 'imports are top-level code, listed last');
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

test('a name finds its node', () => {
  assert.deepEqual(graph.find('helper'), ['src/store/helpers.ts#helper']);
  assert.deepEqual(graph.find('add'), ['src/store/Store.ts#Store.add']);
  assert.deepEqual(graph.find('Store.ts'), ['src/store/Store.ts']);
  assert.deepEqual(graph.find('src/Button.tsx#Button'), ['src/Button.tsx#Button']);
  assert.deepEqual(graph.find('nothing'), []);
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
  const note = noteNear(s, near, NOW);
  assert.match(note, /`Toolbar`, which you are editing, uses `Button` in src\/Button\.tsx, which alice \(branch feat\/export, edited 1 min ago\) is changing/);
  assert.match(note, /`Toolbar`, which you are editing, is used by `App` in src\/App\.tsx/);
  assert.equal(note.split('\n').length, 2);
  assert.equal(noteNear(s, near, NOW), undefined);
  assert.equal(noteNear(newSessionState(), [], NOW), undefined);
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

test('decisions are told once each, a few at a time, with one framing line', () => {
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
  assert.equal(second.length, 2);
  assert.equal(noteDecisions(s, hits, NOW), undefined);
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

test('what a function requires of its callers, and what each use of an import gives (#85)', () => {
  const api = extract('Toolbar.tsx', `export interface Props { title: string; count?: number; onExport: () => void }
    export function Toolbar({ title }: Props) { return <b>{title}</b>; }
    export const Row = ({ title }: { title: string; note?: string }, key: string, more = 1, ...rest: string[]) => title;
    const hidden = (a: string) => a;
    export const Loose = (props: Props & { x: number }) => null;
    export const Wrapped = memo((props: Props) => null);
  `, 'exports').signatures;
  assert.deepEqual(api.get('Toolbar'), { params: ['argument 1'], props: new Set(['title', 'onExport']) });
  assert.deepEqual(api.get('Row'), { params: ['argument 1', 'key'], props: new Set(['title']) });
  assert.deepEqual(api.get('Loose'), { params: ['props'], props: null });
  assert(!api.has('hidden') && !api.has('Wrapped') && !api.has('Props'));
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
  for (const name of ['kindLabel', 'Child', 'Indexed']) assert.equal(api.get(name), null);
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
  assert.deepEqual([...api.signatures], [['fee', { params: ['loan', 'item'], props: null }], ['load', { params: ['path'], props: null }]]);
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
    ['a=*@./lib/a', 'g=g@./lib/b', 'uno=one@./lib/b', 'fs=*@fs'],
  );
  for (const value of ["require('./lib/a')", "import('./lib/a')"]) {
    const info = extract('m.js', `export const f = ${value};\n`, 'exports');
    assert.deepEqual(info.symbols.map((s) => `${s.name}:${s.exported}:${s.refs}`), ['f:true:import ./lib/a'], value);
    assert.deepEqual([...info.namedExports.keys()], ['f'], value);
  }
  const destructured = extract('m.js', "export const { f } = require('./lib/a');\n", 'exports');
  assert.deepEqual([destructured.symbols, [...destructured.namedExports.keys()]], [[], ['*']], 'as before #12');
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
  assert.deepEqual({ ...aliases, nested: undefined }, { baseUrl: '.', paths: [{ prefix: '@/', suffix: '', exact: false, targets: ['src/*'] }], nested: undefined });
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

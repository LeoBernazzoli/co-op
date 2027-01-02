// What the live page says, from its own script on a stand-in for the browser's document: no test machine needs a browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const PAGE = readFileSync(new URL('../packages/daemon/src/view.html', import.meta.url), 'utf8');
const SCRIPT = /<script>([\s\S]*)<\/script>/.exec(PAGE)[1];

class El {
  kids = [];
  style = {};
  dataset = {};
  classList = { toggle() {} };
  /** How often its content was written: what a screen reader reads out again, in a live region. */
  writes = 0;
  constructor(tag) { this.tag = tag; }
  get parentElement() { return this.parent ?? new El('div'); }
  get children() { return this.kids.filter((kid) => kid instanceof El); }
  get textContent() { return this.kids.map((kid) => kid.textContent ?? kid).join(''); }
  set textContent(text) { this.kids = [text]; }
  append(...kids) { this.replaceChildren(...this.kids, ...kids); }
  replaceChildren(...kids) {
    this.kids = kids;
    this.writes++;
    for (const kid of this.children) kid.parent = this;
  }
  replaceWith(other) { this.parent.replaceChildren(...this.parent.kids.map((kid) => (kid === this ? other : kid))); }
  remove() { this.parent.replaceChildren(...this.parent.kids.filter((kid) => kid !== this)); }
  isEqualNode(other) { return this.tag === other.tag && this.className === other.className && this.textContent === other.textContent; }
  setAttribute(name, value) { if (name === 'data-key') this.dataset.key = value; }
  addEventListener(name, handler) { this[`on${name}`] = handler; }
  scrollIntoView() {}
  querySelectorAll() { return []; }
}

const all = (el) => [el, ...el.children.flatMap(all)];
const person = (user, more) => ({ id: user, user, own: false, online: true, branch: `feat/${user}`, what: '', updatedAt: 0, plan: null, lights: [], ...more });
const board = (more) => ({
  repo: 'shop', user: 'alice', branch: 'feat/alice', server: 'ws://relay', connected: true, relayProblem: null, now: Date.now(),
  graph: { available: true, indexing: false, loading: false, indexed: 7, total: 7 },
  people: [person('alice', { own: true })], decisions: [], notes: [], nodes: [], edges: [], overlaps: [], moreOverlaps: 0, hidden: 0, ...more,
});

/** The page as a browser has it after `poll`, each time with the next answer of the daemon; null: it does not answer. */
function open() {
  const ids = {};
  const elements = () => Object.values(ids).flatMap(all);
  let focused;
  class PageEl extends El {
    focus() { focused = this; }
    get isConnected() { return elements().includes(this); }
  }
  const $ = (id) => (ids[id] ??= new PageEl(id));
  let answer;
  let graphAnswer;
  let next;
  const page = {
    document: {
      getElementById: $, createElement: (tag) => new PageEl(tag), querySelectorAll: () => [],
      querySelector: (selector) => elements().find((el) => selector === `[data-key="${el.dataset.key}"]`),
      get activeElement() { return focused?.isConnected ? focused : null; },
      addEventListener() {}, hidden: false,
    },
    CSS: { escape: (key) => key },
    window: { addEventListener() {} },
    location: { hash: '#key', pathname: '/view' },
    history: { replaceState() {} },
    sessionStorage: { setItem() {} },
    clearTimeout() {},
    setTimeout: (again) => next(again),
    fetch: async (url) => {
      const body = String(url).startsWith('/graph') && graphAnswer ? graphAnswer : answer;
      if (!body) throw new TypeError('Failed to fetch');
      return { ok: true, json: async () => body };
    },
  };
  let again = () => runInNewContext(SCRIPT, page);
  return { $, page, search: async (q, matches) => {
    $('search').value = q;
    answer = { available: true, matches };
    await page.search(q);
  }, poll: async (state) => { answer = state; again = await new Promise((resolve) => { next = resolve; again(); }); },
  graph: async (report) => { graphAnswer = report; } };
}

test('following a declaration link keeps focus in the side panel through the detail redraw', async () => {
  const { $, page, poll } = open();
  await poll(board());
  const link = page.nodeLink('extra.ts');
  $('side').append(link);
  link.focus();
  const details = link.onclick();
  assert.equal(page.document.activeElement, $('side'));
  await details;
  assert.equal(page.document.activeElement, $('side'));
});

test('the button to remove files added by hand keeps focus on redraw and gives it to the legend on removal', async () => {
  const { $, page, poll } = open();
  const button = () => all($('legend')).find((el) => el.tag === 'button');
  await poll(board());
  $('search').focus();
  await page.select('extra.ts');
  await poll(board({ hidden: 1 }));
  assert.equal(page.document.activeElement, $('search'));
  const before = button();
  assert.equal(before.textContent, 'Remove 1 added by hand');
  before.focus();
  await poll(board());
  assert.notEqual(button(), before);
  assert.equal(page.document.activeElement, button());
  button().onclick();
  assert.equal(page.document.activeElement, $('legend'));
  assert.equal(button(), undefined);
});

test('to who opens it alone the page says how others come to it, and not while it cannot know', async () => {
  const { $, poll } = open();
  await poll(board());
  assert.match($('people').textContent, /Nobody else is here now\. Teammates appear/);
  assert.match($('stage').textContent, /The files that you and your teammates change/);
  await poll(board({ people: [person('alice', { own: true }), person('bob')] }));
  assert.doesNotMatch($('people').textContent, /Nobody else/);
  await poll(board({ connected: false, relayProblem: 'cannot reach it' }));
  assert.doesNotMatch($('people').textContent, /Nobody else/);
  await poll(board({ connected: false, server: null }));
  assert.match($('status').textContent, /No relay configured.*ask your agent for “coop status”/);
});

test('a page whose daemon stopped says from when what it shows is, and what to do', async () => {
  const { $, poll } = open();
  await poll(null);
  assert.match($('banner').textContent, /not answering/);
  assert.doesNotMatch($('banner').textContent, /What you see/, 'it shows nothing yet');
  await poll(board());
  assert.equal($('banner').textContent, '');
  await poll(null);
  // `coop` is not a command of a person's own terminal when it comes with Claude Code.
  assert.match($('banner').textContent, /not answering.* What you see is from .*\d.* Ask your agent for “coop view” again\./);
});

test('what a screen reader reads out by itself is written once, not at every look at the board', async () => {
  const { $, poll } = open();
  await poll(board());
  const said = $('status').writes;
  await poll(board({ people: [person('alice', { own: true }), person('bob')] }));
  assert.equal($('status').writes, said);
  await poll(null);
  const alerts = $('banner').writes;
  await poll(null);
  assert.equal($('banner').writes, alerts);
});

test('orange is for two people on the same code, not for one who uses what the other changes', async () => {
  for (const line of PAGE.split('\n')) if (line.includes('var(--stop)')) assert.match(line, /^ *\.clash /);
  const { $, poll } = open();
  $('scroll').clientWidth = 1000;
  const node = (id, ...who) => ({ id, path: id.split('#')[0], symbol: id.split('#')[1], kind: 'function', lines: [1, 2], missing: false, decisions: 0, context: false, lights: who.map((person) => ({ person, kind: 'edit', touchedAt: 1, active: true })) });
  const nodes = [node('bar.ts#Bar', 0, 1), node('api.ts#load', 1)];
  await poll(board({
    people: [person('alice', { own: true }), person('bob')],
    nodes,
    overlaps: [{ uses: false, ids: ['bar.ts#Bar'], lights: nodes[0].lights }, { uses: true, ids: ['bar.ts#Bar', 'api.ts#load'], lights: nodes[0].lights }],
  }));
  const orange = (id) => all($(id)).filter((el) => / clash$/.test(el.className)).map((el) => el.textContent);
  assert.equal(orange('stage').length, 1);
  assert.match(orange('stage')[0], /Bar.*you · changing now.*bob · changing now/);
  assert.equal(orange('side').length, 1);
  assert.match(orange('side')[0], /^Barbar\.ts/);
});

test('the page marks capped Uses, Used by and Declares lists as 40+ and leaves short lists alone', async () => {
  const { $, page, poll, graph } = open();
  const node = { id: 'src/many.ts', path: 'src/many.ts', symbol: null, kind: 'file', lines: null, missing: false, decisions: 0, context: false, lights: [] };
  const report = (declares, uses, usedBy) => ({ node: {
    id: node.id, path: node.path, symbol: null, kind: 'file', lines: null, exported: false,
    declares: Array.from({ length: declares }, (_, i) => ({ name: `f${i}`, kind: 'function', lines: [1, 2], changing: [] })),
    uses: Array.from({ length: uses }, (_, i) => `use${i}.ts`), usedBy: Array.from({ length: usedBy }, (_, i) => `user${i}.ts`),
    changing: [], near: [], plans: [], decisions: [],
  } });
  await poll(board({ nodes: [node] }));
  await graph(report(40, 40, 40));
  await page.select(node.id);
  assert.match($('side').textContent, /Uses \(40\+\)/);
  assert.match($('side').textContent, /Used by \(40\+\)/);
  assert.match($('side').textContent, /Declares \(40\+\)/);

  await graph(report(1, 2, 1));
  await page.select(node.id);
  assert.match($('side').textContent, /Uses \(2\)/);
  assert.match($('side').textContent, /Used by \(1\)/);
  assert.doesNotMatch($('side').textContent, /Declares \(/);
});

test('the board page uses singular "file" for one file in the code graph', async () => {
  const { $, poll } = open();
  await poll(board({ graph: { available: true, indexing: false, loading: false, indexed: 1, total: 1 } }));
  assert.match($('status').textContent, /1 file in the code graph\b/);
  await poll(board({ graph: { available: true, indexing: false, loading: false, indexed: 2, total: 2 } }));
  assert.match($('status').textContent, /2 files in the code graph\b/);
  await poll(board({ graph: { available: true, indexing: true, loading: false, indexed: 1, total: 1 } }));
  assert.match($('status').textContent, /Reading the code: 1 of 1 file\b/);
  await poll(board({ graph: { available: true, indexing: true, loading: false, indexed: 1, total: 2 } }));
  assert.match($('status').textContent, /Reading the code: 1 of 2 files\b/);
});

test('a selection distinguishes no answer from a graph that has nothing on the file', async () => {
  const { $, page, poll, graph } = open();
  const node = { id: 'cart.ts', path: 'cart.ts', kind: 'file', lights: [] };
  await poll(board({ nodes: [node] }));
  await poll(null);
  await page.select(node.id);
  assert.match($('side').textContent, /co-op did not answer: see the top of the page\./);
  assert.doesNotMatch($('side').textContent, /nothing on this/);

  await graph({ node: null });
  await page.select(node.id);
  assert.match($('side').textContent, /The code graph has nothing on this\./);
  assert.doesNotMatch($('side').textContent, /co-op did not answer/);
});

test('an unanswered search replaces old results with a message, announced but not selectable', async () => {
  const { $, page, poll, search } = open();
  await poll(board());
  await search('cart', ['cart.ts']);
  await poll(null);
  await page.search('cart');
  const results = $('results');
  assert.equal(results.hidden, false);
  assert.equal(results.textContent, 'co-op did not answer: see the top of the page.');
  assert.equal($('search-status').textContent, results.textContent);
  assert.ok(!all(results).some((el) => el.tag === 'button'));

  $('search').value = '';
  await page.search('');
  assert.equal(results.hidden, true);
  assert.equal($('search-status').textContent, '');
  await search('cart', ['cart.ts']);
  assert.equal(results.textContent, 'cart.ts');
  assert.equal($('search-status').textContent, '1 result for cart.');
});

test('search announces a summary once, without reading out every path', async () => {
  const { $, poll, search } = open();
  await poll(board());
  assert.match(PAGE, /id="search-status"[^>]+role="status"/);
  const status = $('search-status');
  const paths = Array.from({ length: 40 }, (_, i) => `file-${i}.ts`);
  await search('file', paths);
  assert.equal(status.textContent, '40+ results for file.');
  const results = $('results');
  assert.equal(results.children.length, 41);
  assert.ok(results.children.slice(0, 40).every((item) => item.tag === 'button'));
  const note = results.children.at(-1);
  assert.equal(note.tag, 'div');
  assert.match(note.textContent, /more results.*type more of the name/i);
  const writes = status.writes;
  await search('file', paths);
  assert.equal(status.writes, writes);
  await search('seven', ['file-7.ts']);
  assert.equal(status.textContent, '1 result for seven.');
  assert.equal(results.textContent, 'file-7.ts');
  await search('file', paths.slice(0, 39));
  assert.equal(status.textContent, '39 results for file.');
  assert.equal(results.children.length, 39);
  await search('missing', []);
  assert.match(status.textContent, /^No name or path with that text/);
  assert.equal(status.textContent, $('results').textContent);
  await search('', []);
  assert.equal(status.textContent, '');
});

test('two checkouts of one person are told apart where the page says who is on what', async () => {
  const { $, poll } = open();
  $('scroll').clientWidth = 1000;
  const people = [person('carol', { own: true }), person('alice'), person('bob'), person('bob', { id: 'bob-2', branch: 'fix/rounding' })];
  const lights = [0, 1, 2, 3].map((person) => ({ person, kind: 'edit', touchedAt: 1, active: true }));
  const node = { id: 'cart.ts#total', path: 'cart.ts', symbol: 'total', kind: 'function', lines: [1, 2], missing: false, decisions: 0, context: false, lights };
  await poll(board({ people, nodes: [node], overlaps: [{ uses: false, ids: [node.id], lights }] }));
  for (const [id, cls] of [['stage', 'lt'], ['side', 'who']]) {
    const [you, alice, first, second] = all($(id)).filter((el) => el.className === cls).map((el) => el.textContent);
    assert.deepEqual([you, alice], ['you · changing now', 'alice · changing now'], id);
    assert.match(first, /^bob\b.*feat\/bob.*changing now$/, id);
    assert.match(second, /^bob\b.*fix\/rounding.*changing now$/, id);
  }
});

test('the author of a decision stands by itself, in whatever direction the name is written', async () => {
  const { $, page, poll } = open();
  const now = Date.now();
  const author = '\u05d0\u05d1\u05d9 \u05db\u05d4\u05df';
  const alone = () => all($('side')).filter((el) => el.tag === 'bdi' && el.textContent === author).length;
  await poll(board({ now, decisions: [{ id: 'd1', node: 'cart.ts#total', text: 'in cents', author, at: now - 180_000, changes: 2 }] }));
  const line = all($('side')).find((el) => el.className === 'meta');
  assert.equal(line.textContent, `${author} · 3 min ago · 2 commits to the file since`, 'what it says stays');
  assert.equal(alone(), 1, 'under Decisions');
  await page.select('cart.ts#total');
  assert.equal(alone(), 2, 'under Selected too');
});

test('what the page says of the selected file follows the code graph', async () => {
  const { $, page, poll, graph } = open();
  $('scroll').clientWidth = 1000;
  const node = { id: 'src/cart.ts', path: 'src/cart.ts', symbol: '', kind: 'file', lines: null, missing: false, decisions: 0, context: false, lights: [] };
  const report = (...usedBy) => ({ indexing: false, node: { id: node.id, path: node.path, symbol: '', kind: 'file', lines: null, declares: [], uses: [], usedBy, plans: [] } });
  let asked = 0;
  const { fetch } = page;
  page.fetch = (url, ...rest) => { if (String(url).startsWith('/graph')) asked++; return fetch(url, ...rest); };
  // Each look finds the board changed, as it is while co-op reads the code.
  let indexed = 0;
  const look = async (state) => {
    await poll(board({ nodes: [node], graph: { available: true, loading: false, indexing: false, indexed: ++indexed, total: 7, ...state } }));
    await new Promise(setImmediate);
  };
  const says = (what) => assert.match($('side').textContent, what);

  // Chosen before co-op has its code graph, then while it reads the files, then when it has read them.
  await look({ available: false, loading: true });
  await page.select(node.id);
  await graph({ indexing: true, node: null });
  await look({ indexing: true });
  says(/Reading what it uses/);
  await graph(report('src/pay.ts'));
  await look();
  says(/Used by \(1\)src\/pay\.ts/);

  // A teammate's change: the list follows, and is there while the answer is on its way.
  await graph(report('src/pay.ts', 'src/print.ts'));
  const before = $('side').textContent;
  const seen = [];
  const { renderSide } = page;
  page.renderSide = () => { renderSide(); seen.push($('side').textContent); };
  await look();
  says(/Used by \(2\)src\/pay\.tssrc\/print\.ts/);
  assert.ok(seen.every((text) => text === before || /Used by \(2\)/.test(text)), 'no "Reading…" in between');

  // Nothing new on the board: nothing is asked.
  const until = asked;
  const same = board({ nodes: [node] });
  await poll(same);
  await new Promise(setImmediate);
  const once = asked;
  assert.ok(once <= until + 1);
  for (let i = 0; i < 3; i++) await poll({ ...same, now: same.now + i });
  assert.equal(asked, once);

  // An answer that comes late is not put under another name.
  let late;
  page.fetch = (url, ...rest) => (String(url).includes('print.ts') ? new Promise((resolve) => (late = () => resolve({ ok: true, json: async () => ({ node: { ...report().node, id: 'src/print.ts', usedBy: ['src/late.ts'] } }) }))) : fetch(url, ...rest));
  const slow = page.select('src/print.ts');
  await page.select(node.id);
  late();
  await slow;
  assert.doesNotMatch($('side').textContent, /late\.ts/);
});

test('a slow or unanswered detail refresh keeps the last report and focus; changed boards coalesce', async () => {
  const { $, page, poll, graph } = open();
  $('scroll').clientWidth = 1000;
  const node = { id: 'src/cart.ts', path: 'src/cart.ts', symbol: '', kind: 'file', lines: null, missing: false, decisions: 0, context: false, lights: [] };
  const report = (...usedBy) => ({ indexing: false, node: { ...node, declares: [], uses: [], usedBy, plans: [] } });
  const look = (indexed) => poll(board({ nodes: [node], graph: { available: true, loading: false, indexing: false, indexed, total: 7 } }));
  await look(4);
  await graph(report('src/pay.ts'));
  await page.select(node.id);
  const link = () => all($('side')).find((el) => el.dataset.key === 'link|src/pay.ts');
  link().focus();
  const before = $('side').textContent;
  const seen = [];
  const { renderSide, fetch } = page;
  page.renderSide = () => { renderSide(); seen.push($('side').textContent); };
  let asked = 0;
  let fail;
  page.fetch = (url, ...rest) => {
    if (!String(url).startsWith('/graph')) return fetch(url, ...rest);
    if (++asked === 1) return new Promise((resolve, reject) => { fail = () => reject(new Error('not answering')); });
    return fetch(url, ...rest);
  };

  await look(5);
  assert.equal($('banner').textContent, '', 'the changed board rendered successfully');
  assert.equal(asked, 1);
  assert.equal($('side').textContent, before);
  assert.equal(page.document.activeElement, link());
  await look(6);
  assert.equal(asked, 1, 'a changed board during the request waits for it');
  await graph(report('src/pay.ts', 'src/print.ts'));
  fail();
  await new Promise(setImmediate);
  assert.equal(asked, 2, 'the latest change is read once when the request finishes');
  assert.match($('side').textContent, /Used by \(2\)src\/pay\.tssrc\/print\.ts/);
  assert.ok(seen.every((text) => text === before || /Used by \(2\)/.test(text)), 'no loading or failure message replaced the earlier report');
  assert.equal(page.document.activeElement, link());
  await poll(null);
  assert.equal(asked, 2);
  assert.match($('side').textContent, /Used by \(2\)/);
  await look(6);
  assert.equal(asked, 2, 'a board with the same content is not asked again');
  page.Date = class extends Date { static now() { return Date.now() + 31000; } };
  await look(6);
  assert.equal(asked, 2, 'a time-only redraw does not read the detail');
  assert.equal(page.document.activeElement, link());
});

test('a response for an earlier selection of the same file cannot replace its newer report', async () => {
  const { $, page, poll } = open();
  $('scroll').clientWidth = 1000;
  const node = (id) => ({ id, path: id, symbol: '', kind: 'file', lines: null, missing: false, decisions: 0, context: false, lights: [] });
  const report = (id, ...usedBy) => ({ indexing: false, node: { ...node(id), declares: [], uses: [], usedBy, plans: [] } });
  await poll(board({ nodes: [node('src/cart.ts'), node('src/pay.ts')] }));
  const { fetch } = page;
  let asked = 0;
  let late;
  const answer = (id, usedBy) => ({ ok: true, json: async () => report(id, usedBy) });
  page.fetch = (url, ...rest) => {
    if (!String(url).startsWith('/graph')) return fetch(url, ...rest);
    const id = decodeURIComponent(String(url).split('?q=')[1]);
    if (++asked === 1) return new Promise((resolve) => { late = () => resolve(answer(id, 'src/old.ts')); });
    return Promise.resolve(answer(id, 'src/new.ts'));
  };
  const slow = page.select('src/cart.ts');
  await page.select('src/pay.ts');
  await page.select('src/cart.ts');
  assert.match($('side').textContent, /Used by \(1\)src\/new\.ts/);
  late();
  await slow;
  assert.match($('side').textContent, /Used by \(1\)src\/new\.ts/);
  assert.doesNotMatch($('side').textContent, /src\/old\.ts/);
});

test('a selection waits for the code graph before reporting that it has no exact node', async () => {
  const { $, page, poll, graph } = open();
  $('scroll').clientWidth = 1000;
  const node = { id: 'src/cart.ts', path: 'src/cart.ts', symbol: '', kind: 'file', lines: null, missing: false, decisions: 0, context: false, lights: [] };
  const look = async (graphState) => {
    await poll(board({ nodes: [node], graph: { available: true, loading: false, indexing: false, indexed: 1, total: 2, ...graphState } }));
    await new Promise(setImmediate);
  };
  await look({ available: false, loading: true });
  await page.select(node.id);
  assert.match($('side').textContent, /Reading what it uses/);
  await graph({ indexing: true, node: { ...node, id: 'other/cart.ts', uses: ['wrong.ts'], usedBy: [], declares: [], plans: [] } });
  await look({ indexing: true });
  assert.match($('side').textContent, /Reading what it uses/);
  assert.doesNotMatch($('side').textContent, /nothing on this|wrong\.ts/);
  await graph({ indexing: false, node: null });
  await look({ indexed: 2 });
  assert.match($('side').textContent, /The code graph has nothing on this\./);
});

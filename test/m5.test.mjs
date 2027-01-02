// The live page for people: what the daemon serves, to whom, and what it holds.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'test-token';
const BUTTON = 'src/Button.tsx';
const TOOLBAR = 'src/Toolbar.tsx';

const FILES = {
  'README.md': '# Notes app\n',
  [BUTTON]: 'export function Button({ label }: { label: string }) {\n  return <button>{label}</button>;\n}\n',
  [TOOLBAR]: "import { Button } from './Button';\n\nexport function Toolbar() {\n  return <Button label=\"New\" />;\n}\n",
  'src/App.tsx': "import { Toolbar } from './Toolbar';\n\nexport function App() {\n  return <Toolbar />;\n}\n",
};

let world;
let relay;
let alice;
let bob;
let page;

/** One request to bob's daemon, as a browser would send it. */
function get(path, { key, method = 'GET', host, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: page.port, path, method, headers: { ...(key ? { 'x-coop-secret': key } : {}), ...(host ? { host } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
const state = async (query = '') => JSON.parse((await get(`/view/state${query}`, { key: page.key })).text);

before(async () => {
  world = await makeWorld(FILES, ['alice', 'bob']);
  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN);
  bob = developer('bob', world.clones.bob, relay, TOKEN);
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await bob.who()).peers.length === 1, { what: 'bob to see alice' });
  for (const dev of [alice, bob]) assert.equal((await dev.coop('graph', BUTTON)).code, 0);

  writeFileSync(join(alice.clone, BUTTON), FILES[BUTTON].replace('{label}', '{label.trim()}'));
  await alice.hook('UserPromptSubmit', { prompt: 'Trim button labels' });
  await alice.hook('PostToolUse', { tool: 'Edit', file: BUTTON });
  writeFileSync(join(bob.clone, TOOLBAR), FILES[TOOLBAR].replace('"New"', '"New note"'));
  await bob.hook('PostToolUse', { tool: 'Edit', file: TOOLBAR });
  assert.equal((await alice.coop('decide', 'App', 'App owns the state.')).code, 0);
  await waitFor(async () => /App owns the state/.test((await bob.coop('decisions')).stdout), { what: 'bob to hear the decision' });
  await waitFor(async () => (await bob.who()).peers[0]?.lights.some((l) => l.path === BUTTON), { what: "bob to see alice's change" });

  const printed = await bob.coop('view');
  assert.equal(printed.code, 0, printed.stderr);
  const url = /^http:\/\/127\.0\.0\.1:(\d+)\/view#([0-9a-f]{36})$/m.exec(printed.stdout);
  assert.ok(url, `coop view prints a loopback address with a key after the #, got: ${printed.stdout}`);
  page = { port: Number(url[1]), key: url[2] };
});

after(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

test('the page is one self-contained file that may only talk to the daemon it came from', async () => {
  const res = await get('/view');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/html/);
  const csp = res.headers['content-security-policy'];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(res.text, /https?:\/\/(?!www\.w3\.org\/2000\/svg)/, 'nothing is loaded from anywhere else');
  assert.doesNotMatch(res.text, /innerHTML|insertAdjacentHTML|document\.write/, 'text from other machines is never parsed as markup');
  assert.ok(!res.text.includes(page.key), 'the page carries no key of its own');
});

test('the data needs the key, and the key only reads', async () => {
  assert.equal((await get('/view/state')).status, 403);
  assert.equal((await get('/view/state', { key: 'f'.repeat(36) })).status, 403);
  assert.equal((await get('/view/state', { key: page.key })).status, 200);
  assert.equal((await get(`/graph?q=${encodeURIComponent(BUTTON)}`, { key: page.key })).status, 200);
  assert.equal((await get('/decisions', { key: page.key })).status, 200);

  assert.equal((await get('/board', { key: page.key })).status, 403);
  assert.equal((await get('/view/key', { key: page.key })).status, 403);
  for (const [path, body] of [['/note', { to: 'alice', text: 'x' }], ['/decide', { node: BUTTON, text: 'x' }], ['/undecide', { id: 'abcd' }], ['/hook', {}], ['/stop', {}]]) {
    assert.equal((await get(path, { key: page.key, method: 'POST', body: JSON.stringify(body) })).status, 403, `${path} must be closed to the page`);
  }
  assert.equal((await bob.coop('status')).code, 0, 'the daemon is still there');
});

test('a request that names another host is refused: the page cannot be reached through a foreign name', async () => {
  assert.equal((await get('/view', { host: `evil.example:${page.port}` })).status, 403);
  assert.equal((await get('/view/state', { key: page.key, host: `evil.example:${page.port}` })).status, 403);
  assert.equal((await get('/view/state', { key: page.key, host: `localhost:${page.port}` })).status, 200);
});

test('the state holds the people, the lit part of the graph, its links and the decisions', async () => {
  const s = await state();
  assert.deepEqual(s.people.map((p) => [p.user, p.own, p.online]), [['bob', true, true], ['alice', false, true]]);
  assert.equal(s.people[1].what, 'Trim button labels');
  assert.equal(s.connected, true);
  assert.equal(s.graph.available, true);

  const byId = new Map(s.nodes.map((n) => [n.id, n]));
  const button = byId.get(`${BUTTON}#Button`);
  const toolbar = byId.get(`${TOOLBAR}#Toolbar`);
  assert.deepEqual(button.lights.map((l) => [s.people[l.person].user, l.kind, l.active]), [['alice', 'edit', true]]);
  assert.deepEqual(toolbar.lights.map((l) => [s.people[l.person].user, l.kind, l.active]), [['bob', 'edit', true]]);
  assert.equal(s.nodes.length, 2, 'App has a decision and nobody on it');
  assert.equal(button.kind, 'function');

  const links = s.edges.map(([a, b]) => `${s.nodes[a].id} > ${s.nodes[b].id}`).sort();
  assert.deepEqual(links, [`${TOOLBAR}#Toolbar > ${BUTTON}#Button`]);
  assert.deepEqual(s.decisions.map((d) => [d.node, d.text, d.author]), [['src/App.tsx#App', 'App owns the state.', 'alice']]);
});

test('a node can be asked into the picture by hand; an unknown name changes nothing', async () => {
  const before = (await state()).nodes.length;
  assert.ok(!(await state()).nodes.some((n) => n.path === 'README.md'));
  const asked = await state(`?focus=${encodeURIComponent('src/App.tsx')},NoSuchThing`);
  assert.ok(asked.nodes.some((n) => n.id === 'src/App.tsx' && n.kind === 'file'));
  assert.equal(asked.nodes.find((n) => n.id === 'src/App.tsx#App').decisions, 1, 'with what was decided in it');
  assert.equal(asked.nodes.length, before + 2);
});

test('what changes on the board shows in the next answer', async () => {
  await alice.coop('msg', 'send', 'bob', 'Button keeps its props.');
  await waitFor(async () => (await state()).notes.some((n) => n.text === 'Button keeps its props.' && n.from === 'alice'), { what: 'the note to show' });
  await alice.stop();
  await waitFor(async () => (await state()).people[1]?.online === false, { what: 'alice to show as offline' });
  const s = await state();
  assert.equal(s.nodes.find((n) => n.id === `${BUTTON}#Button`).lights[0].active, false, 'her change is still unmerged, but nobody is on it now');
});

test('a relay that refuses the connection is said with its reason', async () => {
  // alice's daemon was stopped by the test before.
  const wrong = developer('alice', world.clones.alice, relay, 'wrong-token');
  try {
    await wrong.hook('SessionStart');
    const url = new URL((await wrong.coop('view', '--no-open')).stdout.trim());
    const ask = async () => (await fetch(new URL('/view/state', url), { headers: { 'x-coop-secret': url.hash.slice(1) } })).json();
    await waitFor(async () => /wrong team token/.test((await ask()).relayProblem), { what: 'the reason to reach the page' });
    assert.equal((await ask()).connected, false);
  } finally {
    await wrong.stop();
  }
  assert.equal((await state()).relayProblem, null, 'none while connected');
});

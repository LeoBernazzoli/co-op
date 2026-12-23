// What co-op costs with many people, for free: no model and no Claude session. See README.md, "Many people".
//
// A real relay; two real checkouts with their daemons and real hook calls; everyone else a simulated
// checkout, on the daemon's own relay link. `apart` works where nobody else does, `shared` on the
// file that --sharing people change at the same time.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { repoKey, roomFor } from '../packages/daemon/src/git.ts';
import { Relay } from '../packages/daemon/src/relay.ts';
import { PROTOCOL_VERSION } from '../packages/protocol/src/index.ts';
import { SERVER, developer, git, makeWorld, run, waitFor } from '../test/helpers.mjs';

const { values } = parseArgs({
  options: {
    people: { type: 'string', default: '5' },
    sharing: { type: 'string', default: '3' },
    repos: { type: 'string', default: '1' },
    sessions: { type: 'string', default: '4' },
    files: { type: 'string', default: '6' },
  },
});
const PEOPLE = Number(values.people);
const REPOS = Number(values.repos);
const SHARING = values.sharing === 'all' ? Infinity : Number(values.sharing);
const SESSIONS = Number(values.sessions);
const CHANGED = Number(values.files);
if (![PEOPLE, REPOS, SESSIONS, CHANGED].every((n) => Number.isInteger(n) && n > 0) || !(SHARING >= 0) || PEOPLE / REPOS < 3) {
  console.error('usage: node bench/load.mjs [--people 5] [--sharing 3|all] [--repos 1] [--sessions 4] [--files 6]   (three people or more per repository)');
  process.exit(2);
}

const TOKEN = 'load-token';
const SHARED = 'src/routes.ts';
const AREAS = 30;
const EDITS_PER_SESSION = 4;
/** A simulated checkout changes a file this often, and its agent ticks a task off its plan this often. */
const CHANGE_MS = [3_000, 6_000];
const TASK_MS = 15_000;
const QUIET_MS = 15_000;
const OUTAGE_MS = 5_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const id = () => randomBytes(12).toString('hex');
const between = ([low, high]) => low + Math.random() * (high - low);
const at = (list, share) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))];
const spread = (list) => (list.length ? `${Math.round(at(list, 0.5))} / ${Math.round(at(list, 0.95))}` : '-');
const kb = (bytes) => (bytes < 10_240 ? (bytes / 1024).toFixed(1) : Math.round(bytes / 1024));

const FILES = {
  [SHARED]: `export const routes = [\n${Array.from({ length: 80 }, (_, i) => `  { path: '/page-${i}', name: 'page-${i}' },\n`).join('')}]\n`,
};
for (let area = 0; area < AREAS; area++) {
  for (let part = 0; part < 10; part++) {
    FILES[`src/area-${area}/part-${part}.ts`] =
      (part ? `import { load${part - 1} } from './part-${part - 1}'\n\n` : '') +
      Array.from({ length: 12 }, (_, i) => `export function ${i ? `step${i}_` : 'load'}${part}(value: number): number {\n  const next = value + ${i}\n  return ${part && !i ? `load${part - 1}(next)` : 'next'}\n}\n`).join('\n');
  }
}
/** The shared file with one line of person `n`'s, at a place of their own as far as there are places. */
const sharedText = (n, change) => {
  const lines = FILES[SHARED].split('\n');
  lines.splice(2 + ((n * 7) % 78), 0, `  { path: '/new-${n}', name: 'new-${n}-${change}' },`);
  return lines.join('\n');
};

const traffic = { messages: 0, bytes: 0, wire: 0, latency: [], refused: 0 };
/** Real checkouts' presence, as one simulated teammate after the other hears it. */
let onRealPresence = () => {};

/** Another developer's checkout, as the relay sees one. */
function person(n, room, base, url, onShared) {
  const area = 1 + (n % (AREAS - 1));
  const own = Array.from({ length: CHANGED }, (_, i) => `src/area-${area}/part-${i}.ts`);
  const files = onShared ? [SHARED, ...own] : own;
  const me = { user: `dev-${String(n).padStart(3, '0')}`, room, change: 0, ups: 0, asked: 0, notes: new Set(), decisions: 0, peers: 0, welcomeBytes: 0, connected: () => link.connected };
  const lights = files.map((path) => ({ nodeId: path, path, kind: 'edit', areas: [], symbols: path === SHARED ? ['routes'] : ['load0', 'step3_0'], touchedAt: Date.now() - 60_000 }));
  const plan = { title: `Feature ${n}`, text: `# Feature ${n}\n\n${own.slice(0, 6).map((path) => `- change \`${path}\` so that it does what the ticket asks\n`).join('')}${'What is done where, and why, in a sentence or two. '.repeat(50)}`, nodes: own.slice(0, 6) };
  const presence = () => link.send({ t: 'presence', branch: `feat/${n}`, what: `Build feature ${n}: the page, its data and the tests that go with them, as in the ticket`, lights, code: true, version: ++me.change });
  const tasks = () => link.send({ t: 'plan', ...plan, tasks: own.slice(0, 6).map((path, i) => ({ text: `Change ${path}`, status: i < me.change % 6 ? 'completed' : 'pending' })), version: me.change });
  const link = new Relay(url, { t: 'hello', v: PROTOCOL_VERSION, room, token: TOKEN, clientId: id(), user: me.user, changes: true }, {
    onDown: () => {},
    log: () => {},
    onMessage: (message) => {
      traffic.messages++;
      const bytes = Buffer.byteLength(JSON.stringify(message));
      traffic.bytes += bytes;
      if (message.t === 'welcome') {
        Object.assign(me, { ups: me.ups + 1, upAt: Date.now(), decisions: message.decisions.length, peers: message.peers.length, welcomeBytes: bytes });
        for (const note of message.notes) me.notes.add(note.id);
        presence();
        tasks();
      } else if (message.t === 'note') me.notes.add(message.note.id);
      else if (message.t === 'decision') me.decisions++;
      else if (message.t === 'presence') {
        // A change stamps its file: the newest stamp is when the change was made, on this same clock.
        if (message.peer.user.startsWith('dev-')) {
          const age = Date.now() - Math.max(0, ...message.peer.lights.map((light) => light.touchedAt));
          if (message.peer.online && age < 5_000) traffic.latency.push(age);
        } else onRealPresence(me, message.peer);
      } else if (message.t === 'code-request') {
        me.asked++;
        const text = message.path === SHARED ? sharedText(n, me.change) : (FILES[message.path] ?? '');
        link.send({ t: 'code-reply', to: message.from, id: message.id, ok: true, error: '', path: message.path, symbol: '', status: 'modified', base, text, lines: null, truncated: false });
      }
    },
  });
  link.start();
  let turn = n;
  const timers = [];
  const next = () => {
    timers[0] = setTimeout(() => {
      lights[turn++ % lights.length].touchedAt = Date.now();
      presence();
      next();
    }, between(CHANGE_MS));
  };
  next();
  timers[1] = setInterval(tasks, TASK_MS);
  return Object.assign(me, { link, stop: () => (clearTimeout(timers[0]), clearInterval(timers[1]), link.stop()) });
}

/** Seconds of processor and bytes of memory a process has used. Its children (git) are not counted. */
async function usage(pid) {
  const [time, rss] = (await run('ps', ['-o', 'time=,rss=', '-p', String(pid)])).stdout.trim().split(/\s+/);
  const seconds = (time ?? '').split(/[-:]/).reduce((sum, part) => sum * 60 + Number(part), 0);
  return { seconds, rss: Number(rss) * 1024 };
}

/** The relay on a port that a restart keeps. */
async function relayOn(port, db) {
  const child = spawn(process.execPath, [SERVER, '--port', String(port), '--token', TOKEN, '--db', db], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output = (output + chunk).slice(0, 4_000)));
  const listening = await waitFor(() => /listening on ws:\/\/[^:]+:(\d+)/.exec(output)?.[1], { what: 'the relay to start' });
  return { child, port: Number(listening), url: `ws://127.0.0.1:${listening}`, kill: () => new Promise((resolve) => (child.exitCode !== null || child.signalCode ? resolve() : (child.once('exit', resolve), child.kill('SIGKILL')))) };
}

/** One session of a real checkout's agent: a prompt, files read and changed, the end of the turn. Returns what it was told. */
async function agentSession(dev, name, pick, times) {
  const told = { chars: 0, stops: 0, largest: 0 };
  const call = async (kind, event, options = {}) => {
    const from = performance.now();
    const { json } = await dev.hook(event, { session: name, ...options });
    times.push({ kind, ms: performance.now() - from });
    const out = json?.hookSpecificOutput;
    const text = out?.additionalContext ?? out?.permissionDecisionReason ?? json?.reason ?? '';
    told.chars += text.length;
    told.largest = Math.max(told.largest, text.length);
    if (out?.permissionDecision === 'deny') told.stops++;
    return out?.permissionDecision === 'deny';
  };
  await call('start', 'SessionStart');
  await call('prompt', 'UserPromptSubmit', { prompt: `Do the work of ${name}` });
  for (let i = 0; i < EDITS_PER_SESSION; i++) {
    const { file, old_string, new_string } = pick(i);
    await call('read', 'PreToolUse', { tool: 'Read', file });
    const edit = { tool: 'Edit', file, toolInput: { old_string, new_string } };
    // Stopped once, the agent sends it again as it is.
    if (await call('edit', 'PreToolUse', edit)) await call('edit', 'PreToolUse', edit);
    const path = join(dev.clone, file);
    writeFileSync(path, readFileSync(path, 'utf8').replace(old_string, () => new_string));
    await call('after edit', 'PostToolUse', edit);
  }
  await call('stop', 'Stop');
  await call('end', 'SessionEnd');
  return told;
}

const started = Date.now();
const world = await makeWorld(FILES, ['apart', 'shared']);
const db = join(world.dir, 'relay.db');
const dbBytes = () => ['', '-wal'].reduce((sum, end) => sum + (existsSync(db + end) ? statSync(db + end).size : 0), 0);
let relay;
let counter;
const people = [];
const devs = [];
let ending = null;
const cleanup = () =>
  (ending ??= (async () => {
    for (const one of people) one.stop();
    for (const dev of devs) await dev.stop();
    await relay?.kill();
    counter?.close();
    world.cleanup();
  })());
process.on('SIGINT', () => void cleanup().then(() => process.exit(130)));

try {
  relay = await relayOn(0, db);
  // Between the relay and the simulated checkouts, to count what really travels.
  counter = createServer((socket) => {
    const up = connect(relay.port, '127.0.0.1');
    up.on('data', (chunk) => (traffic.wire += chunk.length));
    socket.pipe(up).pipe(socket);
    for (const [end, other] of [[socket, up], [up, socket]]) end.on('error', () => {}).on('close', () => other.destroy());
  });
  await new Promise((resolve) => counter.listen(0, '127.0.0.1', resolve));
  const base = (await git(world.clones.apart, 'rev-parse', 'HEAD')).trim();
  const home = roomFor(await repoKey(world.clones.apart));
  const rooms = [home, ...Array.from({ length: REPOS - 1 }, (_, i) => roomFor(`other-${i}`))];
  for (let n = 0; n < PEOPLE - 2; n++) people.push(person(n, rooms[n % REPOS], base, `ws://127.0.0.1:${counter.address().port}`, n % REPOS === 0 && n / REPOS < SHARING));
  const near = people.filter((one) => one.room === home);
  await waitFor(() => people.every((one) => one.ups), { timeoutMs: 30_000, what: 'everyone to connect' });

  // An empty value: the wait for a trial merge is the product's own, not the longer one of the tests.
  for (const name of ['apart', 'shared']) devs.push(developer(name, world.clones[name], relay, TOKEN, { COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '' }));
  const [apart, shared] = devs;
  const times = { apart: [], shared: [] };
  const told = { apart: [], shared: [] };
  let count = 0;
  const own = () => ({ file: `src/area-0/part-${count % 10}.ts`, old_string: `const next = value + ${1 + (count % 11)}\n`, new_string: `const next = value + ${1 + (count % 11)} + ${++count}\n` });
  const route = () => {
    const line = `  { path: '/page-${(count * 11) % 80}', name: 'page-${(count * 11) % 80}' },\n`;
    return { file: SHARED, old_string: line, new_string: `${line}  { path: '/mine-${count}', name: 'mine-${++count}' },\n` };
  };
  const session = async (name) => told[name].push(await agentSession(name === 'apart' ? apart : shared, `${name}-${told[name].length}`, name === 'apart' ? own : route, times[name]));

  // The first session of each starts its daemon, and finds unmerged work of its own from then on.
  for (const name of ['apart', 'shared']) await session(name);
  for (const dev of devs) await waitFor(async () => (await dev.who()).graph.indexed >= 300, { timeoutMs: 30_000, what: 'the code graph' });
  await sleep(1_000);

  // Nobody works in the two real checkouts: what their daemons and the relay spend on the others' work.
  const pids = [relay.child.pid, ...devs.map((dev) => JSON.parse(readFileSync(join(dev.clone, '.git', 'coop', 'daemon.json'), 'utf8')).pid)];
  const before = await Promise.all(pids.map(usage));
  Object.assign(traffic, { messages: 0, bytes: 0, wire: 0, latency: [] });
  for (const one of people) one.asked = 0;
  const from = Date.now();
  await sleep(QUIET_MS);
  const after = await Promise.all(pids.map(usage));
  const seconds = (Date.now() - from) / 1000;
  const cpu = after.map((now, i) => ((100 * (now.seconds - before[i].seconds)) / seconds).toFixed(1));
  const quiet = { messages: Math.round(traffic.messages / seconds), bytes: traffic.bytes / seconds, wire: traffic.wire / seconds, latency: [...traffic.latency], asked: Math.round((60 * people.reduce((sum, one) => sum + one.asked, 0)) / seconds) };

  // A change in a real checkout, from the write to everyone hearing of it: the wait before a scan is in it.
  const reach = [];
  for (let i = 0; i < 5; i++) {
    // Its daemon's clock is the relay's less the time its welcome took to arrive.
    const edit = own();
    const path = join(apart.clone, edit.file);
    const heard = new Map();
    const written = Date.now();
    onRealPresence = (me, peer) => peer.user === 'apart' && peer.lights.some((light) => light.path === edit.file && light.touchedAt >= written - 1_000) && !heard.has(me) && heard.set(me, Date.now() - written);
    writeFileSync(path, readFileSync(path, 'utf8').replace(edit.old_string, () => edit.new_string));
    await apart.hook('PostToolUse', { session: 'reach', tool: 'Edit', file: edit.file });
    await waitFor(() => heard.size === near.length, { timeoutMs: 30_000, what: 'everyone to hear of a change' });
    reach.push(Math.max(...heard.values()));
  }

  const nodeStart = [];
  for (let i = 0; i < 10; i++) {
    const at0 = performance.now();
    await run(process.execPath, ['-e', '0']);
    nodeStart.push(performance.now() - at0);
  }
  for (let i = 1; i < SESSIONS; i++) for (const name of ['apart', 'shared']) await session(name);
  const usual = { apart: told.apart.length, shared: told.shared.length };

  // One in five writes to everyone, everyone records a decision about their own code.
  for (const [i, one] of near.entries()) {
    if (i % 5 === 0) one.link.send({ t: 'note', id: id(), to: '@all', about: '', text: `I moved the helpers of feature ${i} to their own file: import them from there, and tell me if something of yours still needs the old place.` });
    one.link.send({ t: 'decide', id: id(), node: `src/area-${1 + (i % (AREAS - 1))}/part-0.ts`, text: `Feature ${i} keeps its state in one place`, commit: base });
  }
  await waitFor(() => near.every((one) => one.decisions >= near.length), { what: 'the decisions to arrive' });
  for (const name of ['apart', 'shared']) await session(name);

  // The relay dies without a warning and is back after a while: who comes back, how fast, and what it still knows.
  const memory = (await Promise.all(pids.map(usage))).map((now) => Math.round(now.rss / 1024 / 1024));
  const size = dbBytes();
  await relay.kill();
  await sleep(OUTAGE_MS);
  for (const one of people) one.decisions = 0;
  const ups = people.map((one) => one.ups);
  relay = await relayOn(relay.port, db);
  const back = Date.now();
  await waitFor(() => people.every((one, i) => one.ups > ups[i]), { timeoutMs: 60_000, what: 'everyone to be back' });
  for (const dev of devs) await waitFor(async () => (await dev.who()).connected, { timeoutMs: 60_000, what: `${dev.name} to be back` });
  const backAfter = (Date.now() - back) / 1000;
  await sleep(500);
  const boards = await Promise.all(devs.map((dev) => dev.who()));
  const notesSent = Math.ceil(near.length / 5);
  const kept = near.every((one) => one.decisions === near.length && one.peers === near.length + 1 && one.notes.size >= notesSent - 1) && boards.every((board) => board.decisions === near.length && board.peers.length === near.length + 1);

  const pick = (list, kind) => list.filter((one) => one.kind === kind).map((one) => one.ms);
  const rows = [['people / repositories / on the shared file', `${PEOPLE} / ${REPOS} / ${Math.min(SHARING, near.length)} + 1`]];
  rows.push(['node start alone, ms (median / p95)', spread(nodeStart)]);
  for (const name of ['apart', 'shared']) {
    for (const kind of ['prompt', 'read', 'edit', 'after edit', 'stop']) {
      const [first, ...later] = pick(times[name], kind);
      rows.push([`${name}: ${kind}, ms, first, then median / p95`, `${Math.round(first)}, ${spread(later)}`]);
    }
  }
  for (const name of ['apart', 'shared']) {
    const list = told[name].slice(0, usual[name]);
    rows.push([`${name}: characters told in a session, median (largest single text, stops)`, `${at(list.map((one) => one.chars), 0.5)} (${Math.max(...list.map((one) => one.largest))}, ${at(list.map((one) => one.stops), 0.5)})`]);
    rows.push([`${name}: the same, with a note to everyone from one person in five`, `${told[name].at(-1).chars}`]);
  }
  rows.push(['a change reaches the others, relay only, ms (median / p95)', spread(quiet.latency)]);
  rows.push(['a change reaches everyone, from the write, ms (median / p95)', spread(reach)]);
  rows.push(['relay: processor, memory', `${cpu[0]}%, ${memory[0]} MB`]);
  rows.push(['relay: messages sent and KB a second', `${quiet.messages}, ${kb(quiet.bytes)}`]);
  rows.push(['relay: KB a second on the wire', `${kb(quiet.wire)}`]);
  rows.push(['daemon at rest, apart: processor, memory', `${cpu[1]}%, ${memory[1]} MB`]);
  rows.push(['daemon at rest, shared: processor, memory', `${cpu[2]}%, ${memory[2]} MB`]);
  rows.push(['code asked for at rest by the two, a minute', `${quiet.asked}`]);
  rows.push(['relay restart: everyone back after, s', `${backAfter.toFixed(1)}`]);
  rows.push(['relay restart: nothing lost', kept ? 'yes' : 'NO']);
  rows.push(['welcome to a checkout, KB', `${kb(Math.max(...near.map((one) => one.welcomeBytes)))}`]);
  rows.push(['relay database, KB', `${kb(size)}`]);
  console.log(`${cpus()[0]?.model}, ${cpus().length} cores, node ${process.version}, ${Math.round((Date.now() - started) / 1000)} s\n\n| | |\n| --- | --- |\n${rows.map((row) => `| ${row.join(' | ')} |`).join('\n')}`);
  if (!kept) process.exitCode = 1;
} finally {
  await cleanup();
}

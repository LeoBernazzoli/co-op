// What a checkout that does not share its code tells the team, end to end
// without Claude: paths and the names of what changed, never a line of a file.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { WebSocketServer } from 'ws';
import { COOP, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'privacy-token';
const SECRETS = /hunter2|not-a-real-key-123|sk_live_LEAKDOC1|ghp_LEAKDOC2|STRIPE_LIVE_KEY_ROTATED|loadSecrets|AKIAIOSFODNN7EXAMPLE/;
const MANY = Array.from({ length: 30 }, (_, i) => `export const ${i === 4 ? 'AKIAIOSFODNN7EXAMPLE' : `v${i}`} = 1;\n`).join('');
const FILES = {
  'config.env': 'DATABASE_URL=postgres://app:hunter2@db.example.invalid/app\nDEBUG=false\n',
  '.env.local': 'API_KEY=not-a-real-key-123\nDEBUG=false\n',
  'src/db.py': [
    'DB_PASSWORD = "hunter2"',
    'TIMEOUT = 5',
    '',
    'def connect(url="postgres://app:hunter2@db.example.invalid/app"):',
    '    return url',
    '',
  ].join('\n'),
  // git shows the nearest line above a change that starts with a letter: here a sentence of a docstring...
  'src/fixtures.py': '"""Test fixtures.\n\nUses the sandbox key sk_live_LEAKDOC1 (rotate monthly):\n"""\n\nTIMEOUT = 5\n',
  // ...and here a line of a template literal, in a file the code graph reads.
  'src/help.ts': 'export const HELP = `\nSet the token to ghp_LEAKDOC2 (see the vault)\n`;\nexport const LIMIT = 1;\n',
  // A declaration named like a key.
  'src/aws.ts': 'export const REGION = 1;\n',
  // The same among more names than a board tells.
  'src/many.ts': MANY,
  // A file whose name says it holds secrets: the graph reads it, and nothing of it but its path is told.
  'src/secrets.ts': 'export const STRIPE_LIVE_KEY_ROTATED_2026 = process.env.X;\nexport function loadSecrets() {\n  return 1;\n}\n',
};

let world;
let relay;
let alice;
let bob;

before(async () => {
  world = await makeWorld(FILES, ['alice', 'bob']);
  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN);
  bob = developer('bob', world.clones.bob, relay, TOKEN);
  for (const dev of [alice, bob]) await dev.hook('SessionStart');
  await waitFor(async () => (await alice.who()).peers.length === 1, { what: 'alice to see bob' });
  // So that what the graph would name is known when bob's changes are looked at.
  await waitFor(async () => (await bob.who()).graph.available, { what: "bob's code graph", timeoutMs: 20_000 });
});

after(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

test('the line git shows above a change never leaves the machine: at most a declaration name', async () => {
  writeFileSync(join(bob.clone, 'config.env'), FILES['config.env'].replace('false', 'true'));
  writeFileSync(join(bob.clone, '.env.local'), FILES['.env.local'].replace('false', 'true'));
  writeFileSync(join(bob.clone, 'src/db.py'), FILES['src/db.py'].replace('TIMEOUT = 5', 'TIMEOUT = 10').replace('    return url', '    return url.strip()'));
  writeFileSync(join(bob.clone, 'src/fixtures.py'), FILES['src/fixtures.py'].replace('TIMEOUT = 5', 'TIMEOUT = 10'));
  writeFileSync(join(bob.clone, 'src/help.ts'), FILES['src/help.ts'].replace('LIMIT = 1', 'LIMIT = 2'));
  writeFileSync(join(bob.clone, 'src/aws.ts'), 'export const REGION = 2;\nexport const AKIAIOSFODNN7EXAMPLE = 1;\n');
  writeFileSync(join(bob.clone, 'src/many.ts'), MANY.replaceAll('= 1', '= 2'));
  writeFileSync(join(bob.clone, 'src/secrets.ts'), FILES['src/secrets.ts'].replace('return 1', 'return 2'));
  await bob.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'sed -i ...' } });

  const paths = Object.keys(FILES);
  const peer = await waitFor(async () => {
    const found = (await alice.who()).peers.find((p) => p.user === 'bob');
    return found?.lights.length === paths.length ? found : null;
  }, { what: "bob's lights at alice" });
  const light = (path) => peer.lights.find((l) => l.path === path);
  assert.deepEqual(light('config.env').areas, [], 'not source code: git shows a line of the file, which stays home');
  assert.deepEqual(light('.env.local').areas, []);
  assert.deepEqual(light('src/db.py').areas, [], "a file the graph does not read: only its path, nothing from git's hint");
  assert.deepEqual(light('src/fixtures.py').areas, [], 'a sentence in a docstring gives no name');
  assert.deepEqual(light('src/help.ts').areas, [], "the graph names what changed: git's hint is not sent");
  assert.deepEqual(light('src/help.ts').symbols, ['LIMIT']);
  assert.deepEqual(light('src/aws.ts').symbols, ['REGION'], 'a name shaped like a key is not told');
  assert.equal(light('src/many.ts').symbols, undefined, 'a cut list with a name held back is not told as a complete one');
  assert.deepEqual(light('src/secrets.ts').areas, []);
  assert.equal(light('src/secrets.ts').symbols, undefined, 'a file named for secrets: only its path is told');
  assert.doesNotMatch(JSON.stringify(peer), SECRETS);
  assert.doesNotMatch((await alice.coop('who')).stdout, SECRETS);
  const stop = await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/fixtures.py', toolInput: { old_string: 'x', new_string: 'y' } });
  assert.match(stop.stdout, /bob/, "alice's agent is told bob is on the file");
  assert.doesNotMatch(stop.stdout, SECRETS, '...and nothing of its lines');

  const db = new DatabaseSync(join(world.dir, 'relay.db'), { readOnly: true });
  const rows = db.prepare('SELECT user, lights FROM presence').all();
  db.close();
  assert.ok(rows.some((row) => row.user === 'bob' && row.lights.includes('config.env')), "the relay has bob's lights");
  for (const row of rows) assert.doesNotMatch(row.lights, SECRETS, 'and nothing of the files in them');
});

test('a plan shared before is taken back once a session starts with sharing plans off, and no new one goes out', async () => {
  await alice.hook('PreToolUse', { tool: 'ExitPlanMode', toolInput: { plan: '# Quiet plan\nchange src/db.py' } });
  await waitFor(async () => (await bob.who()).plans.some((plan) => /Quiet plan/.test(plan.text)), { what: "bob to get alice's plan" });

  const quiet = developer('alice', alice.clone, relay, TOKEN, { COOP_SHARE_PLAN: 'false' });
  await quiet.hook('SessionStart', { session: 'quiet' });
  await waitFor(async () => (await bob.who()).plans.length === 0, { what: 'the plan to leave the board' });
  assert.doesNotMatch((await quiet.coop('status')).stdout, /yours is shared/);

  await quiet.hook('PreToolUse', { session: 'quiet', tool: 'ExitPlanMode', toolInput: { plan: '# Second plan\nchange src/help.ts' } });
  // Sent after the plan would have been, on the same link.
  assert.equal((await quiet.coop('msg', 'send', 'bob', 'after the plan')).code, 0);
  await waitFor(async () => (await bob.who()).notes.some((note) => note.text === 'after the plan'), { what: "alice's note" });
  assert.deepEqual((await bob.who()).plans, []);

  // What the relay kept is what someone who connects only now is given.
  const db = new DatabaseSync(join(world.dir, 'relay.db'), { readOnly: true });
  const rows = JSON.stringify(db.prepare('SELECT * FROM plan').all());
  db.close();
  assert.doesNotMatch(rows, /Quiet plan|Second plan|db\.py|help\.ts/);
});

test('of the session that wrote a plan, and of a test, a short digest is sent: its id and its title are in nothing that is (#463, #1082)', async (t) => {
  const session = '6d0a3f52-93c1-4c7e-8f0b-2a1e5d7c9b84';
  const own = await makeWorld({ 'src/a.ts': 'export const a = 1;\n', 'src/b.test.ts': "describe('Payroll', () => {\n  it('pays Ada twice', () => {\n    expect(1).toBe(1);\n  });\n});\n" }, ['carol']);
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const sent = [];
  wss.on('connection', (ws) => ws.on('message', (data) => {
    if (sent.push(String(data)) === 1) ws.send(JSON.stringify({ t: 'welcome', now: Date.now(), peers: [], plans: [], notes: [], decisions: [] }));
  }));
  const carol = developer('carol', own.clones.carol, { url: `ws://127.0.0.1:${wss.address().port}` }, TOKEN);
  t.after(async () => {
    await carol.stop();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    own.cleanup();
  });
  await carol.hook('SessionStart', { session });
  await carol.hook('UserPromptSubmit', { session, prompt: 'Rework a' });
  await carol.hook('PreToolUse', { session, tool: 'ExitPlanMode', toolInput: { plan: '# Rework a\n\nChange src/a.ts.\n' } });
  await carol.hook('PostToolUse', { session, tool: 'TaskCreate', toolInput: { subject: 'first' }, toolResponse: { task: { id: '1', subject: 'first' } } });
  const planned = () => sent.flatMap((text) => JSON.parse(text).lights ?? []).find((light) => light.kind === 'intent');
  await waitFor(() => planned() && sent.some((text) => text.includes('"first"')), { what: 'the plan and its task to be sent' });
  assert.deepEqual(Object.keys(planned()).sort(), ['areas', 'by', 'kind', 'nodeId', 'path', 'touchedAt']);
  assert.match(planned().by, /^[\w-]{12}$/);
  assert.equal((await carol.coop('graph', 'src/b.test.ts')).code, 0);
  writeFileSync(join(carol.clone, 'src/b.test.ts'), readFileSync(join(carol.clone, 'src/b.test.ts'), 'utf8').replace('toBe(1)', 'toBe(2)'));
  await carol.hook('PostToolUse', { session, tool: 'Edit', file: 'src/b.test.ts' });
  await carol.coop('decide', 'src/b.test.ts', 'Totals are in cents.');
  const changed = () => sent.flatMap((text) => JSON.parse(text).lights ?? []).find((light) => light.path === 'src/b.test.ts' && light.symbols);
  await waitFor(() => changed() && sent.some((text) => text.includes('in cents')), { what: 'the changed test and the decision to be sent' });
  assert.equal(changed().symbols[0], '(top level)', 'for an older version, which knows no tests');
  assert.match(changed().symbols[1], /^test [0-9a-f]{6}\.[0-9a-f]{6}$/);
  for (const text of sent) assert.ok(!text.includes(session) && !text.includes(session.slice(0, 8)) && !/Payroll|pays Ada/.test(text), text);
});

test('a prompt goes to nobody once sharing prompts is off, in the environment or in the own file', async () => {
  const stored = () => {
    const db = new DatabaseSync(join(world.dir, 'relay.db'), { readOnly: true });
    try {
      return JSON.stringify(db.prepare('SELECT * FROM presence').all());
    } finally {
      db.close();
    }
  };
  const ask = (dev, session, prompt) => dev.hook('UserPromptSubmit', { session, prompt });
  const what = async () => (await bob.who()).peers.find((peer) => peer.user === 'alice')?.what;
  const open = developer('alice', alice.clone, relay, TOKEN);
  await open.hook('SessionStart', { session: 'open' });
  await ask(open, 'open', 'the loud prompt');
  await waitFor(async () => (await what()) === 'the loud prompt', { what: 'the prompt that is shared' });

  const home = mkdtempSync(join(world.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  writeFileSync(join(home, '.coop', 'config.json'), '{ "share_prompt": false }');
  for (const [place, env] of Object.entries({ environment: { COOP_SHARE_PROMPT: 'false' }, file: { HOME: home, USERPROFILE: home } })) {
    const quiet = developer('alice', alice.clone, relay, TOKEN, env);
    await quiet.hook('SessionStart', { session: place });
    await ask(quiet, place, `the quiet prompt, ${place}`);
    // Sent after the prompt would have been, on the same link.
    assert.equal((await quiet.coop('msg', 'send', 'bob', `after it, ${place}`)).code, 0);
    await waitFor(async () => (await bob.who()).notes.some((note) => note.text === `after it, ${place}`), { what: "alice's note" });
    // The one shared before leaves with the next board, which can come after the note; the new one never shows.
    await waitFor(async () => {
      const shown = await what();
      assert.doesNotMatch(`${shown}${stored()}`, /quiet prompt/, place);
      return shown === '' && !/loud prompt/.test(stored());
    }, { what: `the shared prompt to leave the board: ${place}` });
  }
});

test('the own secret, also alone and in the first words of a session, is neither on the board nor in what co-op keeps', async (t) => {
  const own = await makeWorld({ 'src/x.ts': 'export const x = 1;\n' }, ['carol']);
  const [used, filed] = ['the-one-in-use', 'the-one-in-the-file'].map((name) => name.padEnd(43, '_'));
  const ownRelay = await startRelay(own.dir, used);
  const home = mkdtempSync(join(own.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ team_token: `wss://relay.example.com:7667#${filed}` }));
  const carol = developer('carol', own.clones.carol, ownRelay, `${ownRelay.url}#${used}`, { HOME: home, USERPROFILE: home });
  t.after(async () => {
    await carol.stop();
    await ownRelay.stop();
    own.cleanup();
  });
  const written = (kind) => `${kind}: one ${used}, two ${filed.slice(0, 20)}\n  ${filed.slice(20)} and three`;
  const board = () => {
    const db = new DatabaseSync(join(own.dir, 'relay.db'), { readOnly: true });
    try {
      return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all())).join('\n');
    } finally {
      db.close();
    }
  };
  const shows = (kind) => waitFor(() => board().includes(`${kind}: one …, two … and three`), { what: `the ${kind} on the board` });
  // No session start: this hook starts the daemon.
  await carol.hook('UserPromptSubmit', { prompt: written('prompt') });
  await shows('prompt');
  await carol.hook('PreToolUse', { tool: 'ExitPlanMode', toolInput: { plan: written('plan') } });
  await carol.hook('PostToolUse', { tool: 'TodoWrite', toolInput: { todos: [{ content: written('list'), status: 'pending' }] } });
  await shows('list');
  await carol.hook('PostToolUse', { tool: 'TaskCreate', toolInput: { subject: written('task') }, toolResponse: { task: { id: '1' } } });
  await carol.coop('msg', 'send', '@all', written('note'));
  await carol.coop('decide', 'src/x.ts', written('decision'));
  for (const kind of ['plan', 'task', 'note', 'decision']) await shows(kind);
  const state = join(own.clones.carol, '.git/coop');
  assert.match(readFileSync(join(state, 'memory.json'), 'utf8'), /prompt: one …, two … and three/);
  const kept = readdirSync(state, { withFileTypes: true }).filter((entry) => entry.isFile()).map(({ name }) => [name, readFileSync(join(state, name), 'utf8')]);
  // The start of each, so that no part of one passes.
  for (const [place, text] of [['the board', board()], ...kept]) assert.ok(!/the-one-in-/.test(text), place);
});

test('a file asked for before code sharing was switched off is not given after', { skip: process.platform === 'win32' && 'git is held back by a shell script' }, async (t) => {
  const own = await makeWorld({ 'src/x.ts': 'export const x = 1;\n' }, ['carol', 'dave']);
  const real = join((await git(own.clones.carol, '--exec-path')).trim(), 'git');
  const [held, reached] = [join(own.dir, 'held'), join(own.dir, 'reached')];
  writeFileSync(join(own.dir, 'git'), `#!/bin/sh\ncase " $* " in *' check-attr '*) [ -f '${held}' ] && mkdir '${reached}' 2>/dev/null && while [ -f '${held}' ]; do sleep 0.05; done ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const home = mkdtempSync(join(own.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  const settings = (share_code) => writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ server_url: relay.url, share_code }));
  settings(true);
  const env = { HOME: home, PATH: `${own.dir}:${process.env.PATH}` };
  const carol = developer('carol', own.clones.carol, relay, TOKEN, env);
  const dave = developer('dave', own.clones.dave, relay, TOKEN);
  t.after(async () => {
    rmSync(held, { force: true });
    for (const dev of [carol, dave]) await dev.stop();
    own.cleanup();
  });
  await carol.hook('SessionStart');
  await dave.hook('SessionStart');
  writeFileSync(join(own.clones.carol, 'src/x.ts'), 'export const x = 2;\n');
  await carol.who();
  const shares = async (code) => waitFor(async () => (await dave.who()).peers.some((peer) => peer.lights.length && (peer.code === true) === code), { what: `carol's file on the board, her sharing ${code}` });
  await shares(true);
  const show = () => dave.coop('show', 'src/x.ts', '--from', 'carol');
  assert.match((await show()).stdout, /x = 2/);
  writeFileSync(held, '');
  const asked = show();
  await waitFor(() => existsSync(reached), { what: 'git to be asked about the file' });
  settings(false);
  // One that names no relay uses the daemon it finds.
  await developer('carol', own.clones.carol, { url: '' }, '', env).hook('SessionStart', { session: 'later', extra: { cursor_version: '3.13.25', workspace_roots: [own.clones.carol] } });
  rmSync(held);
  assert.match((await asked).stderr, /carol has not switched on code sharing/);
  await shares(false);
  assert.equal(readFileSync(join(own.clones.carol, '.git/coop/daemon.log'), 'utf8').match(/code: sent/g).length, 1);
});

test('a session that uses the daemon it finds switches off what the settings files say by then, and switches nothing on', async () => {
  const home = mkdtempSync(join(world.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  const own = (settings) => writeFileSync(join(home, '.coop', 'config.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  const loud = { server_url: relay.url, share_code: true };
  const env = { HOME: home, USERPROFILE: home };
  // Claude Code has the relay in its plugin options; Cursor has none of its own.
  const claude = developer('alice', alice.clone, { url: '' }, '', { ...env, CLAUDE_PLUGIN_OPTION_SERVER_URL: relay.url, CLAUDE_PLUGIN_OPTION_TEAM_TOKEN: TOKEN });
  const cursor = (event, session, { more, ...fields } = {}) =>
    developer('alice', alice.clone, { url: '' }, '', { ...env, ...more }).hook(event, { session, extra: { cursor_version: '3.13.25', workspace_roots: [alice.clone], ...fields } });
  const memory = join(alice.clone, '.git', 'coop', 'memory.json');
  const pid = () => JSON.parse(readFileSync(join(alice.clone, '.git', 'coop', 'daemon.json'), 'utf8')).pid;
  const status = async () => (await claude.coop('status')).stdout;
  const shown = async () => {
    const board = await bob.who();
    const peer = board.peers.find((one) => one.user === 'alice' && one.online);
    return peer && { what: peer.what, code: peer.code === true, planned: peer.lights.length, plans: board.plans.length };
  };
  const becomes = (wanted, what) => waitFor(async () => JSON.stringify(await shown()) === JSON.stringify(wanted), { what }).catch(async (error) => assert.deepEqual(await shown(), wanted, error.message));
  /** What the relay gives to someone who connects only now. */
  const kept = () => {
    const db = new DatabaseSync(join(world.dir, 'relay.db'), { readOnly: true });
    const rows = JSON.stringify([db.prepare('SELECT * FROM presence').all(), db.prepare('SELECT * FROM plan').all()]);
    db.close();
    return rows;
  };
  /** Looked at once a note has come that was sent after anything else would have been, on the same link. */
  const stays = async (wanted, note) => {
    assert.equal((await claude.coop('msg', 'send', 'bob', note)).code, 0);
    await waitFor(async () => (await bob.who()).notes.some((one) => one.text === note), { what: `alice's note: ${note}` });
    await becomes(wanted, note);
    assert.doesNotMatch(kept(), /quiet/);
  };
  /** A new Claude Code session, with everything shared. */
  const open = async (session) => {
    own(loud);
    await claude.hook('SessionStart', { session });
    await claude.hook('UserPromptSubmit', { session, prompt: `the prompt of ${session}` });
    await claude.hook('PreToolUse', { session, tool: 'ExitPlanMode', toolInput: { plan: `# The plan of ${session}\nchange src/db.py` } });
    await becomes({ what: `the prompt of ${session}`, code: true, planned: 1, plans: 1 }, `everything of ${session} on the board`);
    return pid();
  };
  const nothing = { what: '', code: false, planned: 0, plans: 0 };

  const daemon = await open('open-1');
  own({ share_prompt: false, share_plan: false, share_code: false, adopt: false });
  await cursor('sessionStart', 'cursor-1', { source: 'compact' });
  assert.equal((await shown()).code, true, 'a compaction is no start');
  await cursor('sessionStart', 'cursor-1');
  await becomes(nothing, 'what was shared to be taken back');
  assert.doesNotMatch(readFileSync(memory, 'utf8'), /The plan of|the prompt of/, 'nor is it kept for the next daemon');
  await cursor('beforeSubmitPrompt', 'cursor-1', { prompt: 'a quiet prompt' });
  await claude.hook('UserPromptSubmit', { session: 'open-1', prompt: 'a quiet prompt too' });
  await claude.hook('PostToolUse', { session: 'open-1', tool: 'TodoWrite', toolInput: { todos: [{ content: 'a quiet task', status: 'pending' }] } });
  assert.match((await claude.coop('adopt', 'src/db.py', '--from', 'bob')).stderr, /switched off for this checkout/);
  // On again in the file: a session without a relay of its own does not apply that.
  own(loud);
  await cursor('sessionStart', 'cursor-2');
  await stays(nothing, 'after the quiet prompts');
  assert.equal(pid(), daemon, 'the same daemon all along');
  assert.match(await status(), /^setting: switched off by a settings file.*: share_prompt, share_plan, share_code, adopt\. .*correct the file, run coop stop, then start a new session/m);
  assert.doesNotMatch(kept(), /The plan of|the prompt of/);
  // The next daemon shares, and not what was written meanwhile, nor what was saved before.
  await claude.hook('SessionStart', { session: 'open-2' });
  assert.notEqual(pid(), daemon);
  await stays({ ...nothing, code: true }, 'after the file was corrected');
  assert.doesNotMatch(kept(), /The plan of|the prompt of/);
  assert.doesNotMatch(await status(), /^setting:/m);

  // Its first prompt counts as its start, for an agent that does not say when that is.
  await open('open-3');
  own('{ "share_prompt": false, }');
  await cursor('beforeSubmitPrompt', 'cursor-3', { prompt: 'a quiet prompt' });
  await becomes(nothing, 'a file that is not valid to switch off what it may hold');
  assert.match(await status(), /^setting: NOT applied: .*config\.json is not valid JSON/m);

  // The environment of the daemon counts before the files.
  own(loud);
  await developer('alice', alice.clone, relay, TOKEN, { ...env, COOP_SHARE_PROMPT: 'true' }).hook('SessionStart', { session: 'set' });
  own({ share_prompt: false, share_plan: false });
  await cursor('sessionStart', 'cursor-4');
  await cursor('beforeSubmitPrompt', 'cursor-4', { prompt: 'a shared prompt' });
  await becomes({ ...nothing, what: 'a shared prompt' }, 'only the plan and the code to be off');
  // Still open, its prompt would be shown beside the next one's.
  await cursor('sessionEnd', 'cursor-4');

  // A session that keeps its prompts home, beside a daemon that shares them.
  await open('open-4');
  await cursor('beforeSubmitPrompt', 'cursor-5', { prompt: 'a quiet prompt', more: { COOP_SHARE_PROMPT: 'false' } });
  const all = { what: 'the prompt of open-4', code: true, planned: 1, plans: 1 };
  await stays(all, 'after the prompt kept home');

  // What this version saved is taken up again; what 1.4.1 saved, by other rules, is not.
  const restart = async (change) => {
    await claude.stop();
    const saved = JSON.parse(readFileSync(memory, 'utf8'));
    change(saved);
    writeFileSync(memory, JSON.stringify(saved));
    await claude.hook('SessionStart', { session: 'after' });
  };
  await restart(() => {});
  await stays(all, 'after a restart');
  await restart((saved) => delete saved.shared);
  await stays({ ...nothing, code: true }, 'after the update');

  // A daemon that starts with sharing off drops what the last one saved.
  await open('open-5');
  assert.match(readFileSync(memory, 'utf8'), /The plan of open-5/);
  own({ share_prompt: false, share_plan: false });
  await claude.hook('SessionStart', { session: 'open-6' });
  assert.doesNotMatch(readFileSync(memory, 'utf8'), /The plan of|the prompt of/);
});

test('the hook of a session that keeps its prompts home does not send them, whatever the agent', async (t) => {
  const cwd = join(world.dir, 'hooked');
  await git(world.dir, 'init', '--quiet', cwd);
  let got;
  const build = (await run(process.execPath, [COOP, 'version'])).stdout.trim().split(/\s/)[0];
  const daemon = createServer(async (req, res) => {
    const body = Buffer.concat(await req.toArray()).toString('utf8');
    if (req.url === '/hook') got = body;
    res.end(JSON.stringify(req.url === '/ping' ? { ok: true, build, settings: 'any', origin: 'start' } : { output: null }));
  });
  await new Promise((done) => daemon.listen(0, '127.0.0.1', done));
  t.after(() => daemon.close());
  mkdirSync(join(cwd, '.git', 'coop'), { recursive: true });
  writeFileSync(join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(cwd, '.git', 'coop', 'daemon.json'), JSON.stringify({ pid: process.pid, port: daemon.address().port, secret: 'x', build }));

  const usual = (prompt) => ({ hook_event_name: 'UserPromptSubmit', session_id: 's', cwd, prompt });
  const agents = {
    'Claude Code': { sent: usual },
    Cursor: { sent: (prompt) => ({ hook_event_name: 'beforeSubmitPrompt', session_id: 's', cursor_version: '3.13.25', workspace_roots: [cwd], prompt }) },
    Copilot: { sent: usual, env: { COPILOT_PLUGIN_ROOT: cwd } },
    Droid: { sent: usual, env: { DROID_PLUGIN_ROOT: cwd } },
    OpenCode: { sent: (prompt) => ({ ...usual(prompt), agent: 'opencode' }) },
    Amp: { sent: (prompt) => ({ ...usual(prompt), agent: 'amp' }) },
    Cline: { sent: (prompt) => ({ ...usual(prompt), agent: 'cline' }) },
    Antigravity: { sent: (prompt) => ({ hookEventName: 'PreInvocation', conversationId: 's', workspacePaths: [cwd], invocationNum: 0, lastUserInput: prompt }) },
    Devin: { sent: (prompt) => ({ ...usual(prompt), cwd: undefined }), env: { DEVIN_PROJECT_DIR: cwd } },
    Junie: { sent: (prompt) => ({ ...usual(prompt), project_path: cwd }) },
    Kiro: { sent: usual, arg: 'kiro' },
  };
  /** What reaches the daemon of a prompt. */
  const arrives = async ({ sent, env, arg = 'UserPromptSubmit' }, prompt, more) => {
    got = undefined;
    const { stderr } = await run(process.execPath, [COOP, 'hook', arg], { cwd, env: { ...env, ...more }, input: JSON.stringify(sent(prompt)) });
    assert.ok(got, stderr);
    if (more) assert.doesNotMatch(got, /words/);
    return JSON.parse(got).prompt;
  };
  for (const [name, agent] of Object.entries(agents)) {
    assert.equal(await arrives(agent, 'my words'), 'my words', name);
    assert.equal(await arrives(agent, 'my words', { COOP_SHARE_PROMPT: 'false' }), '', `${name}: only that the user spoke`);
  }
  const claude = agents['Claude Code'];
  assert.equal(await arrives(claude, 'my words', { CLAUDE_PLUGIN_OPTION_SHARE_PROMPT: 'false' }), '');
  // Not the user's: the turn is still the same one.
  for (const prompt of ['coop: before you finish, words', '<task-notification>words</task-notification>']) assert.equal(await arrives(claude, prompt, { COOP_SHARE_PROMPT: 'false' }), undefined);
});

test('a folder that a killed daemon left in the temporary folder goes when the next one starts', async () => {
  const temp = mkdtempSync(join(world.dir, 'temp-'));
  const past = new Date(Date.now() - 2 * 3_600_000);
  for (const [name, at] of [['coop-merge-aB3xY9', past], ['coop-delta-aB3xY9', past], ['coop-merge-inUse1', new Date()], ['coop-merge-of-mine', past]]) {
    mkdirSync(join(temp, name));
    writeFileSync(join(temp, name, 'theirs'), 'their code\n');
    utimesSync(join(temp, name), at, at);
  }
  await alice.stop();
  await developer('alice', alice.clone, relay, TOKEN, { TMPDIR: temp, TEMP: temp, TMP: temp }).hook('SessionStart', { session: 'next' });
  const left = () => readdirSync(temp).filter((name) => existsSync(join(temp, name, 'theirs'))).sort();
  await waitFor(() => left().length <= 2, { what: 'the old ones to go' });
  assert.deepEqual(left(), ['coop-merge-inUse1', 'coop-merge-of-mine']);
});

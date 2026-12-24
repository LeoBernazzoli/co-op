// What a checkout that does not share its code tells the team, end to end
// without Claude: paths and the names of what changed, never a line of a file.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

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

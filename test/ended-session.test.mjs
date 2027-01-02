// A teammate's change that conflicts with the work of a session that has already ended (#6):
// what the side still working is told, and what the next session of the other side hears.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';
import { developer, git, giveId, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'test-token';
const TOOLBAR = 'src/Toolbar.tsx';
const line = (label) => `      <Button label="${label}" onClick={onNew} />\n`;
const FILES = {
  'README.md': '# Notes app\n',
  [TOOLBAR]: `export function Toolbar({ onNew }: { onNew: () => void }) {\n  return (\n    <div>\n${line('New')}${line('Open')}${line('Save')}    </div>\n  );\n}\n`,
};
const ALICES = line('Save').replace('"Save"', '"Save all"');
const BOBS = line('Save').replace('"Save"', '"Save now"');

let world;
let relay;
let alice;
let bob;

const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? '';
const denied = (result) => result.json?.hookSpecificOutput?.permissionDecisionReason ?? '';
const stop = (dev, session) => dev.hook('Stop', { session, extra: { stop_hook_active: false } });
const peer = async (dev, name) => (await dev.who()).peers.find((p) => p.user === name);
const lit = async (dev, name) => (await peer(dev, name))?.lights.some((l) => l.path === TOOLBAR);

/** Bob rewrites alice's line, as an agent would: stopped or not, he goes ahead. Returns what the first try was told. */
async function bobEdits() {
  const toolInput = { old_string: line('Save'), new_string: BOBS };
  const first = await bob.hook('PreToolUse', { session: 'bob-1', tool: 'Edit', file: TOOLBAR, toolInput });
  if (denied(first)) await bob.hook('PreToolUse', { session: 'bob-1', tool: 'Edit', file: TOOLBAR, toolInput });
  const path = join(bob.clone, TOOLBAR);
  writeFileSync(path, readFileSync(path, 'utf8').replace(line('Save'), BOBS));
  await bob.hook('PostToolUse', { session: 'bob-1', tool: 'Edit', file: TOOLBAR });
  return first;
}

beforeEach(async () => {
  world = await makeWorld(FILES, ['alice', 'bob']);
  for (const name of ['alice', 'bob']) giveId(world.clones[name], `${name}-checkout`);
  relay = await startRelay(world.dir, TOKEN);
  const clock = join(world.dir, 'clock');
  writeFileSync(clock, '0');
  const skew = join(world.dir, 'skew.mjs');
  // Alice's clock, moved forward by what the file says: an hour cannot be waited for.
  writeFileSync(skew, `import { readFileSync } from 'node:fs';\nconst now = Date.now;\nDate.now = () => now() + Number(readFileSync(${JSON.stringify(clock)}, 'utf8'));\n`);
  const env = { COOP_SHARE_CODE: 'true', COOP_ADOPT: 'true' };
  alice = developer('alice', world.clones.alice, relay, TOKEN, { ...env, NODE_OPTIONS: `--import=${pathToFileURL(skew)}` });
  alice.later = (ms) => writeFileSync(clock, String(ms));
  bob = developer('bob', world.clones.bob, relay, TOKEN, env);
  for (const dev of [alice, bob]) await dev.hook('SessionStart', { session: `${dev.name}-1` });
  // Alice's session does its work and ends.
  await alice.hook('UserPromptSubmit', { session: 'alice-1', prompt: 'Rename the save button' });
  const path = join(alice.clone, TOOLBAR);
  writeFileSync(path, readFileSync(path, 'utf8').replace(line('Save'), ALICES));
  await alice.hook('PostToolUse', { session: 'alice-1', tool: 'Edit', file: TOOLBAR });
  await stop(alice, 'alice-1');
  await alice.hook('SessionEnd', { session: 'alice-1' });
  await waitFor(() => lit(bob, 'alice'), { what: "alice's change to reach bob" });
});

afterEach(async () => {
  for (const dev of [alice, bob]) await dev?.stop();
  await relay?.stop();
  world?.cleanup();
});

const CONFLICT = /src\/Toolbar\.tsx as you have it now would not merge with bob's unmerged version: 1 conflict/;
/** Alice's developer comes back: a new session, once its daemon has the board. Returns what its first prompt is told. */
async function aliceReturns(session) {
  await alice.hook('SessionStart', { session });
  await waitFor(() => lit(alice, 'bob'), { what: "bob's change to reach alice" });
  return context(await alice.hook('UserPromptSubmit', { session, prompt: 'Commit this' }));
}
async function aliceDaemonStops() {
  await alice.stop();
  await waitFor(async () => !(await peer(bob, 'alice')).online, { what: 'alice to go offline' });
}

test('the session is over, its daemon is not: the other side is told to adapt, and the next session hears of the conflict', async () => {
  const told = denied(await bobEdits());
  assert.match(told, /- alice \(branch feat\/alice, .*1 conflict added/);
  assert.match(told, /You are the one to do it: .* do not ask them to take yours instead/);

  await waitFor(() => lit(alice, 'bob'), { what: "bob's change to reach alice" });
  await alice.hook('SessionStart', { session: 'alice-2' });
  const heard = await waitFor(async () => CONFLICT.exec(context(await alice.hook('UserPromptSubmit', { session: 'alice-2', prompt: 'Commit this' }))), { what: 'the conflict at a prompt' });
  assert.ok(heard);
  assert.equal((await stop(alice, 'alice-2')).stdout, '', 'said once');
  await alice.hook('SessionEnd', { session: 'alice-2' });

  // The daemon outlives sessions while anything uses it (the web page, another session).
  alice.later(61 * 60_000);
  assert.match(await aliceReturns('alice-3'), CONFLICT, 'a conflict that still stands does not age out');
  alice.later(122 * 60_000);
  await alice.hook('PostToolUse', { session: 'alice-3', tool: 'Bash' });
  assert.equal((await stop(alice, 'alice-3')).stdout, '', 'and is still said once per session');
});

test('two sessions in one checkout: bob reads the task of the one that made the change first, then the other', async () => {
  const second = `write the README ${'and its guide '.repeat(30)}`.trim();
  await alice.hook('UserPromptSubmit', { session: 'alice-2', prompt: 'Save every note' });
  await alice.hook('PostToolUse', { session: 'alice-2', tool: 'Edit', file: TOOLBAR });
  await alice.hook('UserPromptSubmit', { session: 'alice-3', prompt: second });
  const task = `Save every note; in another session: ${second.slice(0, 50)}`;
  await waitFor(async () => (await peer(bob, 'alice')).what === task, { what: 'both tasks' });
  assert.ok(denied(await bobEdits()).includes(`their task, in their words: "${task}"`));

  // One that is over says nothing any more.
  await alice.hook('SessionEnd', { session: 'alice-2' });
  await waitFor(async () => (await peer(bob, 'alice')).what === second.slice(0, 200), { what: 'the task that is left' });
});

test('bob reads what her change was for as long as her branch has it: session closed, left idle, or offline', async () => {
  const atPrompt = async (session) => context(await bob.hook('UserPromptSubmit', { session, prompt: 'Let the save button say that it saves all' }));
  await waitFor(async () => (await peer(bob, 'alice')).what === 'Rename the save button', { what: 'the task of the session that is closed' });
  assert.match(await atPrompt('bob-2'), /unmerged changes in src\/Toolbar\.tsx; their task, in their words: "Rename the save button"/);

  await alice.hook('UserPromptSubmit', { session: 'alice-2', prompt: 'Save every note' });
  await alice.hook('PostToolUse', { session: 'alice-2', tool: 'Edit', file: TOOLBAR });
  // Her terminal stays open, and a minute before the daemon ends no session is in use any more.
  alice.later(31 * 60_000);
  await alice.who();
  await aliceDaemonStops();
  assert.match(await atPrompt('bob-3'), /src\/Toolbar\.tsx when they went offline; their task, in their words: "Save every note"/);
});

test('on a branch without that change, its task is not told', async () => {
  await waitFor(async () => (await peer(bob, 'alice')).what === 'Rename the save button', { what: 'her task' });
  await git(alice.clone, 'commit', '--quiet', '-am', 'rename');
  await git(alice.clone, 'switch', '--quiet', 'main');
  await alice.who();
  await waitFor(async () => (await peer(bob, 'alice')).what === '', { what: 'no task on main' });
});

test('the daemon has stopped too: bob is told she is offline, and the next session is held at the end of its turn', async () => {
  await aliceDaemonStops();
  const first = await bobEdits();
  assert.equal(denied(first), '', 'nothing to try the edit against');
  assert.match(context(first), /alice \(branch feat\/alice, .*offline now\); changing: `Toolbar`; their task, in their words: "Rename the save button"\. Your copy may not include their work; keep this edit narrow/);

  const atPrompt = await aliceReturns('alice-2');
  assert.doesNotMatch(atPrompt, /your branch changes/, 'bob is there: the trial merge will tell');
  // Said once: at the prompt when the trial is over by then, else at the end of the turn.
  assert.match(atPrompt + ((await stop(alice, 'alice-2')).json?.reason ?? ''), CONFLICT);
});

const memory = () => readFileSync(join(bob.clone, '.git', 'coop', 'memory.json'), 'utf8');
/** Bob's daemon is another one, and his session goes on. `between`: while there is none. */
async function bobsNextDaemon(between = () => {}) {
  await bob.stop();
  between();
  await bob.hook('SessionStart', { session: 'bob-1', extra: { source: 'resume' } });
  await waitFor(() => lit(bob, 'alice'), { what: "alice's change to reach bob again" });
}

test('a session goes on with the next daemon: the edit it was stopped for goes through, and what it was told is not said again', async () => {
  await bob.hook('UserPromptSubmit', { session: 'bob-1', prompt: 'Label the save button' });
  const edit = { session: 'bob-1', tool: 'Edit', file: TOOLBAR, toolInput: { old_string: line('Save'), new_string: BOBS } };
  assert.match(denied(await bob.hook('PreToolUse', edit)), /would not merge/);
  await bobsNextDaemon(() => assert.doesNotMatch(memory(), /Rename the save button|Save all/, "neither alice's prompt nor her code is kept"));
  assert.equal(denied(await bob.hook('PreToolUse', edit)), '');
  const path = join(bob.clone, TOOLBAR);
  writeFileSync(path, readFileSync(path, 'utf8').replace(line('Save'), BOBS));
  const hears = async () => [await bob.hook('PostToolUse', { ...edit, tool: 'Bash' }), await bob.hook('UserPromptSubmit', { session: 'bob-1', prompt: 'Go on' })].map(context).join('\n');
  assert.match([context(await bob.hook('PostToolUse', edit)), await hears()].join('\n'), /would not merge/);
  await bobsNextDaemon();
  assert.doesNotMatch(await hears(), /would not merge|other developers' agents/);
  // Damaged, it is no more than not there.
  await bobsNextDaemon(() => writeFileSync(join(bob.clone, '.git', 'coop', 'memory.json'), JSON.stringify({ ...JSON.parse(memory()), sessions: [{ id: 'bob-1', prompt: '', told: 7, heard: [3], left: 'x', pendingAck: {} }] })));
});

test('after a compaction an agent is told once more, in one short text, what still stands, and is not stopped again', async () => {
  const compacted = async () => context(await bob.hook('SessionStart', { session: 'bob-1', extra: { source: 'compact' } }));
  await bob.hook('UserPromptSubmit', { session: 'bob-1', prompt: 'Label the save button' });
  assert.equal(await compacted(), '', 'who is there was only news');
  await bobEdits();
  const said = await compacted();
  assert.equal(said, `coop: from before the compaction, this still stands:\n- not merging with alice's unmerged version: ${TOOLBAR} (coop merge-check --from alice)\nWhat is still so when you finish goes in your final answer.`);
  assert.equal((await bob.hook('PreToolUse', { session: 'bob-1', tool: 'Edit', file: TOOLBAR, toolInput: { old_string: line('Save'), new_string: BOBS } })).stdout, '');
  assert.equal((await bob.hook('PostToolUse', { session: 'bob-1', tool: 'Bash' })).stdout, '');

  writeFileSync(join(alice.clone, TOOLBAR), FILES[TOOLBAR]);
  await waitFor(async () => (await alice.who()) && !(await lit(bob, 'alice')), { what: 'alice to take it back' });
  assert.equal(await compacted(), '', 'it ended');
  assert.match(context(await bob.hook('PostToolUse', { session: 'bob-1', tool: 'Bash' })), /That conflict is gone/);
});

test('a copy of a session, which has its conversation, hears that a conflict ended', async () => {
  await bobEdits();
  await bob.hook('SessionEnd', { session: 'bob-1' });
  await bob.hook('SessionStart', { session: 'bob-2' });
  await waitFor(async () => /would not merge with alice's/.test((await stop(bob, 'bob-2')).json?.reason), { what: 'bob to be told' });
  writeFileSync(join(alice.clone, TOOLBAR), FILES[TOOLBAR]);
  await waitFor(async () => (await alice.who()) && !(await lit(bob, 'alice')), { what: 'alice to take it back' });
  const hears = async (source) => {
    await bob.hook('SessionStart', { session: source, extra: { source } });
    return context(await bob.hook('UserPromptSubmit', { session: source, prompt: 'Go on' }));
  };
  assert.match(await hears('fork'), /That conflict is gone/);
  assert.doesNotMatch(await hears('clear'), /That conflict is gone/);
});

test('what Cursor has not passed on to its agent yet is told by the next daemon', async () => {
  const cursor = (event, fields) => bob.hook(event, { session: 'cursor-1', extra: { cursor_version: '3.13.25', workspace_roots: [bob.clone], ...fields } });
  await cursor('sessionStart');
  assert.doesNotMatch((await cursor('beforeSubmitPrompt', { prompt: 'Label the save button' })).stdout, /alice/);
  // Saved in between for another session.
  assert.match(context(await bob.hook('UserPromptSubmit', { session: 'bob-1', prompt: 'Label the save button' })), /alice/);
  await bobsNextDaemon();
  assert.match((await cursor('postToolUse', { tool_name: 'Shell', tool_input: { command: 'ls' }, tool_output: '{}', duration: 5 })).stdout, /alice/);
});

test('who goes on where a stop was given by the daemon before is told of to the teammate, as the stop said', async () => {
  await bob.stop();
  bob = developer('bob', world.clones.bob, relay, TOKEN, { COOP_SHARE_CODE: 'false' });
  await bobsNextDaemon();
  const edit = { session: 'bob-1', tool: 'Edit', file: TOOLBAR, toolInput: { old_string: line('Save'), new_string: BOBS } };
  assert.match(denied(await bob.hook('PreToolUse', edit)), /stop before editing/);
  await bobsNextDaemon();
  assert.equal(denied(await bob.hook('PreToolUse', edit)), '');
  await waitFor(async () => /bob's agent was told you are changing src\/Toolbar\.tsx and is editing it anyway/.test(context(await alice.hook('PostToolUse', { session: 'alice-2', tool: 'Bash' }))), { what: 'alice to be told' });
});

test('both have gone by the time the next session starts: it is told which file both branches change', async () => {
  await bobEdits();
  await waitFor(() => lit(alice, 'bob'), { what: "bob's change to reach alice" });
  await aliceDaemonStops();
  await bob.stop();
  assert.match(
    await aliceReturns('alice-2'),
    /- bob \(branch feat\/bob\): unmerged changes in src\/Toolbar\.tsx when they went offline; your branch changes src\/Toolbar\.tsx too, and coop cannot try now whether the two merge: say so in your final answer\n/,
  );
});

test('coop stop holds for the sessions that are open, and one that ends starts nothing', async () => {
  const running = () => existsSync(join(bob.clone, '.git', 'coop', 'daemon.json'));
  const bash = () => bob.hook('PostToolUse', { session: 'bob-1', tool: 'Bash', toolInput: { command: 'coop stop' } });
  assert.match((await bob.coop('stop')).stdout, /daemon stopped\. co-op is off here/);
  await waitFor(() => !running(), { what: "bob's daemon to stop" });
  await bash();
  await bob.hook('UserPromptSubmit', { session: 'bob-1', prompt: 'Go on without it' });
  await bob.hook('PreToolUse', { session: 'bob-1', tool: 'Edit', file: TOOLBAR, toolInput: { old_string: 'a', new_string: 'b' } });
  await bob.hook('SessionStart', { session: 'bob-1', extra: { source: 'compact' } });
  await bob.hook('SessionEnd', { session: 'bob-1', extra: { reason: 'clear' } });
  await bob.hook('SessionStart', { session: 'bob-1b', extra: { source: 'clear' } });
  await bob.hook('SessionEnd', { session: 'bob-1b' });
  assert.ok(!running(), 'nothing of an open session starts it again');

  await bob.hook('SessionStart', { session: 'bob-2', extra: { source: 'resume' } });
  assert.ok(running(), 'the next session does');
  // Ended without the command, as after half an hour without a call: the next call starts it, the end of the session does not.
  await bob.stop();
  await bob.hook('SessionEnd', { session: 'bob-2' });
  assert.ok(!running());
  await bash();
  assert.ok(running());
});

test('coop stop holds also for a daemon that is starting or busy', async () => {
  const at = (name) => join(world.dir, name);
  writeFileSync(at('slow.mjs'), `import { existsSync, rmSync, writeFileSync } from 'node:fs';
    import { Server } from 'node:http';
    const at = (name) => new URL(name, import.meta.url);
    const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    if (process.argv[2] === 'daemon') {
      writeFileSync(at('pid'), String(process.pid));
      while (existsSync(at('hold'))) wait(20);
    }
    const emit = Server.prototype.emit;
    Server.prototype.emit = function (event, ...args) {
      if (event === 'request' && existsSync(at('busy'))) {
        rmSync(at('busy'));
        wait(1_000);
      }
      return emit.call(this, event, ...args);
    };`);
  await bob.stop();
  const slow = developer('bob', bob.clone, relay, TOKEN, { COOP_DAEMON_START_MS: '200', NODE_OPTIONS: `--import=${pathToFileURL(at('slow.mjs'))}` });
  const running = () => existsSync(join(bob.clone, '.git', 'coop', 'daemon.json'));
  const gone = () => {
    try {
      return !process.kill(Number(readFileSync(at('pid'), 'utf8')), 0);
    } catch (error) {
      return error.code === 'ESRCH';
    }
  };

  writeFileSync(at('hold'), '');
  await slow.hook('SessionStart', { session: 'bob-2' });
  await waitFor(() => existsSync(at('pid')), { what: 'a daemon to begin' });
  assert.match((await slow.coop('stop')).stdout, /no daemon running for this checkout\. co-op is off here/);
  rmSync(at('hold'));
  await waitFor(gone, { what: 'the one that was starting to end' });
  assert.ok(!running());

  // The session that started it may still wait for it, and must not start another.
  writeFileSync(at('hold'), '');
  rmSync(at('pid'));
  const patient = developer('bob', bob.clone, relay, TOKEN, { NODE_OPTIONS: `--import=${pathToFileURL(at('slow.mjs'))}` });
  const starting = patient.hook('SessionStart', { session: 'bob-waits' });
  await waitFor(() => existsSync(at('pid')), { what: 'its daemon to begin' });
  await patient.coop('stop');
  rmSync(at('hold'));
  await starting;
  await waitFor(gone, { what: 'that one to end' });
  assert.ok(!running());

  await slow.hook('SessionStart', { session: 'bob-3' });
  await waitFor(running, { what: "the next session's daemon" });
  writeFileSync(at('busy'), '');
  assert.match((await slow.coop('stop')).stdout, /daemon stopped/);
  await waitFor(gone, { what: 'the busy one to end' });
});

test('a session start waits for its slow daemon, and replaces only one that ended', async () => {
  const at = (name) => join(world.dir, name);
  writeFileSync(at('first.mjs'), `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
    const at = (name) => new URL(name, import.meta.url);
    if (process.argv[2] === 'daemon') {
      appendFileSync(at('begun'), 'x');
      const first = readFileSync(at('begun'), 'utf8') === 'x';
      if (first && existsSync(at('ends'))) process.exit(0);
      if (first) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
    }`);
  const slow = developer('bob', bob.clone, relay, TOKEN, { NODE_OPTIONS: `--import=${pathToFileURL(at('first.mjs'))}` });
  const running = () => existsSync(join(bob.clone, '.git', 'coop', 'daemon.json'));
  const begun = () => readFileSync(at('begun'), 'utf8').length;

  await bob.stop();
  await slow.hook('SessionStart', { session: 'bob-2' });
  assert.ok(running());
  assert.equal(begun(), 1, 'a second one would take the checkout when the first is stopped');

  await bob.stop();
  rmSync(at('begun'));
  writeFileSync(at('ends'), '');
  await slow.hook('SessionStart', { session: 'bob-3' });
  assert.ok(running());
  assert.equal(begun(), 2);
});

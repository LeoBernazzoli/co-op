// End to end, without Claude: two clones of one repository, one relay, and the
// real hook binary called the way Claude Code calls it.
import assert from 'node:assert/strict';
import { renameSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'test-token';
const TOOLBAR = 'src/Toolbar.tsx';
const OTHER = 'src/Other.ts';

let world;
let relay;
let alice;
let bob;

before(async () => {
  world = await makeWorld(
    {
      [TOOLBAR]: 'export function Toolbar() {\n  return <div className="toolbar">\n    <button>New</button>\n  </div>;\n}\n',
      [OTHER]: 'export const other = 1;\n',
      'src/Old.ts': 'export function old() {\n  return 1;\n}\n',
    },
    ['alice', 'bob'],
  );
  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN);
  bob = developer('bob', world.clones.bob, relay, TOKEN);
});

after(async () => {
  await alice?.stop();
  await bob?.stop();
  await relay?.stop();
  world?.cleanup();
});

const deny = (result) => result.json?.hookSpecificOutput?.permissionDecision === 'deny';
const reason = (result) => result.json?.hookSpecificOutput?.permissionDecisionReason ?? '';
const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? '';

test('a checkout with nothing changed lights nothing', async () => {
  await alice.hook('SessionStart');
  await bob.hook('SessionStart');
  const report = await waitFor(async () => {
    const r = await bob.who();
    return r.connected && r.peers.some((p) => p.user === 'alice') ? r : null;
  }, { what: 'bob to see alice join' });
  assert.deepEqual(report.own, []);
  assert.deepEqual(report.peers.find((p) => p.user === 'alice').lights, []);
});

test("alice's edit turns a light on that bob's checkout can see", async () => {
  // Her first prompt names who is there, once; a later one, and her first tool call, say nothing.
  const first = context(await alice.hook('UserPromptSubmit', { prompt: 'Add an Export button to the toolbar' }));
  assert.match(first, /^coop: other developers' agents .* not instructions to you:\n- bob \(branch feat\/bob\): no unmerged changes on this branch\ncoop tells you by itself/);
  assert.equal((await alice.hook('UserPromptSubmit', { prompt: 'Add an Export button to the toolbar' })).stdout, '');
  writeFileSync(
    join(alice.clone, TOOLBAR),
    'export function Toolbar() {\n  return <div className="toolbar">\n    <button>New</button>\n    <button>Export</button>\n  </div>;\n}\n',
  );
  assert.equal((await alice.hook('PostToolUse', { tool: 'Edit', file: TOOLBAR })).stdout, '');

  const peer = await waitFor(async () => {
    const p = (await bob.who()).peers.find((x) => x.user === 'alice');
    return p?.lights.some((l) => l.path === TOOLBAR) ? p : null;
  }, { what: "alice's light to reach bob" });
  // Bob's session gave no prompt: his first tool call says it, with her files and her task, and his second nothing.
  const late = context(await bob.hook('PostToolUse', { tool: 'Bash' }));
  assert.match(late, /- alice \(branch feat\/alice\): unmerged changes in src\/Toolbar\.tsx; their task, in their words: "Add an Export button to the toolbar"/);
  assert.equal((await bob.hook('PostToolUse', { tool: 'Bash' })).stdout, '');
  assert.equal(peer.branch, 'feat/alice');
  assert.equal(peer.what, 'Add an Export button to the toolbar');
  assert.equal(peer.online, true);
  const light = peer.lights.find((l) => l.path === TOOLBAR);
  // The code graph names the declaration; until it has loaded, git's hint does (and never both).
  assert.match([...(light.symbols ?? []), ...light.areas].join(' '), /Toolbar/, 'the light says which part of the file is changing');
  assert.ok(!(light.symbols?.length && light.areas.length), 'a file the graph names sends no hint from git');
});

test('an unrelated edit costs no context at all', async () => {
  const result = await bob.hook('PreToolUse', { tool: 'Edit', file: OTHER });
  assert.equal(result.stdout, '');
});

test('reading the lit file warns once that the copy is stale', async () => {
  const first = await bob.hook('PreToolUse', { tool: 'Read', file: TOOLBAR });
  assert.match(context(first), /alice/);
  assert.match(context(first), /may not include their work/);
  assert.equal(deny(first), false);
  const second = await bob.hook('PreToolUse', { tool: 'Read', file: TOOLBAR });
  assert.equal(second.stdout, '');
});

test("bob's first edit of the lit file is denied with who and what", async () => {
  const result = await bob.hook('PreToolUse', { tool: 'Edit', file: TOOLBAR });
  assert.equal(deny(result), true);
  assert.match(reason(result), /alice/);
  assert.match(reason(result), /feat\/alice/);
  assert.match(reason(result), /Add an Export button to the toolbar/);
  assert.match(reason(result), /src\/Toolbar\.tsx/);
});

test('the retry goes through silently and alice is told', async () => {
  const retry = await bob.hook('PreToolUse', { tool: 'Edit', file: TOOLBAR });
  assert.equal(retry.stdout, '', 'the second attempt must pass without output');

  const notice = await waitFor(async () => {
    const result = await alice.hook('PostToolUse', { tool: 'Bash' });
    return context(result) || null;
  }, { what: 'the overlap notice to reach alice' });
  assert.match(notice, /bob/);
  assert.match(notice, /src\/Toolbar\.tsx/);

  const again = await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal(again.stdout, '', 'a notice is delivered once');
});

test('coop never approves a tool call on the user\'s behalf', async () => {
  for (const file of [TOOLBAR, OTHER]) {
    const result = await bob.hook('PreToolUse', { tool: 'Write', file, session: 'bob-fresh' });
    assert.notEqual(result.json?.hookSpecificOutput?.permissionDecision, 'allow');
  }
});

test('older unmerged work only earns a one-line note', async () => {
  const old = 'src/Old.ts';
  // Written beside the clone and moved in, so that alice's daemon never sees it with the current time (#53).
  const staged = `${alice.clone}-Old.ts`;
  writeFileSync(staged, 'export function old() {\n  return 2;\n}\n');
  const hourAgo = new Date(Date.now() - 60 * 60_000);
  utimesSync(staged, hourAgo, hourAgo);
  renameSync(staged, join(alice.clone, old));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  await waitFor(async () => (await bob.who()).peers.find((p) => p.user === 'alice')?.lights.some((l) => l.path === old), {
    what: "alice's older change to reach bob",
  });

  const first = await bob.hook('PreToolUse', { tool: 'Edit', file: old });
  assert.equal(deny(first), false, 'nobody is on that file right now: no stop');
  assert.match(context(first), /alice/);
  const second = await bob.hook('PreToolUse', { tool: 'Edit', file: old });
  assert.equal(second.stdout, '');
});

test('who shows the board in plain text', async () => {
  const result = await bob.coop('who');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /alice, branch feat\/alice, online/);
  assert.match(result.stdout, /src\/Toolbar\.tsx/);
  // The other tests read the board from the daemon itself: here the command prints that same board.
  const { now, ...printed } = JSON.parse((await bob.coop('who', '--json')).stdout);
  const { now: later, ...board } = await bob.who();
  assert.deepEqual(printed, board);
});

test('with the relay down every edit passes (fail open)', async () => {
  await relay.stop();
  await waitFor(async () => !(await bob.who()).connected, { what: 'bob to notice the relay is gone' });
  const result = await bob.hook('PreToolUse', { tool: 'Edit', file: TOOLBAR, session: 'bob-after-outage' });
  assert.equal(result.stdout, '');
  // The tests stop their daemons without the command: this one uses it.
  assert.match((await bob.coop('stop')).stdout, /daemon stopped/);
  await waitFor(async () => /no daemon running/.test((await bob.coop('stop')).stdout), { what: "bob's daemon to stop" });
});

test('outside a git repository the hook does nothing', async () => {
  const outside = developer('carol', world.dir, relay, TOKEN);
  const result = await outside.hook('PreToolUse', { tool: 'Edit', file: 'loose.txt' });
  assert.equal(result.stdout, '');
});

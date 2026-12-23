// A team of five on one file, and half a company on one file (#136): nobody is left out unsaid,
// and what one agent reads does not grow with the number of people.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { repoKey, roomFor } from '../packages/daemon/src/git.ts';
import { gateEdit, gatePlan, hitsOn, newSessionState, noteRead } from '../packages/daemon/src/policy.ts';
import { Relay } from '../packages/daemon/src/relay.ts';
import { LIMITS, PROTOCOL_VERSION } from '../packages/protocol/src/index.ts';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const NOW = 10_000_000;
const TOKEN = 'many-token';
const FILE = 'src/list.ts';
const START = `export const list = [\n${Array.from({ length: 50 }, (_, i) => `  row${i},\n`).join('')}]\n`;
const crowd = (size) => Array.from({ length: size }, (_, i) => ({
  clientId: `client-${i}`, user: `dev${i}`, branch: `feat/${i}`, what: `the task of ${i}`, code: true, online: true, updatedAt: NOW, version: 1,
  lights: [{ nodeId: FILE, path: FILE, kind: 'edit', areas: [], symbols: ['list'], touchedAt: NOW - 1000 * (i + 1) }],
}));

/** Alice's real checkout, and teammates who answer for theirs: each changed its files an hour ago, so that only a trial merge can tell. */
async function setup(t, files, env = {}) {
  const world = await makeWorld(files, ['alice']);
  const relay = await startRelay(world.dir, TOKEN);
  const alice = developer('alice', world.clones.alice, relay, TOKEN, { COOP_SHARE_CODE: 'true', ...env });
  const links = [];
  t.after(async () => {
    for (const link of links) link.stop();
    await alice.stop();
    await relay.stop();
    world.cleanup();
  });
  const room = roomFor(await repoKey(alice.clone));
  const base = (await git(alice.clone, 'rev-parse', 'HEAD')).trim();
  await alice.hook('SessionStart');
  /** `answer`: what their checkout replies to a request for code instead of its version, null for never, or a function of the request that says so. */
  const teammate = (user, texts, { delay = 0, answer, touchedAt = Date.now() - 60 * 60_000 } = {}) => {
    const lights = Object.keys(texts).map((path) => ({ nodeId: path, path, kind: 'edit', areas: [], touchedAt }));
    const link = new Relay(relay.url, { t: 'hello', v: PROTOCOL_VERSION, room, token: TOKEN, clientId: `client-${user}`, user }, {
      log: () => {},
      onDown: () => {},
      onMessage: (message) => {
        if (message.t === 'welcome') link.send({ t: 'presence', branch: `feat/${user}`, what: '', code: true, version: 1, lights });
        const given = message.t === 'code-request' && (typeof answer === 'function' ? answer(message) : answer);
        if (message.t === 'code-request' && given !== null) {
          const reply = { t: 'code-reply', to: message.from, id: message.id, ok: true, error: '', path: message.path, symbol: '', status: files[message.path] ? 'modified' : 'added', base, text: texts[message.path], lines: null, truncated: false, ...given };
          setTimeout(() => link.send(reply), delay);
        }
      },
    });
    link.start();
    links.push(link);
    return waitFor(async () => (await alice.who()).peers.some((peer) => peer.user === user && peer.online && peer.lights.length) && link, { what: `${user} on the board` });
  };
  return { alice, teammate, relay, room };
}

test('what an agent is told about a file does not grow with the people on it, and a team of five is named in full', () => {
  const said = (size) => {
    const hits = hitsOn(FILE, crowd(size), NOW);
    const session = newSessionState();
    const stop = gateEdit(session, FILE, hits, NOW, ['list']).deny;
    const retry = gateEdit(session, FILE, hits, NOW, ['list']);
    return { texts: [stop, noteRead(newSessionState(), FILE, hits, NOW).note, gatePlan(newSessionState(), [{ path: FILE, hits }], NOW).deny], retry };
  };
  const [five, fifty] = [said(4), said(49)];
  for (const [i, text] of fifty.texts.entries()) {
    for (const user of ['dev0', 'dev3']) assert.match(five.texts[i], new RegExp(`${user}\\b`));
    assert.doesNotMatch(five.texts[i], /more teammates/);
    assert.match(text, /and 45 more teammates/);
    assert.ok(text.length < five.texts[i].length + 60, `${text.length} characters for fifty people, ${five.texts[i].length} for five`);
  }
  // Only those it was told about hear that it goes on: otherwise everyone on the file holds everyone else.
  assert.deepEqual(fifty.retry.overlapWith, five.retry.overlapWith);
  assert.equal(fifty.retry.overlapWith.length, 4);
});

test('"merges with their version" is not said of a teammate whose version was not tried', () => {
  const people = crowd(2);
  for (const peer of people) peer.lights[0].touchedAt = 1;
  const forecasts = new Map([['client-0', { before: 0, after: 0, theirs: [] }]]);
  const note = (peers) => gateEdit(newSessionState(), FILE, hitsOn(FILE, peers, NOW), NOW, ['list'], { forecasts, editKey: 'k' }).note;
  assert.match(note(people.slice(0, 1)), /merges with their version/);
  assert.doesNotMatch(note(people), /merges with their version/);
  // A plan has no version to try.
  people[1].lights[0].kind = 'intent';
  assert.match(note(people), /merges with their version/);
});

test('at the end of a turn, a teammate who seems done is heard whoever else has changed many files', async (t) => {
  const misc = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`src/misc/m${i}.ts`, `export const m${i} = 1\n`]));
  const { alice, teammate } = await setup(t, { 'src/api.ts': 'export function getUser(id: string) {\n  return id\n}\n', ...misc });
  await teammate('bob', Object.fromEntries(Object.keys(misc).map((path) => [path, 'export const changed = 2\n'])));
  await teammate('zoe', { 'src/page.ts': "import { getUser } from './api'\nexport const user = getUser('1')\n" });
  await waitFor(async () => (await alice.who()).graph.indexed >= 15, { what: 'the code graph' });
  writeFileSync(join(alice.clone, 'src/api.ts'), 'export function loadUser(id: string) {\n  return id\n}\n');
  assert.match((await alice.hook('Stop')).json?.reason ?? '', /zoe's unmerged src\/page\.ts uses `getUser`, which your src\/api\.ts no longer has/);
});

test('five people on one file: the edit is tried against all four others, and merge-check against everyone', async (t) => {
  const { alice, teammate } = await setup(t, { [FILE]: START });
  const rewrites = (user, row) => ({ [FILE]: START.replace(`  row${row},`, `  ${user},`) });
  for (const [i, user] of ['bob', 'carol', 'dave', 'erin'].entries()) await teammate(user, rewrites(user, 10 * i));

  const edit = { tool: 'Edit', file: FILE, toolInput: { old_string: '  row30,', new_string: '  mine,' } };
  const stop = (await alice.hook('PreToolUse', edit)).json.hookSpecificOutput;
  assert.equal(stop.permissionDecision, 'deny');
  assert.match(stop.permissionDecisionReason, /- erin \(.*1 conflict added/);

  writeFileSync(join(alice.clone, FILE), START.replace('  row30,', '  mine,').replace('  row40,', '  mine too,'));
  await teammate('frank', rewrites('frank', 40));
  const { stdout } = await alice.coop('merge-check');
  assert.match(stdout, /bob's unmerged version: merges cleanly/);
  assert.match(stdout, /frank's unmerged version: 1 conflict/);
  assert.match((await alice.coop('merge-check', '--from', 'frank')).stdout, /1 conflict/);
});

test('after an edit, slow teammates are tried in the time of one, and one who does not answer hides nobody', async (t) => {
  const { alice, teammate } = await setup(t, { [FILE]: START });
  const theirs = (user) => ({ [FILE]: START.replace('  row10,', `  ${user},`) });
  // First on the board, so first to be asked.
  await teammate('mute', theirs('mute'), { answer: null });
  for (const user of ['bob', 'carol', 'dave']) await teammate(user, theirs(user), { delay: 450 });
  writeFileSync(join(alice.clone, FILE), START.replace('  row10,', '  mine,'));
  // The hook waits 1.2 seconds: one after another, not even the second answer would be in.
  const said = JSON.stringify((await alice.hook('PostToolUse', { tool: 'Edit', file: FILE })).json);
  for (const user of ['bob', 'carol', 'dave']) assert.match(said, new RegExp(`${user}\\b`));
});

test('when the relay refuses more code requests, the agent is told once that edits are not tried', async (t) => {
  const { alice, teammate, relay, room } = await setup(t, { [FILE]: START });
  // The relay's own words, once a checkout has asked for as much as it may.
  const refused = await new Promise((resolve) => {
    let answers = 0;
    const link = new Relay(relay.url, { t: 'hello', v: PROTOCOL_VERSION, room, token: TOKEN, clientId: 'client-greedy', user: 'greedy' }, {
      log: () => {},
      onDown: () => {},
      onMessage: (message) => {
        const ask = () => link.send({ t: 'code-request', to: 'client-nobody', id: `request-${answers}`, path: FILE, symbol: '', want: 'text' });
        if (message.t === 'welcome') ask();
        if (message.t !== 'code-reply') return;
        answers++;
        if (/not connected/.test(message.error)) return ask();
        link.stop();
        resolve({ answers, error: message.error });
      },
    });
    link.start();
  });
  assert.equal(refused.answers, LIMITS.maxCodeRequestsPerHour + 1);

  const answer = { ok: false, error: refused.error, text: '' };
  await teammate('bob', { [FILE]: START }, { answer });
  await teammate('carol', { [FILE]: START }, { answer });
  writeFileSync(join(alice.clone, FILE), START.replace('  row10,', '  mine,'));
  const told = JSON.stringify([(await alice.hook('PostToolUse', { tool: 'Edit', file: FILE })).json, (await alice.hook('PreToolUse', { tool: 'Read', file: FILE })).json]);
  assert.equal(told.split('hourly limit').length, 2, told);
});

test('a refusal that ends by itself is asked about again, though nobody changes the file', async (t) => {
  const { alice, teammate } = await setup(t, { [FILE]: START });
  let asked = 0;
  await teammate('bob', { [FILE]: START.replace('  row10,', '  theirs,') }, { answer: () => (++asked <= 2 ? { ok: false, error: `bob is resolving merge conflicts in ${FILE}`, text: '' } : undefined) });
  writeFileSync(join(alice.clone, FILE), START.replace('  row10,', '  mine,'));
  await alice.hook('PostToolUse', { tool: 'Edit', file: FILE });
  assert.equal(asked, 1);
  await waitFor(async () => /would not merge/.test(JSON.stringify((await alice.hook('PostToolUse', { tool: 'Bash' })).json)), { what: 'alice to hear of the conflict' });
  assert.equal(asked, 3);
});

test('a teammate who never answers is asked a bounded number of times, however many files were missed', async (t) => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`src/f${i}.ts`, START]));
  const { alice, teammate } = await setup(t, files, { COOP_CODE_TIMEOUT_MS: '100', COOP_REFUSAL_MS: '50' });
  const asked = [];
  await teammate('mute', files, { answer: () => (asked.push(Date.now()), null) });
  for (const path of Object.keys(files)) writeFileSync(join(alice.clone, path), START.replace('  row10,', '  mine,'));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  // One request a file at first, then one a round.
  await waitFor(() => asked.length > 6 && Date.now() - asked.at(-1) > 2500, { timeoutMs: 20_000, what: 'the requests to stop' });
  assert.ok(asked.length <= 6 + 5, `${asked.length} requests`);
});

test('what changed here while a teammate was offline is tried when they are back', async (t) => {
  const { alice, teammate } = await setup(t, { [FILE]: START });
  const theirs = { [FILE]: START.replace('  row10,', '  theirs,') };
  const touchedAt = Date.now() - 60 * 60_000;
  const bob = await teammate('bob', theirs, { touchedAt });
  bob.stop();
  await waitFor(async () => (await alice.who()).peers.every((peer) => !peer.online), { what: 'bob to be offline' });
  writeFileSync(join(alice.clone, FILE), START.replace('  row10,', '  mine,'));
  await alice.hook('PostToolUse', { tool: 'Edit', file: FILE });
  await alice.who();
  await teammate('bob', theirs, { touchedAt });
  await waitFor(async () => /would not merge/.test(JSON.stringify((await alice.hook('PostToolUse', { tool: 'Bash' })).json)), { what: 'alice to hear of the conflict' });
});

const told = async (alice, options) => JSON.stringify((await alice.hook('PostToolUse', options)).json) ?? '';
const mineAt = (row) => ({ old_string: `  row${row},`, new_string: `  mine${row},` });
const stopped = async (alice, toolInput) => (await alice.hook('PreToolUse', { tool: 'Edit', file: FILE, toolInput })).json?.hookSpecificOutput?.permissionDecision === 'deny';

test('what a stop said is not said again by a trial that runs between the write and its hook', async (t) => {
  const other = 'src/other.ts';
  const { alice, teammate } = await setup(t, { [FILE]: START, [other]: START });
  const theirs = START.replace('  row10,', '  theirs,');
  await teammate('bob', { [FILE]: theirs, [other]: theirs });
  assert.ok(await stopped(alice, mineAt(10)));
  assert.ok(!(await stopped(alice, mineAt(10))), 'the retry goes through');
  // Written, and seen by a scan before the hook of the edit is called. The other file's note says that the trials of that scan have started.
  const mine = START.replace('  row10,', '  mine10,');
  writeFileSync(join(alice.clone, FILE), mine);
  writeFileSync(join(alice.clone, other), mine);
  await alice.who();
  let said = '';
  await waitFor(async () => /src\/other\.ts as you have it now would not merge/.test((said += await told(alice, { tool: 'Bash' }))), { what: 'the trials of the scan' });
  said += await told(alice, { tool: 'Edit', file: FILE, toolInput: mineAt(10) });
  assert.doesNotMatch(said, /src\/list\.ts as you have it now would not merge/);

  // It was used up: gone and made again by a command, the conflict is news.
  writeFileSync(join(alice.clone, FILE), START);
  assert.match(await told(alice, { tool: 'Edit', file: FILE, toolInput: {} }), /src\/list\.ts now merges cleanly/);
  writeFileSync(join(alice.clone, FILE), mine);
  await waitFor(async () => /src\/list\.ts as you have it now would not merge/.test(await told(alice, { tool: 'Bash' })), { what: 'the conflict made by a command' });
});

test('the hook of an earlier edit does not use up what a stop said, and a command that makes another conflict is still told', async (t) => {
  const { alice, teammate } = await setup(t, { [FILE]: START });
  await teammate('bob', { [FILE]: START.replace('  row10,', '  theirs,') });
  // Two calls at once: the first is written when the second is stopped, and its hook comes after.
  const first = START.replace('  row40,', '  mine40,');
  writeFileSync(join(alice.clone, FILE), first);
  assert.ok(await stopped(alice, mineAt(10)));
  assert.doesNotMatch(await told(alice, { tool: 'Edit', file: FILE, toolInput: mineAt(40) }), /would not merge/);
  assert.ok(!(await stopped(alice, mineAt(10))));
  writeFileSync(join(alice.clone, FILE), first.replace('  row10,', '  mine10,'));
  assert.doesNotMatch(await told(alice, { tool: 'Edit', file: FILE, toolInput: mineAt(10) }), /would not merge/);

  writeFileSync(join(alice.clone, FILE), first);
  assert.match(await told(alice, { tool: 'Edit', file: FILE, toolInput: {} }), /now merges cleanly/);
  assert.ok(await stopped(alice, { old_string: '  row10,', new_string: '  again,' }));
  writeFileSync(join(alice.clone, FILE), first.replace('  row10,', '  by a command,'));
  await waitFor(async () => /would not merge/.test(await told(alice, { tool: 'Bash' })), { what: 'the conflict made by a command' });
});

// Teammates, or a git, that answer late, once or never: each question is asked a bounded number of times, and what is not known is said to be (#136, #297, #353).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Relay } from '../packages/daemon/src/relay.ts';
import { LIMITS, PROTOCOL_VERSION } from '../packages/protocol/src/index.ts';
import { removeTree, startRelay, waitFor } from './helpers.mjs';
import { FILE, setup, START, told, TOKEN } from './many-people.mjs';
import { put } from './restructure.mjs';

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

test('nobody waits for a relay that went away with the question, and the teammate who was asked is not taken for silent', async (t) => {
  // Longer than this test takes, and six times that for a teammate who is silent.
  const { alice, teammate, relay } = await setup(t, { [FILE]: START }, { COOP_CODE_TIMEOUT_MS: '30000' });
  let asked = 0;
  await teammate('bob', { [FILE]: START.replace('  row10,', '  bob,') }, { answer: () => (++asked > 1 ? {} : (relay.child.kill('SIGKILL'), null)) });
  const from = Date.now();
  const shown = await alice.coop('show', FILE, '--from', 'bob');
  assert.equal(shown.stderr, 'coop: the relay link went down meanwhile: try again\n');
  assert.ok(Date.now() - from < 15_000, `${Date.now() - from} ms`);

  await relay.stop();
  const again = await startRelay(dirname(alice.clone), TOKEN, { port: relay.port });
  try {
    writeFileSync(join(alice.clone, FILE), START.replace('  row10,', '  mine,'));
    await waitFor(async () => /would not merge/.test(await told(alice, { tool: 'Edit', file: FILE })), { timeoutMs: 15_000, what: 'the conflict to be told once the relay is back' });
  } finally {
    await again.stop();
  }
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

test('a teammate whose answers all come late is heard on every file, and not asked for them all again', async (t) => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`src/f${i}.ts`, START]));
  const { alice, teammate } = await setup(t, files, { COOP_CODE_TIMEOUT_MS: '300', COOP_REFUSAL_MS: '60000' });
  const theirs = START.replace('  row10,', '  theirs,');
  let asked = 0;
  await teammate('slow', Object.fromEntries(Object.keys(files).map((path) => [path, theirs])), { delay: 900, answer: () => (asked++, {}) });
  for (const path of Object.keys(files)) writeFileSync(join(alice.clone, path), START.replace('  row10,', '  mine,'));
  let said = '';
  let count = 0;
  await waitFor(async () => {
    said += await told(alice, { tool: 'Bash' });
    count = (said.match(/as you have it now would not merge/g)?.length ?? 0) + [...said.matchAll(/(\d+) more files? here would not merge/g)].reduce((sum, [, n]) => sum + Number(n), 0);
    return count >= 6;
  }, { timeoutMs: 20_000, what: 'every conflict to be told' });
  assert.equal(count, 6, 'none told twice');
  assert.ok(asked < 12, `${asked} requests`);
});

const LINES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((name) => `export const ${name} = '${name}';\n`).join('\n');
const GONE = { status: 'deleted', text: '' };

test('beside a file that he moved, one that he never sends is asked for once, and one that he cannot send for now is left out when it is here too (#297)', async (t) => {
  const { alice, teammate } = await setup(t, { 'src/Moved.ts': LINES, 'src/stuck.ts': START }, { COOP_REFUSAL_MS: '1' });
  const never = { 'img/a.png': 'a binary file', 'img/b.svg': 'too large (900 KB)', 'img/c.ts': 'behind a linked folder', 'img/d.ts': 'not a regular file' };
  const asked = [];
  const answer = ({ path }) => {
    if (path in never) asked.push(path);
    if (path in never) return { ok: false, error: `bob's ${path} is ${never[path]}`, text: '' };
    if (path === 'src/stuck.ts') return { ok: false, error: 'bob is resolving merge conflicts in src/stuck.ts', text: '' };
    return path === 'src/Moved.ts' ? GONE : {};
  };
  await teammate('bob', { ...never, 'src/stuck.ts': '', 'src/Moved.ts': '', 'src/list/Moved.ts': LINES }, { answer });
  for (const name of ['two', 'six', 'eight']) {
    const said = (await alice.hook('PreToolUse', { tool: 'Edit', file: 'src/Moved.ts', toolInput: { old_string: `'${name}'`, new_string: "'new'" } })).json?.hookSpecificOutput;
    assert.equal(said?.permissionDecision, undefined, said?.permissionDecisionReason);
  }
  assert.deepEqual(asked.sort(), Object.keys(never));
});

test('the Read of a file that he moved asks for all that he changed, once, and the edit after it finds it here (#327)', async (t) => {
  const names = Array.from({ length: 12 }, (_, i) => `f${i}.ts`);
  const { alice, teammate } = await setup(t, Object.fromEntries(names.map((name) => [`src/${name}`, LINES.replaceAll("'one'", `'${name}'`)])), { COOP_TRIAL_WAIT_MS: '20000' });
  const his = Object.fromEntries(names.flatMap((name) => [[`src/${name}`, ''], [`src/list/${name}`, LINES.replaceAll("'one'", `'${name}'`)]]));
  const asked = [];
  let away = false;
  await teammate('bob', his, { touchedAt: Date.now(), answer: ({ path }) => (asked.push(path), away ? null : his[path] ? {} : GONE) });
  const file = 'src/f0.ts';
  await Promise.all([1, 2].map(() => alice.hook('PreToolUse', { tool: 'Read', file })));
  await waitFor(() => asked.length >= 24, { what: 'every file to be asked for' });
  away = true;
  const said = (await alice.hook('PreToolUse', { tool: 'Edit', file, toolInput: { old_string: "'two'", new_string: "'2'" } })).json?.hookSpecificOutput;
  assert.equal(said?.permissionDecision, undefined, said?.permissionDecisionReason);
  assert.match(said.additionalContext, /A trial merge says this edit, as written, merges with their version/);
  assert.deepEqual(asked.sort(), Object.keys(his).sort());
});

test('where he moved a file is looked for again when he did not answer in time (#297)', async (t) => {
  const { alice, teammate } = await setup(t, { 'src/Moved.ts': LINES }, { COOP_CODE_TIMEOUT_MS: '500' });
  // What git needs to look again has to fit in that time too, and co-op leaves him alone for six times as long.
  let asked = 0;
  await teammate('bob', { 'src/Moved.ts': '', 'src/list/Moved.ts': LINES }, { answer: ({ path }) => (path === 'src/Moved.ts' ? GONE : asked++ ? {} : null) });
  writeFileSync(join(alice.clone, 'src/Moved.ts'), LINES.replace("'six'", "'6'"));
  for (const word of [/bob deleted src\/Moved\.ts/, /src\/Moved\.ts now merges cleanly with bob's/]) await waitFor(async () => word.test(await told(alice, { tool: 'Bash' })), { what: String(word) });
});

const NOT_KNOWN = /bob deleted src\/Moved\.ts, which you are changing.*: that is a conflict at merge time, unless git carries the change over to where that code is now, which is not known yet \(`coop merge-check` tells\)\./;

/** Bob deleted `src/Moved.ts`, and git cannot be asked what became of it until he gives the other file he changed (`says`: {}). */
const inDoubt = async (t, theirs, files = {}) => {
  const { alice, teammate } = await setup(t, { 'src/Moved.ts': LINES, ...files }, { COOP_REFUSAL_MS: '1', COOP_CODE_TIMEOUT_MS: '20000', COOP_TRIAL_WAIT_MS: '20000' });
  const bob = { says: { ok: false, error: 'bob is resolving merge conflicts in it', text: '' }, asked: 0, texts: { 'src/Moved.ts': '', ...theirs } };
  bob.link = await teammate('bob', bob.texts, { answer: ({ path }) => (path === 'src/Moved.ts' || path in files ? GONE : (bob.asked++, bob.says)) });
  const edit = { tool: 'Edit', file: 'src/Moved.ts', toolInput: { old_string: "'six'", new_string: "'6'" } };
  const change = (path = 'src/Moved.ts') => writeFileSync(join(alice.clone, path), LINES.replace("'six'", "'6'"));
  return { alice, bob, teammate, edit, change, write: () => (change(), told(alice, edit)) };
};

for (const [what, theirs, then, tells] of [
  ['he moved', { 'src/list/Moved.ts': LINES }, /src\/Moved\.ts now merges cleanly with bob's/, {}],
  ['is gone', { 'src/other.ts': START }, /^(?!.*conflict)/, { whole: 'deleted-there' }],
]) {
  test(`while git cannot say what became of a file that ${what}, the agent and merge-check say that, once (#353)`, async (t) => {
    const { alice, bob, write } = await inDoubt(t, theirs);
    const check = async () => JSON.parse((await alice.coop('merge-check', '--json')).stdout).files;
    assert.match(await write(), NOT_KNOWN);
    assert.doesNotMatch(await write(), /conflict/);
    assert.match((await alice.hook('Stop')).json?.reason ?? '', /That is a conflict when your branch is merged, unless git carries the change over to where that code is now, which is not known yet \(`coop merge-check` tells\), and `coop restack` cannot solve it/);
    const [{ error, ...rest }] = await check();
    assert.match(error, /it is not known yet whether git carries the change over/);
    assert.deepEqual(rest, { path: 'src/Moved.ts', user: 'bob', conflicts: [] });
    bob.says = {};
    assert.match(await write(), then);
    assert.equal((await alice.hook('Stop')).json, null);
    assert.deepEqual(await check(), [{ ...rest, ...tells }]);
  });
}

test('of files that are only counted, a conflict that is not known is not told as one, nor one that is known by then as not known (#353)', async (t) => {
  const files = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`src/f${n}.ts`, LINES]));
  const { alice, bob, change } = await inDoubt(t, { ...files, 'src/other.ts': START }, files);
  Object.keys(files).forEach(change);
  let said = '';
  await waitFor(async () => /about bob: 1 more file /.test((said += await told(alice, { tool: 'Bash' }))), { what: 'the fifth file' });
  assert.match(said, /1 more file here would not merge with their unmerged versions \(src\/f\d\.ts\), unless git carries/);
  bob.says = {};
  assert.match(await told(alice, { tool: 'Edit', file: 'src/f1.ts', session: 'other' }), /bob deleted src\/f1\.ts, which you are changing: that is a conflict at merge time\. /);
});

test('known by the time an agent hears of it, it is not told as not known where the way out is said in short either (#353, #359)', async (t) => {
  const { alice, bob, change } = await inDoubt(t, { 'src/f1.ts': '', 'src/f2.ts': '', 'src/other.ts': START }, { 'src/f1.ts': LINES, 'src/f2.ts': LINES });
  change('src/f1.ts');
  assert.match(await told(alice, { tool: 'Edit', file: 'src/f1.ts' }), /bob deleted src\/f1\.ts, .*, unless git carries .*Build on their restructure/);
  change('src/f2.ts');
  assert.match(await told(alice, { tool: 'Edit', file: 'src/f2.ts', session: 'other' }), /bob deleted src\/f2\.ts, .*, unless git carries .*Same way out/);
  bob.says = {};
  await told(alice, { tool: 'Edit', file: 'src/f2.ts', session: 'other' });
  assert.match(await told(alice, { tool: 'Bash' }), /bob deleted src\/f2\.ts, which you are changing: that is a conflict at merge time\. Same way out: /);
});

test('while git cannot say what became of files that he took away, what was known holds: nothing is said to merge, and no conflict to end that nobody was told of', async (t) => {
  const { alice, teammate } = await setup(t, { 'src/Both.ts': LINES, 'src/Kept.ts': START }, { COOP_REFUSAL_MS: '1', COOP_CODE_TIMEOUT_MS: '20000', COOP_TRIAL_WAIT_MS: '20000' });
  const his = { 'src/Both.ts': '', 'src/Kept.ts': '', 'src/b/kept.ts': START };
  let [refused, asked] = ['src/b/kept.ts', 0];
  const answer = ({ path }) => (path === refused ? (asked++, { ok: false, error: 'bob is resolving merge conflicts in it', text: '' }) : his[path] ? {} : GONE);
  const bob = await teammate('bob', his, { answer });
  rmSync(join(alice.clone, 'src/Both.ts'));
  put(alice.clone, 'src/a/both.ts', LINES);
  put(alice.clone, 'src/Kept.ts', START.replace('  row10,', '  mine,'));
  // Each scan tries again what is not known: at the fourth question, both files were.
  const tried = (look) => waitFor(async () => (await look(), asked > 3), { what: `${refused} to be asked for again` });
  await tried(() => alice.who());
  refused = '';
  let said = '';
  const hears = (word) => waitFor(async () => word.test((said += await told(alice, { tool: 'Bash' }))), { what: String(word) });
  await hears(/you moved src\/Both\.ts to src\/a\/both\.ts, and bob deleted it/);

  [refused, asked] = ['src/b/both2.ts', 0];
  his[refused] = LINES;
  bob.send({ t: 'presence', branch: 'feat/bob', what: '', code: true, version: 2, lights: Object.keys(his).map((path) => ({ nodeId: path, path, kind: 'edit', areas: [], touchedAt: 1 })) });
  await tried(async () => (said += await told(alice, { tool: 'Bash' })));
  refused = '';
  await hears(/you moved src\/Both\.ts to src\/a\/both\.ts, and bob moved it to src\/b\/both2\.ts/);
  assert.doesNotMatch(said, /merges? cleanly|deleted src\/Kept/);
});

for (const [what, his] of [['moved it', { 'src/Moved.ts': '', 'src/other.ts': LINES }], ['took that back', { 'src/other.ts': START }]]) {
  for (const built of [false, true]) {
    test(`of a file that he deleted${built ? ', built on her branch' : ''}, and that is no conflict since he ${what}, an agent that was told of none hears nothing`, async (t) => {
      const { alice, bob, change } = await inDoubt(t, { 'src/other.ts': '' });
      const shows = async (texts, version) => {
        Object.assign(bob.texts, texts);
        const builtOn = { clientId: (await alice.who()).clientId, user: 'alice', files: [{ path: 'src/Moved.ts', hash: 'a'.repeat(32) }] };
        bob.link.send({ t: 'presence', branch: 'feat/bob', what: '', code: true, version, ...(built ? { builtOn } : {}), lights: Object.keys(texts).map((path) => ({ nodeId: path, path, kind: 'edit', areas: [], touchedAt: version })) });
        await waitFor(async () => (await alice.who()).peers[0].lights.every((light) => light.touchedAt === version), { what: 'what he changed by now' });
      };
      await shows({ 'src/Moved.ts': '', 'src/other.ts': START }, 2);
      change();
      // Each scan tries again what is not known: at the second question, the first try is over.
      bob.asked = 0;
      await waitFor(async () => (await alice.who(), bob.asked > 1), { what: 'a second try' });
      bob.says = {};
      await shows(his, 3);
      const heard = (await told(alice, { tool: 'Bash' })) + (await told(alice, { tool: 'Bash' }));
      assert.doesNotMatch(heard, /deleted src\/Moved|merges cleanly|no longer has/);
    });
  }
}

for (const by of ['a note', 'a stop alone']) {
  test(`a conflict that an agent knows from ${by} and that he takes back while it is tried again: the agent hears that it is over, once (#627)`, async (t) => {
    const { alice, teammate } = await setup(t, { [FILE]: START }, { COOP_CODE_TIMEOUT_MS: '20000', COOP_TRIAL_WAIT_MS: '2000' });
    let held;
    const asked = [];
    const bob = await teammate('bob', { [FILE]: START.replace('  row10,', '  his,') }, { answer: () => (asked.push(1), held?.promise ?? {}) });
    const shows = async (version, lights) => {
      bob.send({ t: 'presence', branch: 'feat/bob', what: '', code: true, version, lights });
      await waitFor(async () => (await alice.who()).peers[0].lights.every((light) => light.touchedAt === version), { what: 'what he changed by now' });
    };
    const edit = { tool: 'Edit', file: FILE, toolInput: { old_string: '  row10,', new_string: '  mine,' } };
    const write = () => writeFileSync(join(alice.clone, FILE), START.replace('  row10,', '  mine,'));
    if (by === 'a note') {
      write();
      assert.match(await told(alice, edit), /as you have it now would not merge/);
    } else assert.match((await alice.hook('PreToolUse', edit)).stdout, /"deny".*would not merge/);
    // He writes again, and his answer to that takes as long as this test wants.
    held = Promise.withResolvers();
    asked.length = 0;
    await shows(2, [{ nodeId: FILE, path: FILE, kind: 'edit', areas: [], touchedAt: 2 }]);
    if (by !== 'a note') write();
    assert.doesNotMatch(await told(alice, edit), /would not merge/);
    await waitFor(() => asked.length, { what: 'his new version to be asked for' });
    await shows(3, []);
    held.resolve({});
    let said = '';
    await waitFor(async () => /no longer has the changes to src\/list\.ts that yours conflicted with/.test((said += await told(alice, { tool: 'Bash' }))), { what: 'word that it is over' });
    assert.equal(await told(alice, { tool: 'Bash' }), 'null');
    assert.doesNotMatch(said, /would not merge/);
  });
}

/** A git that takes 14 seconds for a command with `what` in it, by default to merge two branches, once for each time that `busy` is written. */
const slowGit = (t, what = 'merge-tree') => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-slow-'));
  t.after(() => removeTree(dir));
  const busy = join(dir, 'busy');
  writeFileSync(join(dir, 'git'), `#!/bin/sh\ncase "$*" in *${what}*) mv '${busy}' '${busy}.now' 2>/dev/null && sleep 14;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  return { busy, PATH: `${dir}:${process.env.PATH}` };
};
const SHELL = { skip: process.platform === 'win32' && 'its git stands in as a shell script' };

test('beside an open conflict, a line that both changed alike is stopped while a third one does not answer: by what git says, or by a guess where it says nothing in time (#425)', SHELL, async (t) => {
  // Only the question about such a line is asked with it.
  const { busy, PATH } = slowGit(t, '--theirs');
  const { alice, teammate } = await setup(t, { [FILE]: START }, { COOP_TRIAL_WAIT_MS: '4000', COOP_CODE_TIMEOUT_MS: '20000', PATH });
  const both = START.replace('  row12,', '  both,');
  await teammate('bob', { [FILE]: both.replace('  row10,', '  his,') }, { touchedAt: Date.now() });
  writeFileSync(join(alice.clone, FILE), both.replace('  row10,', '  mine,'));
  const said = async (session) => (await alice.hook('PreToolUse', { session, tool: 'Edit', file: FILE, toolInput: { old_string: '  both,', new_string: '  hers,' } })).stdout;
  writeFileSync(busy, '');
  assert.match(await said('all answer'), /additionalContext.*not known yet whether this edit adds a conflict: once it is made, coop merge-check/);
  await teammate('mute', { [FILE]: START.replace('  row40,', '  mute,') }, { answer: null });
  writeFileSync(busy, '');
  assert.match(await said('git does not answer'), /"deny".*Another developer's agent is changing the same code right now.*bob/);
  assert.match(await said('git answers'), /"deny".*bob[^:]*: 1 conflict added\..*both,/);
});

test('at the end of a turn that git is too slow for, an agent is told of what may be a conflict, and merge-check waits longer for git (#353)', SHELL, async (t) => {
  const { busy, PATH } = slowGit(t);
  writeFileSync(busy, '');
  const { alice, teammate } = await setup(t, { 'src/Moved.ts': LINES }, { COOP_TRIAL_WAIT_MS: '1200', COOP_CODE_TIMEOUT_MS: '5000', PATH });
  await teammate('bob', { 'src/Moved.ts': LINES.replace("'six'", "'6'"), 'src/other.ts': START });
  rmSync(join(alice.clone, 'src/Moved.ts'));
  assert.doesNotMatch(await told(alice, { tool: 'Bash' }), /conflict/);
  // The trial of that call gives up while the end of the turn waits; one that starts only then would be too late.
  await waitFor(() => !existsSync(busy), { what: 'the trial of that call to ask git' });
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.match((await alice.hook('Stop')).json?.reason ?? '', /you deleted src\/Moved\.ts, which bob is changing: that is a conflict at merge time, unless git carries the change over/);
  assert.deepEqual(JSON.parse((await alice.coop('merge-check', '--json')).stdout).files, [{ path: 'src/Moved.ts', user: 'bob', whole: 'deleted-here', conflicts: [] }]);
});

test('merge-check has time for a file also when git took all of it for the one before (#353)', SHELL, async (t) => {
  const { busy, PATH } = slowGit(t);
  const { alice, teammate } = await setup(t, { 'src/a.ts': LINES, 'src/b.ts': LINES }, { COOP_CODE_TIMEOUT_MS: '2000', PATH });
  for (const [user, path] of [['bob', 'src/a.ts'], ['carol', 'src/b.ts']]) await teammate(user, { [path]: LINES.replace("'six'", "'6'"), [`src/${user}.ts`]: START });
  for (const path of ['src/a.ts', 'src/b.ts']) rmSync(join(alice.clone, path));
  let said = '';
  await waitFor(async () => /src\/a\.ts.*src\/b\.ts|src\/b\.ts.*src\/a\.ts/s.test((said += await told(alice, { tool: 'Bash' }))), { what: 'both conflicts' });
  // Else git need not be asked again.
  writeFileSync(join(alice.clone, 'src/new.ts'), START);
  writeFileSync(busy, '');
  const { files } = JSON.parse((await alice.coop('merge-check', '--json')).stdout);
  assert.deepEqual(files.map((file) => file.whole ?? 'not known').sort(), ['deleted-here', 'not known']);
});

test('merge-check shows a file that both added also while he cannot give another of his files (#353)', async (t) => {
  const { alice, teammate } = await setup(t, { [FILE]: START });
  await teammate('bob', { 'src/new.ts': START, 'src/other.ts': START }, { answer: ({ path }) => (path === 'src/new.ts' ? {} : { ok: false, error: 'bob is resolving merge conflicts in it', text: '' }) });
  writeFileSync(join(alice.clone, 'src/new.ts'), LINES);
  const [file] = JSON.parse((await alice.coop('merge-check', '--json')).stdout).files;
  assert.deepEqual([file.path, file.error, file.conflicts.length], ['src/new.ts', undefined, 1]);
});

test('an edit of a file that he deleted, while git cannot say whether he moved it: stopped once without a word of a conflict, and told of it when there is one (#353)', async (t) => {
  const { alice, bob, edit, write } = await inDoubt(t, { 'src/other.ts': START });
  const stop = async () => (await alice.hook('PreToolUse', edit)).json?.hookSpecificOutput?.permissionDecisionReason ?? '';
  const first = await stop();
  assert.match(first, /deleted this file .* It is not known yet whether git carries this edit over/);
  assert.doesNotMatch(first, /at merge time|coop adopt/);
  assert.equal(await stop(), '', 'the same edit sent again goes through');
  bob.says = {};
  assert.match(await write(), /bob deleted src\/Moved\.ts, which you are changing: that is a conflict at merge time\. /);
});

test('an edit of a file that he deleted, and that conflicts with a third person: the stop begins with him also while git cannot say whether he moved it (#353)', async (t) => {
  const { alice, teammate, edit, write } = await inDoubt(t, { 'src/other.ts': START });
  await teammate('carol', { 'src/Moved.ts': LINES.replace("'six'", "'hers'") });
  const { permissionDecisionReason: stop } = (await alice.hook('PreToolUse', edit)).json.hookSpecificOutput;
  assert.match(stop, /^coop: stop before editing src\/Moved\.ts\. bob \(branch feat\/bob\) deleted this file in their unmerged work\. This edit conflicts at merge time, unless git carries it over to where that code is now, which is not known yet\.\nBuild on their restructure .*coop adopt --all --from bob /);
  assert.match(stop, /\nAlso changing this file: carol .* This edit does not merge with their version either/);
  assert.equal((await alice.hook('PreToolUse', edit)).json?.hookSpecificOutput?.permissionDecision, undefined);
  assert.doesNotMatch(await write(), /conflict at merge time/, 'the stop said it');
});

test('told that it is not known yet, after a stop that spoke of a conflict there: the conflict is still told once the edit is made (#353)', async (t) => {
  const { alice, bob, teammate, edit } = await inDoubt(t, { 'src/other.ts': START });
  await teammate('carol', { 'src/Moved.ts': LINES.replace("'six'", "'hers'") });
  const stop = async (call) => (await alice.hook('PreToolUse', call)).json?.hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.match(await stop(edit), /This edit conflicts at merge time, unless git carries it over/);
  const other = { ...edit, toolInput: { old_string: "'one'", new_string: "'1'" } };
  assert.match(await stop(other), /It is not known yet .* you are told if it conflicts\.$/);
  assert.equal(await stop(other), '', 'the same edit sent again goes through');
  bob.says = {};
  writeFileSync(join(alice.clone, 'src/Moved.ts'), LINES.replace("'one'", "'1'"));
  assert.match(await told(alice, other), /bob deleted src\/Moved\.ts, which you are changing: that is a conflict at merge time\. /);
});

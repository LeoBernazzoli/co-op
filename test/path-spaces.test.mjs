// A path is an identifier, not prose: co-op must not rename a tracked file on its board (#1242).
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LIMITS, sanitizePresenceUpdate, sanitizeCodeRequest, sanitizeCodeReply, sanitizeUser, sanitizeNoteFields, sanitizePlanUpdate, sanitizeDecisionFields } from '../packages/protocol/src/index.ts';
import { developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const leading = ' notes.txt';
const trailing = 'notes trailing.txt ';
const ordinary = 'ordinary notes.txt';
const text = (line) => `first\n${line}\nlast\n`;

test('paths keep their spaces across the protocol, but not invisible characters or controls', () => {
  const paths = [leading, trailing, ordinary, 'src/ folder /a.ts', 'src/日本語.ts'];
  const bad = ['', '/abs.txt', '../outside.txt', './notes.txt', 'src//a.txt', 'src/../a.txt', 'line\nname.txt', 'tab\tname.txt', 'a\u0000.txt', 'zero\u200Bwidth.txt', 'direction\u202E.txt', 'x'.repeat(LIMITS.maxPathLength + 1)];
  const all = [...paths, ...bad];
  const update = sanitizePresenceUpdate({ branch: ' feat/a ', what: ' doing work ', lights: all.map((path) => ({ path, nodeId: path })), builtOn: { clientId: 'client-0001', user: ' alice ', files: paths.map((path) => ({ path, hash: 'a'.repeat(32) })) } });
  assert.deepEqual(update.lights.map(({ path, nodeId }) => [path, nodeId]), paths.map((path) => [path, path]));
  assert.deepEqual(update.builtOn.files.map((file) => file.path), paths);
  assert.deepEqual([update.branch, update.what, update.builtOn.user], ['feat/a', 'doing work', 'alice']);
  for (const path of paths) {
    assert.equal(sanitizeCodeRequest({ id: 'request-0001', path, symbol: ' X ' }).path, path);
    assert.equal(sanitizeCodeRequest({ id: 'request-0001', path, symbol: ' X ' }).symbol, 'X');
    assert.equal(sanitizeCodeReply({ id: 'request-0001', path, ok: true, text: text('alice') }).path, path);
  }
  for (const path of bad.slice(6)) {
    assert.equal(sanitizeCodeRequest({ id: 'request-0001', path }), null, JSON.stringify(path));
    const reply = sanitizeCodeReply({ id: 'request-0001', path, ok: true, text: text('alice') });
    assert.ok(!reply || !reply.ok, JSON.stringify(path));
  }
  assert.equal(sanitizeUser(' alice '), 'alice');
  const note = sanitizeNoteFields({ id: 'note-0001', to: ' alice ', about: ' a.ts ', text: ' note ' });
  assert.deepEqual([note.to, note.about, note.text], ['alice', 'a.ts', 'note']);
  const plan = sanitizePlanUpdate({ title: ' plan ', tasks: [{ text: ' task ' }] });
  assert.deepEqual([plan.title, plan.tasks[0].text], ['plan', 'task']);
  const decision = sanitizeDecisionFields({ id: 'decision-0001', node: ' a.ts ', text: ' decision ' });
  assert.deepEqual([decision.node, decision.text], ['a.ts', 'decision']);
});

test('the real CLI names the same conflicts as Git in files with edge spaces', async (t) => {
  // Windows does not have a filename with a trailing space; adoption of such a path is tested in boundaries.test.mjs.
  const paths = [leading, ordinary, ...(process.platform === 'win32' ? [] : [trailing])];
  const world = await makeWorld(Object.fromEntries(paths.map((path) => [path, text('base')])), ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'path-space-token');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'path-space-token', { COOP_SHARE_CODE: 'true' }));
  t.after(async () => { await alice.stop(); await bob.stop(); await relay.stop(); world.cleanup(); });
  for (const path of paths) writeFileSync(join(alice.clone, path), text('alice'));
  for (const dev of [alice, bob]) assert.equal((await dev.coop('who')).code, 0);
  await waitFor(async () => (await bob.who()).peers.some((peer) => peer.user === 'alice' && peer.lights.some((light) => light.path === ordinary)), { what: "alice's control file" });
  const hook = await bob.hook('PreToolUse', { tool: 'Edit', file: leading, toolInput: { old_string: 'base', new_string: 'bob' } });
  assert.equal(hook.json?.hookSpecificOutput?.permissionDecision, 'deny', hook.stdout);
  assert.ok(hook.json.hookSpecificOutput.permissionDecisionReason.includes(`"${leading}"`), hook.stdout);
  for (const path of paths) writeFileSync(join(bob.clone, path), text('bob'));
  const board = await bob.coop('who', '--json');
  assert.equal(board.code, 0, board.stderr);
  assert.deepEqual(JSON.parse(board.stdout).peers.find((peer) => peer.user === 'alice').lights.map((light) => light.path).sort(), [...paths].sort());
  // The space must also be visible to an agent reading the human-facing output.
  const who = (await bob.coop('who')).stdout;
  for (const path of paths) assert.ok(who.split('\n\nyou')[0].includes(`"${path}"`), who);
  for (const path of paths) {
    const check = await bob.coop('merge-check', path, '--json', '--exit-code');
    assert.equal(check.code, 1, check.stdout + check.stderr);
    const files = JSON.parse(check.stdout).files;
    assert.deepEqual(files.map(({ path, user, conflicts }) => ({ path, user, conflicts: conflicts.map(({ lines, ours, theirs }) => ({ lines, ours, theirs })) })), [{ path, user: 'alice', conflicts: [{ lines: [2, 2], ours: ['bob'], theirs: ['alice'] }] }]);
    const shown = await bob.coop('show', path, '--from', 'alice');
    assert.equal(shown.code, 0, shown.stderr);
    assert.ok(shown.stdout.includes(`"${path}"`), shown.stdout);
    assert.ok(shown.stdout.endsWith(text('alice')), shown.stdout);
  }
  const relative = await bob.coop('merge-check', `./${leading}`, '--json', '--exit-code');
  assert.equal(relative.code, 1, relative.stdout + relative.stderr);
  assert.equal(JSON.parse(relative.stdout).files[0].path, leading);
  const all = await bob.coop('merge-check', '--json', '--exit-code');
  assert.equal(all.code, 1, all.stdout + all.stderr);
  const conflicts = JSON.parse(all.stdout).files.map((file) => file.path).sort();
  for (const dev of [alice, bob]) await git(dev.clone, 'commit', '-qam', dev.name);
  const actual = join(world.dir, 'actual');
  await git(world.dir, 'clone', '-q', join(world.dir, 'origin.git'), actual);
  await git(actual, 'config', 'user.name', 'Merge');
  await git(actual, 'config', 'user.email', 'merge@example.invalid');
  await git(actual, 'fetch', '-q', alice.clone, 'feat/alice');
  await git(actual, 'switch', '-qc', 'alice', 'FETCH_HEAD');
  await git(actual, 'fetch', '-q', bob.clone, 'feat/bob');
  assert.equal((await run('git', ['merge', '--no-edit', 'FETCH_HEAD'], { cwd: actual })).code, 1);
  assert.deepEqual((await git(actual, 'diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean).sort(), conflicts);

  // Named adoption can take a leading-space path, never the shortened name.
  writeFileSync(join(bob.clone, leading), text('base'));
  const taken = await bob.coop('adopt', leading, '--from', 'alice');
  assert.equal(taken.code, 0, taken.stderr + taken.stdout);
  assert.equal(readFileSync(join(bob.clone, leading), 'utf8'), text('alice'));
  assert.equal(existsSync(join(bob.clone, leading.trim())), false);
  const drop = await bob.coop('adopt', '--drop', leading, '--json');
  assert.equal(drop.code, 0, drop.stdout + drop.stderr);
  assert.deepEqual(JSON.parse(drop.stdout).dropped, [leading]);
});

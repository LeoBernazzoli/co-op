// Codex on the same board as Claude Code, without a model: the hook inputs are built as
// Codex 0.179.0 builds them (codex-rs/hooks/src/events and codex-rs/apply-patch, at tag
// rust-v0.179.0 of github.com/openai/codex), and go through the real hook binary.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { translate } from '../packages/daemon/src/translate.ts';
import { COOP, developer, git, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'codex-token';
const lines = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const FILES = Object.fromEntries(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'quiet', 'remote'].map((name) => [`src/${name}.ts`, lines(name)]));

let world;
let relay;
let claude;
let codex;

/** What Codex adds to the fields it shares with Claude Code. */
const CODEX = { turn_id: 'turn-1', transcript_path: null, model: 'a-model', permission_mode: 'default' };
const codexHook = (event, patch, session = 'codex-session', remote = false) =>
  codex.hook(event, {
    session,
    ...(patch ? { tool: 'apply_patch', toolInput: { command: patch } } : {}),
    extra: { ...CODEX, ...(patch ? { tool_use_id: 'call-1', tool_target_is_remote: remote } : {}), ...(event === 'Stop' ? { stop_hook_active: false, last_assistant_message: 'done' } : {}) },
  });
const patchOf = (...hunks) => ['*** Begin Patch', ...hunks, '*** End Patch'].join('\n');
/** An update of one line, with its neighbours as context. */
const update = (name, n, to) =>
  [`*** Update File: src/${name}.ts`, '@@', ` export const ${name}${n - 1} = ${n - 1};`, `-export const ${name}${n} = ${n};`, `+export const ${name}${n} = ${to};`, ` export const ${name}${n + 1} = ${n + 1};`].join('\n');
/** Do to the checkout what Codex does once the call goes through. */
const apply = (patch) => {
  for (const { tool_input: call } of translate({ hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch } }, codex.clone)) {
    if (call.content === null) rmSync(call.file_path);
    else {
      mkdirSync(dirname(call.file_path), { recursive: true });
      writeFileSync(call.file_path, call.content);
    }
  }
};
const edit = async (dev, file, from, to) => {
  const path = join(dev.clone, file);
  writeFileSync(path, readFileSync(path, 'utf8').replace(from, to));
  await dev.hook('PostToolUse', { tool: 'Edit', file });
};
/** Wait until the Codex checkout has the teammate's latest light on `file`. */
const seen = (file) => waitFor(async () => (await codex.who()).peers.some((peer) => peer.lights.some((light) => light.path === file)), { what: `${file} on the board` });
const answer = (result) => result.json?.hookSpecificOutput ?? {};

before(async () => {
  world = await makeWorld(FILES, ['claude', 'codex']);
  relay = await startRelay(world.dir, TOKEN);
  claude = developer('claude', world.clones.claude, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  codex = developer('codex', world.clones.codex, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  await claude.hook('SessionStart');
  await codexHook('SessionStart');
  await waitFor(async () => (await codex.who()).connected && (await claude.who()).connected, { what: 'both to connect' });
});

after(async () => {
  await Promise.all([claude?.stop(), codex?.stop()]);
  await relay?.stop();
  world?.cleanup();
});

test('a patch that would clash is stopped once, with their lines, then goes through and is reported', async () => {
  await claude.hook('UserPromptSubmit', { prompt: 'Raise the third constant' });
  await edit(claude, 'src/one.ts', 'one5 = 5;', 'one5 = 500;');
  await seen('src/one.ts');
  const prompt = await codex.hook('UserPromptSubmit', { session: 'codex-session', prompt: 'Change the fifth constant', extra: CODEX });
  assert.match(answer(prompt).additionalContext, /claude/, 'who is at work, at the first prompt');

  const patch = patchOf(update('one', 5, 55));
  const first = answer(await codexHook('PreToolUse', patch));
  assert.equal(first.permissionDecision, 'deny');
  assert.match(first.permissionDecisionReason, /stop before editing src\/one\.ts[\s\S]*one5 = 500;/);
  // Codex fails a PreToolUse answer that carries any other field of its own.
  assert.deepEqual(Object.keys(first).sort(), ['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
  const again = await codexHook('PreToolUse', patch);
  assert.notEqual(answer(again).permissionDecision, 'deny');
  apply(patch);
  await codexHook('PostToolUse', patch);
  await waitFor(async () => /codex/.test(answer(await claude.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'ls' } })).additionalContext ?? ''), { what: 'claude to hear of it' });
  await waitFor(async () => (await claude.who()).peers.find((peer) => peer.user === 'codex')?.lights.some((light) => light.path === 'src/one.ts'), { what: "Codex's change on Claude Code's board" });
});

test('a patch over several files gets one answer: every clash in it, and what the other files have to say', async () => {
  await edit(claude, 'src/two.ts', 'two5 = 5;', 'two5 = 500;');
  await edit(claude, 'src/three.ts', 'three5 = 5;', 'three5 = 500;');
  await edit(claude, 'src/four.ts', 'four1 = 1;', 'four1 = 100;');
  await Promise.all(['src/two.ts', 'src/three.ts', 'src/four.ts'].map(seen));
  const patch = patchOf(update('two', 5, 55), '*** Add File: src/fresh.ts', '+export const fresh = 1;', update('three', 5, 55), update('four', 9, 99));
  const first = answer(await codexHook('PreToolUse', patch));
  assert.equal(first.permissionDecision, 'deny');
  assert.match(first.permissionDecisionReason, /src\/two\.ts[\s\S]*src\/three\.ts/);
  assert.doesNotMatch(first.permissionDecisionReason, /fresh|four/);
  assert.match(first.additionalContext, /about src\/four\.ts.*merges with their version/s);
  assert.notEqual(answer(await codexHook('PreToolUse', patch)).permissionDecision, 'deny', 'the same patch goes through at the first retry');
});

test('a file added without an overlap says nothing; one deleted or moved while a teammate changes it is stopped once', async () => {
  assert.equal((await codexHook('PreToolUse', patchOf('*** Add File: src/added.ts', '+export const added = 1;'))).stdout, '');
  await edit(claude, 'src/five.ts', 'five5 = 5;', 'five5 = 500;');
  await edit(claude, 'src/six.ts', 'six5 = 5;', 'six5 = 500;');
  await Promise.all(['src/five.ts', 'src/six.ts'].map(seen));

  const removal = patchOf('*** Delete File: src/five.ts');
  const stop = answer(await codexHook('PreToolUse', removal));
  assert.equal(stop.permissionDecision, 'deny');
  assert.match(stop.permissionDecisionReason, /stop before deleting or moving src\/five\.ts[\s\S]*claude[\s\S]*coop adopt --all --from claude/);
  assert.notEqual(answer(await codexHook('PreToolUse', removal)).permissionDecision, 'deny');

  const move = patchOf(update('six', 9, 99).replace('\n@@', '\n*** Move to: lib/six.ts\n@@'));
  assert.match(answer(await codexHook('PreToolUse', move)).permissionDecisionReason, /deleting or moving src\/six\.ts/);
  assert.notEqual(answer(await codexHook('PreToolUse', move)).permissionDecision, 'deny');
  apply(move);
  await codexHook('PostToolUse', move);
  const own = (await codex.who()).own.map((light) => light.path);
  assert.ok(own.includes('src/six.ts') && own.includes('lib/six.ts'), `both ends of the move are on the board: ${own}`);
});

test('a note after an edit, and the end of the turn held once', async () => {
  const quiet = patchOf(update('quiet', 5, 55));
  // That the file moved above merges by now may be told here, or before.
  assert.doesNotMatch((await codexHook('PreToolUse', quiet)).stdout, /quiet|deny/);
  apply(quiet);
  assert.equal((await claude.coop('msg', 'send', 'codex', 'constants are frozen tonight')).code, 0);
  await waitFor(async () => (await codex.who()).notes.some((note) => /frozen/.test(note.text)), { what: 'the note' });
  assert.match(answer(await codexHook('PostToolUse', quiet)).additionalContext, /constants are frozen tonight/);

  const seven = patchOf(update('seven', 5, 55));
  await codexHook('PreToolUse', seven);
  apply(seven);
  await codexHook('PostToolUse', seven);
  await edit(claude, 'src/seven.ts', 'seven5 = 5;', 'seven5 = 500;');
  await seen('src/seven.ts');
  const held = (await codexHook('Stop')).json;
  assert.equal(held.decision, 'block');
  assert.match(held.reason, /src\/seven\.ts/);
  assert.equal((await codexHook('Stop')).stdout, '');
});

test('a patch for another machine is not stopped, is not an edit here, and still brings notes', async () => {
  await edit(claude, 'src/remote.ts', 'remote5 = 5;', 'remote5 = 500;');
  await seen('src/remote.ts');
  const patch = patchOf(update('remote', 5, 55));
  assert.equal((await claude.coop('msg', 'send', 'codex', 'the remote change is safe')).code, 0);
  await waitFor(async () => (await codex.who()).notes.some((note) => /remote change is safe/.test(note.text)), { what: 'the note' });
  assert.equal((await codexHook('PreToolUse', patch, 'codex-session', true)).stdout, '', 'a remote patch is not stopped');
  assert.match(answer(await codexHook('PostToolUse', patch, 'codex-session', true)).additionalContext ?? '', /the remote change is safe/, 'notes still arrive after a remote call');
  assert.ok(!(await codex.who()).own.some((light) => light.path === 'src/remote.ts'), 'the remote patch is not an edit here');
  assert.equal(answer(await codexHook('PreToolUse', patch)).permissionDecision, 'deny', 'the same patch on this machine is still stopped');
  assert.notEqual(answer(await codexHook('PreToolUse', patch)).permissionDecision, 'deny', 'and goes through once, as before');
});

test('a patch over two checkouts is checked in each of them, and both are on the board', async () => {
  const clone = join(world.dir, 'second');
  await git(codex.clone, 'worktree', 'add', '-q', '-b', 'feat/second', clone);
  const second = developer('codex', clone, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  try {
    await edit(claude, 'src/eight.ts', 'eight5 = 5;', 'eight5 = 500;');
    await edit(claude, 'src/eight.ts', 'eight9 = 9;', 'eight9 = 900;');
    await edit(claude, 'src/nine.ts', 'nine9 = 9;', 'nine9 = 900;');
    await Promise.all(['src/eight.ts', 'src/nine.ts'].map(seen));
    const inSecond = (name, n, to) => update(name, n, to).replace('src/', '../second/src/');
    const patch = patchOf(update('nine', 5, 55), inSecond('eight', 5, 55));
    const first = answer(await codexHook('PreToolUse', patch, 'two-checkouts'));
    assert.equal(first.permissionDecision, 'deny');
    assert.match(first.permissionDecisionReason, /checkout in .*second[\s\S]*stop before editing src\/eight\.ts[\s\S]*eight5 = 500;/);
    assert.notEqual(answer(await codexHook('PreToolUse', patch, 'two-checkouts')).permissionDecision, 'deny', 'once');
    apply(patch);
    await codexHook('PostToolUse', patch, 'two-checkouts');
    const branches = (file) => async () => (await claude.who()).peers.filter((peer) => peer.lights.some((light) => light.path === file)).map((peer) => peer.branch).join();
    await waitFor(async () => (await branches('src/nine.ts')()) === 'feat/codex' && (await branches('src/eight.ts')()) === 'feat/second', { what: 'each file on the board of its own checkout' });

    const both = answer(await codexHook('PreToolUse', patchOf(inSecond('eight', 9, 99), update('nine', 9, 99)), 'both-clash'));
    assert.match(both.permissionDecisionReason, /eight9 = 900;[\s\S]*nine9 = 900;/, 'one answer for a clash in each');
    assert.deepEqual(Object.keys(both).sort(), ['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
  } finally {
    await second.stop();
  }
});

test('a call without arguments, which Codex can send as null, brings the notes that wait', async () => {
  assert.equal((await claude.coop('msg', 'send', 'codex', 'mind the gap')).code, 0);
  await waitFor(async () => (await codex.who()).notes.length > 0, { what: 'the note' });
  const { json } = await codex.hook('PostToolUse', { session: 'codex-session', extra: { ...CODEX, tool_name: 'mcp__files__list', tool_input: null } });
  assert.match(json.hookSpecificOutput.additionalContext, /mind the gap/);
});

test('a patch Codex would refuse gets no answer', async () => {
  const clash = update('two', 5, 555);
  for (const patch of [
    'not a patch',
    `*** Begin Patch\n${clash}`,
    patchOf(clash, '*** Rename File: x'),
    patchOf(clash, '*** Update File: src/one.ts'),
    patchOf(clash, '*** Update File: src/missing.ts\n@@\n-a\n+b'),
    patchOf(clash, '*** Update File: src/one.ts\n@@\n-no such line\n+b'),
  ]) {
    assert.equal((await codexHook('PreToolUse', patch, 'malformed')).stdout, '', patch);
    await codexHook('PostToolUse', patch, 'malformed');
  }
  assert.equal((await codex.hook('PreToolUse', { session: 'malformed', tool: 'apply_patch', toolInput: {}, extra: CODEX })).stdout, '');
  assert.equal(answer(await codexHook('PreToolUse', patchOf(clash), 'malformed')).permissionDecision, 'deny', 'and none of them used up the stop');
});

test('without a relay every patch goes through', async () => {
  const away = developer('codex', world.clones.codex, { url: 'ws://127.0.0.1:9' }, TOKEN);
  await away.hook('SessionStart', { extra: CODEX });
  try {
    const patch = patchOf(update('three', 5, 555));
    const result = await away.hook('PreToolUse', { session: 'away', tool: 'apply_patch', toolInput: { command: patch }, extra: CODEX });
    assert.equal(result.stdout, '');
  } finally {
    await codexHook('SessionStart');
  }
});

test("a patch is applied as Codex applies it: loose spaces, the end of the file, the file's own line ends", () => {
  const dir = mkdtempSync(join(world.dir, 'patch-'));
  const after = (text, ...hunk) => {
    writeFileSync(join(dir, 'f.txt'), text);
    return translate({ hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patchOf('*** Update File: f.txt', ...hunk) } }, dir)[0]?.tool_input;
  };
  assert.deepEqual(after('a  \r\nb\r\nc', '@@', ' a', '-b', '+B', '+B2').content, 'a  \r\nB\r\nB2\r\nc\r\n');
  assert.deepEqual(after('x\nif\nx\n', '@@ if', '-x', '+y'), { file_path: join(dir, 'f.txt'), content: 'x\nif\ny\n', lines: [[3, 3]] });
  assert.deepEqual(after('x\ny\n', '@@', ' x', '+z', ' y').lines, [[2, 1]], 'an insertion ends before it starts');
  assert.equal(after('x\ny\nx\n', '@@', '-x', '+z', '*** End of File').content, 'x\ny\nz\n');
  assert.equal(after('a\n', '@@', '+b').content, 'a\nb\n');
  assert.equal(after('say “hi”\n', '-say "hi"', '+bye').content, 'bye\n');
  writeFileSync(join(dir, 'f.txt'), 'a\n');
  const input = { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patchOf('*** Update File: f.txt', '@@', '-a', '+b') } };
  assert.equal(translate({ ...input, tool_target_is_remote: true }, dir), undefined);
  assert.equal(translate({ ...input, tool_target_is_remote: false }, dir).length, 1);
  assert.equal(translate(input, dir).length, 1, 'a patch without the field still changes this checkout');
});

test("the user's own settings file stands in for the plugin options, for the relay it names and no other", async () => {
  const home = mkdtempSync(join(world.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  const write = (server) => writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ server_url: server, team_token: TOKEN, display_name: 'from-file', share_code: true }));
  const env = { HOME: home, USERPROFILE: home, COOP_SERVER: '', COOP_TOKEN: '', COOP_USER: '', COOP_SHARE_CODE: '', CODEX_THREAD_ID: 'thread' };
  const status = async (extra = {}) => {
    const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'file', cwd: codex.clone, source: 'startup', ...CODEX });
    await run(process.execPath, [COOP, 'hook', 'SessionStart'], { cwd: codex.clone, env: { ...env, ...extra }, input });
    return (await run(process.execPath, [COOP, 'status'], { cwd: codex.clone, env: { ...env, ...extra } })).stdout;
  };
  write(relay.url);
  const own = await waitFor(async () => ((text) => (/connected to/.test(text) && !/NOT/.test(text) ? text : null))(await status()), { what: 'the file to connect it' });
  assert.match(own, /^user: +from-file \(what teammates see; git here says "codex"\)$/m);
  assert.match(own, /^code: +teammates may read/m);
  // Another relay is named: the file's token is not for it.
  write('ws://127.0.0.1:9');
  const other = await waitFor(async () => ((text) => (/no invite or team token/.test(text) ? text : null))(await status({ COOP_SERVER: relay.url })), { what: 'the token to be missing' });
  assert.match(other, /set team_token in ~\/\.coop\/config\.json, then start a new Codex session/);
  assert.match(other, /^code: +not shared/m);
});

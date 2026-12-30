// Cursor on the same board as Claude Code, without a model: the hook inputs have the fields that
// Cursor's documentation gives them (docs.grok.com/build/agents-window/hooks, "Common schema" and
// "Hook events") and the values seen in a call captured from Cursor 3.13.25 (forum.cursor.com/t/166997:
// `cwd` is empty, the checkout is in `workspace_roots`). They go through the commands of the hook
// files, run by a shell from the folder Cursor runs them in.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fromCursor } from '../packages/daemon/src/translate.ts';
import { COOP, developer, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'cursor-token';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
const manifest = read('.cursor-plugin/plugin.json');
const native = read(manifest.hooks).hooks;
const imported = read('plugin/hooks/hooks.json').hooks;
const CLAUDE_NAMES = { sessionStart: 'SessionStart', beforeSubmitPrompt: 'UserPromptSubmit', preToolUse: 'PreToolUse', postToolUse: 'PostToolUse', stop: 'Stop', sessionEnd: 'SessionEnd' };

const lines = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const FILES = Object.fromEntries(['one', 'two', 'three', 'four', 'five', 'six'].map((name) => [`src/${name}.ts`, lines(name)]));

let world;
let relay;
let claude;
let cursor;
let home;
let calls = 0;

/** Cursor calls a hook: with the plugin in its own folder, or with the one it found installed in Claude Code. */
async function cursorHook(event, fields = {}, { from = 'cursor', env = {} } = {}) {
  const input = {
    conversation_id: 'conversation-1',
    generation_id: 'generation-1',
    model: 'a-model',
    ...(event.endsWith('ToolUse') ? { tool_use_id: `tool_${calls++}`, cwd: '' } : {}),
    ...fields,
    session_id: fields.session_id ?? 'conversation-1',
    hook_event_name: event,
    cursor_version: '3.13.25',
    workspace_roots: [cursor.clone],
    user_email: 'someone@example.invalid',
    transcript_path: null,
  };
  const command = from === 'cursor' ? native[event][0].command : imported[CLAUDE_NAMES[event]][0].hooks[0].command.replace('${CLAUDE_PLUGIN_ROOT}', join(ROOT, 'plugin'));
  const shell = process.platform === 'win32' ? ['pwsh', '-NoProfile', '-Command'] : ['sh', '-c'];
  const result = await run(shell[0], [...shell.slice(1), command], {
    cwd: from === 'cursor' && event !== 'stop' ? ROOT : cursor.clone,
    env: { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: 'cursor', COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '8000', CURSOR_PLUGIN_ROOT: ROOT, CURSOR_PROJECT_DIR: cursor.clone, ...env },
    input: JSON.stringify(input),
  });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : null;
}
const at = (file) => join(cursor.clone, file);
/** The input of an edit: Cursor's Write has the whole new text, for a change to a file too. */
const change = (name, n, to) => ({ tool_name: 'Write', tool_input: { file_path: at(`src/${name}.ts`), content: readFileSync(at(`src/${name}.ts`), 'utf8').replace(`${name}${n} = ${n};`, `${name}${n} = ${to};`) } });
const apply = ({ tool_input: call }) => writeFileSync(call.file_path, call.content);
const edit = async (file, from, to) => {
  const path = join(claude.clone, file);
  writeFileSync(path, readFileSync(path, 'utf8').replace(from, to));
  await claude.hook('PostToolUse', { tool: 'Edit', file });
};
const seen = (file) => waitFor(async () => (await cursor.who()).peers.some((peer) => peer.lights.some((light) => light.path === file)), { what: `${file} on the board` });

before(async () => {
  world = await makeWorld(FILES, ['claude', 'cursor']);
  relay = await startRelay(world.dir, TOKEN);
  home = mkdtempSync(join(world.dir, 'home-'));
  claude = developer('claude', world.clones.claude, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  cursor = developer('cursor', world.clones.cursor, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  await claude.hook('SessionStart');
  await cursorHook('sessionStart', { is_background_agent: false, composer_mode: 'agent' });
  await waitFor(async () => (await cursor.who()).connected && (await claude.who()).connected, { what: 'both to connect' });
});

after(async () => {
  await Promise.all([claude?.stop(), cursor?.stop()]);
  await relay?.stop();
  world?.cleanup();
});

test('an edit that would clash is stopped once, in the fields Cursor reads; what a prompt cannot say comes after the next call', async () => {
  await claude.hook('UserPromptSubmit', { prompt: 'Raise the fifth constant' });
  await edit('src/one.ts', 'one5 = 5;', 'one5 = 500;');
  await seen('src/one.ts');
  assert.equal(await cursorHook('beforeSubmitPrompt', { prompt: 'Change the fifth constant', attachments: [] }), null, 'Cursor gives its agent nothing at a prompt');
  assert.equal(await cursorHook('preToolUse', { tool_name: 'Read', tool_input: { file_path: at('src/one.ts') } }), null, 'nor before a call that goes through');
  const heard = await cursorHook('postToolUse', { tool_name: 'Read', tool_input: { file_path: at('src/one.ts') }, tool_output: '{}', duration: 5 });
  assert.deepEqual(Object.keys(heard), ['additional_context']);
  assert.match(heard.additional_context, /claude[\s\S]*src\/one\.ts/);

  const call = change('one', 5, 55);
  const stop = await cursorHook('preToolUse', call);
  assert.deepEqual(Object.keys(stop).sort(), ['agent_message', 'permission', 'user_message']);
  assert.equal(stop.permission, 'deny');
  assert.match(stop.agent_message, /stop before editing src\/one\.ts[\s\S]*one5 = 500;/);
  assert.equal(await cursorHook('preToolUse', call), null, 'the same edit goes through at the first retry');
  apply(call);
  await cursorHook('postToolUse', call);
  const board = await waitFor(async () => (await claude.who()).peers.find((peer) => peer.user === 'cursor' && peer.lights.some((light) => light.path === 'src/one.ts')), { what: "Cursor's change on Claude Code's board" });
  assert.match(JSON.stringify(board), /Change the fifth constant/);
});

test('with the plugin in Cursor and in Claude Code too, a call is answered once', async () => {
  await edit('src/two.ts', 'two5 = 5;', 'two5 = 500;');
  await seen('src/two.ts');
  const call = { ...change('two', 5, 55), tool_use_id: 'tool_both' };
  const both = await Promise.all([cursorHook('preToolUse', call), cursorHook('preToolUse', call, { from: 'claude' })]);
  assert.equal(both.filter((answer) => answer?.permission === 'deny').length, 1);
  assert.equal(both.filter((answer) => answer === null).length, 1);
  assert.equal(await cursorHook('preToolUse', { ...call, tool_use_id: 'tool_retry' }, { from: 'claude' }), null, 'and the retry goes through');
});

test('found only in Claude Code, the plugin stops an edit all the same', async () => {
  await edit('src/three.ts', 'three5 = 5;', 'three5 = 500;');
  await seen('src/three.ts');
  assert.equal((await cursorHook('preToolUse', change('three', 5, 55), { from: 'claude' })).permission, 'deny');
  for (const tool of ['Write', 'Read', 'Delete']) {
    assert.match(tool, new RegExp(`^(${imported.PreToolUse[0].matcher})$`));
    assert.match(tool, new RegExp(`^(${native.preToolUse[0].matcher})$`));
  }
});

test('a file deleted while a teammate changes it is stopped once', async () => {
  await edit('src/four.ts', 'four5 = 5;', 'four5 = 500;');
  await seen('src/four.ts');
  // The documentation does not give this input. `path` is what cursor-agent 2025.09.18 calls it (agent.v1.DeleteArgs).
  const call = { tool_name: 'Delete', tool_input: { path: at('src/four.ts') } };
  assert.match((await cursorHook('preToolUse', call)).agent_message, /stop before deleting or moving src\/four\.ts/);
  assert.equal(await cursorHook('preToolUse', call), null);
});

test('the end of a turn is held once, by a follow-up that is not taken for the user', async () => {
  const call = change('five', 5, 55);
  assert.equal(await cursorHook('preToolUse', call), null);
  apply(call);
  await cursorHook('postToolUse', call);
  await edit('src/five.ts', 'five5 = 5;', 'five5 = 500;');
  await seen('src/five.ts');
  assert.equal(await cursorHook('stop', { status: 'aborted', loop_count: 0 }), null, 'the user stopped it: nothing starts it again');
  const held = await cursorHook('stop', { status: 'completed', loop_count: 0 });
  assert.deepEqual(Object.keys(held), ['followup_message']);
  assert.match(held.followup_message, /src\/five\.ts/);
  await cursorHook('beforeSubmitPrompt', { prompt: held.followup_message, attachments: [], generation_id: 'generation-2' });
  assert.equal(await cursorHook('stop', { status: 'completed', loop_count: 1, generation_id: 'generation-2' }), null);
  const what = await waitFor(async () => (await claude.who()).peers.find((peer) => peer.user === 'cursor'), { what: 'cursor on the board' });
  assert.match(JSON.stringify(what), /Change the fifth constant/, 'the board still says what the user asked for');
});

test('without settings of its own Cursor leaves the running daemon as it is, and with them it connects', async () => {
  const none = { HOME: home, USERPROFILE: home, COOP_SERVER: '', COOP_TOKEN: '', COOP_USER: '', COOP_SHARE_CODE: '' };
  await cursorHook('sessionStart', { session_id: 'other' }, { from: 'claude', env: none });
  assert.equal((await cursor.who()).connected, true);

  await cursor.stop();
  mkdirSync(join(home, '.coop'));
  writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ server_url: relay.url, team_token: TOKEN, display_name: 'from-file' }));
  await cursorHook('sessionStart', { session_id: 'other' }, { env: none });
  await waitFor(async () => ((board) => board.connected && board.user === 'from-file')(await cursor.who()), { what: 'the file to connect it' });
});

test('coop in the agent shell says what to do in Cursor', async () => {
  await cursor.stop();
  const none = { HOME: home, USERPROFILE: home, COOP_SERVER: relay.url, COOP_TOKEN: '', CURSOR_AGENT: '1' };
  rmSync(join(home, '.coop'), { recursive: true, force: true });
  // On a slow machine a hook before may have started one more daemon, which takes the place of the one that was stopped.
  const sandboxed = await waitFor(async () => {
    const said = await run(process.execPath, [COOP, 'status'], { cwd: cursor.clone, env: { ...none, CURSOR_SANDBOX: 'seatbelt' } });
    return said.code ? said : (await cursor.stop(), null);
  }, { what: 'no daemon to be left' });
  assert.match(sandboxed.stderr, /Cursor's sandbox[\s\S]*terminalAllowlist in \.cursor\/permissions\.json/);
  const status = await waitFor(async () => ((text) => (/no invite or team token/.test(text) ? text : null))((await run(process.execPath, [COOP, 'status'], { cwd: cursor.clone, env: none })).stdout), { what: 'the missing token' });
  assert.match(status, /set team_token in ~\/\.coop\/config\.json, then start a new Cursor session/);
});

test("a call that names no checkout is left alone, and a Windows one is read as Cursor writes it", () => {
  const base = { cursor_version: '3.13.25', hook_event_name: 'preToolUse', cwd: '' };
  const own = process.env.CURSOR_PROJECT_DIR;
  delete process.env.CURSOR_PROJECT_DIR;
  try {
    assert.equal(fromCursor(base), null);
  } finally {
    if (own !== undefined) process.env.CURSOR_PROJECT_DIR = own;
  }
  assert.equal(fromCursor({ ...base, workspace_roots: ['/c:/Users/maya/shop'] }).cwd, 'c:/Users/maya/shop');
  assert.equal(fromCursor({ ...base, workspace_roots: ['C:\\Users\\maya\\shop'] }).cwd, 'C:\\Users\\maya\\shop');
});

test('a byte order mark before the input, whole or garbled, is passed over: Cursor on Windows can send one', async () => {
  // Shaped like Antigravity's, which always gets an answer.
  const input = JSON.stringify({ conversationId: 'c', workspacePaths: [cursor.clone] });
  for (const mark of ['', '\uFEFF', '\u00EF\u00BB\u00BF', '\u2229\u2557\u2510']) {
    const { stdout } = await run(process.execPath, [join(ROOT, 'plugin/dist/coop.mjs'), 'hook', 'Stop'], { cwd: cursor.clone, input: mark + input });
    assert.equal(stdout, '{}', JSON.stringify(mark));
  }
});

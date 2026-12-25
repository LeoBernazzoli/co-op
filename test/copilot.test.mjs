// GitHub Copilot on the same board as Claude Code, without a model. Copilot runs the hooks file of the
// Claude Code plugin; the inputs are the "VS Code compatible" ones of its hooks reference
// (docs.github.com/en/copilot/reference/hooks-reference): Claude Code's events and tool names. The
// arguments are those of its own tools, from the schemas in the npm package @github/copilot 1.0.129.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fromCopilot } from '../packages/daemon/src/translate.ts';
import { COOP, developer, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'copilot-token';
const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin');
const hooks = JSON.parse(readFileSync(join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks;
const lines = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const FILES = Object.fromEntries(['one', 'two', 'three', 'four', 'five', 'six', 'seven'].map((name) => [`src/${name}.ts`, lines(name)]));

let world;
let relay;
let claude;
let copilot;

/** Copilot calls a hook: a shell runs the plugin's command, with the plugin's folder in the environment. */
async function copilotHook(event, fields = {}, env = {}) {
  const input = { hook_event_name: event, session_id: 'copilot-session', timestamp: '2026-12-23T10:00:00.000Z', cwd: copilot.clone, ...fields };
  const command = hooks[event][0].hooks[0].command.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN);
  const shell = process.platform === 'win32' ? ['pwsh', '-NoProfile', '-Command'] : ['sh', '-c'];
  const result = await run(shell[0], [...shell.slice(1), command], {
    cwd: copilot.clone,
    env: { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: 'copilot', COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '8000', COPILOT_CLI: '1', COPILOT_PLUGIN_ROOT: PLUGIN, CLAUDE_PLUGIN_ROOT: PLUGIN, ...env },
    input: JSON.stringify(input),
  });
  // Any other exit of a PreToolUse hook makes Copilot refuse the call.
  assert.equal(result.code, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : null;
}
const at = (file) => join(copilot.clone, file);
const ask = (tool, input) => copilotHook('PreToolUse', { tool_name: tool, tool_input: input });
const done = (tool, input) => copilotHook('PostToolUse', { tool_name: tool, tool_input: input, tool_result: { result_type: 'success', text_result_for_llm: 'done' } });
const change = (name, n, to) => ({ path: at(`src/${name}.ts`), old_str: `${name}${n} = ${n};`, new_str: `${name}${n} = ${to};` });
const apply = ({ path, old_str, new_str }) => writeFileSync(path, readFileSync(path, 'utf8').replace(old_str, new_str));
const edit = async (name, to = 500) => {
  const path = join(claude.clone, `src/${name}.ts`);
  writeFileSync(path, readFileSync(path, 'utf8').replace(`${name}5 = 5;`, `${name}5 = ${to};`));
  await claude.hook('PostToolUse', { tool: 'Edit', file: `src/${name}.ts` });
  await waitFor(async () => (await copilot.who()).peers.some((peer) => peer.lights.some((light) => light.path === `src/${name}.ts`)), { what: `${name} on the board` });
};

before(async () => {
  world = await makeWorld(FILES, ['claude', 'copilot']);
  relay = await startRelay(world.dir, TOKEN);
  claude = developer('claude', world.clones.claude, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  copilot = developer('copilot', world.clones.copilot, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  await claude.hook('SessionStart');
  await copilotHook('SessionStart', { source: 'startup' });
  await waitFor(async () => (await copilot.who()).connected && (await claude.who()).connected, { what: 'both to connect' });
});

after(async () => {
  await Promise.all([claude?.stop(), copilot?.stop()]);
  await relay?.stop();
  world?.cleanup();
});

test('told at the prompt and at a read, stopped once before an edit that would clash, and seen by Claude Code', async () => {
  await claude.hook('UserPromptSubmit', { prompt: 'Raise the fifth constant' });
  await edit('one');
  const prompt = await copilotHook('UserPromptSubmit', { prompt: 'Change the fifth constant' });
  assert.deepEqual(Object.keys(prompt), ['additionalContext'], "the documented fields, not Claude Code's");
  assert.match(prompt.additionalContext, /claude/);
  assert.match((await ask('Read', { path: at('src/one.ts'), view_range: [1, 6] })).additionalContext, /src\/one\.ts/);
  assert.equal(await ask('Read', { path: at('src') }), null, 'a folder says nothing');

  const call = change('one', 5, 55);
  const stop = await ask('Edit', call);
  assert.deepEqual(Object.keys(stop).sort(), ['permissionDecision', 'permissionDecisionReason']);
  assert.equal(stop.permissionDecision, 'deny');
  assert.match(stop.permissionDecisionReason, /stop before editing src\/one\.ts[\s\S]*one5 = 500;/);
  assert.notEqual((await ask('Edit', call))?.permissionDecision, 'deny');
  apply(call);
  await done('Edit', call);
  await waitFor(async () => (await claude.who()).peers.find((peer) => peer.user === 'copilot')?.lights.some((light) => light.path === 'src/one.ts'), { what: "Copilot's change on Claude Code's board" });
});

test('a hook that cannot start lets the call through', { skip: process.platform === 'win32' && 'needs sh' }, async () => {
  const { command } = hooks.PreToolUse[0].hooks[0];
  for (const env of [{ PATH: '/nowhere', CLAUDE_PLUGIN_ROOT: PLUGIN }, { CLAUDE_PLUGIN_ROOT: '/nowhere' }]) {
    const { code, stdout } = await run('/bin/sh', ['-c', command], { env, input: '{}' });
    assert.deepEqual([code, stdout], [0, '']);
  }
});

test('every way Copilot has to write a file is checked', async () => {
  await edit('two');
  await edit('three');
  await edit('four');
  const insert = { command: 'insert', path: at('src/two.ts'), insert_line: 6, new_str: 'export const between = 1;' };
  const patch = (name) => ['*** Begin Patch', `*** Update File: src/${name}.ts`, '@@', `-export const ${name}5 = 5;`, `+export const ${name}5 = 55;`, '*** End Patch'].join('\n');
  for (const [tool, input] of [
    ['Edit', insert],
    ['Edit', { command: 'str_replace', ...change('two', 5, 56) }],
    ['Edit', patch('three')],
    ['Edit', { input: patch('four') }],
  ]) {
    const stop = await ask(tool, input);
    assert.equal(stop?.permissionDecision, 'deny', JSON.stringify(input));
    assert.notEqual((await ask(tool, input))?.permissionDecision, 'deny', 'once');
  }
  assert.equal(await ask('Write', { path: at('src/new.ts'), file_text: 'export const fresh = 1;\n' }), null);
});

test("the arguments of Copilot's tools become Claude Code's", () => {
  const dir = mkdtempSync(join(world.dir, 'args-'));
  const path = join(dir, 'f.txt');
  writeFileSync(path, 'a\r\nb\r\n');
  const had = process.env.COPILOT_PLUGIN_ROOT;
  process.env.COPILOT_PLUGIN_ROOT = PLUGIN;
  try {
    const as = (tool_name, tool_input) => {
      const call = fromCopilot({ hook_event_name: 'PreToolUse', cwd: dir, tool_name, tool_input });
      return [call.tool_name, call.tool_input];
    };
    assert.deepEqual(as('Edit', { path, old_str: 'a' }), ['Edit', { file_path: path, old_string: 'a', new_string: '' }]);
    assert.deepEqual(as('Edit', { command: 'create', path, file_text: 'x' }), ['Write', { file_path: path, content: 'x' }]);
    assert.deepEqual(as('Edit', { command: 'view', path }), ['Read', { file_path: path }]);
    assert.deepEqual(as('Edit', { command: 'insert', path, insert_line: 1, new_str: 'x\r' }), ['Write', { file_path: path, content: 'a\r\nx\r\nb\r\n' }]);
    assert.deepEqual(as('Edit', { patch: 'p' }), ['apply_patch', { command: 'p' }]);
    assert.deepEqual(as('Bash', { command: 'ls' }), ['Bash', { command: 'ls' }]);
  } finally {
    if (had === undefined) delete process.env.COPILOT_PLUGIN_ROOT;
    else process.env.COPILOT_PLUGIN_ROOT = had;
  }
});

test('the end of a turn is held once', async () => {
  const call = change('five', 5, 55);
  await ask('Edit', call);
  apply(call);
  await done('Edit', call);
  await edit('five');
  const stop = { stop_reason: 'end_turn', transcript_path: '/tmp/events.jsonl' };
  const held = await copilotHook('Stop', { ...stop, stop_hook_active: false });
  assert.equal(held.decision, 'block');
  assert.match(held.reason, /src\/five\.ts/);
  assert.equal(await copilotHook('Stop', { ...stop, stop_hook_active: true }), null);
});

test('settings come from the file, and what the person must know goes through the agent', async () => {
  await copilot.stop();
  const home = mkdtempSync(join(world.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  const none = { HOME: home, USERPROFILE: home, COOP_SERVER: '', COOP_TOKEN: '', COOP_USER: '', COOP_SHARE_CODE: '' };
  const write = (token) => writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ server_url: relay.url, team_token: token, display_name: 'from-file' }));
  write('');
  await copilotHook('SessionStart', { source: 'startup' }, none);
  const told = await waitFor(() => copilotHook('UserPromptSubmit', { prompt: 'Go on' }, none), { what: 'the missing token to be said' });
  assert.match(told.additionalContext, /Tell your user: co-op is not connected/);
  assert.match((await run(process.execPath, [COOP, 'status'], { cwd: copilot.clone, env: { ...none, COPILOT_CLI: '1' } })).stdout, /set team_token in ~\/\.coop\/config\.json, then start a new Copilot session/);

  write(TOKEN);
  await copilotHook('SessionStart', { source: 'new' }, none);
  await waitFor(async () => ((board) => board.connected && board.user === 'from-file')(await copilot.who()), { what: 'the file to connect it' });
});

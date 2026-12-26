// Factory Droid on the same board as Claude Code, without a model. Droid runs the hooks file of the
// Claude Code plugin; the inputs are those of its hooks reference (docs.factory.com/harness/hooks), with the
// arguments of its own tools as the program of @factory/cli 1.40.0 names them.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { toDroid } from '../packages/daemon/src/translate.ts';
import { developer, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'droid-token';
const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin');
const hooks = JSON.parse(readFileSync(join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks;
const lines = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const FILES = Object.fromEntries(['one', 'two', 'three', 'four', 'five'].map((name) => [`src/${name}.ts`, lines(name)]));

let world;
let relay;
let claude;
let droid;

/** Droid calls a hook: a shell runs the plugin's command, with the plugin's folder in the environment under both names. */
async function droidHook(event, fields = {}, env = {}) {
  const input = { session_id: 'droid-session', transcript_path: '/tmp/session.jsonl', cwd: droid.clone, permission_mode: 'off', hook_event_name: event, ...fields };
  const command = hooks[event][0].hooks[0].command.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN);
  const shell = process.platform === 'win32' ? ['pwsh', '-NoProfile', '-Command'] : ['sh', '-c'];
  const result = await run(shell[0], [...shell.slice(1), command], {
    cwd: droid.clone,
    env: { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: 'droid', COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '8000', DROID_PLUGIN_ROOT: PLUGIN, CLAUDE_PLUGIN_ROOT: PLUGIN, ...env },
    input: JSON.stringify(input),
  });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : null;
}
const at = (file) => join(droid.clone, file);
const ask = (tool, input) => droidHook('PreToolUse', { tool_name: tool, tool_input: input });
const done = (tool, input) => droidHook('PostToolUse', { tool_name: tool, tool_input: input, tool_response: 'done' });
const change = (name, n, to) => ({ file_path: at(`src/${name}.ts`), old_str: `${name}${n} = ${n};`, new_str: `${name}${n} = ${to};`, change_all: false });
const apply = ({ file_path, old_str, new_str }) => writeFileSync(file_path, readFileSync(file_path, 'utf8').replace(old_str, new_str));
const edit = async (name) => {
  const path = join(claude.clone, `src/${name}.ts`);
  writeFileSync(path, readFileSync(path, 'utf8').replace(`${name}5 = 5;`, `${name}5 = 500;`));
  await claude.hook('PostToolUse', { tool: 'Edit', file: `src/${name}.ts` });
  await waitFor(async () => (await droid.who()).peers.some((peer) => peer.lights.some((light) => light.path === `src/${name}.ts`)), { what: `${name} on the board` });
};

before(async () => {
  world = await makeWorld(FILES, ['claude', 'droid']);
  relay = await startRelay(world.dir, TOKEN);
  claude = developer('claude', world.clones.claude, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  droid = developer('droid', world.clones.droid, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  await claude.hook('SessionStart');
  await droidHook('SessionStart', { source: 'startup' });
  await waitFor(async () => (await droid.who()).connected && (await claude.who()).connected, { what: 'both to connect' });
});

after(async () => {
  await Promise.all([claude?.stop(), droid?.stop()]);
  await relay?.stop();
  world?.cleanup();
});

test('told at the prompt and after a read, stopped once before an edit that would clash, and seen by Claude Code', async () => {
  await claude.hook('UserPromptSubmit', { prompt: 'Raise the fifth constant' });
  await edit('one');
  const prompt = await droidHook('UserPromptSubmit', { prompt: 'Change the fifth constant' });
  assert.equal(prompt.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(prompt.hookSpecificOutput.additionalContext, /claude/);
  const read = { file_path: at('src/one.ts') };
  assert.equal(await ask('Read', read), null, 'Droid drops what is said before a call that goes through');
  const heard = await done('Read', read);
  assert.equal(heard.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(heard.hookSpecificOutput.additionalContext, /src\/one\.ts/);

  const call = change('one', 5, 55);
  const stop = (await ask('Edit', call)).hookSpecificOutput;
  assert.deepEqual(Object.keys(stop).sort(), ['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
  assert.equal(stop.permissionDecision, 'deny');
  assert.match(stop.permissionDecisionReason, /stop before editing src\/one\.ts[\s\S]*one5 = 500;/);
  assert.equal(await ask('Edit', call), null, 'the same edit goes through at the first retry');
  apply(call);
  await done('Edit', call);
  const board = await waitFor(async () => (await claude.who()).peers.find((peer) => peer.user === 'droid' && peer.lights.some((light) => light.path === 'src/one.ts')), { what: "Droid's change on Claude Code's board" });
  assert.match(JSON.stringify(board), /Change the fifth constant/);
});

test('every way Droid has to write a file is checked', async () => {
  await edit('two');
  await edit('three');
  const patch = ['*** Begin Patch', `*** Update File: ${at('src/two.ts')}`, '@@', '-export const two5 = 5;', '+export const two5 = 55;', '*** End Patch'].join('\n');
  for (const [tool, input] of [
    ['ApplyPatch', { input: patch }],
    ['Create', { file_path: at('src/three.ts'), content: lines('three').replace('three5 = 5;', 'three5 = 55;') }],
  ]) {
    assert.equal((await ask(tool, input))?.hookSpecificOutput.permissionDecision, 'deny', tool);
    assert.equal(await ask(tool, input), null, 'once');
  }
  // Droid runs a matcher written for `Write` on its `Create`; `ApplyPatch` it runs only by name.
  for (const tool of ['Read', 'Edit', 'Write', 'ApplyPatch']) assert.ok(hooks.PreToolUse[0].matcher.split('|').includes(tool));
});

test('a stop carries what Droid would drop', () => {
  const answer = (said) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...said } });
  assert.deepEqual(toDroid(answer({ permissionDecision: 'deny', permissionDecisionReason: 'a', additionalContext: 'b' })), answer({ permissionDecision: 'deny', permissionDecisionReason: 'a\nb' }));
});

test('the end of a turn is held once', async () => {
  const call = change('five', 5, 55);
  await ask('Edit', call);
  apply(call);
  await done('Edit', call);
  await edit('five');
  const held = await droidHook('Stop', { stop_hook_active: false });
  assert.equal(held.decision, 'block');
  assert.match(held.reason, /src\/five\.ts/);
  assert.equal(await droidHook('Stop', { stop_hook_active: true }), null);
});

test("coop is on the PATH of Droid's commands, and says what to do in Droid", { skip: process.platform === 'win32' }, async () => {
  await droid.stop();
  const home = mkdtempSync(join(world.dir, 'home-'));
  const root = join(home, "it's a plugin");
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(join(root, 'dist'));
  copyFileSync(join(PLUGIN, 'bin', 'coop'), join(root, 'bin', 'coop'));
  for (const file of ['coop.mjs', 'graph.mjs']) copyFileSync(join(PLUGIN, 'dist', file), join(root, 'dist', file));
  const none = { HOME: home, COOP_TOKEN: '' };
  const file = join(home, 'env');
  await droidHook('SessionStart', { source: 'startup' }, { ...none, DROID_PLUGIN_ROOT: root, CLAUDE_ENV_FILE: file });
  // As Droid does before each command: the shell sources the file.
  const status = () => run('sh', ['-c', `. "${file}"; coop status`], { cwd: droid.clone, env: { ...none, COOP_SERVER: relay.url, CLAUDECODE: '' } });
  const said = await waitFor(async () => ((text) => (/no invite or team token/.test(text) ? text : null))((await status()).stdout), { what: 'the missing token' });
  assert.match(said, /set team_token in ~\/\.coop\/config\.json, then start a new Droid session/);

  await droid.stop();
  mkdirSync(join(home, '.coop'));
  writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ server_url: relay.url, team_token: TOKEN, display_name: 'from-file' }));
  await droidHook('SessionStart', { source: 'startup' }, { ...none, COOP_SERVER: '', COOP_USER: '' });
  await waitFor(async () => ((board) => board.connected && board.user === 'from-file')(await droid.who()), { what: 'the file to connect it' });
});

test('nothing is said, and the call goes through, where there is no repository', async () => {
  const outside = mkdtempSync(join(world.dir, 'outside-'));
  assert.equal(await droidHook('PreToolUse', { cwd: outside, tool_name: 'Create', tool_input: { file_path: join(outside, 'a.ts'), content: '' } }), null);
});

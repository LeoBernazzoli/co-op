// Google Antigravity on the same board as Claude Code, without a model. A clone of this repository is the
// plugin: these are the commands of its hooks.json, with the inputs of Antigravity's hooks reference
// (antigravity.google/docs/hooks, App 2.43.0 and CLI 1.5.30).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fromAntigravity } from '../packages/daemon/src/translate.ts';
import { COOP, developer, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'antigravity-token';
const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const hooks = JSON.parse(readFileSync(join(PLUGIN, 'hooks.json'), 'utf8')).coop;
const lines = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const FILES = Object.fromEntries(['one', 'two', 'three', 'four', 'five', 'six'].map((name) => [`src/${name}.ts`, lines(name)]));

let world;
let relay;
let claude;
let antigravity;

const common = (event, cwd) => ({
  hookEventName: event,
  cwd,
  conversationId: 'ec33ebf9',
  rootConversationId: 'ec33ebf9',
  workspacePaths: [cwd],
  transcriptPath: '~/.gemini/antigravity/brain/ec33ebf9/.system_generated/logs/transcript.jsonl',
  artifactDirectoryPath: '~/.gemini/antigravity/brain/ec33ebf9',
  modelName: 'gemini-3.6-flash-medium',
});

/** Antigravity calls a hook: `sh`, or `cmd.exe` on Windows, in the plugin's folder. */
async function hook(event, fields = {}, env = {}) {
  const [first] = hooks[event];
  const { command } = first.hooks?.[0] ?? first;
  const [shell, ...args] = process.platform === 'win32' ? ['cmd.exe', '/d', '/s', '/c', command] : ['sh', '-c', command];
  const result = await run(shell, args, {
    cwd: PLUGIN,
    env: { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: 'antigravity', COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '8000', ...env },
    input: JSON.stringify({ ...common(event, antigravity.clone), ...fields }),
  });
  assert.equal(result.code, 0, result.stderr);
  // Always JSON: an empty answer is not a documented one.
  return JSON.parse(result.stdout);
}
const at = (file) => join(antigravity.clone, file);
const ask = (name, args, more) => hook('PreToolUse', { toolCall: { id: 'toolu_01', name, args }, stepIdx: 4, ...more });
const done = (name, args, result = '', more) => hook('PostToolUse', { toolCall: { id: 'toolu_01', name, args }, stepIdx: 4, result, error: '', ...more });
const prompt = (text, more) => hook('PreInvocation', { invocationNum: 0, initialNumSteps: 2, lastUserInput: text, ...more });
const change = (name, n, to) => ({ Path: at(`src/${name}.ts`), Target: `${name}${n} = ${n};`, Replacement: `${name}${n} = ${to};` });
const apply = ({ Path, Target, Replacement }) => writeFileSync(Path, readFileSync(Path, 'utf8').replace(Target, Replacement));
const edit = async (name) => {
  const path = join(claude.clone, `src/${name}.ts`);
  writeFileSync(path, readFileSync(path, 'utf8').replace(`${name}5 = 5;`, `${name}5 = 500;`));
  await claude.hook('PostToolUse', { tool: 'Edit', file: `src/${name}.ts` });
  await waitFor(async () => (await antigravity.who()).peers.some((peer) => peer.lights.some((light) => light.path === `src/${name}.ts`)), { what: `${name} on the board` });
};

before(async () => {
  world = await makeWorld(FILES, ['claude', 'antigravity']);
  relay = await startRelay(world.dir, TOKEN);
  claude = developer('claude', world.clones.claude, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  antigravity = developer('antigravity', world.clones.antigravity, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  await claude.hook('SessionStart');
  assert.deepEqual(await hook('SessionStart'), {});
  await waitFor(async () => (await antigravity.who()).connected && (await claude.who()).connected, { what: 'both to connect' });
});

after(async () => {
  await Promise.all([claude?.stop(), antigravity?.stop()]);
  await relay?.stop();
  world?.cleanup();
});

test('told at the prompt and after a read, stopped once before an edit that would clash, and seen by Claude Code', async () => {
  await claude.hook('UserPromptSubmit', { prompt: 'Raise the fifth constant' });
  await edit('one');
  const told = await prompt('Change the fifth constant');
  assert.deepEqual(Object.keys(told), ['injectSteps']);
  assert.match(told.injectSteps[0].systemMessage.systemMessage, /claude/);
  assert.deepEqual(await prompt('Change the fifth constant', { invocationNum: 1 }), {}, 'a later call of the model is not a prompt');

  const read = { Path: at('src/one.ts') };
  assert.deepEqual(await ask('read_file', read), {}, 'nothing reaches the agent before a call that goes through');
  assert.deepEqual(await done('read_file', read, ''), {}, 'an image has no text: a note would take its place');
  const { overwriteResult, ...rest } = await done('read_file', read, 'the text of the file');
  assert.deepEqual(rest, {});
  assert.match(overwriteResult, /^the text of the file\n\n[\s\S]*src\/one\.ts/);

  const call = change('one', 5, 55);
  const stop = await ask('edit_file', call);
  assert.deepEqual(Object.keys(stop).sort(), ['decision', 'reason']);
  assert.equal(stop.decision, 'deny');
  assert.match(stop.reason, /stop before editing src\/one\.ts[\s\S]*one5 = 500;/);
  assert.deepEqual(await ask('edit_file', call), {}, 'the same edit goes through at the first retry');
  apply(call);
  await done('edit_file', call);
  const board = await waitFor(async () => (await claude.who()).peers.find((peer) => peer.user === 'antigravity' && peer.lights.some((light) => light.path === 'src/one.ts')), { what: "Antigravity's change on Claude Code's board" });
  assert.match(JSON.stringify(board), /Change the fifth constant/);
});

test('a whole file written over, and an edit whose text is not known, are stopped once too', async () => {
  await edit('two');
  await edit('three');
  for (const [tool, args] of [
    ['write_file', { Path: at('src/two.ts'), Content: lines('two').replace('two5 = 5;', 'two5 = 55;'), Overwrite: true }],
    // Several edits in one call (CLI 1.5.22): how it writes them is not documented.
    ['edit_file', { Path: at('src/three.ts') }],
  ]) {
    assert.equal((await ask(tool, args)).decision, 'deny', tool);
    assert.deepEqual(await ask(tool, args), {}, 'once');
  }
  for (const tool of ['read_file', 'write_file', 'edit_file']) assert.match(tool, new RegExp(`^(${hooks.PreToolUse[0].matcher})$`));
});

test("the inputs of Antigravity become Claude Code's", () => {
  const dir = mkdtempSync(join(world.dir, 'args-'));
  writeFileSync(join(dir, 'f.txt'), 'a\n');
  const as = (event, fields) => fromAntigravity({ ...common(event, dir), ...fields });
  const append = as('PreToolUse', { toolCall: { name: 'write_file', args: { Path: 'f.txt', Content: 'b\n', Append: true } } });
  assert.deepEqual(append.tool_input, { file_path: join(dir, 'f.txt'), content: 'a\nb\n' });
  assert.equal(as('PreToolUse', { cwd: '', toolCall: { name: 'read_file', args: { Path: 'f.txt' } } }).cwd, dir, 'the first workspace when there is no cwd');
  assert.equal(as('SessionStart', { cwd: '', workspacePaths: [] }), null, "never the plugin's own repository");
  assert.equal(as('PostToolUse', { toolCall: null, result: 'x' }).tool_name, undefined);
  assert.equal(as('PostToolUse', { toolCall: { name: 'edit_file', args: { Path: 'f.txt' } }, error: 'no such text' }), null);
  // A subagent: its edits are those of the conversation that started it, its start and end are not.
  const sub = { conversationId: 'sub' };
  assert.equal(as('PreToolUse', { ...sub, toolCall: { name: 'read_file', args: { Path: 'f.txt' } } }).session_id, 'ec33ebf9');
  for (const event of ['SessionStart', 'PreInvocation', 'Stop']) assert.equal(as(event, { ...sub, terminationReason: 'NO_TOOL_CALL' }), null);
});

test('the end of a turn is held once, and not when the user stopped it', async () => {
  const call = change('five', 5, 55);
  await ask('edit_file', call);
  apply(call);
  await done('edit_file', call);
  await edit('five');
  const stop = { executionNum: 0, fullyIdle: true, continuationActive: false };
  assert.deepEqual(await hook('Stop', { ...stop, terminationReason: 'USER_CANCELED' }), {});
  const held = await hook('Stop', { ...stop, terminationReason: 'NO_TOOL_CALL' });
  assert.deepEqual(Object.keys(held).sort(), ['decision', 'reason']);
  assert.equal(held.decision, 'continue');
  assert.match(held.reason, /src\/five\.ts/);
  assert.deepEqual(await hook('Stop', { ...stop, terminationReason: 'NO_TOOL_CALL', executionNum: 1, continuationActive: true }), {});
});

test('settings come from the file, and coop says what to do in Antigravity', async () => {
  await antigravity.stop();
  const home = mkdtempSync(join(world.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  const none = { HOME: home, USERPROFILE: home, COOP_SERVER: '', COOP_TOKEN: '', COOP_USER: '', COOP_SHARE_CODE: '' };
  const write = (token) => writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ server_url: relay.url, team_token: token, display_name: 'from-file' }));
  write('');
  await hook('SessionStart', {}, none);
  const status = async () => (await run(process.execPath, [COOP, 'status'], { cwd: antigravity.clone, env: { ...none, ANTIGRAVITY_AGENT: '1' } })).stdout;
  const said = await waitFor(async () => ((text) => (/no invite or team token/.test(text) ? text : null))(await status()), { what: 'the missing token' });
  assert.match(said, /set team_token in ~\/\.coop\/config\.json, then start a new Antigravity session/);
  write(TOKEN);
  await hook('SessionStart', {}, none);
  await waitFor(async () => ((board) => board.connected && board.user === 'from-file')(await antigravity.who()), { what: 'the file to connect it' });
});

test('with nothing to say, or nothing to work with, the answer lets the call through', async () => {
  const outside = mkdtempSync(join(world.dir, 'outside-'));
  const call = { toolCall: { id: 'toolu_02', name: 'write_file', args: { Path: join(outside, 'a.ts'), Content: '' } } };
  assert.deepEqual(await hook('PreToolUse', { cwd: outside, workspacePaths: [outside], ...call }), {});
  assert.deepEqual(await hook('PreToolUse', { cwd: '', workspacePaths: [], ...call }), {});
});

test('the plugin has what its manifest names', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN, '.antigravity-plugin', 'plugin.json'), 'utf8'));
  for (const folder of manifest.skills) assert.ok(existsSync(join(PLUGIN, folder, 'board', 'SKILL.md')));
});

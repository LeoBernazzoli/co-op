// Devin, JetBrains Junie and Kiro on the same board as Claude Code, without a model. Devin and Junie run the hooks file of the
// Claude Code plugin, Kiro its own. The inputs are those of their documentation (docs.devin.ai/cli/extensibility/hooks,
// junie.jetbrains.com/docs/junie-cli-hooks.html, kiro.dev/docs/hooks/types.md, December 2026); what it leaves out, the arguments of
// Devin's and Kiro's tools and Junie's `cwd`, is as other projects recorded it.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fromDevin, fromJunie } from '../packages/daemon/src/translate.ts';
import { developer, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'three-agents-token';
const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin');
const read = (file) => JSON.parse(readFileSync(join(PLUGIN, 'hooks', file), 'utf8')).hooks;
const shared = read('hooks.json');
const kiroHooks = read('kiro.json');
const lines = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const NAMES = ['devin', 'junie', 'kiro'];
/** Over 200 KB: given to a teammate only once an agent edited it. */
const built = (by) => `// built by ${by}\n${'// a line\n'.repeat(30_000)}`;
const FILES = {
  ...Object.fromEntries(NAMES.flatMap((agent) => ['Read', 'Edit', 'New', 'Patch', 'Append', 'Gone', 'Stop'].map((what) => [`src/${agent}${what}.ts`, lines(agent + what)]))),
  ...Object.fromEntries(['devin', 'kiro'].map((agent) => [`src/${agent}Built.ts`, built('main')])),
};

let world;
let relay;
let claude;
const people = {};

/** Runs a hook command as the agent does; what it says on stdout, or the reason it gives on stderr with exit code 2. */
async function call(who, command, input, env = {}) {
  const shell = process.platform === 'win32' ? ['pwsh', '-NoProfile', '-Command'] : ['sh', '-c'];
  // PowerShell's -Command makes 1 of any exit code but 0.
  const result = await run(shell[0], [...shell.slice(1), process.platform === 'win32' ? `${command}; exit $LASTEXITCODE` : command], {
    // Not the checkout: Junie runs hooks from its own folder.
    cwd: world.dir,
    env: { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: who, COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '8000', ...env },
    input: JSON.stringify(input),
  });
  if (result.code === 2) return { refused: result.stderr, stdout: result.stdout };
  assert.equal(result.code, 0, result.stderr);
  return result.stdout || null;
}
const parsed = (said) => (typeof said === 'string' ? JSON.parse(said) : said);
const sharedHook = (event, root) => shared[event][0].hooks[0].command.replace('${CLAUDE_PLUGIN_ROOT}', root);

const devin = async (event, fields = {}) =>
  parsed(
    await call('devin', sharedHook(event, PLUGIN), { hook_event_name: event, session_id: 'glamorous-energy', ...(event === 'SessionStart' ? {} : { prompt_id: 'p1' }), ...fields }, { DEVIN_PROJECT_DIR: people.devin.clone, CLAUDE_PROJECT_DIR: people.devin.clone, DEVIN_PLUGIN_ROOT: PLUGIN, CLAUDE_PLUGIN_ROOT: PLUGIN }),
  );
/** Only the start and the prompt name the session and the project in every version. */
const junie = async (event, fields = {}) => {
  const named = ['SessionStart', 'UserPromptSubmit'].includes(event) ? { session_id: 's1', cwd: join(world.dir, '.junie'), project_path: people.junie.clone } : {};
  return parsed(await call('junie', sharedHook(event, join(world.dir, '.junie', 'extensions', 'github-coop', 'coop')), { hook_event_name: event, ...named, ...fields }));
};
const kiro = async (event, fields = {}) => {
  const { action } = kiroHooks.find((hook) => hook.trigger === event);
  return call('kiro', action.command.replace('~/.kiro/coop/plugin', PLUGIN), { hook_event_name: event, cwd: people.kiro.clone, session_id: 'k1', ...fields });
};

const at = (who, file) => join(people[who].clone, `src/${who}${file}.ts`);
/** Claude Code changes line 5 of the file, and the other agent's board has it. */
const teammate = async (who, what) => {
  const file = `src/${who}${what}.ts`;
  const path = join(claude.clone, file);
  writeFileSync(path, readFileSync(path, 'utf8').replace('5 = 5;', '5 = 500;'));
  await claude.hook('PostToolUse', { tool: 'Edit', file });
  await waitFor(async () => (await people[who].who()).peers.some((peer) => peer.lights.some((light) => light.path === file)), { what: `${file} on the board` });
};
const changed = (name) => lines(name).replace('5 = 5;', '5 = 55;');
const patch = (file, name) => ['*** Begin Patch', `*** Update File: ${file}`, '@@', `-export const ${name}5 = 5;`, `+export const ${name}5 = 55;`, '*** End Patch'].join('\n');
const replaced = (name) => ({ old_string: `${name}5 = 5;`, new_string: `${name}5 = 55;` });

before(async () => {
  world = await makeWorld(FILES, ['claude', ...NAMES]);
  relay = await startRelay(world.dir, TOKEN);
  claude = developer('claude', world.clones.claude, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  for (const name of NAMES) people[name] = developer(name, world.clones[name], relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  mkdirSync(join(world.dir, '.junie', 'extensions', 'github-coop'), { recursive: true });
  symlinkSync(PLUGIN, join(world.dir, '.junie', 'extensions', 'github-coop', 'coop'), 'junction');
  await claude.hook('SessionStart');
  await claude.hook('UserPromptSubmit', { prompt: 'Raise the fifth constant' });
  assert.equal(await devin('SessionStart', { source: 'startup' }), null);
  assert.equal(await junie('SessionStart', { source: 'startup' }), null);
  assert.equal(await kiro('SessionStart'), null);
  for (const person of [claude, ...Object.values(people)]) await waitFor(async () => (await person.who()).connected, { what: 'everyone to connect' });
});

after(async () => {
  await Promise.all([claude, ...Object.values(people)].map((person) => person?.stop()));
  await relay?.stop();
  world?.cleanup();
});

test('Devin: told at the prompt and after a read, stopped once before each way to write, held once at the end', async () => {
  await teammate('devin', 'Read');
  const prompt = (await devin('UserPromptSubmit', { prompt: 'Change the fifth constant' })).hookSpecificOutput;
  assert.equal(prompt.hookEventName, 'UserPromptSubmit');
  assert.match(prompt.additionalContext, /claude/);
  const file = { tool_name: 'read', tool_input: { file_path: at('devin', 'Read') } };
  assert.equal(await devin('PreToolUse', file), null, 'a note before a call would be lost');
  assert.match((await devin('PostToolUse', { ...file, tool_response: { success: true, output: '', error: null } })).hookSpecificOutput.additionalContext, /devinRead\.ts/);

  for (const what of ['Edit', 'New', 'Patch']) await teammate('devin', what);
  for (const [tool, input] of [
    ['edit', { file_path: at('devin', 'Edit'), ...replaced('devinEdit') }],
    ['write', { file_path: at('devin', 'New'), content: changed('devinNew') }],
    ['apply_patch', { patch: patch('src/devinPatch.ts', 'devinPatch') }],
  ]) {
    const stop = await devin('PreToolUse', { tool_name: tool, tool_input: input });
    assert.deepEqual(Object.keys(stop), ['decision', 'reason'], tool);
    assert.equal(stop.decision, 'block');
    assert.match(stop.reason, /5 = 500;/);
    assert.equal(await devin('PreToolUse', { tool_name: tool, tool_input: input }), null, `${tool}: once`);
  }
  const fresh = { tool_name: 'write', tool_input: { file_path: join(people.devin.clone, 'src/fresh.ts'), content: 'export const fresh = 1;\n' } };
  assert.equal(await devin('PreToolUse', fresh), null, 'a new file goes through');

  writeFileSync(at('devin', 'Stop'), changed('devinStop'));
  await devin('PostToolUse', { tool_name: 'edit', tool_input: { file_path: at('devin', 'Stop'), ...replaced('devinStop') } });
  await teammate('devin', 'Stop');
  const held = await devin('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  assert.equal(held.decision, 'block');
  assert.match(held.reason, /devinStop\.ts/);
  assert.equal(await devin('Stop', { stop_hook_active: true, last_assistant_message: 'Done.' }), null);
});

test('Junie: told at the prompt and before a read, stopped once before each way to write', async () => {
  await teammate('junie', 'Read');
  const prompt = await junie('UserPromptSubmit', { prompt: 'Change the fifth constant' });
  assert.deepEqual(Object.keys(prompt), ['additionalContext']);
  assert.match(prompt.additionalContext, /claude/);
  const heard = await junie('PreToolUse', { tool_name: 'open_entire_file', tool_input: { path: at('junie', 'Read') } });
  assert.deepEqual(Object.keys(heard), ['additionalContext'], 'and no decision, which would answer for the user');
  assert.match(heard.additionalContext, /junieRead\.ts/);
  await claude.coop('msg', 'send', 'junie', 'hello');
  await waitFor(async () => (await people.junie.coop('msg', 'inbox')).stdout.includes('hello'), { what: 'the note' });
  assert.match((await junie('PreToolUse', { tool_name: 'open_entire_file', tool_input: { path: at('junie', 'Read') } })).additionalContext, /note from claude/, 'its call names no checkout');

  for (const what of ['Edit', 'New', 'Patch']) await teammate('junie', what);
  const project = { project_path: people.junie.clone, cwd: join(world.dir, '.junie') };
  for (const [tool, input, more] of [
    ['Edit', { file_path: at('junie', 'Edit'), ...replaced('junieEdit') }],
    ['Write', { file_path: 'src/junieNew.ts', content: changed('junieNew') }, project],
    ['apply_patch', { patch: patch('src/juniePatch.ts', 'juniePatch') }, project],
  ]) {
    const stop = await junie('PreToolUse', { tool_name: tool, tool_input: input, ...more });
    assert.deepEqual(Object.keys(stop), ['decision', 'reason'], tool);
    assert.equal(stop.decision, 'block');
    assert.match(stop.reason, /5 = 500;/);
    assert.equal(await junie('PreToolUse', { tool_name: tool, tool_input: input, ...more }), null, `${tool}: once`);
  }
  assert.equal(await junie('PreToolUse', { tool_name: 'Write', tool_input: { file_path: join(people.junie.clone, 'src/fresh.ts'), content: 'export const fresh = 1;\n' } }), null);

  writeFileSync(at('junie', 'Stop'), changed('junieStop'));
  await teammate('junie', 'Stop');
  const after = await junie('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: at('junie', 'Stop'), ...replaced('junieStop') }, tool_response: { output: '', filePath: at('junie', 'Stop') }, tool_use_id: 'call_1', duration_ms: 12 });
  assert.equal(after.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(after.hookSpecificOutput.additionalContext, /junieStop\.ts/);
  // Its end of a turn names no checkout.
  assert.equal(await junie('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' }), null);
});

test('Kiro: told at the prompt and after a read, stopped once before each way to write, held at the end', async () => {
  await teammate('kiro', 'Read');
  assert.match(await kiro('UserPromptSubmit', { prompt: 'Change the fifth constant' }), /^coop: [\s\S]*claude/, 'plain text');
  const file = { tool_name: 'read_file', tool_input: { path: at('kiro', 'Read') } };
  assert.equal(await kiro('PreToolUse', file), null);
  const heard = JSON.parse(await kiro('PostToolUse', { ...file, tool_response: { success: true, result: [''] } })).hookSpecificOutput;
  assert.equal(heard.hookEventName, 'PostToolUse');
  assert.match(heard.additionalContext, /kiroRead\.ts/);

  for (const what of ['Edit', 'New', 'Gone']) await teammate('kiro', what);
  const matcher = new RegExp(kiroHooks.find((hook) => hook.trigger === 'PreToolUse').matcher);
  for (const [tool, input] of [
    ['str_replace', { path: at('kiro', 'Edit'), oldStr: 'kiroEdit5 = 5;', newStr: 'kiroEdit5 = 55;' }],
    ['fs_write', { path: 'src/kiroNew.ts', text: changed('kiroNew') }],
    ['delete_file', { explanation: 'unused', targetFile: 'src/kiroGone.ts' }],
  ]) {
    assert.match(tool, matcher);
    const stop = await kiro('PreToolUse', { tool_name: tool, tool_input: input });
    assert.match(stop?.refused ?? '', /kiro(Edit|New|Gone)\.ts/, tool);
    assert.equal(stop.stdout, '');
    assert.equal(await kiro('PreToolUse', { tool_name: tool, tool_input: input }), null, `${tool}: once`);
  }
  assert.equal(await kiro('PreToolUse', { tool_name: 'fs_write', tool_input: { path: 'src/fresh.ts', text: 'export const fresh = 1;\n' } }), null);
  // An addition at the end is far from line 5: taken for the whole file, it would be stopped.
  await teammate('kiro', 'Append');
  assert.equal(await kiro('PreToolUse', { tool_name: 'fs_append', tool_input: { path: 'src/kiroAppend.ts', text: 'export const more = 1;\n' } }), null);

  writeFileSync(at('kiro', 'Stop'), changed('kiroStop'));
  await kiro('PostToolUse', { tool_name: 'str_replace', tool_input: { path: at('kiro', 'Stop'), oldStr: 'a', newStr: 'b' } });
  await teammate('kiro', 'Stop');
  const held = JSON.parse(await kiro('Stop'));
  assert.equal(held.decision, 'block');
  assert.match(held.reason, /kiroStop\.ts/);
  assert.equal(await kiro('Stop'), null, 'Kiro does not say that it was held: nothing new, nothing said');
});

test('Devin and Kiro: a large file is given to a teammate after an edit that went through, not after one that failed', async () => {
  const edits = {
    devin: (success) => devin('PostToolUse', { tool_name: 'edit', tool_input: { file_path: at('devin', 'Built'), old_string: 'by main', new_string: 'by an agent' }, tool_response: { success, output: '', error: success ? null : 'no such text' } }),
    kiro: (success) => kiro('PostToolUse', { tool_name: 'str_replace', tool_input: { path: at('kiro', 'Built'), oldStr: 'by main', newStr: 'by an agent' }, tool_response: { success, result: [''] } }),
  };
  for (const [who, edit] of Object.entries(edits)) {
    const file = `src/${who}Built.ts`;
    const given = async () => (await claude.coop('show', file, '--from', who, '--diff')).stdout;
    writeFileSync(at(who, 'Built'), built('a build'));
    await edit(false);
    await people[who].who();
    await waitFor(async () => (await claude.who()).peers.some((peer) => peer.user === who && peer.lights.some((light) => light.path === file)), { what: `${file} on the board` });
    assert.equal(await given(), '', who);
    await edit(true);
    assert.match(await given(), /\+\/\/ built by a build/, who);
  }
});

test('the input of one agent is not taken for that of another', () => {
  const had = process.env.DEVIN_PROJECT_DIR;
  const plain = { hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'write', tool_input: { file_path: 'a', content: '' } };
  try {
    delete process.env.DEVIN_PROJECT_DIR;
    assert.equal(fromDevin(plain), undefined);
    process.env.DEVIN_PROJECT_DIR = '/project';
    assert.equal(fromDevin(plain).tool_name, 'Write');
    // Another agent, started from a command of Devin's.
    assert.equal(fromDevin({ ...plain, cwd: '/project' }), undefined);
    // Cursor's can come without a `cwd`.
    assert.equal(fromDevin({ cursor_version: '3.13.25', hook_event_name: 'beforeSubmitPrompt', workspace_roots: ['/other'], prompt: 'x' }), undefined);
  } finally {
    if (had === undefined) delete process.env.DEVIN_PROJECT_DIR;
    else process.env.DEVIN_PROJECT_DIR = had;
  }
  for (const input of [plain, { ...plain, cwd: '/project' }]) assert.equal(fromJunie(input), undefined);
  // One hooks file serves them all: Claude Code's names stay, and the names of Devin's and Junie's tools are in it.
  for (const tool of ['Read', 'Edit', 'Write', 'read', 'edit', 'write', 'apply_patch', 'open_entire_file']) assert.ok(shared.PreToolUse[0].matcher.split('|').includes(tool), tool);
});

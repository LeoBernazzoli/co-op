// Cline on the same board as Claude Code, without a model: the plugin is found by the entry in package.json, as Cline
// finds one in a folder of its plugins, and driven by a stand-in for its host that does what Cline's CLI 3.0.77 does
// (github.com/cline/cline, tag cli-v3.0.77: sdk/packages/agents/src/agent-runtime.ts, sdk/packages/core/src/extensions/plugin
// and runtime/host). The tools' arguments are those of sdk/packages/core/src/extensions/tools/schemas.ts.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fromCline } from '../packages/daemon/src/translate.ts';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'cline-token';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const lines = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const FILES = Object.fromEntries(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((name) => [`src/${name}.ts`, lines(name)]));
for (const name of ['nine', 'ten']) FILES[`src/${name}.ts`] = FILES[`pkg/src/${name}.ts`] = lines(name);

let world;
let relay;
let claude;
let cline;
let host;
let sessions = 0;

/** A session of Cline with the plugin loaded: what it does, and what its agent is told. */
async function startCline(cwd) {
  const [{ paths, capabilities }] = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).cline.plugins;
  const { default: plugin } = await import(`${pathToFileURL(join(ROOT, paths[0])).href}?session=${++sessions}`);
  assert.deepEqual(plugin.manifest.capabilities, capabilities);
  const messages = [];
  const rules = [];
  const steered = [];
  const cleanups = [];
  const emitEvent = (name, { prompt }) => steered.push([name, prompt]);
  await plugin.setup({ registerRule: (rule) => rules.push(rule) }, { cwd, session: { sessionId: `sess-${sessions}` }, emitEvent, onDispose: (cleanup) => cleanups.push(cleanup) });
  const user = (text, metadata) => messages.push({ role: 'user', content: [{ type: 'text', text }], metadata });
  const snapshot = (parentAgentId) => ({ agentId: 'agent', parentAgentId, messages });
  /** Whatever crosses to the plugin's own thread is a copy. */
  const hook = (name, context) => plugin.hooks[name](structuredClone(context));
  return {
    rules,
    steered,
    close: () => Promise.all(cleanups.map((cleanup) => cleanup())),
    async prompt(text, parentAgentId) {
      user(`<user_input mode="act">${text}</user_input>`);
      const told = (await hook('beforeRun', { snapshot: snapshot(parentAgentId) }))?.appendContext ?? '';
      if (told) user(told, { displayRole: 'system' });
      return told;
    },
    /** One tool call: `stopped`, or what its agent is told with the result once `apply` has run. */
    async call(toolName, input, { apply = () => {}, parentAgentId } = {}) {
      const context = { snapshot: snapshot(parentAgentId), toolCall: { type: 'tool-call', toolCallId: 'call', toolName, input }, input };
      const first = await hook('beforeTool', context);
      assert.deepEqual(Object.keys(first ?? {}).filter((key) => !['skip', 'reason', 'appendContext'].includes(key)), [], 'no approval, and nothing that ends the run');
      if (!first?.skip) apply();
      const result = first?.skip ? { output: { error: first.reason }, isError: true } : { output: 'done' };
      const then = await hook('afterTool', { ...context, result });
      return { stopped: first?.skip ? first.reason : null, told: [first?.appendContext, then?.appendContext].filter(Boolean).join('\n') };
    },
    end: (status = 'completed', parentAgentId) => hook('afterRun', { snapshot: snapshot(parentAgentId), result: { status } }),
  };
}

const at = (file) => join(cline.clone, file);
const change = (name, n, to) => ({ path: at(`src/${name}.ts`), old_text: `${name}${n} = ${n};`, new_text: `${name}${n} = ${to};` });
const apply = ({ path, old_text, new_text }) => writeFileSync(path, readFileSync(path, 'utf8').replace(old_text, new_text));
const edit = async (name, folder = 'src') => {
  const file = `${folder}/${name}.ts`;
  const path = join(claude.clone, file);
  writeFileSync(path, readFileSync(path, 'utf8').replace(`${name}5 = 5;`, `${name}5 = 500;`));
  await claude.hook('PostToolUse', { tool: 'Edit', file });
  await waitFor(async () => (await cline.who()).peers.some((peer) => peer.lights.some((light) => light.path === file)), { what: `${file} on the board` });
};
const seenByClaude = async () => (await claude.who()).peers.find((peer) => peer.user === 'cline');

before(async () => {
  world = await makeWorld(FILES, ['claude', 'cline']);
  relay = await startRelay(world.dir, TOKEN);
  claude = developer('claude', world.clones.claude, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  cline = developer('cline', world.clones.cline, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  // The plugin's hooks run with Cline's own environment.
  Object.assign(process.env, { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: 'cline', COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '8000', COOP_CLINE_LIMIT_MS: '20000' });
  host = await startCline(cline.clone);
  await claude.hook('SessionStart');
  await waitFor(async () => (await cline.who()).connected && (await claude.who()).connected, { what: 'both to connect' });
});

after(async () => {
  await Promise.all([claude?.stop(), cline?.stop()]);
  await relay?.stop();
  world?.cleanup();
});

test('told at the prompt and after a read, stopped once before an edit that would clash, and seen by Claude Code', async () => {
  await claude.hook('UserPromptSubmit', { prompt: 'Raise the fifth constant' });
  await edit('one');
  assert.match(await host.prompt('<mode_notice>The user switched.</mode_notice>Change the fifth constant'), /claude/);
  const files = [{ path: at('src/two.ts') }, { path: at('src/one.ts'), start_line: 1, end_line: null }];
  assert.match((await host.call('read_files', { files })).told, /src\/one\.ts/);
  assert.equal((await host.call('read_files', { files })).told, '', 'each note is told once');

  const input = change('one', 5, 55);
  assert.match((await host.call('editor', input)).stopped, /stop before editing src\/one\.ts[\s\S]*one5 = 500;/);
  assert.equal((await host.call('editor', input, { apply: () => apply(input) })).stopped, null, 'the same edit goes through at the first retry');
  await waitFor(async () => (await seenByClaude())?.lights.some((light) => light.path === 'src/one.ts'), { what: "Cline's change on Claude Code's board" });
  const seen = JSON.stringify(await seenByClaude());
  assert.match(seen, /Change the fifth constant/);
  assert.doesNotMatch(seen, /user_input|mode_notice/);
});

test('every way Cline has to write a file is checked', async () => {
  for (const name of ['two', 'three', 'four', 'five']) await edit(name);
  const patch = (name) => ['*** Begin Patch', `*** Update File: src/${name}.ts`, '@@', `-export const ${name}5 = 5;`, `+export const ${name}5 = 55;`, '*** End Patch'].join('\n');
  assert.match((await host.call('apply_patch', { input: patch('two') })).stopped, /two5 = 500;/);
  assert.equal((await host.call('apply_patch', { input: patch('two') })).stopped, null, 'once');
  assert.match((await host.call('apply_patch', patch('three'))).stopped, /three5 = 500;/);
  // Before line 6, which is the one claude changed.
  assert.match((await host.call('editor', { path: at('src/four.ts'), old_text: null, new_text: 'export const between = 1;', insert_line: 6 })).stopped, /four5 = 500;/);
  assert.match((await host.call('editor', { path: 'src/five.ts', new_text: lines('five').replace('five5 = 5;', 'five5 = 55;') })).stopped, /five5 = 500;/);
  assert.equal((await host.call('editor', { path: at('src/new.ts'), new_text: 'export const fresh = 1;\n' })).stopped, null);
});

test('in a session of a subfolder, a relative path is of that folder', async () => {
  await edit('nine', 'pkg/src');
  await edit('ten');
  const session = await startCline(join(cline.clone, 'pkg'));
  const input = (name) => ({ path: `src/${name}.ts`, old_text: `${name}5 = 5;`, new_text: `${name}5 = 55;` });
  assert.match((await session.call('editor', input('nine'))).stopped ?? '', /stop before editing pkg\/src\/nine\.ts/);
  assert.equal((await session.call('editor', input('ten'))).stopped, null, 'the file of that name at the root is another one');
  await session.close();
});

test('a patch only Cline can read is stopped too, by the files it names', async () => {
  await edit('eight');
  const lines = ['-export const eight5 = 5;', '+export const eight5 = 55;'];
  const update = ['*** Update File: src/eight.ts', '@@', ...lines];
  const whole = ['*** Begin Patch', ...update, '*** End Patch'];
  const patches = {
    plain: whole,
    'a marker that is no line of the file': ['*** Begin Patch', '*** Update File: src/eight.ts', '@@ the fifth constant', ...lines, '*** End Patch'],
    'no begin and end': update,
    'a shell command': ['apply_patch <<"EOF"', ...whole, 'EOF'],
    'a code fence': ['```', ...whole, '```'],
    'a move alone': ['*** Begin Patch', '*** Update File: src/eight.ts', '*** Move to: src/moved.ts', '*** End Patch'],
  };
  for (const [name, patch] of Object.entries(patches)) {
    // A session each: a stop that is a guess comes once per file.
    const session = await startCline(cline.clone);
    assert.match((await session.call('apply_patch', { input: patch.join('\n') })).stopped ?? '', /stop before editing src\/eight\.ts/, name);
    await session.close();
  }
});

test('a subagent works for the session that started it, and its prompt is not taken for the user', async () => {
  assert.equal(await host.prompt('You are a subagent', 'agent'), '');
  await host.end('completed', 'agent');
  assert.doesNotMatch(JSON.stringify(await seenByClaude()), /You are a subagent/);
});

test('the end of a turn is held once, and not when it was interrupted', async () => {
  const input = change('six', 5, 55);
  await host.prompt('Change the sixth file');
  assert.equal((await host.call('editor', input, { apply: () => apply(input) })).stopped, null);
  await edit('six');
  await host.end('aborted');
  await host.end();
  const [[event, prompt]] = await waitFor(() => (host.steered.length ? host.steered : null), { what: 'the hold' });
  assert.equal(event, 'steer_message');
  assert.match(prompt, /src\/six\.ts/);
  // It comes back as a prompt.
  await host.prompt(prompt);
  assert.match(JSON.stringify(await seenByClaude()), /Change the sixth file/);
  await host.end();
  await new Promise((done) => setTimeout(done, 1500));
  assert.equal(host.steered.length, 1);
});

test('the agent is told where the board is explained and where the command is', () => {
  const [{ content }] = host.rules;
  const [, skill, command] = /read (.+SKILL\.md)\. .* it is (.+)\.$/.exec(content);
  assert.match(readFileSync(skill, 'utf8'), /# The coop board/);
  assert.match(readFileSync(command, 'utf8'), /coop\.mjs/);
});

test("Cline's arguments become Claude Code's", () => {
  const path = join(world.dir, 'crlf.txt');
  writeFileSync(path, 'a\r\nb\r\n');
  const as = (tool_name, tool_input, hook_event_name = 'PreToolUse') => {
    const call = fromCline({ agent: 'cline', hook_event_name, cwd: world.dir, tool_name, tool_input });
    return [call.tool_name, call.tool_input];
  };
  assert.deepEqual(as('editor', { path, new_text: 'x\r', insert_line: 2 }), ['Write', { file_path: path, content: 'a\r\nx\r\nb\r\n' }]);
  assert.deepEqual(as('editor', { path, new_text: 'x', insert_line: 2 }, 'PostToolUse'), ['Write', { file_path: path, content: undefined }]);
  assert.deepEqual(as('editor', { path: 'no', new_text: 'x', insert_line: 2 }), ['editor', { path: 'no', new_text: 'x', insert_line: 2 }]);
  assert.deepEqual(as('run_commands', { commands: ['ls'] }), ['run_commands', { commands: ['ls'] }]);
  const claudes = { hook_event_name: 'PreToolUse', tool_name: 'Edit' };
  assert.equal(fromCline(claudes), claudes);
});

test('without Node.js, with a program that says nonsense, or with one that hangs, every call goes through in time', async () => {
  await edit('seven');
  const had = process.env.PATH;
  const empty = mkdtempSync(join(world.dir, 'empty-'));
  const input = change('seven', 5, 55);
  try {
    process.env.PATH = empty;
    process.env.COOP_CLINE_LIMIT_MS = '';
    const alone = await startCline(cline.clone);
    assert.equal(await alone.prompt('Go on'), '');
    assert.deepEqual(await alone.call('editor', input), { stopped: null, told: '' });
    await alone.end();
    if (process.platform === 'win32') return;
    writeFileSync(join(empty, 'node'), '#!/bin/sh\necho nonsense\n', { mode: 0o755 });
    assert.deepEqual(await alone.call('editor', input), { stopped: null, told: '' });
    writeFileSync(join(empty, 'node'), '#!/bin/sh\nexec /bin/sleep 4\n', { mode: 0o755 });
    const from = Date.now();
    assert.equal(await alone.prompt('Go on'), '');
    assert.ok(Date.now() - from < 3000, 'Cline waits 3 seconds');
  } finally {
    process.env.PATH = had;
    process.env.COOP_CLINE_LIMIT_MS = '20000';
  }
});

test('settings come from the file, what the person must know goes through the agent, and a session that ends leaves the board', async () => {
  await cline.stop();
  const home = mkdtempSync(join(world.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, COOP_SERVER: '', COOP_TOKEN: '', COOP_USER: '', COOP_SHARE_CODE: '' });
  const write = (token) => writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ server_url: relay.url, team_token: token, display_name: 'from-file' }));
  write('');
  const second = await startCline(cline.clone);
  assert.match(await waitFor(() => second.prompt('Go on'), { what: 'the missing token to be said' }), /Tell your user: co-op is not connected/);
  await second.close();
  write(TOKEN);
  const third = await startCline(cline.clone);
  await third.prompt('Paint the shed');
  await waitFor(async () => ((board) => board.connected && board.user === 'from-file')(await cline.who()), { what: 'the file to connect it' });
  const shown = async () => JSON.stringify((await claude.who()).peers).includes('Paint the shed');
  await waitFor(shown, { what: 'the task on the board' });
  await third.close();
  await waitFor(async () => !(await shown()), { what: 'the task to go' });
});

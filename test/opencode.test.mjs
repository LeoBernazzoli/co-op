// OpenCode on the same board as Claude Code, without a model: the plugin is found the way OpenCode finds one in a
// folder of its `plugins` directory, and driven by a stand-in for its host that does what OpenCode 2.6.7 does
// (github.com/anomalyco/opencode, tag v2.6.7: packages/plugin/src/host.ts and promise/adapter.ts,
// packages/core/src/tool.ts, session/prompt.ts and session/runner/llm.ts). The tools' arguments are those of
// packages/core/src/tool/plugin.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fromOpenCode, translate } from '../packages/daemon/src/translate.ts';
import { COOP, developer, makeWorld, run, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'opencode-token';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const lines = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const FILES = Object.fromEntries(['one', 'two', 'three', 'four', 'five', 'six'].map((name) => [`src/${name}.ts`, lines(name)]));
// With a space at the end of two lines, which an agent leaves out.
FILES['src/seven.ts'] = lines('seven').replace(/(seven[49] = \d;)/g, '$1 ');

let world;
let relay;
let claude;
let opencode;
let host;

/** OpenCode with the plugin loaded: what a session does, and what its model is told. */
async function startOpenCode(directory) {
  const { default: plugin } = await import(pathToFileURL(createRequire(join(ROOT, 'package.json')).resolve('coop')).href);
  assert.equal(typeof plugin.id, 'string');
  const hooks = {};
  const parents = {};
  const inbox = [];
  const skills = [];
  const on = (domain) => async (name, callback) => void (hooks[`${domain}.${name}`] = callback);
  await plugin.setup({
    location: { directory },
    session: { hook: on('session'), get: async ({ sessionID }) => ({ id: sessionID, parentID: parents[sessionID] }), synthetic: async (message) => void inbox.push(message) },
    tool: { hook: on('tool') },
    shell: { hook: on('shell') },
    skill: { transform: async (edit) => edit({ add: (skill) => skills.push(skill) }) },
  });
  const step = async (sessionID) => {
    const event = { sessionID, first: false, messages: [] };
    await hooks['session.experimental.step'](event);
    return event.messages.map((message) => message.text).join('\n');
  };
  return {
    skills,
    parents,
    step,
    async prompt(text, sessionID = 'main') {
      await hooks['session.prompt']({ sessionID, messageID: 'message', prompt: { text }, delivery: 'steer' });
      return step(sessionID);
    },
    /** One tool call: what stopped it, or null once `apply` has run. */
    async call(tool, input, { apply = () => {}, sessionID = 'main', codemode = false } = {}) {
      const event = { tool, input, sessionID, codemode, agent: 'build', messageID: 'message', id: 'call' };
      try {
        await hooks['tool.execute.before'](event);
      } catch (error) {
        return error.message; // OpenCode makes it the call's error; `execute.after` does not run.
      }
      apply();
      await hooks['tool.execute.after']({ ...event, status: 'completed', result: { content: 'done' } });
      return null;
    },
    async idle(sessionID = 'main', background = []) {
      await hooks['session.experimental.idle']({ sessionID, background });
      return inbox.splice(0);
    },
    async shell(env) {
      await hooks['shell.create.before']({ command: 'coop who', cwd: directory, timeout: 0, shell: 'sh', env });
      return env;
    },
  };
}

const at = (file) => join(opencode.clone, file);
const change = (name, n, to) => ({ path: `src/${name}.ts`, oldString: `${name}${n} = ${n};`, newString: `${name}${n} = ${to};` });
const apply = ({ path, oldString, newString }) => writeFileSync(at(path), readFileSync(at(path), 'utf8').replace(oldString, newString));
const edit = async (name) => {
  const path = join(claude.clone, `src/${name}.ts`);
  writeFileSync(path, readFileSync(path, 'utf8').replace(`${name}5 = 5;`, `${name}5 = 500;`));
  await claude.hook('PostToolUse', { tool: 'Edit', file: `src/${name}.ts` });
  await waitFor(async () => (await opencode.who()).peers.some((peer) => peer.lights.some((light) => light.path === `src/${name}.ts`)), { what: `${name} on the board` });
};
const seenByClaude = async () => (await claude.who()).peers.find((peer) => peer.user === 'opencode');

before(async () => {
  world = await makeWorld(FILES, ['claude', 'opencode']);
  relay = await startRelay(world.dir, TOKEN);
  claude = developer('claude', world.clones.claude, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  opencode = developer('opencode', world.clones.opencode, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  // The plugin's hooks run with OpenCode's own environment.
  Object.assign(process.env, { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: 'opencode', COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '8000' });
  host = await startOpenCode(opencode.clone);
  await claude.hook('SessionStart');
  await host.prompt('Look around', 'earlier');
  await waitFor(async () => (await opencode.who()).connected && (await claude.who()).connected, { what: 'both to connect' });
});

after(async () => {
  await Promise.all([claude?.stop(), opencode?.stop()]);
  await relay?.stop();
  world?.cleanup();
});

test('told at the prompt and after a read, stopped once before an edit that would clash, and seen by Claude Code', async () => {
  await claude.hook('UserPromptSubmit', { prompt: 'Raise the fifth constant' });
  await edit('one');
  assert.match(await host.prompt('Change the fifth constant'), /claude/);
  assert.equal(await host.call('read', { path: 'src/one.ts' }), null);
  assert.match(await host.step('main'), /src\/one\.ts/);
  assert.equal(await host.step('main'), '', 'each note is told once');

  const input = change('one', 5, 55);
  assert.match(await host.call('edit', input), /stop before editing src\/one\.ts[\s\S]*one5 = 500;/);
  assert.equal(await host.call('edit', input, { apply: () => apply(input) }), null, 'the same edit goes through at the first retry');
  await waitFor(async () => (await seenByClaude())?.lights.some((light) => light.path === 'src/one.ts'), { what: "OpenCode's change on Claude Code's board" });
  assert.match(JSON.stringify(await seenByClaude()), /Change the fifth constant/);
});

test('every way OpenCode has to write a file is checked, in Code Mode too', async () => {
  for (const name of ['two', 'three', 'four']) await edit(name);
  const patchText = ['*** Begin Patch', '*** Update File: src/two.ts', '@@', '-export const two5 = 5;', '+export const two5 = 55;', '*** End Patch'].join('\n');
  assert.match(await host.call('patch', { patchText }), /two5 = 500;/);
  assert.equal(await host.call('patch', { patchText }), null, 'once');
  assert.match(await host.call('patch', { patchText: `cat <<'EOF'\n${patchText.replace('= 55;', '= 56;')}\nEOF` }), /two5 = 500;/, 'in a heredoc');
  assert.match(await host.call('write', { path: at('src/three.ts'), content: lines('three').replace('three5 = 5;', 'three5 = 55;') }), /three5 = 500;/);
  await host.step('main');
  assert.match(await host.call('edit', change('four', 5, 55), { codemode: true }), /four5 = 500;/);
  assert.match(await host.step('main'), /four5 = 500;/, 'the script may have swallowed the error');
  assert.equal(await host.call('write', { path: 'src/new.ts', content: 'export const fresh = 1;\n' }), null);
});

test('a subagent works for the session that started it, and its task list and prompt are not taken for the user', async () => {
  host.parents.child = 'main';
  await host.prompt('You are a subagent spawned by another session.', 'child');
  await host.call('todowrite', { todos: [{ content: 'Raise it', status: 'in_progress' }, { content: 'Dropped', status: 'cancelled' }] });
  assert.deepEqual(await host.idle('child'), []);
  const peer = await waitFor(async () => ((board) => (board.plans.length ? board : null))(await claude.who()), { what: 'the task list' });
  assert.deepEqual(peer.plans[0].tasks.map((task) => task.text), ['Raise it']);
  assert.doesNotMatch(JSON.stringify(await seenByClaude()), /You are a subagent/);
});

test('the end of a turn is held once', async () => {
  const input = change('five', 5, 55);
  assert.equal(await host.call('edit', input, { apply: () => apply(input) }), null);
  await host.step('main');
  await edit('five');
  assert.deepEqual(await host.idle('main', [{ kind: 'subagent', sessionID: 'main', childSessionID: 'child' }]), [], 'not while a subagent works');
  const [held, ...more] = await host.idle();
  assert.match(held.text, /src\/five\.ts/);
  assert.equal(held.sessionID, 'main');
  assert.deepEqual(more, []);
  assert.deepEqual(await host.idle(), []);
});

test("the coop command and the skill are there, and another machine's shell is left alone", async () => {
  assert.equal((await host.shell({ Path: 'first' })).Path, `first${delimiter}${join(ROOT, 'plugin', 'bin')}`);
  assert.deepEqual(await host.shell({}), {});
  const [skill] = host.skills;
  assert.match(skill.description, /^The board shared/);
  assert.match(skill.content, /^\s*# The coop board/);
});

test("OpenCode's arguments become Claude Code's", () => {
  const as = (tool_name, tool_input) => {
    const call = fromOpenCode({ agent: 'opencode', cwd: world.dir, tool_name, tool_input });
    return [call.tool_name, call.tool_input];
  };
  assert.deepEqual(as('edit', { path: 'a.ts', oldString: 'a', newString: '', replaceAll: true }), ['Edit', { file_path: join(world.dir, 'a.ts'), old_string: 'a', new_string: '', replace_all: true }]);
  assert.deepEqual(as('shell', { command: 'ls' }), ['shell', { command: 'ls' }]);
  assert.doesNotMatch(as('read', { path: '~/a.ts' })[1].file_path, /~/);
  const claudes = { hook_event_name: 'PreToolUse', tool_name: 'Edit' };
  assert.equal(fromOpenCode(claudes), claudes);
});

test('an edit whose old text differs in quotes, dashes, spaces or line ends is judged by the lines it changes (#861)', async () => {
  const folder = mkdtempSync(join(world.dir, 'loose-'));
  const old = (text, oldString, { event = 'PreToolUse', replaceAll } = {}) => {
    writeFileSync(join(folder, 'a.ts'), text);
    return fromOpenCode({ agent: 'opencode', hook_event_name: event, cwd: folder, tool_name: 'edit', tool_input: { path: 'a.ts', oldString, newString: 'x', replaceAll } }).tool_input.old_string;
  };
  const text = 'const a = 1; \nconst b = \u20182\u2019;\nconst c = "3\u20134";\nconst\u00a0d = 5;\n';
  for (const [asked, found] of [
    ['const a = 1; \n', 'const a = 1; \n'],
    ["b = '2';", 'b = \u20182\u2019;'],
    ['c = "3-4";\nconst d', 'c = "3\u20134";\nconst\u00a0d'],
    ['const a = 1;\nconst b', 'const a = 1;\nconst b'],
    ["const a = 1;\nconst b = '2';", 'const a = 1; \nconst b = \u20182\u2019;'],
    ["const a = 1;\nconst b = '2';\n", 'const a = 1; \nconst b = \u20182\u2019;\n'],
    ['const d = 5;  ', 'const\u00a0d = 5;'],
    [' const a = 1;\nconst b', ' const a = 1;\nconst b'],
  ]) {
    assert.equal(old(text, asked), found, asked);
    assert.equal(old(text.replaceAll('\n', '\r\n'), asked), found, `${asked}, in a file with CRLF`);
  }
  assert.equal(old("b = \u20182\u2019;\nb = '2';\n", "b = '2';"), "b = '2';", 'the exact text, also after a looser match');
  assert.equal(old('a = 1;', 'a = 1; \n'), 'a = 1; \n', 'no line end to replace');
  assert.equal(old('b = \u20182\u2019;\n', "  b = '2';"), "  b = '2';", 'other spaces at the start: OpenCode does not find it');
  // What is found has to be the only such place, or the wrong lines would be judged.
  assert.equal(old('b = \u20182\u2019;\nb = \u20182\u2019;\n', "b = '2';"), "b = '2';", 'twice, which OpenCode refuses');
  assert.equal(old('b = \u20182\u2019;\nb = \u20182\u2019;\n', "b = '2';", { replaceAll: true }), 'b = \u20182\u2019;');
  assert.equal(old('b = \u20182\u2019;\nb = \u201b2\u2019;\n', "b = '2';", { replaceAll: true }), "b = '2';", 'two spellings');
  assert.equal(old('max = 1;\nx = 1;\n', 'x = 1;  '), 'x = 1;  ', 'also within another line');
  assert.equal(old(text, "b = '2';", { event: 'PostToolUse' }), "b = '2';");

  await edit('seven');
  const pair = (n, to) => ({ path: 'src/seven.ts', oldString: `seven${n} = ${n};\nexport const seven${n + 1} = ${n + 1};`, newString: `seven${n} = ${n};\nexport const seven${n + 1} = ${to};` });
  const whole = (input) => ({ ...input, oldString: `export const ${input.oldString}`, newString: `export const ${input.newString}` });
  assert.equal(await host.call('edit', whole(pair(9, 99))), null, 'away from their change it goes through');
  assert.match(await host.call('edit', whole(pair(4, 55))), /stop before editing src\/seven\.ts[\s\S]*seven5 = 500;/);
});

test('a patch in a heredoc is read as the patch without it (#786)', () => {
  const read = (patchText) => translate(fromOpenCode({ agent: 'opencode', hook_event_name: 'PreToolUse', cwd: world.dir, tool_name: 'patch', tool_input: { patchText } }), world.dir);
  const patch = ['*** Begin Patch', '*** Add File: a.ts', '+export const a = 1;', '+EOF', '*** End Patch'].join('\n');
  const plain = read(patch);
  assert.equal(plain.length, 1);
  for (const [first, last] of [['<<EOF', 'EOF'], ["<<'EOF'", 'EOF'], ["cat <<'EOF'", 'EOF'], ['cat <<EOF', 'EOF'], ['<<PATCH', 'PATCH'], ['<<"END"', 'END']]) {
    assert.deepEqual(read(`${first}\n${patch}\n${last}\n`), plain, first);
    assert.deepEqual(read(`${first}\n${patch}\n${last}`.replaceAll('\n', '\r\n')), plain, `${first}, with CRLF`);
  }
  for (const [first, last] of [["cat <<'EOF'", 'END'], ['<<PATCH', 'EOF'], ['<<PATCH', 'A PATCH'], ['<<"END\'', 'END'], ['tee <<EOF', 'EOF'], ['cat <<EOF', '']]) {
    assert.deepEqual(read(`${first}\n${patch}\n${last}`), [], `${first} ... ${last}`);
  }
});

test('without Node.js, or with a program that says nonsense, every call goes through', async () => {
  await edit('six');
  const had = process.env.PATH;
  const empty = mkdtempSync(join(world.dir, 'empty-'));
  try {
    process.env.PATH = empty;
    const alone = await startOpenCode(opencode.clone);
    assert.equal(await alone.prompt('Go on'), '');
    assert.equal(await alone.call('edit', change('six', 5, 55)), null);
    assert.deepEqual(await alone.idle(), []);
    if (process.platform === 'win32') return;
    writeFileSync(join(empty, 'node'), '#!/bin/sh\necho nonsense\n', { mode: 0o755 });
    assert.equal(await alone.call('edit', change('six', 5, 55)), null);
  } finally {
    process.env.PATH = had;
  }
});

test('settings come from the file, and what the person must know goes through the agent', async () => {
  await opencode.stop();
  const home = mkdtempSync(join(world.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  const none = { HOME: home, USERPROFILE: home, COOP_SERVER: '', COOP_TOKEN: '', COOP_USER: '', COOP_SHARE_CODE: '' };
  Object.assign(process.env, none);
  const write = (token) => writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ server_url: relay.url, team_token: token, display_name: 'from-file' }));
  write('');
  assert.match(await waitFor(() => host.prompt('Go on', 'second'), { what: 'the missing token to be said' }), /Tell your user: co-op is not connected/);
  assert.match((await run(process.execPath, [COOP, 'status'], { cwd: opencode.clone, env: { ...none, OPENCODE: '1' } })).stdout, /set team_token in ~\/\.coop\/config\.json, then start a new OpenCode session/);

  write(TOKEN);
  await host.prompt('Go on', 'third');
  await waitFor(async () => ((board) => board.connected && board.user === 'from-file')(await opencode.who()), { what: 'the file to connect it' });
});

// Amp on the same board as Claude Code, without a model: the plugin is loaded as Amp loads a folder of its plugins,
// by its index.js, and driven by a stand-in for its host that keeps to the types of @ampcode/plugin
// 0.0.0-20261223001123-g3ee218a. The tools' arguments and results are those of @sourcegraph/amp 0.0.1778776529-gd8209f.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'amp-token';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const lines = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};\n`).join('');
const FILES = Object.fromEntries(['one', 'two', 'three', 'four', 'five'].map((name) => [`src/${name}.ts`, lines(name)]));

let world;
let relay;
let claude;
let amp;
let host;

/** Amp with the plugin loaded: what a thread does, and what its agent is told. */
async function startAmp(directory) {
  const { default: plugin } = await import(pathToFileURL(join(ROOT, 'index.js')).href);
  const handlers = {};
  const skills = [];
  await plugin({
    on: (event, handler) => void (handlers[event] = handler),
    system: { workspaceRoot: pathToFileURL(directory).href },
    helpers: { filePathFromURI: fileURLToPath },
    registerSkill: async ({ path }) => void skills.push(path),
  });
  return {
    skills,
    async prompt(message, id = 'T-main') {
      return (await handlers['agent.start']({ thread: { id }, message, id: 'M-1' })).message?.content ?? '';
    },
    /** One tool call: `stopped`, or the output its agent reads once `apply` has run. */
    async call(tool, input, { apply = () => {}, output = 'done', status = 'done', id = 'T-main' } = {}) {
      const event = { thread: { id }, toolUseID: 'toolu_1', tool, input };
      const said = await handlers['tool.call'](event);
      if (said.action === 'reject-and-continue') return { stopped: said.message };
      assert.deepEqual(said, { action: 'allow' });
      apply();
      return { output: (await handlers['tool.result']({ ...event, status, output }))?.output ?? output };
    },
    end: (status = 'done', id = 'T-main') => handlers['agent.end']({ thread: { id }, message: '', id: 'M-1', status, messages: [] }),
  };
}

const at = (file) => join(amp.clone, file);
const change = (name, n, to) => ({ path: at(`src/${name}.ts`), old_str: `${name}${n} = ${n};`, new_str: `${name}${n} = ${to};` });
const apply = ({ path, old_str, new_str }) => writeFileSync(path, readFileSync(path, 'utf8').replace(old_str, new_str));
const edit = async (name) => {
  const path = join(claude.clone, `src/${name}.ts`);
  writeFileSync(path, readFileSync(path, 'utf8').replace(`${name}5 = 5;`, `${name}5 = 500;`));
  await claude.hook('PostToolUse', { tool: 'Edit', file: `src/${name}.ts` });
  await waitFor(async () => (await amp.who()).peers.some((peer) => peer.lights.some((light) => light.path === `src/${name}.ts`)), { what: `${name} on the board` });
};
const seenByClaude = async () => (await claude.who()).peers.find((peer) => peer.user === 'amp');

before(async () => {
  world = await makeWorld(FILES, ['claude', 'amp']);
  relay = await startRelay(world.dir, TOKEN);
  claude = developer('claude', world.clones.claude, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  amp = developer('amp', world.clones.amp, relay, TOKEN, { COOP_SHARE_CODE: 'true' });
  // The plugin's hooks run with Amp's own environment.
  Object.assign(process.env, { COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: 'amp', COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '3500' });
  host = await startAmp(amp.clone);
  await claude.hook('SessionStart');
  await host.prompt('Look around', 'T-earlier');
  await waitFor(async () => (await amp.who()).connected && (await claude.who()).connected, { what: 'both to connect' });
});

after(async () => {
  await Promise.all([claude?.stop(), amp?.stop()]);
  await relay?.stop();
  world?.cleanup();
});

test('told at the prompt and after a read, stopped once before an edit that would clash, and seen by Claude Code', async () => {
  await claude.hook('UserPromptSubmit', { prompt: 'Raise the fifth constant' });
  await edit('one');
  assert.match(await host.prompt('Change the fifth constant'), /claude/);
  const read = { absolutePath: at('src/one.ts'), content: '1: export const one0 = 0;' };
  const { output } = await host.call('Read', { path: at('src/one.ts') }, { output: read });
  assert.match(output.content, /^1: export const one0 = 0;\n\n[^]*src\/one\.ts/);
  assert.equal(output.absolutePath, read.absolutePath);
  assert.deepEqual(await host.call('Read', { path: at('src/one.ts') }, { output: read }), { output: read }, 'each note is told once');

  const input = change('one', 5, 55);
  assert.match((await host.call('edit_file', input)).stopped, /stop before editing src\/one\.ts[\s\S]*one5 = 500;/);
  const diff = { diff: '--- a', lineRange: [6, 6] };
  assert.deepEqual(await host.call('edit_file', input, { apply: () => apply(input), output: diff }), { output: diff }, 'the same edit goes through at the first retry');
  await waitFor(async () => (await seenByClaude())?.lights.some((light) => light.path === 'src/one.ts'), { what: "Amp's change on Claude Code's board" });
  assert.match(JSON.stringify(await seenByClaude()), /Change the fifth constant/);
});

test('every way Amp has to write a file is checked', async () => {
  for (const name of ['two', 'three']) await edit(name);
  const patchText = ['*** Begin Patch', `*** Update File: ${at('src/two.ts')}`, '@@', '-export const two5 = 5;', '+export const two5 = 55;', '*** End Patch'].join('\n');
  assert.match((await host.call('apply_patch', { patchText })).stopped, /two5 = 500;/);
  assert.equal((await host.call('apply_patch', { patchText })).stopped, undefined, 'once');
  assert.match((await host.call('create_file', { path: at('src/three.ts'), content: lines('three').replace('three5 = 5;', 'three5 = 55;') })).stopped, /three5 = 500;/);
  assert.equal((await host.call('create_file', { path: at('src/new.ts'), content: 'export const fresh = 1;\n' })).stopped, undefined);
});

test('a note waits for a result with a place for text', async () => {
  const send = (text) => claude.coop('msg', 'send', 'amp', text);
  const next = (tool, output, options) => host.call(tool, { command: 'ls' }, { output, ...options });
  await host.call('shell_command', { command: 'ls' });
  await send('mind the gap');
  await waitFor(async () => {
    const image = { absolutePath: '/a.png', isImage: true, content: 'aGk=' };
    assert.deepEqual((await next('Read', image)).output, image);
    assert.deepEqual((await next('edit_file', { diff: '--- a' })).output, { diff: '--- a' });
    assert.equal((await next('shell_command', undefined, { status: 'error' })).output, 'done');
    return /mind the gap/.test((await next('shell_command', { output: 'a.ts', exitCode: 0 })).output.output);
  }, { what: 'the note' });
});

test('the end of a turn is held once, and not when it was interrupted', async () => {
  const input = change('four', 5, 55);
  assert.equal((await host.call('edit_file', input, { apply: () => apply(input) })).stopped, undefined);
  await edit('four');
  assert.equal(await host.end('cancelled'), undefined);
  const held = await host.end();
  assert.equal(held.action, 'continue');
  assert.match(held.userMessage, /src\/four\.ts/);
  await host.prompt(held.userMessage);
  assert.doesNotMatch(JSON.stringify(await seenByClaude()), /before you finish/, 'not taken for the user');
  assert.equal(await host.end(), undefined);
});

test('the skill has the name of its folder, as Amp wants it', () => {
  const [path] = host.skills;
  assert.match(readFileSync(join(ROOT, path, 'SKILL.md'), 'utf8'), new RegExp(`^---\\nname: ${basename(path)}\\n`));
});

test('without Node.js, or with a program that says nonsense, every call goes through', async () => {
  await edit('five');
  const had = process.env.PATH;
  const empty = mkdtempSync(join(world.dir, 'empty-'));
  try {
    process.env.PATH = empty;
    const alone = await startAmp(amp.clone);
    assert.equal(await alone.prompt('Go on'), '');
    assert.deepEqual(await alone.call('edit_file', change('five', 5, 55)), { output: 'done' });
    assert.equal(await alone.end(), undefined);
    if (process.platform === 'win32') return;
    writeFileSync(join(empty, 'node'), '#!/bin/sh\necho nonsense\n', { mode: 0o755 });
    assert.deepEqual(await alone.call('edit_file', change('five', 5, 55)), { output: 'done' });
  } finally {
    process.env.PATH = had;
  }
});

test('settings come from the file, and what the person must know goes through the agent', async () => {
  await amp.stop();
  const home = mkdtempSync(join(world.dir, 'home-'));
  mkdirSync(join(home, '.coop'));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, COOP_SERVER: '', COOP_TOKEN: '', COOP_USER: '', COOP_SHARE_CODE: '' });
  const write = (token) => writeFileSync(join(home, '.coop', 'config.json'), JSON.stringify({ server_url: relay.url, team_token: token, display_name: 'from-file' }));
  write('');
  assert.match(await waitFor(() => host.prompt('Go on', 'T-second'), { what: 'the missing token to be said' }), /Tell your user: co-op is not connected/);
  write(TOKEN);
  await host.prompt('Go on', 'T-third');
  await waitFor(async () => ((board) => board.connected && board.user === 'from-file')(await amp.who()), { what: 'the file to connect it' });
});

// Three developers building on each other's work (#13): the world and the versions of the three-*.test.mjs files.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

export const TOKEN = 'three-token';
export const FLOW = 'src/flow.ts';
export const HELP = 'src/help.ts';
export const NOTE = 'src/note.ts';
export const LIST = 'src/list.ts';
export const FILES = {
  [FLOW]: 'export function flow() {\n  load()\n  check()\n  save()\n}\n',
  [HELP]: 'export const help = 1\n',
  [NOTE]: 'export const note = 1\n',
  [LIST]: 'export const list = [\n  first,\n  second,\n  third,\n  fourth,\n  fifth,\n]\n',
};
// Bob's part is most of the file: once it is on main, most of what alice made of it is there too, and her part is not.
export const text = (...lines) => lines.map((line) => `${line}\n`).join('');
export const NEW = 'src/new.ts';
export const FRESH = 'export function fresh() {\n  first()\n  second()\n}\n';
export const TWO = FILES[LIST].replace('first,', 'firstOfAll,').replace('fifth,', 'fifthOfAll,');
export const said = async (dev) => (await dev.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'true' } })).json?.hookSpecificOutput?.additionalContext ?? '';
export const BOB = 'export function flow(options) {\n  openStore(options)\n  loadEverything(options)\n  checkEverything(options)\n  sortEverything(options)\n  saveEverything(options)\n  closeStore(options)\n}\n';
export const ALICE = BOB.replace('  sortEverything(options)\n', '  sortEverything(options, byDate)\n  audit(options)\n');
export const CAROL = ALICE.replace('  audit(options)\n', '  audit(options)\n  notify(options)\n');

/** `env`: by name, what a developer's co-op runs with besides. */
export async function setup(t, names = ['alice', 'bob', 'carol'], files = FILES, env = {}) {
  const world = await makeWorld(files, names);
  const seed = join(world.dir, 'seed');
  await git(seed, 'config', 'user.name', 'Seed');
  await git(seed, 'config', 'user.email', 'seed@example.invalid');
  const relay = await startRelay(world.dir, TOKEN);
  const devs = {};
  t.after(async () => {
    for (const dev of Object.values(devs)) await dev.stop();
    await relay.stop();
    world.cleanup();
  });
  for (const [i, name] of names.entries()) {
    // Of two who wrote the same lines, the one named later is told to build on the other (#910), in every run.
    const state = join(world.clones[name], '.git', 'coop');
    mkdirSync(state);
    writeFileSync(join(state, 'client-id'), `${names.length - i}-checkout`);
    devs[name] = developer(name, world.clones[name], relay, TOKEN, { COOP_SHARE_CODE: 'true', ...env[name] });
    await devs[name].hook('SessionStart');
  }
  await waitFor(async () => (await devs.alice.who()).peers.length === names.length - 1, { what: 'everyone on the board' });

  const read = (dev, file = FLOW) => readFileSync(join(dev.clone, file), 'utf8');
  const write = async (dev, file, content) => {
    writeFileSync(join(dev.clone, file), content);
    await dev.hook('PostToolUse', { tool: 'Write', file, toolInput: { content } });
    for (const other of Object.values(devs)) {
      if (other !== dev) await waitFor(async () => (await other.who()).peers.some((p) => p.user === dev.name && p.lights.some((l) => l.path === file)), { what: `${other.name} to see ${dev.name}'s ${file}` });
    }
  };
  const adopt = async (dev, ...args) => {
    const result = await dev.coop('adopt', ...args);
    assert.equal(result.code, 0, result.stderr);
    // Everyone's board says so before the test goes on.
    const from = args.at(-1);
    for (const other of Object.values(devs)) {
      if (other === dev) continue;
      await waitFor(async () => {
        const on = (await other.who()).peers.find((p) => p.user === dev.name)?.builtOn;
        return [on, ...(on?.also ?? [])].some((item) => item?.user === from);
      }, { what: `${other.name} to know ${dev.name} builds on ${from}` });
    }
    return result.stdout;
  };
  const commit = async (dev) => {
    await git(dev.clone, 'add', '-A');
    await git(dev.clone, 'commit', '-qm', dev.name);
  };
  /** Squashed into main, as most teams do; it must merge without a conflict. Everyone fetches, or only `who`. */
  const land = async (dev, who = Object.values(devs)) => {
    await git(dev.clone, 'push', '-q', '-f', 'origin', `HEAD:feat/${dev.name}`);
    await git(seed, 'fetch', '-q', 'origin');
    await git(seed, 'merge', '--squash', `origin/feat/${dev.name}`);
    await git(seed, 'commit', '-qm', `${dev.name} (squashed)`);
    await git(seed, 'push', '-q', 'origin', 'HEAD:main');
    for (const other of who) await git(other.clone, 'fetch', '-q', 'origin');
  };
  const restack = async (dev, ...args) => {
    const result = await dev.coop('restack', ...args, '--json');
    return { code: result.code, ...JSON.parse(result.stdout) };
  };
  const onMain = (file = FLOW) => git(seed, 'show', `HEAD:${file}`);
  const stack = async (dev) => {
    const { builtOn, also } = JSON.parse((await dev.coop('stack', '--json')).stdout);
    return Object.fromEntries((builtOn ? [builtOn, ...also] : []).map((on) => [on.user, on.files.map((f) => f.path)]));
  };
  const own = async (dev) => (await dev.coop('diff')).stdout.split('\n').filter((line) => /^[+-](?![+-])/.test(line));
  return { ...devs, devs, world, relay, seed, read, write, adopt, commit, land, restack, onMain, stack, own };
}

/** Bob's change, alice's on top of it, carol's on top of hers. */
export async function chain(t) {
  const w = await setup(t);
  const { alice, bob, carol } = w;
  await w.write(bob, FLOW, BOB);
  await w.write(bob, HELP, 'export const help = 2\n');
  await w.adopt(alice, '--all', '--from', 'bob');
  await w.write(alice, FLOW, ALICE);
  return { ...w, alice, bob, carol };
}

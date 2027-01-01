// What co-op does, in one terminal, without an agent and without an account: two people change the same line, first with
// git alone, then with co-op. Only the edits and the text between the steps are scripted: git, the relay, the daemons and
// the hook, called as Claude Code calls it before an edit, are the real ones, and every line after a | is theirs.
//
//   node scripts/demo.mjs
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`co-op: Node.js 22.13 or newer is needed, and this is ${process.versions.node} (${process.execPath})`);
  process.exit(1);
}

const { styleText } = await import('node:util');
const { developer, git, makeWorld, removeTree, run, SERVER, startRelay, waitFor } = await import('../test/helpers.mjs');

const FILE = 'src/total.js';
const LINE = 'return order.price;';
const SHIPPING = 'return order.price + order.shipping;';
const DISCOUNT = 'return order.price - order.discount;';
const BOTH = 'return order.price - order.discount + order.shipping;';
/** For who watches: time to read a step before the next one. */
const PAUSE_MS = process.stdout.isTTY ? 2500 : 0;

// plugin/dist/ comes with the clone, the relay does not.
if (!existsSync(SERVER)) {
  const { code, stderr } = await run(process.execPath, [join(import.meta.dirname, 'build.mjs')]);
  if (code !== 0) {
    console.error(`${stderr}\nThe relay could not be built. Run npm install first, then this again.`);
    process.exit(1);
  }
}

// Everything is in this one folder, the home folder and the temporary files of all that runs here too: the settings of
// whoever starts this, their git's and their co-op's, are neither used nor changed.
const home = mkdtempSync(join(realpathSync(tmpdir()), 'coop-demo-'));
for (const name of Object.keys(process.env)) if (/^(COOP|CLAUDE_PLUGIN|GIT|XDG)_/i.test(name)) delete process.env[name];
Object.assign(process.env, { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, GIT_CONFIG_NOSYSTEM: '1' });

const interrupted = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => interrupted.abort());
// The terminal was closed, or `| head` has read enough: go on without it, to the cleaning up.
process.stdout.on('error', () => {});

const say = (text) => console.log(`\n${text}\n`);
/** What a program printed, or a file holds, broken between words to fit 80 columns: co-op's lines for agents are long. */
const show = (text, color = 'dim') =>
  console.log(text.trimEnd().replace(/(?!$)(.{0,74})(?:\n|$| +)/g, (_, line) => `${styleText(color, '  |')} ${line}\n`).trimEnd());
async function step(title, text) {
  await sleep(PAUSE_MS, null, { signal: interrupted.signal });
  say(`${styleText('bold', title)}\n${text}`);
}
/** `expected`: the exit code without which the text around the command would not be true. */
async function command(typed, start, { expected = 0, color } = {}) {
  console.log(`  ${styleText('bold', `$ ${typed}`)}`);
  const { code, stdout, stderr } = await start(...typed.split(' ').slice(1));
  show(stdout + stderr, color);
  if (code !== expected) throw new Error(`${typed} ended with ${code}, not with ${expected}`);
}

const read = (clone) => readFileSync(join(clone, FILE), 'utf8');
const change = (clone, from, to) => writeFileSync(join(clone, FILE), read(clone).replace(from, to));
const commit = (clone, message) => git(clone, 'commit', '--quiet', '-am', message);
const gitIn = (cwd) => (...args) => run('git', args, { cwd });
/** An agent's edit, with the hooks that Claude Code runs before and after it. Returns what co-op stopped it with, if it did. */
async function edit(dev, from, to) {
  const call = { tool: 'Edit', file: FILE, toolInput: { old_string: from, new_string: to } };
  const said = (await dev.hook('PreToolUse', call)).json?.hookSpecificOutput;
  if (said?.permissionDecision === 'deny') return said.permissionDecisionReason;
  change(dev.clone, from, to);
  await dev.hook('PostToolUse', call);
}

const running = [];
try {
  const world = await makeWorld({ [FILE]: `export function total(order) {\n  ${LINE}\n}\n` }, ['maya', 'jonas', 'plain']);
  const { plain } = world.clones;

  console.log(styleText('bold', 'co-op: two people, two coding agents, one line'));
  say(`Maya and Jonas each have a clone of the same repository. In ${FILE}`);
  show(read(plain));
  say(`Maya's agent has to add the shipping. Jonas's has to take off the discount.
There is no real agent here: this script makes the two edits. The rest is real,
and lines after a | are what git and co-op print, or what is in the file.`);

  await step('1. With git alone', "Both agents change the line, and both commit. Maya's branch is merged first,\nthen Jonas's:");
  for (const [name, line] of [['maya', SHIPPING], ['jonas', DISCOUNT]]) {
    await git(plain, 'checkout', '--quiet', '-b', `feat/${name}`, 'main');
    change(plain, LINE, line);
    await commit(plain, name);
  }
  await git(plain, 'checkout', '--quiet', 'main');
  await git(plain, 'merge', '--quiet', 'feat/maya');
  await command('git merge feat/jonas', gitIn(plain), { expected: 1, color: 'red' });
  say(`Both agents are done, and somebody has to sort this out in ${FILE}:`);
  show(read(plain), 'red');

  await step("2. With co-op: Maya's agent changes the line", 'Nobody else is on that line, so co-op lets the edit through.\nIt is not committed yet.');
  const relay = await startRelay(home, 'demo');
  running.push(relay);
  const [maya, jonas] = ['maya', 'jonas'].map((name) => developer(name, world.clones[name], relay, 'demo', { COOP_SHARE_CODE: 'true' }));
  running.unshift(maya, jonas);
  for (const dev of [maya, jonas]) await dev.hook('SessionStart');
  if (await edit(maya, LINE, SHIPPING)) throw new Error("co-op stopped Maya's edit");
  await waitFor(
    async () => {
      interrupted.signal.throwIfAborted();
      return (await jonas.who()).peers.some((peer) => peer.user === 'maya' && peer.lights.length);
    },
    { what: "Maya's change to reach Jonas's computer" },
  );
  show(read(maya.clone));

  await step("3. Jonas's agent is about to change the same line", "Before it writes, co-op tries the merge with Maya's unfinished file, and\nstops the edit. In short: take Maya's version first, then make your change\ninside it. In full, as the agent reads it:");
  const stop = await edit(jonas, LINE, DISCOUNT);
  if (!stop) throw new Error("co-op did not stop Jonas's edit");
  show(stop, 'red');

  await step("4. Jonas's agent builds on Maya's line", "It does what it was told, and takes Maya's unfinished file into its own clone:");
  await command('coop adopt --all --from maya', jonas.coop);
  if (await edit(jonas, SHIPPING, BOTH)) throw new Error("co-op stopped Jonas's edit on Maya's version");
  say('Then it makes its own change inside that line, and co-op lets it through:');
  show(read(jonas.clone));

  await step('5. The same merge again', "Both commit. Maya's branch is merged first. Jonas's agent runs git fetch, and\nthen this, which brings main into his branch without the conflict:");
  await commit(maya.clone, 'Add the shipping');
  await commit(jonas.clone, 'Take off the discount');
  await git(maya.clone, 'push', '--quiet', 'origin', 'feat/maya:main');
  await git(jonas.clone, 'fetch', '--quiet');
  await command('coop restack', jonas.coop);
  await git(jonas.clone, 'push', '--quiet', 'origin', 'feat/jonas');
  const main = join(world.dir, 'seed');
  await git(main, 'pull', '--quiet');
  await git(main, 'branch', '--quiet', 'feat/jonas', 'origin/feat/jonas');
  say("Now Jonas's branch goes into main, with the command that failed in step 1:");
  await command('git merge feat/jonas', gitIn(main), { color: 'green' });
  if (!read(main).includes(BOTH)) throw new Error('main does not have both changes');
  say('No conflict, and both changes are there:');
  show(read(main), 'green');
} catch (error) {
  process.exitCode = interrupted.signal.aborted ? 130 : 1;
  console.error(interrupted.signal.aborted ? '\nStopped.' : `\nThe demo failed: ${error.message}\nIt needs Node.js 22.13 or newer and git 2.40 or newer.`);
} finally {
  for (const one of running) await one.stop();
  removeTree(home);
}
if (!process.exitCode) say('The folder this ran in is deleted.\nTo use co-op with your team: https://github.com/LeoBernazzoli/co-op#set-it-up');

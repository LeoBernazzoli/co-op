// The `five-people` scenario played by scripts instead of agents, for free: real hooks, daemons and relay, no
// model. See README.md, "Five people, scripted".
//
// Each of the five makes the edits of tasks/five-people/edits.mjs one at a time, as Claude Code would: the hook
// before the edit, the edit, the hook after it. What co-op answers is read as text and followed: another place
// for the edit, `coop adopt`, what it says at the end of a turn. Then the five branches are merged one after
// another by the runner's own landTeam. A seed decides who works when, in which order each makes their edits,
// and the order of the merges.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CLONE, developer, git, makeWorld, run, startRelay, waitFor } from '../test/helpers.mjs';
import { landTeam } from './run.mjs';
import { CLI, TASKS } from './tasks/five-people/edits.mjs';

const BENCH = dirname(fileURLToPath(import.meta.url));
const APP = join(BENCH, 'apps', 'py-service');
const TOKEN = 'five-token';
const PEOPLE = Object.keys(TASKS);
const featureOf = (user) => user.replace('dev', 'feature');
/** Turns before an agent is taken to go round in circles. */
const MAX_ACTIONS = 250;
const MAX_HOLDS = 8;

function filesUnder(root, folder = '') {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.name === '.git' || entry.name === '__pycache__') return [];
    return entry.isDirectory() ? filesUnder(root, path) : [path];
  });
}
const readOr = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

/** A repeatable source of chance (mulberry32). */
export function chance(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const shuffle = (list) => {
    const left = [...list];
    return list.map(() => left.splice(Math.floor(next() * left.length), 1)[0]);
  };
  return { next, shuffle };
}

/** How the five work and merge. The three ways of working take turns with the seed. */
export function planOf(seed) {
  const { next, shuffle } = chance(seed);
  return {
    seed,
    work: ['together', 'staggered', 'one after another'][seed % 3],
    people: shuffle(PEOPLE),
    batch: 1 + Math.floor(next() * 4),
    // Half of the runs merge in the order the branches ask for, half in any order.
    merges: Math.floor(seed / 3) % 2 === 0 ? null : shuffle(PEOPLE),
    shuffle,
  };
}

/** The first run of lines that differ, as the `old_string` and `new_string` of an Edit: `old` is in the file once. */
export function firstEdit(before, after) {
  const [a, b] = [before.split('\n'), after.split('\n')];
  let start = 0;
  while (a[start] === b[start]) start++;
  // The nearest pair of lines after it where both go on the same for two lines, or to the end.
  let [endA, endB] = [a.length, b.length];
  search: for (let far = 0; far <= a.length + b.length; far++) {
    for (let i = 0; i <= far; i++) {
      const [x, y] = [start + i, start + far - i];
      if (x > a.length || y > b.length) continue;
      const same = (n) => a[x + n] === b[y + n];
      if ((x === a.length && y === b.length) || (x < a.length && y < b.length && same(0) && same(1) && (a[x].trim() || a[x + 1]?.trim()))) {
        [endA, endB] = [x, y];
        break search;
      }
    }
  }
  for (let around = 0; ; around++) {
    const from = Math.max(0, start - around);
    const old = a.slice(from, endA + around).join('\n');
    if (old && before.split(old).length === 2) return { old, new: [...a.slice(from, start), ...b.slice(start, endB), ...a.slice(endA, endA + around)].join('\n') };
  }
}

/** One developer's agent. Without `dev` it has no co-op and only makes its edits. */
class Agent {
  constructor(user, clone, dev, goals) {
    Object.assign(this, { user, clone, dev, goals, places: new Map(), readBefore: new Set(), retry: null, pending: new Set(), moved: new Set(), adopted: new Set(), touched: new Set(), log: [], left: [], holds: 0, actions: 0, patience: 3, waiting: false, done: false, tests: null });
    const path = (file) => join(clone, file);
    this.w = { read: (file) => readOr(path(file)), has: (file) => existsSync(path(file)), paths: () => filesUnder(clone), place: 0, renamed: false };
  }

  say(kind, text) {
    this.log.push({ kind, text });
  }

  /** What the next edit is: the first goal that is not reached, and the first difference in its first file. */
  nextEdit() {
    const { w } = this;
    w.renamed ||= /lent_on/.test(w.read('toolshed/models/loan.py') ?? '');
    for (const goal of this.goals) {
      w.place = this.places.get(goal) ?? 0;
      for (const file of goal.files(w)) {
        const text = w.read(file);
        let wanted = goal.change(text, w, file);
        if (wanted === text) continue;
        const goals = [goal];
        for (const other of this.wholeFiles && wanted !== null ? this.goals : []) {
          w.place = this.places.get(other) ?? 0;
          if (other === goal || !other.files(w).includes(file)) continue;
          const more = other.change(wanted, w, file);
          if (more === null || more === wanted) continue;
          wanted = more;
          goals.push(other);
        }
        return { goals, file, text, wanted };
      }
    }
    return null;
  }

  async hook(event, options) {
    const answer = this.dev ? (await this.dev.hook(event, options)).json : null;
    const said = answer?.hookSpecificOutput;
    if (event === 'Stop') return answer?.reason ?? null;
    if (said?.permissionDecision === 'deny') return said.permissionDecisionReason;
    if (said?.additionalContext) {
      this.say(`${event} ${options?.file ?? ''}`, said.additionalContext);
      await this.follow(said.additionalContext);
    }
    return null;
  }

  /** One step of the work; false when this agent has finished. */
  async act() {
    if (this.done) return false;
    this.waiting = false;
    if (++this.actions > MAX_ACTIONS) throw new Error(`${this.user} goes round in circles:\n${this.log.slice(-6).map((item) => `[${item.kind}] ${item.text}`).join('\n')}`);
    const next = this.nextEdit();
    if (next) await this.edit(next);
    else if (this.pending.size) await this.adopt([...this.pending][0]);
    else await this.finish();
    return !this.done && !this.waiting;
  }

  async edit({ goals, file, text, wanted }) {
    if (text !== null && !this.readBefore.has(file)) {
      this.readBefore.add(file);
      await this.hook('PreToolUse', { tool: 'Read', file });
      return;
    }
    if (wanted === null) {
      // Agents delete with rm: co-op hears of it after the fact.
      rmSync(join(this.clone, file));
      this.touched.add(file);
      await this.hook('PostToolUse', { tool: 'Bash', toolInput: { command: `rm ${file}` } });
      return;
    }
    const change = text === null || this.wholeFiles ? null : firstEdit(text, wanted);
    const after = change ? text.replace(change.old, () => change.new) : wanted;
    const call = change ? { tool: 'Edit', file, toolInput: { old_string: change.old, new_string: change.new } } : { tool: 'Write', file, toolInput: { content: wanted } };
    const stop = await this.hook('PreToolUse', call);
    if (stop) {
      this.say(`stopped ${file}`, stop);
      // The same edit is sent again only when nothing else that co-op offers is left.
      if (await this.followStop(stop, goals, file)) return;
      const again = await this.hook('PreToolUse', call);
      if (again) return this.say(`stopped twice ${file}`, again);
    }
    // Following what the hook said can have changed the file: the edit is worked out again on what is there now.
    if (this.w.read(file) !== text) return;
    mkdirSync(dirname(join(this.clone, file)), { recursive: true });
    writeFileSync(join(this.clone, file), after);
    this.touched.add(file);
    await this.hook('PostToolUse', call);
  }

  /** True when the edit is to be worked out again; false to retry it as it is. */
  async followStop(text, goals, file) {
    const from = /coop adopt --all --from ([\w.-]+)/.exec(text)?.[1];
    if (from && /no placement of this edit merges|the same way out|deleted this file/.test(text)) return this.adopt(from);
    if (/A trial merge says this edit/.test(text)) {
      const next = (goal) => (this.places.get(goal) ?? 0) + 1;
      const movable = goals.filter((goal) => next(goal) < (goal.places ?? 1));
      for (const goal of movable) this.places.set(goal, next(goal));
      if (movable.length) return true;
      if (from) return this.adopt(from);
      this.left.push(`${file}: no other place, and no command to build on theirs`);
    }
    return false;
  }

  /** What co-op says next to a tool's result: do now what it says to do now, and later what it says to do later. */
  async follow(text) {
    for (const line of text.split(/\n(?=coop: )/)) {
      const from = /coop adopt --all --from ([\w.-]+)/.exec(line)?.[1];
      if (/toolshed\/models\/loan\.py no longer has/.test(line)) this.w.renamed = true;
      const moved = /changed .* after you built on it\..* --from ([\w.-]+)/.exec(line)?.[1];
      if (moved) this.pending.add(moved);
      else if (/When the rest of your change is done, run|Same way out: their names, then/.test(line)) this.pending.add(from);
      else if (from) await this.adopt(from);
      else if (/would not merge with|conflict at merge time/.test(line)) {
        // Said without the command, which an agent that was given it once remembers.
        const user = /would not merge with ([\w.-]+)'s|coop: ([\w.-]+) deleted|which ([\w.-]+) is changing/.exec(line)?.slice(1).find(Boolean);
        const path = /coop: (\S+) as you have it now would not merge/.exec(line)?.[1];
        if (user && this.adopted.has(user)) await this.adopt(user);
        else if (path && /move it/.test(line) && !this.moved.has(`${path} ${user}`)) await this.move(path, user);
        else this.left.push(line);
      }
    }
  }

  /** "If your change can live on other lines, move it": taken back, to be made again at its next places. Once for each file and teammate. */
  async move(path, user) {
    this.moved.add(`${path} ${user}`);
    for (const goal of this.goals) {
      if (goal.places > 1 && goal.files(this.w).includes(path)) this.places.set(goal, ((this.places.get(goal) ?? 0) + 1) % goal.places);
    }
    await this.undo([path]);
  }

  /** `coop adopt --all --from <user>`; when it is refused for a conflict, what it says: undo my side, take theirs, and make it again. */
  async adopt(from, undone = false) {
    this.pending.delete(from);
    const { code, stdout, stderr } = await this.dev.coop('adopt', '--all', '--from', from);
    this.say(`coop adopt --all --from ${from}: ${code}`, stdout || stderr);
    if (code !== 0) {
      const files = [...stderr.matchAll(/^ {2}(\S+): \d+ conflicts?$/gm)].map((match) => match[1]);
      if (undone || files.length === 0 || /already on main/.test(stderr)) {
        this.left.push(`adopt from ${from}: ${stderr.trim()}`);
        return false;
      }
      await this.undo(files);
      return this.adopt(from, true);
    }
    this.adopted.add(from);
    for (const file of filesUnder(this.clone)) this.touched.add(file);
    if (new RegExp(`${CLI} +you deleted or moved it`).test(stdout)) await this.carry(from);
    await this.hook('PostToolUse', { tool: 'Bash', toolInput: { command: `coop adopt --all --from ${from}` } });
    // "2 files of it are not in your tree: coop adopt --all --from <the one below>"
    for (const [, below] of stdout.matchAll(/not in your tree: coop adopt --all --from ([\w.-]+)/g)) if (!this.adopted.has(below)) await this.adopt(below);
    return true;
  }

  /** My change to these files taken back, as `coop diff` shows it: what is left is main's, or what was adopted before. */
  async undo(files) {
    const { stdout } = await this.dev.coop('diff');
    const patch = join(this.clone, '.git', 'undo.patch');
    writeFileSync(patch, stdout.slice(stdout.indexOf('diff --git')).split(/^New files of yours/m)[0]);
    for (const file of files) {
      if (new RegExp(`^  ${file.replaceAll('.', '\\.')}$`, 'm').test(stdout.split('New files of yours')[1] ?? '')) rmSync(join(this.clone, file));
      else await git(this.clone, 'apply', '-R', '--recount', `--include=${file}`, patch);
    }
    this.say('undid', files.join(', '));
  }

  /** What these teammates want in the command line, made where it lives now: the split is in this branch, and it is dev-c's. */
  carryGoals(users) {
    this.goals = [...users.filter((user) => user !== 'dev-c').flatMap((user) => TASKS[user].goals).filter((goal) => !this.goals.includes(goal)), ...this.goals];
  }

  /** What `from` changed in the file this branch split, made in the split too: merged into the text it was split from. */
  async carry(from) {
    if (this.user !== 'dev-c') return this.carryGoals([from]);
    const { code, stdout } = await this.dev.coop('show', CLI, '--from', from, '--all');
    if (code !== 0) return;
    const seen = (this.seen ??= new Map());
    const theirs = stdout.slice(stdout.indexOf('\n') + 1);
    await this.carryText(seen.get(from) ?? (await git(this.clone, 'show', `origin/main:${CLI}`)), theirs);
    seen.set(from, theirs);
  }

  async carryText(before, theirs) {
    const [mine, base, other] = ['mine', 'base', 'other'].map((name) => join(this.clone, '.git', `carry-${name}`));
    writeFileSync(mine, this.w.source);
    writeFileSync(base, before);
    writeFileSync(other, theirs);
    const both = (await run('git', ['merge-file', '-p', '--union', mine, base, other], { cwd: this.clone })).stdout;
    // Where two changes touch, both sides are kept, and with them a line that one of the two replaced: that one goes, until one of them has it back.
    const [was, now] = [before, theirs].map((text) => new Set(text.split('\n')));
    this.replaced = (this.replaced ?? new Set()).union(was.difference(now)).difference(now.difference(was));
    this.w.source = both.split('\n').filter((line) => !this.replaced.has(line)).join('\n').replace(/^(.*\S.*\n)\1+/gm, '$1');
  }

  async commit(message) {
    await git(this.clone, 'add', '-A');
    if (!(await git(this.clone, 'status', '--porcelain'))) return false;
    await git(this.clone, 'commit', '--quiet', '-m', message);
    return true;
  }

  /** At the merge, with the sessions over: what a developer does about what `coop restack` said, or about a conflict. True when something changed. */
  async mend(restack, conflicts, landed) {
    if (!this.remake && conflicts.length === 0 && restack?.status !== 'conflicts' && !restack?.misfits?.length) return false;
    this.remake = false;
    if (restack?.status === 'conflicts' && !this.mendedAlone) {
      const gone = restack.conflicts.find((conflict) => conflict.deleted === 'here' && conflict.path === CLI);
      if (gone && this.user === 'dev-c') {
        // "Make that change where the code lives now. Then git checkout main's, commit, run this again, and delete it once more."
        const [was, now] = await Promise.all([restack.fork, 'origin/main-team'].map((ref) => git(this.clone, 'show', `${ref}:${CLI}`)));
        await this.carryText(was, now);
        await git(this.clone, 'checkout', '--quiet', 'origin/main-team', '--', CLI);
        return (this.remake = await this.commit('put it back'));
      }
      // "Change your side so that it leaves those lines alone, commit, and run this again": then the change is made again on top.
      this.mendedAlone = true;
      await this.undo(restack.conflicts.map((conflict) => conflict.path));
      if (await this.commit('leave their lines alone')) return (this.remake = true);
    }
    if (conflicts.length > 0) {
      // By hand: main's side of what conflicts, and this branch's change again.
      await run('git', ['merge', '--no-commit', 'origin/main-team'], { cwd: this.clone });
      for (const { path } of conflicts) {
        const theirs = await run('git', ['show', `origin/main-team:${path}`], { cwd: this.clone });
        if (theirs.code === 0) writeFileSync(join(this.clone, path), theirs.stdout);
        else rmSync(join(this.clone, path), { force: true });
      }
      // What main changed in the file that is split here goes where that code lives now.
      if (this.user !== 'dev-c') this.carryGoals(landed);
    }
    for (let next = this.nextEdit(); next && this.actions++ < 2 * MAX_ACTIONS; next = this.nextEdit()) {
      if (next.wanted === null) rmSync(join(this.clone, next.file));
      else {
        mkdirSync(dirname(join(this.clone, next.file)), { recursive: true });
        writeFileSync(join(this.clone, next.file), next.wanted);
      }
    }
    return this.commit('fit the merge');
  }

  /** The end of a turn: the tests, then the Stop hook, which may send the agent back to work. */
  async finish() {
    this.tests = await runTests(this.clone);
    await this.hook('PostToolUse', { tool: 'Bash', toolInput: { command: 'python3 -m unittest' } });
    if (this.nextEdit() || this.pending.size) return;
    if (!this.tests.ok && this.adopted.size && this.patience > 0) {
      // "They are still mid-change: run it again a little later."
      if (!this.othersAtWork()) this.patience--;
      for (const from of [...this.adopted]) await this.adopt(from);
      this.waiting = true;
      return;
    }
    const hold = await this.hook('Stop');
    if (!hold || this.holds++ >= MAX_HOLDS) {
      this.done = true;
      return;
    }
    this.say('held at the end', hold);
    const before = this.log.length;
    // Everything a hold asks for is for now.
    for (const from of new Set([...hold.matchAll(/coop adopt --all --from ([\w.-]+)/g)].map((match) => match[1]))) await this.adopt(from);
    if (this.log.length === before) await this.follow(hold);
  }
}

async function runTests(dir, ...names) {
  const result = await run('python3', ['-B', '-m', 'unittest', ...names], { cwd: dir });
  return { ok: result.code === 0, output: result.stderr.trim().split('\n').slice(-25).join('\n') };
}

const appFiles = () => Object.fromEntries(filesUnder(APP).map((path) => [path, readFileSync(join(APP, path), 'utf8')]));

/** The five at work, then their branches on main. `plan.wholeFiles`: a file is written at once instead of edit by edit, with half the hook calls. */
export async function playFive(plan, { withCoop = true, keep = false } = {}) {
  const world = await makeWorld(appFiles(), PEOPLE);
  const relay = withCoop ? await startRelay(world.dir, TOKEN) : null;
  const env = (user) => ({ COOP_SERVER: relay.url, COOP_TOKEN: TOKEN, COOP_USER: user, COOP_SHARE_CODE: 'true', COOP_TRIAL_WAIT_MS: '3500', COOP_REFUSAL_MS: '500' });
  const agents = PEOPLE.map((user) => {
    const clone = world.clones[user];
    const goals = plan.shuffle ? plan.shuffle(TASKS[user].goals.map((goal, i) => [goal, i])) : TASKS[user].goals.map((goal, i) => [goal, i]);
    // A new file's own code comes before its tests, and an old file goes last, whatever the order.
    const rank = ([goal, i]) => (user === 'dev-c' ? i : goal === TASKS[user].goals.at(-1) ? 2 : /test/.test(String(goal.files({ has: () => false, paths: () => [] })[0])) ? 1 : 0);
    return new Agent(user, clone, withCoop ? developer(user, clone, relay, TOKEN, env(user)) : null, goals.sort((x, y) => rank(x) - rank(y)).map(([goal]) => goal));
  });
  for (const agent of agents) agent.wholeFiles = plan.wholeFiles;
  for (const agent of agents) agent.othersAtWork = () => agents.some((other) => other !== agent && !other.done && !other.waiting);
  const order = plan.people.map((user) => agents.find((agent) => agent.user === user));
  try {
    if (withCoop) {
      for (const agent of agents) {
        await agent.hook('SessionStart');
        await agent.hook('UserPromptSubmit', { prompt: readFileSync(join(BENCH, 'tasks', 'five-people', `${featureOf(agent.user)}.md`), 'utf8') });
      }
      await waitFor(async () => (await agents[0].dev.who()).peers.length === PEOPLE.length - 1, { what: 'everyone on the board' });
      await waitFor(async () => (await agents[0].dev.who()).graph.indexed > 30, { timeoutMs: 20_000, what: 'the code graph' });
    }
    /** What `agent` changed is on everyone's board: whoever goes next knows. */
    const settle = async (agent) => {
      if (!withCoop || agent.touched.size === 0) return;
      const lights = (await agent.dev.who()).own.filter((light) => light.kind === 'edit' && agent.touched.has(light.path));
      agent.touched.clear();
      await Promise.all(agents.filter((other) => other !== agent).map((other) =>
        waitFor(async () => {
          const seen = (await other.dev.who()).peers.find((peer) => peer.user === agent.user)?.lights ?? [];
          return lights.every((light) => seen.some((at) => at.path === light.path && at.touchedAt >= light.touchedAt - 2));
        }, { what: `${other.user} to see what ${agent.user} changed` })));
    };
    const turn = async (agent, steps) => {
      const worked = !agent.done;
      for (let i = 0; i < steps && (await agent.act()); i++);
      await settle(agent);
      if (!withCoop || !agent.done || !worked) return;
      // These minutes stand for hours: whoever has finished did so an hour ago, which is how co-op tells.
      const then = new Date(Date.now() - 3_600_000);
      for (const { path } of (await agent.dev.who()).own) if (existsSync(join(agent.clone, path))) utimesSync(join(agent.clone, path), then, then);
      await agent.dev.who();
    };
    if (plan.work === 'one after another') {
      for (const agent of order) await turn(agent, Infinity);
    } else {
      // `staggered`: each starts when the one before has made ten steps.
      const late = plan.work === 'staggered' ? 10 : 0;
      for (let round = 0; order.some((agent) => !agent.done); round++) {
        for (const [i, agent] of order.entries()) if (round * plan.batch >= i * late) await turn(agent, plan.batch);
      }
    }

    await Promise.all(agents.map(async (agent) => {
      // Which of the five sessions was over before another changed something that no longer fits is seen here.
      agent.tests = await runTests(agent.clone);
      await agent.commit(featureOf(agent.user));
    }));
    const landed = withCoop ? await landWithCoop(world, agents, plan, env) : await landPlain(world, agents, plan);
    const main = landed.integration;
    const ran = async (user) => existsSync(join(main, TASKS[user].tests)) && (await runTests(main, TASKS[user].tests.replace('.py', '').replace('/', '.'))).ok;
    const [suite, ...each] = await Promise.all([runTests(main), ...PEOPLE.map(ran)]);
    const tasks = Object.fromEntries(PEOPLE.map((user, i) => [user, each[i]]));
    const clean = landed.steps.filter((step) => step.clean).length;
    return {
      plan,
      clean,
      ok: clean === PEOPLE.length && suite.ok && Object.values(tasks).every(Boolean),
      // Merged as the sessions left them: what a real run measures.
      untouched: !landed.steps.some((step) => step.mended),
      suite,
      tasks,
      builtOn: landed.builtOn ?? [],
      steps: landed.steps,
      agents: agents.map(({ user, tests, log, left, holds, actions }) => ({ user, tests, log, left, holds, actions })),
      ...(keep ? { dir: world.dir } : {}),
    };
  } finally {
    await Promise.all(agents.map((agent) => agent.dev?.stop()));
    await relay?.stop();
    if (!keep) world.cleanup();
    else console.error(`kept: ${world.dir}`);
  }
}

function landWithCoop(world, agents, plan, env) {
  const landed = new Set();
  return landTeam({
    origin: join(world.dir, 'origin.git'),
    workspace: world.dir,
    artifactsDir: world.dir,
    order: plan.merges?.map(featureOf),
    features: agents.map((agent) => ({ name: featureOf(agent.user), user: agent.user, dir: agent.clone, env: env(agent.user) })),
    mend: async (feature, restack, conflicts) => {
      const agent = agents.find((one) => one.user === feature.user);
      const before = [...landed].filter((user) => user !== agent.user);
      landed.add(agent.user);
      return (agent.mends = (agent.mends ?? 0) + 1) <= 3 && agent.mend(restack, conflicts, before);
    },
  });
}

/** Without co-op: git merge, one after another; what conflicts is left out. */
async function landPlain(world, agents, plan) {
  const main = join(world.dir, 'main');
  await git(world.dir, ...CLONE, '-c', 'user.name=main', '-c', 'user.email=main@example.invalid', join(world.dir, 'origin.git'), main);
  const steps = [];
  for (const user of plan.merges ?? PEOPLE) {
    await git(main, 'fetch', '--quiet', agents.find((agent) => agent.user === user).clone, 'HEAD');
    const merge = await run('git', ['merge', '--no-ff', '--no-edit', 'FETCH_HEAD'], { cwd: main });
    const conflicts = merge.code === 0 ? [] : (await git(main, 'diff', '--name-only', '--diff-filter=U')).trim().split('\n').map((path) => ({ path }));
    if (conflicts.length) await git(main, 'merge', '--abort');
    steps.push({ branch: featureOf(user), restack: null, clean: merge.code === 0, conflicts });
  }
  return { steps, integration: main };
}

/** What went wrong in a run, for a person. */
export function report(result) {
  const lines = [];
  for (const { branch, on } of result.builtOn) lines.push(`  ${branch} built on ${on.join(', ')}`);
  for (const { branch, restack, clean, conflicts, mended } of result.steps) {
    lines.push(`  ${branch}: ${restack ? `restack ${restack.status}${restack.error ? ` (${restack.error.split('\n')[0]})` : ''}; ` : ''}${mended ? `was ${mended.restack}, ${mended.conflicts.length ? `conflicts in ${mended.conflicts.join(', ')}` : `does not fit: ${mended.misfits.map((item) => `${item.path} with ${item.source}`).join(', ')}`}; mended by hand, ` : ''}${clean ? 'clean' : `CONFLICT ${conflicts.map((conflict) => conflict.path).join(', ')}`}`);
    for (const { path, source, missing } of restack?.misfits ?? []) lines.push(`    reported: ${path} does not fit ${source} (${missing.join(', ')})`);
  }
  for (const agent of result.agents) {
    if (!agent.tests?.ok) lines.push(`  ${agent.user} alone: tests fail: ${agent.tests?.output.split('\n').findLast((line) => /Error|FAILED/.test(line))}`);
    for (const line of agent.left) lines.push(`  ${agent.user} left: ${line.split('\n')[0].slice(0, 300)}`);
  }
  if (!result.suite.ok) lines.push(`  main: ${result.suite.output.split('\n').filter((line) => /^\w*(Error|Exception)|^(ERROR|FAIL)|FAILED/.test(line)).join(' | ')}`);
  const lost = Object.entries(result.tasks).filter(([, ok]) => !ok).map(([user]) => featureOf(user));
  if (lost.length) lines.push(`  not on main or failing: ${lost.join(', ')}`);
  return lines.join('\n');
}

const HELP = `The five-people scenario, scripted: no model, nothing spent.

Usage: node bench/five-people.mjs [options]     (after npm run build; needs python3 3.12)

  --runs <n>      How many orders to play (default 30: five of each way of working and of merging).
  --seed <n>      The first seed (default 0). A seed always gives the same order.
  --without-coop  The same edits with no co-op, merged with git.
  --jobs <n>      Runs at the same time (default 3).
  --log <file>    Write everything co-op told each agent, and what each did, as JSON.
  --keep          Keep the clones.
`;

async function main() {
  const { values } = parseArgs({
    options: { runs: { type: 'string', default: '30' }, seed: { type: 'string', default: '0' }, jobs: { type: 'string', default: '3' }, 'without-coop': { type: 'boolean' }, log: { type: 'string' }, keep: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) return process.stdout.write(HELP);
  const [runs, first, jobs] = [values.runs, values.seed, values.jobs].map(Number);
  if (![runs, jobs].every((n) => Number.isInteger(n) && n > 0) || !Number.isInteger(first) || first < 0) {
    process.stderr.write(HELP);
    process.exitCode = 2;
    return;
  }
  const results = [];
  let next = first;
  const worker = async () => {
    while (next < first + runs) {
      const plan = planOf(next++);
      const startedAt = Date.now();
      const result = await playFive(plan, { withCoop: !values['without-coop'], keep: values.keep }).catch((error) => ({ plan, error: error.stack }));
      results.push(result);
      const how = `seed ${plan.seed}: ${plan.work}${plan.work === 'one after another' ? '' : `, ${plan.batch} at a time`}, ${plan.people.map((user) => user.at(-1)).join('')}; merged ${plan.merges ? plan.merges.map((user) => user.at(-1)).join('') : 'as asked'}`;
      console.log(`${how}: ${result.error ? `ERROR ${result.error}` : `${result.clean} clean of ${PEOPLE.length}, tests ${result.suite.ok ? 'pass' : 'FAIL'}${result.ok && result.untouched ? '' : result.ok ? '  <- after someone mended a merge' : '  <- NOT 5 OF 5'}\n${report(result)}`}\n  (${Math.round((Date.now() - startedAt) / 1000)} s)`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  results.sort((a, b) => a.plan.seed - b.plan.seed);
  if (values.log) writeFileSync(values.log, JSON.stringify(results, null, 1));
  const asked = results.filter((result) => !result.plan.merges);
  const count = (good) => results.filter(good).length;
  console.log(`\n${runs} runs: ${count((result) => result.ok && result.untouched)} ended with the five branches on main as they were and every test passing, ${count((result) => result.ok && !result.untouched)} after someone mended a merge, ${count((result) => !result.ok)} did not`);
  if (asked.length) console.log(`merged in the order the branches ask for: ${asked.filter((result) => result.ok && result.untouched).length} of ${asked.length}`);
  if (results.some((result) => !result.ok)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();

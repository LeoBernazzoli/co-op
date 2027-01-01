#!/usr/bin/env node
// The recorded agents of the last paid measurement played again on the co-op of this checkout, for free: no model.
//
//   node bench/replay.mjs [scenario[/run]]
//
// The traces in results/ have every hook call of both agents, with its time and co-op's answer. The same edits and
// commands are made again in the same order, with the real hooks, daemons and relay. Then the runner's own code
// merges, builds and tests, and the report of that run is the reference. See README.md, "The recorded runs again".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  COOP_CLI, COOP_PLUGIN_DIR, DEVELOPERS, RESULTS_DIR,
  checkTree, cloneFor, commitAndPush, coopEnv, createSeedRepo, git, loadScenario, measureRestack, mergeInOrder, preflightCoop, run, sessionEnv, startRelay,
} from './run.mjs';

const FEATURES = DEVELOPERS.slice(0, 2);
/** The longest pause kept between two steps: enough for one side to hear of the other's last edit. */
const PAUSE_MS = 1000;
/** From the start of a hook to its line in the trace. */
const HOOK_MS = 50;
/** Notes about a `coop decide` that is in no trace, since only a command that succeeds is: the replay cannot give them. */
const UNTRACED_NOTES = { '2026-12-24T16-01-14Z/run-1': 1 };

/** The newest measurement of each scenario with two agents, co-op and code sharing. Fewer than five runs were a try, not a measurement. */
async function recordings() {
  const newest = new Map();
  for (const file of (await fs.readdir(RESULTS_DIR)).filter((name) => name.endsWith('Z.json')).sort()) {
    const { coop, scenario, tasks, runs } = JSON.parse(await fs.readFile(path.join(RESULTS_DIR, file), 'utf8'));
    if (coop?.shareCode && runs.length >= 5 && Object.keys(tasks).length === FEATURES.length) newest.set(scenario, { scenario, stamp: path.basename(file, '.json'), runs });
  }
  return [...newest.values()].flatMap(({ scenario, stamp, runs }) =>
    runs.filter((measured) => !measured.error).map((measured) => ({ name: `${scenario}/${measured.index}`, scenario, id: `${stamp}/run-${measured.index}`, measured })));
}

/**
 * The hook calls of both traces and, as `work`, each edit and command they report, in the order of time. A call is in
 * the trace when it was answered: the work came before its PostToolUse, and after the same agent's call before that.
 */
export function timeline(traces) {
  return traces.flatMap((entries, dev) => {
    let last = { at: 0 };
    return entries.flatMap((entry) => {
      const { hook_event_name: event, tool_name: tool, duration_ms: took = 0, cwd } = entry.input;
      const at = Date.parse(entry.at);
      const before = last;
      last = { at, cwd };
      const hook = { at, dev, work: null, entry };
      if (event !== 'PostToolUse' || !['Bash', 'Edit', 'Write'].includes(tool)) return [hook];
      // A command may change the folder, and its own call then has the new one.
      return [{ at: Math.max(before.at, at - HOOK_MS - took), dev, work: tool, entry, cwd: before.cwd ?? cwd }, hook];
    });
  }).sort((a, b) => a.at - b.at);
}

/** The hook calls that co-op answered: a line that says why it did not is left out. */
export const readTrace = async (file) => (await fs.readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => !entry.unanswered);

/** The lines of `coop adopt` that say on whom, and how each file came. */
const adopted = (stdout) => stdout.match(/^(coop: (your branch now builds|\S+ branch is built) on .*| {2}\S+ {2,}.*\b(their|they) .*)$/gm)?.join('\n');

function answers(traces) {
  const said = traces.flat().map((entry) => entry.output).filter(Boolean);
  const stops = said.filter((output) => output.decision === 'block' || output.hookSpecificOutput?.permissionDecision === 'deny').length;
  return { stops, notes: said.length - stops };
}

/** A merge as one number, higher is better: the tests that pass, 0 when it does not work or was not made, minus the files in conflict. */
const score = (merge, check) => (merge?.clean ? (check.ok ? check.test.tests.passed : 0) : -(merge?.conflictFiles ?? 0));
const outcome = ({ merge, checks, restack }) => ({ before: score(merge, checks.merged), after: score(restack?.merge, checks.restacked) });
const words = (n) => (n > 0 ? `clean, ${n} tests` : n < 0 ? `conflict in ${-n} files` : 'no merge that works');

/** Runs at most `size` pieces of work at a time, each in the lane its turn gives it. */
function lanes(size) {
  const last = Array(size).fill(Promise.resolve());
  let turn = 0;
  return (work) => {
    const lane = turn++ % size;
    return (last[lane] = last[lane].then(work, work));
  };
}
const worlds = lanes(8);
// The worlds mostly wait, but an install, a build and the tests do not.
const landings = lanes(1);

/** The worlds not yet taken down, root to features: Ctrl-C ends the process without their `finally`. */
const open = new Map();
process.on('exit', () => {
  for (const [root, features] of open) {
    for (const { dir, env } of features) spawnSync(process.execPath, [COOP_CLI, 'stop'], { cwd: dir, env });
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function replay({ name, scenario, id, measured }) {
  const recorded = path.join(RESULTS_DIR, id);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'coop-replay-')));
  const [home, bin, artifactsDir, origin] = ['home', 'bin', 'artifacts', 'origin.git'].map((dir) => path.join(root, dir));
  const features = [];
  open.set(root, features);
  const stopDaemons = () => Promise.all(features.map(({ dir, env }) => run(process.execPath, [COOP_CLI, 'stop'], { cwd: dir, env, timeoutMs: 30_000 })));
  let relay;
  try {
    // The world of run.mjs. The agents' own builds and tests changed nothing, and what they printed is in the trace: here they do nothing.
    const { app } = await loadScenario(scenario);
    for (const dir of [home, bin, artifactsDir]) await fs.mkdir(dir);
    for (const tool of ['npm', 'npx']) await fs.writeFile(path.join(bin, tool), '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(await createSeedRepo(path.join(root, 'seed'), app), measured.appTree, 'the app is not the one that was measured');
    await git(root, ['clone', '--quiet', '--bare', path.join(root, 'seed'), origin]);
    for (const [key, value] of [['gc.auto', '0'], ['maintenance.auto', 'false']]) await git(origin, ['config', key, value]);
    relay = await startRelay(root);
    for (const feature of FEATURES) {
      const dir = path.join(root, feature.clone);
      const trace = path.join(artifactsDir, `${feature.name}.jsonl`);
      await cloneFor(origin, dir, { name: feature.author, email: feature.email, branch: feature.name });
      const PATH = [bin, path.join(COOP_PLUGIN_DIR, 'bin'), process.env.PATH].join(path.delimiter);
      features.push({ name: feature.name, user: feature.clone, dir, trace, env: { ...sessionEnv(), HOME: home, PATH, ...coopEnv(relay, feature, trace, true) } });
    }

    const traces = await Promise.all(features.map((feature) => readTrace(path.join(recorded, `coop-trace-${feature.name}.jsonl`))));
    const strayed = new Set();
    const adopts = { all: 0, same: 0 };
    let previous = Infinity;
    for (const { at, dev, work, entry, cwd } of timeline(traces)) {
      await sleep(Math.min(Math.max(at - previous, 0), PAUSE_MS));
      previous = at;
      const { env } = features[dev];
      const here = (value) => JSON.parse(JSON.stringify(value).replaceAll('<workspace>', root));
      const input = here(entry.input);
      const { tool_input: call, tool_response: did } = input;
      if (!work) await run(process.execPath, [COOP_CLI, 'hook', input.hook_event_name], { cwd: input.cwd, env, input: JSON.stringify(input), timeoutMs: 10_000 });
      else if (work === 'Bash') {
        const { stdout, stderr } = await run('sh', ['-c', call.command], { cwd: here(cwd), env, timeoutMs: 60_000 });
        const then = adopted(did.stdout);
        if (then) adopts.all += 1;
        // Claude Code records both as stdout, and a refusal goes to stderr.
        if (then && then === adopted(stdout + stderr)) adopts.same += 1;
      } else {
        // Always the file the recorded agent left: a replay that strayed says so and goes on with the same edits.
        const original = did.originalFile ?? null;
        if (original !== (await fs.readFile(call.file_path, 'utf8').catch(() => null))) strayed.add(path.relative(root, call.file_path));
        await fs.mkdir(path.dirname(call.file_path), { recursive: true });
        await fs.writeFile(call.file_path, call.content ?? original[call.replace_all ? 'replaceAll' : 'replace'](call.old_string, () => call.new_string));
      }
    }
    await stopDaemons();
    await relay.stop();
    relay = null;
    const replayed = await Promise.all(features.map((feature) => readTrace(feature.trace)));
    assert.equal(replayed.flat().length, traces.flat().length, 'a hook call was not answered');

    const landed = await landings(async () => {
      const integration = path.join(root, 'integration');
      for (const feature of features) await commitAndPush(feature.dir, feature, feature.name);
      await cloneFor(origin, integration, { name: 'Integrator', email: 'integrator@example.invalid' });
      for (const feature of features) {
        await git(integration, ['apply', '--index', '--whitespace=nowarn', path.join(recorded, `${feature.name}.patch`)]);
        const { stdout } = await git(integration, ['diff', '--cached', '--name-only', `origin/${feature.name}`]);
        for (const file of stdout.split('\n').filter(Boolean)) strayed.add(`${feature.user}/${file}`);
        await git(integration, ['reset', '--quiet', '--hard']);
      }
      const check = (dir, label) => checkTree(dir, label, { app, artifactsDir, scrub: (text) => text });
      const checks = {};
      const merge = await mergeInOrder(integration, artifactsDir);
      if (merge.clean) checks.merged = await check(integration, 'merged');
      const restack = await measureRestack({ origin, workspace: root, features, artifactsDir });
      if (restack?.merge?.clean) checks.restacked = await check(restack.integration, 'restacked');
      return { merge, checks, restack };
    });
    if (!isDeepStrictEqual(landed.restack?.builtOn, measured.restack?.builtOn)) strayed.add('the files one branch was built on');

    // Vite names the files it builds after their content: work the restack lost shows here also when no test covers it.
    const built = async (dir) => (await fs.readFile(path.join(dir, 'restacked-build.log'), 'utf8').catch(() => '')).match(/index-\S+/g);
    if (!isDeepStrictEqual(await built(artifactsDir), await built(recorded))) strayed.add('the merged app');

    const then = { ...outcome(measured), ...answers(traces) };
    then.notes -= UNTRACED_NOTES[id] ?? 0;
    return { name, strayed: [...strayed], adopts, then, now: { ...outcome(landed), ...answers(replayed) } };
  } catch (error) {
    return { name, error };
  } finally {
    await stopDaemons();
    await relay?.stop();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
    open.delete(root);
  }
}

async function main(only = '') {
  // A COOP_ADOPT or COOP_GRAPH left in the shell would look like a broken build.
  for (const key of Object.keys(process.env)) if (key.startsWith('COOP_')) delete process.env[key];
  const coop = await preflightCoop();
  assert.ok(coop.ok, coop.reason);
  const jobs = (await recordings()).filter(({ name }) => !only || name === only || name.startsWith(`${only}/`));
  assert.ok(jobs.length > 0, `no recorded run "${only}"`);
  console.log(`co-op ${coop.build}, ${jobs.length} recorded runs. In brackets: as recorded.`);
  const worse = [];
  const other = [];
  for (const result of jobs.map((job) => worlds(() => replay(job)))) {
    const { name, error, strayed, adopts, then, now } = await result;
    if (error) {
      console.log(`${name}: ${error.stack}`);
      worse.push(`${name} failed`);
      continue;
    }
    console.log(`${name.padEnd(15)} strayed ${strayed.length}${strayed.length > 0 ? `, first at ${strayed[0]}` : ''}, adopts ${adopts.same} (${adopts.all}) | before restack: ${words(now.before)} (${words(then.before)}) | after: ${words(now.after)} (${words(then.after)}) | stops ${now.stops} (${then.stops}), notes ${now.notes} (${then.notes})`);
    const [lost, changed] = [[], []];
    if (strayed.length > 0) lost.push('strayed');
    for (const when of ['before', 'after']) if (now[when] !== then[when]) (now[when] < then[when] ? lost : changed).push(`${when} restack`);
    if (adopts.same !== adopts.all) changed.push('adopts');
    for (const what of ['stops', 'notes']) if (now[what] !== then[what]) changed.push(what);
    if (lost.length > 0) worse.push(`${name} ${lost.join(', ')}`);
    if (changed.length > 0) other.push(`${name} ${changed.join(', ')}`);
  }
  console.log(`Worse than recorded: ${worse.join('; ') || 'nothing'}. Otherwise different: ${other.join('; ') || 'nothing'}.`);
  if (worse.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(await fs.realpath(process.argv[1])).href) await main(process.argv[2]);

#!/usr/bin/env node
// Turns benchmark reports into the numbers the 1.0 goal is judged on, and the
// table a pull request shows: this change, next to main and to the baseline.
//
//   node bench/summarize.mjs <report.json>... [--reference <summary.json>]
//        [--history <dir>] [--json <out.json>] [--markdown <out.md>] [--title <text>]
//
// <report.json>       reports written by `node bench/run.mjs` (any number of runs each,
//                     of one or more scenarios: each scenario gets a table of its own)
// --reference         main's numbers: a summary written earlier with --json, or
//                     a report (the newest committed one of the same kind). Give it
//                     once per file: a report holds one scenario, a summary all of
//                     them; for a scenario in several files, the last one counts.
// --history           directory of committed reports; its real runs without
//                     co-op, of the same scenario and model, are the baseline
//                     (default: bench/results)
//
// Exits 1 when a run is invalid (a session failed, timed out or changed
// nothing), when a run failed before it was measured (the runner recorded an
// error instead of an outcome), or when there is no valid run at all: then
// the numbers say nothing.
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The pair of tasks a report's sessions got (`bench/tasks/<scenario>/`). Reports from before
 * there was more than one have no `scenario` field: they all ran the toolbar pair. Each
 * scenario has its own overlap, cost and time, so runs of two scenarios are never averaged
 * together. The same name as DEFAULT_SCENARIO in run.mjs.
 */
export const DEFAULT_SCENARIO = 'toolbar';
export const scenarioOf = (report) => report.scenario ?? DEFAULT_SCENARIO;
/** How many seconds after the first session the second one started: 0 for reports from before --stagger. */
export const staggerOf = (report) => Number(report.stagger?.seconds) || 0;
/** The name runs are grouped, compared and written under: the scenario, and the stagger when there is one. */
export const groupKey = (scenario, stagger) => (stagger > 0 ? `${scenario}@${stagger}s` : scenario);
/** What a person reads after the scenario's name when the second session started later. */
const later = (summary) => (summary.stagger > 0 ? `, second session ${summary.stagger} s later` : '');

/** The order of the tables: the scenarios bench/README.md describes, then any other by name. */
const SCENARIO_ORDER = ['toolbar', 'field-rename', 'module-split'];
const scenarioRank = (name) => {
  const rank = SCENARIO_ORDER.indexOf(name);
  return rank === -1 ? SCENARIO_ORDER.length : rank;
};

/**
 * The outcome that counts for the goal. When one branch was built on the
 * other (`coop adopt`), co-op documents another way to merge them (`coop
 * restack`), and that merge is what a team using co-op gets.
 */
export function effectiveOutcome(run) {
  return run.restack?.outcome ?? run.outcome;
}

/** The outcomes of a run that was measured. Any other says nothing about co-op. */
const MEASURED = new Set(['clean', 'textual-conflict', 'semantic-conflict', 'broken-branch']);

/**
 * A run the runner could not finish has an `error` and no outcome: it failed
 * before it was measured. Its outcome here is `failed`, and what it did not
 * measure is unknown (null), never zero.
 */
export function measureRun(run) {
  const sessions = Object.values(run.sessions ?? {});
  const costs = sessions.map((session) => session.costUsd);
  const durations = sessions.map((session) => session.durationMs).filter((ms) => typeof ms === 'number');
  const merge = run.restack?.merge ?? run.merge ?? null;
  const conflicts = merge ? (merge.conflicts ?? (merge.steps ?? []).flatMap((step) => step.conflicts ?? [])) : [];
  const outcome = run.outcome ?? 'failed';
  const costUsd = costs.length > 0 && costs.every((cost) => typeof cost === 'number') ? costs.reduce((a, b) => a + b, 0) : null;
  const slowestSessionMs = durations.length > 0 ? Math.max(...durations) : null;
  // To a merge that builds and passes its tests: a clean one costs nothing more; any other, what the
  // integrator spent finishing it, and unknown without one, so an old baseline is never resolved for free (#59).
  const finish = MEASURED.has(outcome) && effectiveOutcome(run) === 'clean' ? { costUsd: 0, durationMs: 0 } : (run.resolution ?? null);
  return {
    outcome,
    effectiveOutcome: MEASURED.has(outcome) ? effectiveOutcome(run) : outcome,
    ...(run.error ? { error: String(run.error).split('\n')[0] } : {}),
    builtOnOther: Boolean(run.restack?.merge),
    conflictFiles: merge?.conflictFiles ?? null,
    conflictHunks: merge?.conflictHunks ?? null,
    conflictingLines: merge ? conflicts.reduce((sum, conflict) => sum + (conflict.conflictingLines ?? 0), 0) : null,
    costUsd,
    slowestSessionMs,
    integratorCostUsd: run.resolution?.costUsd ?? null,
    integratorResolved: run.resolution ? Boolean(run.resolution.check?.ok) : null,
    mergedCostUsd: costUsd != null && typeof finish?.costUsd === 'number' ? costUsd + finish.costUsd : null,
    toMergedMs: slowestSessionMs != null && typeof finish?.durationMs === 'number' ? slowestSessionMs + finish.durationMs : null,
  };
}

const mean = (values) => {
  const known = values.filter((value) => typeof value === 'number');
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : null;
};

/** A set of reports, summarized. */
export function summarize(reports) {
  const runs = reports.flatMap((report) => (report.runs ?? []).map((run) => ({ report, run: measureRun(run) })));
  const valid = runs.filter(({ run }) => MEASURED.has(run.outcome)).map(({ run }) => run);
  const failed = runs.filter(({ run }) => run.outcome === 'failed').length;
  const first = reports[0] ?? {};
  return {
    kind: kindOf(first),
    scenario: scenarioOf(first),
    stagger: staggerOf(first),
    runs: runs.length,
    validRuns: valid.length,
    invalidRuns: runs.length - valid.length - failed,
    failedRuns: failed,
    clean: valid.filter((run) => run.effectiveOutcome === 'clean').length,
    plainClean: valid.filter((run) => run.outcome === 'clean').length,
    builtOnOther: valid.filter((run) => run.builtOnOther).length,
    conflictFiles: mean(valid.map((run) => run.conflictFiles)),
    conflictHunks: mean(valid.map((run) => run.conflictHunks)),
    conflictingLines: mean(valid.map((run) => run.conflictingLines)),
    costUsd: mean(valid.map((run) => run.costUsd)),
    slowestSessionMs: mean(valid.map((run) => run.slowestSessionMs)),
    mergedCostUsd: mean(valid.map((run) => run.mergedCostUsd)),
    mergedRuns: valid.filter((run) => run.mergedCostUsd != null).length,
    toMergedMs: mean(valid.map((run) => run.toMergedMs)),
    builds: [...new Set(reports.map((report) => report.coop?.build).filter(Boolean))],
    models: [...new Set(runs.flatMap(({ report }) => modelsOf(report)))],
    claude: [...new Set(reports.map((report) => report.environment?.claude).filter(Boolean))],
    perRun: runs.map(({ run }) => run),
  };
}

function kindOf(report) {
  if (!report.withCoop) return 'baseline';
  return report.coop?.shareCode ? 'co-op + code sharing' : 'co-op';
}

function modelsOf(report) {
  return (report.runs ?? []).flatMap((run) => Object.values(run.sessions ?? {}).flatMap((session) => session.models ?? []));
}

/**
 * The model a report's sessions ran on: the one the runner asked for, or, when they ran on
 * the CLI's default, the ones they used. Null when no session got that far.
 */
function modelOf(report) {
  const asked = report.sessionConfig?.model;
  if (asked && asked !== 'default') return asked;
  return [...new Set(modelsOf(report))].sort().join(' + ') || null;
}

/**
 * Reports grouped by scenario, each group summarized; the scenarios in a fixed order. Runs whose
 * second session started later (--stagger) are a group of their own, after the scenario's plain one.
 */
export function summarizeByScenario(reports) {
  const groups = new Map();
  for (const report of reports) {
    const key = groupKey(scenarioOf(report), staggerOf(report));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(report);
  }
  return [...groups.values()]
    .map((like) => ({ scenario: scenarioOf(like[0]), stagger: staggerOf(like[0]), reports: like }))
    .sort((a, b) => scenarioRank(a.scenario) - scenarioRank(b.scenario) || a.scenario.localeCompare(b.scenario) || a.stagger - b.stagger)
    .map((group) => ({ ...group, key: groupKey(group.scenario, group.stagger), summary: summarize(group.reports) }));
}

/** The settings files a report's sessions read; null for reports from before the runner chose them. */
const settingSourcesOf = (report) => report.sessionConfig?.settingSources ?? null;

/**
 * The committed real runs without co-op: what the same work costs when nobody coordinates.
 * Given the reports under comparison, only the runs like theirs: the same scenario, the same
 * model, the second session started as late (--stagger), and sessions that read the same
 * settings files (an effort level or a plugin in the settings changes the cost as much as
 * co-op does). Without them, the default scenario's, both sessions started together.
 */
export function loadBaseline(dir, like = []) {
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json') && !name.includes('dry-run'));
  } catch {
    return null;
  }
  const sources = new Set(like.map(settingSourcesOf));
  const scenarios = new Set(like.length > 0 ? like.map(scenarioOf) : [DEFAULT_SCENARIO]);
  const models = new Set(like.map(modelOf).filter(Boolean));
  const staggers = new Set(like.length > 0 ? like.map(staggerOf) : [0]);
  const reports = names
    .map((name) => JSON.parse(readFileSync(path.join(dir, name), 'utf8')))
    .filter((report) => report.mode === 'claude' && !report.withCoop)
    .filter((report) => scenarios.has(scenarioOf(report)))
    .filter((report) => staggers.has(staggerOf(report)))
    .filter((report) => models.size === 0 || models.has(modelOf(report)))
    .filter((report) => sources.size === 0 || sources.has(settingSourcesOf(report)));
  const baseline = summarize(reports);
  return baseline.validRuns > 0 ? baseline : null;
}

/**
 * main's numbers, scenario by scenario, from a summary written with --json (the
 * benchmark workflow keeps those) or from a report of bench/run.mjs (a local run
 * committed to bench/results). A scenario without a measured run is left out.
 * Null, with a warning, when the file gives none.
 */
export function readReference(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`summarize: no reference: ${error.message}`);
    return null;
  }
  const isSummary = (value) => Array.isArray(value?.perRun);
  let summaries = null;
  if (Array.isArray(data.runs)) summaries = [summarize([data])];
  // A summary written before there were scenarios: one, of the toolbar pair.
  else if (isSummary(data)) summaries = [{ ...data, scenario: data.scenario ?? DEFAULT_SCENARIO }];
  else if (data.scenarios && typeof data.scenarios === 'object') {
    summaries = Object.entries(data.scenarios)
      .filter(([, summary]) => isSummary(summary))
      // The key is the group's; older summaries carry no scenario of their own, and no stagger.
      .map(([key, summary]) => ({ ...summary, scenario: summary.scenario ?? key, stagger: summary.stagger ?? 0 }));
  }
  if (!summaries) {
    console.error(`summarize: no reference: ${file} is neither a summary nor a report`);
    return null;
  }
  const measured = summaries.filter((summary) => summary.validRuns > 0);
  if (measured.length === 0) {
    console.error(`summarize: no reference: ${file} has no measured run`);
    return null;
  }
  return new Map(measured.map((summary) => [groupKey(summary.scenario, summary.stagger ?? 0), summary]));
}

/** main's numbers for one scenario, its second session started `stagger` seconds later; or null. */
export function loadReference(file, scenario = DEFAULT_SCENARIO, stagger = 0) {
  return readReference(file)?.get(groupKey(scenario, stagger)) ?? null;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const money = (usd) => (usd == null ? '–' : `$${usd.toFixed(2)}`);
const count = (value) => (value == null ? '–' : Number.isInteger(value) ? String(value) : value.toFixed(1));

function duration(ms) {
  if (ms == null) return '–';
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
}

function cleanCell(summary) {
  return summary ? `${summary.clean}/${summary.validRuns}` : '–';
}

function delta(current, reference, format) {
  if (current == null || reference == null) return '';
  const diff = current - reference;
  if (Math.abs(diff) < 1e-9) return '=';
  return `${diff > 0 ? '+' : '−'}${format(Math.abs(diff))}`;
}

function percent(current, reference) {
  if (current == null || reference == null || reference === 0) return '';
  const diff = ((current - reference) / reference) * 100;
  return `${diff >= 0 ? '+' : '−'}${Math.abs(diff).toFixed(0)}%`;
}

// A mean to a merged result that leaves out runs without an integrator says how many it counts.
const counted = (s, text) => (s && s.mergedRuns > 0 && s.mergedRuns < s.validRuns ? `${text} (${s.mergedRuns} of ${s.validRuns} runs)` : text);

export function renderMarkdown({ current, reference, baseline, title, level = 2 }) {
  const columns = [
    ['Baseline, no co-op', baseline],
    ['main', reference],
    ['This change', current],
  ];
  const header = `| | ${columns.map(([name, summary]) => (summary ? `${name} (${plural(summary.validRuns, 'run')})` : name)).join(' | ')} | vs main |`;
  const rows = [
    ['**Clean merges**', cleanCell, (c, r) => (r ? delta(c.clean / Math.max(c.validRuns, 1), r.clean / Math.max(r.validRuns, 1), (x) => `${(x * 100).toFixed(0)} pts`) : '')],
    ['Conflict files, mean', (s) => count(s?.conflictFiles), (c, r) => delta(c.conflictFiles, r?.conflictFiles, count)],
    ['Conflict hunks, mean', (s) => count(s?.conflictHunks), (c, r) => delta(c.conflictHunks, r?.conflictHunks, count)],
    ['Conflicting lines, mean', (s) => count(s?.conflictingLines), (c, r) => delta(c.conflictingLines, r?.conflictingLines, count)],
    ['Cost of the two sessions, mean', (s) => money(s?.costUsd), (c, r) => percent(c.costUsd, r?.costUsd)],
    ['**Cost to a merged result**, mean', (s) => counted(s, money(s?.mergedCostUsd)), (c, r) => percent(c.mergedCostUsd, r?.mergedCostUsd)],
    ['**Slowest session**, mean', (s) => duration(s?.slowestSessionMs), (c, r) => delta(c.slowestSessionMs, r?.slowestSessionMs, duration)],
    ['Time to a merged result, mean', (s) => counted(s, duration(s?.toMergedMs)), (c, r) => delta(c.toMergedMs, r?.toMergedMs, duration)],
  ];
  const lines = [
    `${'#'.repeat(level)} ${title ?? `Benchmark: ${current.kind}, ${current.scenario} scenario${later(current)}`}`,
    '',
    header,
    `| --- | ${columns.map(() => '---').join(' | ')} | --- |`,
    ...rows.map(([label, cell, diff]) => `| ${label} | ${columns.map(([, summary]) => cell(summary)).join(' | ')} | ${diff(current, reference)} |`),
    '',
    'A merge counts as clean when git merges it without a conflict and the result builds and passes its tests; when one branch was built on the other with `coop adopt`, the merge measured is the one after `coop restack`. The cost and time to a merged result add, when the merge is not clean, a third session that finishes it; without one they are unknown.',
    '',
    '<details><summary>Run by run</summary>',
    '',
    '| Run | Outcome | Plain merge | Built on the other | Files | Hunks | Lines | Cost | Slowest session | Integrator |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...current.perRun.map((run, i) =>
      `| ${i + 1} | ${run.effectiveOutcome} | ${run.outcome} | ${run.builtOnOther ? 'yes' : 'no'} | ${run.conflictFiles} | ${run.conflictHunks} | ${run.conflictingLines} | ${money(run.costUsd)} | ${duration(run.slowestSessionMs)} | ${run.integratorResolved == null ? '–' : `${money(run.integratorCostUsd)}${run.integratorResolved ? '' : ', not resolved'}`} |`),
    '',
    `Build ${current.builds.join(', ') || '–'}; model ${current.models.join(', ') || '–'}; Claude Code ${current.claude.map((v) => v.replace(/\s*\(Claude Code\)/, '')).join(', ') || 'unknown'}.`,
    reference ? `main: build ${reference.builds.join(', ') || '–'}.` : `No reference from main yet for the ${current.scenario} scenario${later(current)}: the first benchmarked merge sets it.`,
    '',
    '</details>',
    '',
  ];
  const errors = [...new Set(current.perRun.map((run) => run.error).filter(Boolean))];
  if (current.failedRuns > 0) lines.splice(2, 0, `> **${current.failedRuns} of ${plural(current.runs, 'run')} failed** before being measured, left out of every number${errors.length > 0 ? `: ${errors.map((error) => `\`${error.replaceAll('`', "'")}\``).join('; ')}` : ''}.`, '');
  if (current.invalidRuns > 0) lines.splice(2, 0, `> **${current.invalidRuns} of ${plural(current.runs, 'run')} invalid** (a session failed, timed out or changed nothing): see the logs.`, '');
  if (current.validRuns > 0 && current.validRuns < 5) lines.push(`_${current.validRuns} runs are few: agents never write the same code twice, so one clean merge more or less, or ±15% in cost, can be noise._`, '');
  return lines.join('\n');
}

/**
 * One table per scenario. With one, the table is the whole text; with several, they
 * come under one heading, in the order of summarizeByScenario.
 */
export function renderScenarios(sections, title) {
  if (sections.length === 1) return renderMarkdown({ ...sections[0], title });
  const kind = sections[0]?.current.kind ?? 'benchmark';
  return [
    `## ${title ?? `Benchmark: ${kind}`}`,
    '',
    ...sections.map((section) => renderMarkdown({ ...section, title: `Scenario \`${section.current.scenario}\`${later(section.current)}`, level: 3 })),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { files: [], references: [], history: path.join(HERE, 'results') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === '--reference') options.references.push(value());
    else if (arg === '--history') options.history = value();
    else if (arg === '--json') options.json = value();
    else if (arg === '--markdown') options.markdown = value();
    else if (arg === '--title') options.title = value();
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else options.files.push(arg);
  }
  if (options.files.length === 0) throw new Error('give at least one report');
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const reports = options.files.map((file) => JSON.parse(readFileSync(file, 'utf8')));
  const groups = summarizeByScenario(reports);
  const references = new Map(options.references.flatMap((file) => [...(readReference(file) ?? [])]));
  const sections = groups.map(({ key, reports: like, summary }) => ({
    current: summary,
    reference: references.get(key) ?? null,
    baseline: loadBaseline(options.history, like),
  }));
  const markdown = renderScenarios(sections, options.title);
  if (options.json) {
    const scenarios = Object.fromEntries(groups.map(({ key, summary }) => [key, summary]));
    writeFileSync(options.json, `${JSON.stringify({ scenarios }, null, 2)}\n`);
  }
  if (options.markdown) writeFileSync(options.markdown, markdown);
  else process.stdout.write(markdown);
  const unusable = (summary) => summary.validRuns === 0 || summary.invalidRuns > 0 || summary.failedRuns > 0;
  if (groups.some(({ summary }) => unusable(summary))) process.exitCode = 1;
}

// Real paths on both sides: started through a symbolic link, it must still run.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    console.error(`summarize: ${error.message}`);
    process.exitCode = 2;
  }
}

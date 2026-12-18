#!/usr/bin/env node
// Turns benchmark reports into the numbers the 1.0 goal is judged on, and the
// table a pull request shows: this change, next to main and to the baseline.
//
//   node bench/summarize.mjs <report.json>... [--reference <summary.json>]
//        [--history <dir>] [--json <out.json>] [--markdown <out.md>] [--title <text>]
//
// <report.json>       reports written by `node bench/run.mjs` (any number of runs each)
// --reference         main's numbers: a summary written earlier with --json, or
//                     a report (the newest committed one of the same kind)
// --history           directory of committed reports; its real runs without
//                     co-op are the baseline (default: bench/results)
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
  return {
    outcome,
    effectiveOutcome: MEASURED.has(outcome) ? effectiveOutcome(run) : outcome,
    ...(run.error ? { error: String(run.error).split('\n')[0] } : {}),
    builtOnOther: Boolean(run.restack?.merge),
    conflictFiles: merge?.conflictFiles ?? null,
    conflictHunks: merge?.conflictHunks ?? null,
    conflictingLines: merge ? conflicts.reduce((sum, conflict) => sum + (conflict.conflictingLines ?? 0), 0) : null,
    costUsd: costs.length > 0 && costs.every((cost) => typeof cost === 'number') ? costs.reduce((a, b) => a + b, 0) : null,
    slowestSessionMs: durations.length > 0 ? Math.max(...durations) : null,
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

/** The settings files a report's sessions read; null for reports from before the runner chose them. */
const settingSourcesOf = (report) => report.sessionConfig?.settingSources ?? null;

/**
 * The committed real runs without co-op: what the same work costs when nobody coordinates.
 * Given the reports under comparison, only the runs whose sessions read the same settings
 * files: an effort level or a plugin in the settings changes the cost as much as co-op does.
 */
export function loadBaseline(dir, like = []) {
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json') && !name.includes('dry-run'));
  } catch {
    return null;
  }
  const sources = new Set(like.map(settingSourcesOf));
  const reports = names
    .map((name) => JSON.parse(readFileSync(path.join(dir, name), 'utf8')))
    .filter((report) => report.mode === 'claude' && !report.withCoop)
    .filter((report) => sources.size === 0 || sources.has(settingSourcesOf(report)));
  const baseline = summarize(reports);
  return baseline.validRuns > 0 ? baseline : null;
}

/**
 * main's numbers, from a summary written with --json (the benchmark workflow
 * keeps those) or from a report of bench/run.mjs (a local run committed to
 * bench/results). Null, with a warning, when the file cannot be used.
 */
export function loadReference(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`summarize: no reference: ${error.message}`);
    return null;
  }
  const summary = Array.isArray(data.runs) ? summarize([data]) : Array.isArray(data.perRun) ? data : null;
  if (!summary) {
    console.error(`summarize: no reference: ${file} is neither a summary nor a report`);
    return null;
  }
  if (!(summary.validRuns > 0)) {
    console.error(`summarize: no reference: ${file} has no measured run`);
    return null;
  }
  return summary;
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

export function renderMarkdown({ current, reference, baseline, title }) {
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
    ['**Cost of the two sessions**, mean', (s) => money(s?.costUsd), (c, r) => percent(c.costUsd, r?.costUsd)],
    ['**Slowest session**, mean', (s) => duration(s?.slowestSessionMs), (c, r) => delta(c.slowestSessionMs, r?.slowestSessionMs, duration)],
  ];
  const lines = [
    `## ${title ?? `Benchmark: ${current.kind}`}`,
    '',
    header,
    `| --- | ${columns.map(() => '---').join(' | ')} | --- |`,
    ...rows.map(([label, cell, diff]) => `| ${label} | ${columns.map(([, summary]) => cell(summary)).join(' | ')} | ${diff(current, reference)} |`),
    '',
    'A merge counts as clean when git merges it without a conflict and the result builds and passes its tests; when one branch was built on the other with `coop adopt`, the merge measured is the one after `coop restack`.',
    '',
    '<details><summary>Run by run</summary>',
    '',
    '| Run | Outcome | Plain merge | Built on the other | Files | Hunks | Lines | Cost | Slowest session |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...current.perRun.map((run, i) =>
      `| ${i + 1} | ${run.effectiveOutcome} | ${run.outcome} | ${run.builtOnOther ? 'yes' : 'no'} | ${run.conflictFiles} | ${run.conflictHunks} | ${run.conflictingLines} | ${money(run.costUsd)} | ${duration(run.slowestSessionMs)} |`),
    '',
    `Build ${current.builds.join(', ') || '–'}; model ${current.models.join(', ') || '–'}; Claude Code ${current.claude.map((v) => v.replace(/\s*\(Claude Code\)/, '')).join(', ') || 'unknown'}.`,
    reference ? `main: build ${reference.builds.join(', ') || '–'}.` : 'No reference from main yet: the first benchmarked merge sets it.',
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

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { files: [], history: path.join(HERE, 'results') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === '--reference') options.reference = value();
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
  const current = summarize(reports);
  const reference = options.reference ? loadReference(options.reference) : null;
  const baseline = loadBaseline(options.history, reports);
  const markdown = renderMarkdown({ current, reference, baseline, title: options.title });
  if (options.json) writeFileSync(options.json, `${JSON.stringify(current, null, 2)}\n`);
  if (options.markdown) writeFileSync(options.markdown, markdown);
  else process.stdout.write(markdown);
  if (current.validRuns === 0 || current.invalidRuns > 0 || current.failedRuns > 0) process.exitCode = 1;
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

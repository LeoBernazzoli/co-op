// The numbers a pull request is judged on: bench/summarize.mjs over the
// committed reports, and over runs shaped like the ones co-op can now produce.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './helpers.mjs';
import { effectiveOutcome, loadBaseline, loadReference, measureRun, renderMarkdown, summarize } from '../bench/summarize.mjs';

const RESULTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'results');
const report = (stamp) => JSON.parse(readFileSync(join(RESULTS, `${stamp}.json`), 'utf8'));
const SHARING = ['2026-12-14T16-20-19Z', '2026-12-14T21-31-35Z', '2026-12-14T21-52-09Z', '2026-12-14T22-05-16Z'];

const session = (costUsd, durationMs) => ({ ok: true, hasChanges: true, costUsd, durationMs, models: ['m'] });
const conflict = (path, hunks, conflictingLines) => ({ path, hunks, conflictingLines });

test('the merge after coop restack is the one that counts when one branch was built on the other', () => {
  const run = {
    outcome: 'textual-conflict',
    sessions: { 'feature-a': session(1.5, 200_000), 'feature-b': session(2, 260_000) },
    merge: { conflictFiles: 1, conflictHunks: 2, steps: [{ conflicts: [conflict('src/Toolbar.tsx', 2, 40)] }] },
    restack: { outcome: 'clean', merge: { clean: true, conflictFiles: 0, conflictHunks: 0, conflicts: [] } },
  };
  assert.equal(effectiveOutcome(run), 'clean');
  assert.deepEqual(measureRun(run), {
    outcome: 'textual-conflict',
    effectiveOutcome: 'clean',
    builtOnOther: true,
    conflictFiles: 0,
    conflictHunks: 0,
    conflictingLines: 0,
    costUsd: 3.5,
    slowestSessionMs: 260_000,
  });
});

test('without a restack, the plain merge is measured', () => {
  const run = {
    outcome: 'textual-conflict',
    sessions: { 'feature-a': session(1, 1000), 'feature-b': session(null, 3000) },
    merge: { conflictFiles: 2, conflictHunks: 3, steps: [{ conflicts: [] }, { conflicts: [conflict('a', 1, 10), conflict('b', 2, 5)] }] },
  };
  const measured = measureRun(run);
  assert.equal(measured.effectiveOutcome, 'textual-conflict');
  assert.equal(measured.builtOnOther, false);
  assert.equal(measured.conflictingLines, 15);
  assert.equal(measured.costUsd, null, 'a cost that was lost is unknown, not zero');
  assert.equal(measured.slowestSessionMs, 3000);
});

test('the committed runs with code sharing give the numbers bench/README.md reports', () => {
  const summary = summarize(SHARING.map(report));
  assert.equal(summary.kind, 'co-op + code sharing');
  assert.equal(summary.validRuns, 4);
  assert.equal(summary.clean, 0);
  assert.deepEqual(summary.perRun.map((run) => run.conflictingLines), [43, 38, 53, 75]);
  assert.equal(summary.costUsd.toFixed(2), '3.49');
});

test('the baseline is the committed real runs without co-op', () => {
  const baseline = loadBaseline(RESULTS, SHARING.map(report));
  assert.equal(baseline.kind, 'baseline');
  assert.equal(baseline.validRuns, 3);
  assert.equal(baseline.costUsd.toFixed(2), '2.62');
  assert.equal(loadBaseline(join(RESULTS, 'no-such-dir')), null);
});

test('the baseline only counts runs whose sessions read the same settings files', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-baseline-'));
  try {
    const shaped = (cost, settingSources) => ({
      mode: 'claude',
      withCoop: false,
      sessionConfig: settingSources ? { settingSources } : { model: 'default' },
      runs: [{ index: 1, outcome: 'textual-conflict', sessions: { 'feature-a': session(cost, 1000), 'feature-b': session(cost, 1000) }, merge: { conflictFiles: 1, conflictHunks: 1, steps: [] } }],
    });
    writeFileSync(join(dir, 'old.json'), JSON.stringify(shaped(1, null)));
    writeFileSync(join(dir, 'isolated.json'), JSON.stringify(shaped(2, 'project,local')));
    const under = { ...shaped(5, 'project,local'), withCoop: true };
    assert.equal(loadBaseline(dir, [under]).costUsd, 4);
    assert.equal(loadBaseline(dir, [{ ...under, sessionConfig: {} }]).costUsd, 2);
    assert.equal(loadBaseline(dir, [{ ...under, sessionConfig: { settingSources: 'user,project,local' } }]), null);
    assert.equal(loadBaseline(dir).validRuns, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an invalid run is counted apart and announced', () => {
  const ok = { outcome: 'clean', sessions: { a: session(1, 1000) }, merge: { conflictFiles: 0, conflictHunks: 0, steps: [] } };
  const broken = { outcome: 'invalid', sessions: { a: { ok: false } }, merge: {} };
  const current = summarize([{ withCoop: true, coop: { shareCode: true }, runs: [ok, broken] }]);
  assert.equal(current.validRuns, 1);
  assert.equal(current.invalidRuns, 1);
  assert.equal(current.clean, 1);
  const markdown = renderMarkdown({ current, reference: null, baseline: null });
  assert.match(markdown, /1 of 2 runs invalid/);
  assert.match(markdown, /No reference from main yet/);
});

test('the table compares the change with main', () => {
  const current = summarize(SHARING.slice(0, 2).map(report));
  const reference = summarize(SHARING.slice(2).map(report));
  const markdown = renderMarkdown({ current, reference, baseline: loadBaseline(RESULTS, SHARING.map(report)) });
  assert.match(markdown, /\| \*\*Clean merges\*\* \| 0\/3 \| 0\/2 \| 0\/2 \| = \|/);
  assert.match(markdown, /Conflict files, mean \| 8 \| 2 \| 1 \| −1 \|/);
});

test('the command line writes both files, even started through a symbolic link, and fails on an invalid run', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-summary-'));
  try {
    const link = join(dir, 'summarize.mjs');
    symlinkSync(join(RESULTS, '..', 'summarize.mjs'), link);
    const good = await run(process.execPath, [link, join(RESULTS, `${SHARING[0]}.json`), '--json', join(dir, 's.json'), '--markdown', join(dir, 's.md')]);
    assert.equal(good.code, 0, good.stderr);
    assert.equal(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).validRuns, 1);
    assert.match(readFileSync(join(dir, 's.md'), 'utf8'), /^## Benchmark: co-op \+ code sharing/);

    const invalid = report(SHARING[1]);
    invalid.runs[0].outcome = 'invalid';
    writeFileSync(join(dir, 'invalid.json'), JSON.stringify(invalid));
    const bad = await run(process.execPath, [link, join(dir, 'invalid.json')]);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /1 of 1 run invalid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main\'s reference is a summary or a committed report, and a missing one is no reference', () => {
  const fromReport = loadReference(join(RESULTS, `${SHARING[3]}.json`));
  assert.equal(fromReport.validRuns, 1);
  assert.equal(fromReport.perRun[0].conflictingLines, 75);

  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-reference-'));
  try {
    writeFileSync(join(dir, 'summary.json'), JSON.stringify(fromReport));
    assert.deepEqual(loadReference(join(dir, 'summary.json')), fromReport);
    writeFileSync(join(dir, 'other.json'), '{"hello":1}');
    assert.equal(loadReference(join(dir, 'other.json')), null);
    assert.equal(loadReference(join(dir, 'missing.json')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #23: a run the runner could not finish has an error and no outcome.
const FAILED = '2026-12-14T22-14-15Z';

test('a run that failed before it was measured counts in no mean and no rate', () => {
  const failed = summarize([report(FAILED)]);
  assert.equal(failed.validRuns, 0);
  assert.equal(failed.failedRuns, 1);
  assert.equal(failed.invalidRuns, 0);
  assert.equal(failed.conflictFiles, null, 'nothing measured is unknown, not zero');
  assert.equal(failed.costUsd, null);
  assert.equal(failed.perRun[0].outcome, 'failed');
  assert.match(failed.perRun[0].error, /^git clone .* failed with code 128:$/);

  const mixed = summarize([...SHARING, FAILED].map(report));
  assert.equal(mixed.runs, 5);
  assert.equal(mixed.validRuns, 4);
  assert.equal(mixed.failedRuns, 1);
  assert.equal(mixed.conflictFiles, 1.5, 'the mean of 1, 1, 2 and 2, not of five runs');
  assert.equal(mixed.costUsd.toFixed(2), '3.49');

  const markdown = renderMarkdown({ current: mixed, reference: null, baseline: null });
  assert.match(markdown, /\*\*1 of 5 runs failed\*\* before being measured, left out of every number: `git clone /);
  assert.match(markdown, /\| \*\*Clean merges\*\* \| – \| – \| 0\/4 \|/);
});

test('a batch with a valid restack still counts it, next to a failed run', () => {
  const restacked = {
    outcome: 'textual-conflict',
    sessions: { 'feature-a': session(1.5, 200_000), 'feature-b': session(2, 260_000) },
    merge: { conflictFiles: 1, conflictHunks: 2, steps: [{ conflicts: [conflict('src/Toolbar.tsx', 2, 40)] }] },
    restack: { outcome: 'clean', merge: { clean: true, conflictFiles: 0, conflictHunks: 0, conflicts: [] } },
  };
  const summary = summarize([{ withCoop: true, coop: { shareCode: true }, runs: [restacked, { index: 2, error: 'boom' }] }]);
  assert.deepEqual([summary.validRuns, summary.failedRuns, summary.clean, summary.builtOnOther], [1, 1, 1, 1]);
  assert.equal(summary.conflictFiles, 0);
  assert.equal(summary.costUsd, 3.5);
});

test('a report or a summary with no measured run is no reference', () => {
  assert.equal(loadReference(join(RESULTS, `${FAILED}.json`)), null);
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-reference-'));
  try {
    writeFileSync(join(dir, 'summary.json'), JSON.stringify(summarize([report(FAILED)])));
    assert.equal(loadReference(join(dir, 'summary.json')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the command line fails on a batch with a failed run', async () => {
  const result = await run(process.execPath, [join(RESULTS, '..', 'summarize.mjs'), join(RESULTS, `${SHARING[0]}.json`), join(RESULTS, `${FAILED}.json`)]);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /1 of 2 runs failed/);
});

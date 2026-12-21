// The numbers a pull request is judged on: bench/summarize.mjs over the
// committed reports, and over runs shaped like the ones co-op can now produce.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './helpers.mjs';
import {
  effectiveOutcome,
  loadBaseline,
  loadReference,
  measureRun,
  readReference,
  renderMarkdown,
  renderScenarios,
  summarize,
  summarizeByScenario,
} from '../bench/summarize.mjs';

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
    integratorCostUsd: null,
    integratorResolved: null,
    mergedCostUsd: 3.5,
    toMergedMs: 260_000,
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

test('a merge that is not clean costs what the integrator spent to finish it, and is unknown without one', () => {
  const run = {
    outcome: 'textual-conflict',
    sessions: { 'feature-a': session(1, 1000), 'feature-b': session(2, 3000) },
    merge: { conflictFiles: 1, conflictHunks: 1, steps: [{ conflicts: [conflict('a', 1, 10)] }] },
  };
  assert.equal(measureRun(run).mergedCostUsd, null, 'a baseline from before the integrator is not resolved for free');
  const resolved = measureRun({ ...run, resolution: { costUsd: 0.5, durationMs: 2000, check: { ok: false } } });
  assert.equal(resolved.mergedCostUsd, 3.5);
  assert.equal(resolved.toMergedMs, 5000);
  assert.equal(resolved.integratorResolved, false);
  assert.match(renderMarkdown({ current: summarize([{ withCoop: false, runs: [{ ...run, resolution: { costUsd: 0.5, durationMs: 2000, check: { ok: true } } }] }]), reference: null, baseline: null }),
    /\| \*\*Cost to a merged result\*\*, mean \| – \| – \| \$3\.50 \|[^\n]*\n[^\n]*\n\| \*\*Time to a merged result\*\*, mean \| – \| – \| 0m05s \|/);
  assert.match(renderMarkdown({ current: summarize([{ withCoop: false, runs: [run, { ...run, resolution: { costUsd: 0.5, durationMs: 2000, check: { ok: true } } }] }]), reference: null, baseline: null }),
    /\| \*\*Cost to a merged result\*\*, mean \| – \| – \| \$3\.50 \(1 of 2 runs\) \|/, 'a mean that leaves a run out says so');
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
    assert.equal(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).scenarios.toolbar.validRuns, 1);
    assert.match(readFileSync(join(dir, 's.md'), 'utf8'), /^## Benchmark: co-op \+ code sharing, toolbar scenario/);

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

// #4: three scenarios, never averaged together.
const shapedRun = (cost, outcome = 'textual-conflict') => ({
  index: 1,
  outcome,
  sessions: { 'feature-a': session(cost, 1000), 'feature-b': session(cost, 2000) },
  merge: { conflictFiles: outcome === 'clean' ? 0 : 1, conflictHunks: outcome === 'clean' ? 0 : 1, steps: [] },
});
const shapedReport = ({ scenario, withCoop = false, model = 'claude-opus-5-5', cost = 1, outcome, stagger } = {}) => ({
  mode: 'claude',
  withCoop,
  coop: withCoop ? { shareCode: true, build: 'b' } : null,
  ...(scenario ? { scenario } : {}),
  ...(stagger ? { stagger: { feature: 'feature-b', seconds: stagger } } : {}),
  sessionConfig: { model, settingSources: 'project,local' },
  runs: [shapedRun(cost, outcome)],
});

test('reports are summarized scenario by scenario, toolbar first, and a report without a scenario is the toolbar pair', () => {
  const groups = summarizeByScenario([
    shapedReport({ scenario: 'module-split', withCoop: true, cost: 3 }),
    shapedReport({ withCoop: true, cost: 1, outcome: 'clean' }),
    shapedReport({ scenario: 'field-rename', withCoop: true, cost: 2, outcome: 'semantic-conflict' }),
    shapedReport({ scenario: 'toolbar', withCoop: true, cost: 2 }),
  ]);
  assert.deepEqual(groups.map((group) => group.scenario), ['toolbar', 'field-rename', 'module-split']);
  assert.deepEqual(groups.map((group) => group.summary.runs), [2, 1, 1]);
  assert.deepEqual(groups.map((group) => group.summary.costUsd), [3, 4, 6]);
  assert.equal(groups[0].summary.clean, 1);
  assert.equal(groups[1].summary.scenario, 'field-rename');
});

test('the baseline of a scenario is its own, on the same model', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-baseline-'));
  try {
    writeFileSync(join(dir, 'toolbar.json'), JSON.stringify(shapedReport({ cost: 1 })));
    writeFileSync(join(dir, 'rename.json'), JSON.stringify(shapedReport({ scenario: 'field-rename', cost: 2 })));
    writeFileSync(join(dir, 'rename-sonnet.json'), JSON.stringify(shapedReport({ scenario: 'field-rename', model: 'claude-sonnet-5-5', cost: 7 })));
    const rename = shapedReport({ scenario: 'field-rename', withCoop: true });
    assert.equal(loadBaseline(dir, [rename]).costUsd, 4);
    assert.equal(loadBaseline(dir, [rename]).scenario, 'field-rename');
    assert.equal(loadBaseline(dir, [{ ...rename, sessionConfig: { model: 'claude-sonnet-5-5', settingSources: 'project,local' } }]).costUsd, 14);
    assert.equal(loadBaseline(dir, [shapedReport({ withCoop: true })]).costUsd, 2);
    assert.equal(loadBaseline(dir, [shapedReport({ scenario: 'module-split', withCoop: true })]), null, 'no baseline yet');
    assert.equal(loadBaseline(dir).costUsd, 2, 'with nothing to compare, the toolbar pair');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a model left to the default is told by the models the sessions used', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-baseline-'));
  try {
    const old = { ...shapedReport({ cost: 3 }), sessionConfig: { model: 'default', settingSources: 'project,local' } };
    writeFileSync(join(dir, 'old.json'), JSON.stringify(old));
    assert.equal(loadBaseline(dir, [{ ...shapedReport({ withCoop: true }), sessionConfig: { model: 'm', settingSources: 'project,local' } }]).costUsd, 6);
    assert.equal(loadBaseline(dir, [shapedReport({ withCoop: true })]), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main\'s reference is read scenario by scenario, from a report, an older summary or a summary of several scenarios', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-reference-'));
  try {
    const toolbar = summarize([shapedReport({ withCoop: true, cost: 1 })]);
    const rename = summarize([shapedReport({ scenario: 'field-rename', withCoop: true, cost: 2 })]);
    const failed = summarize([{ ...shapedReport({ scenario: 'module-split', withCoop: true }), runs: [{ index: 1, error: 'boom' }] }]);
    writeFileSync(join(dir, 'several.json'), JSON.stringify({ scenarios: { toolbar, 'field-rename': rename, 'module-split': failed } }));
    const several = readReference(join(dir, 'several.json'));
    assert.deepEqual([...several.keys()], ['toolbar', 'field-rename'], 'a scenario with no measured run is no reference');
    assert.equal(loadReference(join(dir, 'several.json'), 'field-rename').costUsd, 4);
    assert.equal(loadReference(join(dir, 'several.json'), 'module-split'), null);

    const older = { ...toolbar };
    delete older.scenario;
    writeFileSync(join(dir, 'older.json'), JSON.stringify(older));
    assert.equal(loadReference(join(dir, 'older.json')).costUsd, 2);
    assert.equal(loadReference(join(dir, 'older.json'), 'field-rename'), null);

    writeFileSync(join(dir, 'report.json'), JSON.stringify(shapedReport({ scenario: 'field-rename', withCoop: true, cost: 5 })));
    assert.equal(loadReference(join(dir, 'report.json'), 'field-rename').costUsd, 10);
    assert.equal(loadReference(join(dir, 'report.json')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('several scenarios give one table each, under one heading', () => {
  const sections = summarizeByScenario([
    shapedReport({ withCoop: true, cost: 1, outcome: 'clean' }),
    shapedReport({ scenario: 'field-rename', withCoop: true, cost: 2, outcome: 'semantic-conflict' }),
  ]).map(({ summary }) => ({ current: summary, reference: null, baseline: null }));
  const markdown = renderScenarios(sections, 'Benchmark: three scenarios');
  assert.match(markdown, /^## Benchmark: three scenarios\n\n### Scenario `toolbar`\n/);
  assert.match(markdown, /### Scenario `field-rename`\n/);
  assert.equal(markdown.match(/\| \*\*Clean merges\*\* /g).length, 2);
  assert.match(markdown, /No reference from main yet for the field-rename scenario/);
  assert.match(renderScenarios(sections.slice(1)), /^## Benchmark: co-op \+ code sharing, field-rename scenario\n/);
});

test('the command line writes every scenario to the summary, and fails when one of them has no valid run', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-summary-'));
  try {
    writeFileSync(join(dir, 'toolbar.json'), JSON.stringify(shapedReport({ withCoop: true, outcome: 'clean' })));
    writeFileSync(join(dir, 'rename.json'), JSON.stringify(shapedReport({ scenario: 'field-rename', withCoop: true })));
    const script = join(RESULTS, '..', 'summarize.mjs');
    const both = await run(process.execPath, [script, join(dir, 'toolbar.json'), join(dir, 'rename.json'), '--history', dir, '--json', join(dir, 's.json')]);
    assert.equal(both.code, 0, both.stderr);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).scenarios), ['toolbar', 'field-rename']);

    const reference = await run(process.execPath, [script, join(dir, 'rename.json'), '--reference', join(dir, 's.json'), '--history', join(dir, 'none')]);
    assert.match(reference.stdout, /\| Baseline, no co-op \| main \(1 run\) \| This change \(1 run\) \|/);

    writeFileSync(join(dir, 'main-rename.json'), JSON.stringify(shapedReport({ scenario: 'field-rename', withCoop: true, cost: 9 })));
    const two = await run(process.execPath, [script, join(dir, 'toolbar.json'), join(dir, 'rename.json'), '--history', dir,
      '--reference', join(dir, 's.json'), '--reference', join(dir, 'main-rename.json'), '--reference', join(dir, 'missing.json')]);
    assert.equal(two.code, 0, two.stderr);
    assert.match(two.stdout, /### Scenario `toolbar`[^#]*\| Cost of the two sessions, mean \| – \| \$2\.00 \| \$2\.00 \| \+0% \|/, 'no baseline: the history holds only runs with co-op');
    assert.match(two.stdout, /### Scenario `field-rename`[^#]*\| Cost of the two sessions, mean \| – \| \$18\.00 \| \$2\.00 \| −89% \|/, 'the last file with the scenario counts');
    assert.match(two.stderr, /no reference: .*missing\.json/);

    writeFileSync(join(dir, 'failed.json'), JSON.stringify({ ...shapedReport({ scenario: 'module-split', withCoop: true }), runs: [{ index: 1, error: 'boom' }] }));
    const failed = await run(process.execPath, [script, join(dir, 'toolbar.json'), join(dir, 'failed.json'), '--history', dir]);
    assert.equal(failed.code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runs whose second session started later are compared only with runs started the same way', async () => {
  const groups = summarizeByScenario([
    shapedReport({ scenario: 'field-rename', withCoop: true, cost: 2, stagger: 60 }),
    shapedReport({ scenario: 'field-rename', withCoop: true, cost: 1 }),
    shapedReport({ withCoop: true, cost: 1 }),
    shapedReport({ scenario: 'field-rename', withCoop: true, cost: 4, stagger: 60 }),
  ]);
  assert.deepEqual(groups.map((group) => group.key), ['toolbar', 'field-rename', 'field-rename@60s'], 'after the scenario started together');
  assert.deepEqual(groups.map((group) => group.summary.costUsd), [2, 2, 6]);
  assert.deepEqual(groups.map((group) => group.summary.stagger), [0, 0, 60]);

  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-stagger-'));
  try {
    writeFileSync(join(dir, 'together.json'), JSON.stringify(shapedReport({ scenario: 'field-rename', cost: 1 })));
    writeFileSync(join(dir, 'later.json'), JSON.stringify(shapedReport({ scenario: 'field-rename', cost: 5, stagger: 60 })));
    const later = shapedReport({ scenario: 'field-rename', withCoop: true, cost: 3, stagger: 60 });
    assert.equal(loadBaseline(dir, [later]).costUsd, 10);
    assert.equal(loadBaseline(dir, [shapedReport({ scenario: 'field-rename', withCoop: true })]).costUsd, 2, 'a report from before --stagger started both together');
    assert.equal(loadBaseline(dir, [shapedReport({ scenario: 'field-rename', withCoop: true, stagger: 30 })]), null);

    const markdown = renderScenarios(groups.map(({ summary }) => ({ current: summary, reference: null, baseline: null })));
    assert.match(markdown, /### Scenario `field-rename`\n/);
    assert.match(markdown, /### Scenario `field-rename`, second session 60 s later\n/);
    assert.match(markdown, /No reference from main yet for the field-rename scenario, second session 60 s later:/);
    assert.match(renderMarkdown({ current: groups[2].summary, reference: null, baseline: null }), /^## Benchmark: co-op \+ code sharing, field-rename scenario, second session 60 s later\n/);

    // main's numbers come back under the same key, so a later run meets the later reference only.
    writeFileSync(join(dir, 'coop-later.json'), JSON.stringify(later));
    writeFileSync(join(dir, 'coop-together.json'), JSON.stringify(shapedReport({ scenario: 'field-rename', withCoop: true, cost: 7 })));
    const script = join(RESULTS, '..', 'summarize.mjs');
    const written = await run(process.execPath, [script, join(dir, 'coop-later.json'), join(dir, 'coop-together.json'), '--history', dir, '--json', join(dir, 's.json')]);
    assert.equal(written.code, 0, written.stderr);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).scenarios), ['field-rename', 'field-rename@60s']);
    assert.equal(loadReference(join(dir, 's.json'), 'field-rename', 60).costUsd, 6);
    assert.equal(loadReference(join(dir, 's.json'), 'field-rename').costUsd, 14);
    const compared = await run(process.execPath, [script, join(dir, 'coop-later.json'), '--history', dir, '--reference', join(dir, 's.json')]);
    assert.match(compared.stdout, /\| Cost of the two sessions, mean \| \$10\.00 \| \$6\.00 \| \$6\.00 \| \+0% \|/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

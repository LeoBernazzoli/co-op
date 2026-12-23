// #4: the benchmark's scenarios, each a pair of tasks (or five) in bench/tasks/<name>/.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './helpers.mjs';
import { DEFAULT_SCENARIO, extractSymbols, loadScenario, parseGoSummary, parseUnittestSummary } from '../bench/run.mjs';
import { DEFAULT_SCENARIO as SUMMARY_DEFAULT } from '../bench/summarize.mjs';

const BENCH = join(dirname(fileURLToPath(import.meta.url)), '..', 'bench');
const TASKS = join(BENCH, 'tasks');
// The first three share bench/app; the others bring an app of their own.
const SHARED = ['field-rename', 'module-split', 'toolbar'];
const FIVE = { 'five-people': 'py-service', 'five-people-go': 'go-inventory', 'five-people-ts': 'ts-monorepo' };
const OWN = [...Object.keys(FIVE), 'go-inventory', 'py-service', 'ts-monorepo'];
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

test('the nine scenarios bench/README.md describes are there, and nothing else is', () => {
  const names = readdirSync(TASKS, { withFileTypes: true }).map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`).sort();
  assert.deepEqual(names, [...SHARED, ...OWN].map((name) => `${name}/`).sort());
  for (const name of SHARED) assert.deepEqual(readdirSync(join(TASKS, name)).sort(), ['feature-a.md', 'feature-b.md']);
  for (const name of [...SHARED, ...OWN]) assert.ok(readdirSync(join(BENCH, 'fixtures', name)).includes('expected.json'), name);
});

test('a scenario without an app of its own gets bench/app and npm; one with its own says what differs', async () => {
  for (const name of [...SHARED, ...OWN]) {
    const { app } = await loadScenario(name);
    assert.ok(readdirSync(join(BENCH, app.dir)).includes('README.md'), name);
    if (SHARED.includes(name)) assert.deepEqual([app.dir, app.install, app.build, app.test, app.counts, app.allowedTools.length], ['app', 'npm ci', 'npm run build', 'npm test', 'vitest', 10]);
    // The sessions must be able to run what the prompt asks them to.
    for (const command of [app.build, app.test]) assert.ok(app.allowedTools.some((rule) => rule === `Bash(${command})` || (rule.endsWith(':*)') && command.startsWith(rule.slice(5, -3)))), `${name}: ${command}`);
  }
  assert.equal((await loadScenario('py-service')).app.install, null);
});

test('the scenarios of five have five tasks, on the app of a pair, and five-people that pair\'s two; the others stay pairs', async () => {
  for (const [name, pair] of Object.entries(FIVE)) {
    const { prompts, app } = await loadScenario(name);
    assert.deepEqual(Object.keys(prompts), ['feature-a', 'feature-b', 'feature-c', 'feature-d', 'feature-e']);
    const its = (await loadScenario(pair)).app;
    for (const key of ['dir', 'install', 'build', 'test']) assert.equal(app[key], its[key], `${name}: ${key}`);
  }
  const [five, pair] = [await loadScenario('five-people'), await loadScenario('py-service')];
  for (const feature of ['feature-a', 'feature-b']) assert.equal(five.prompts[feature], pair.prompts[feature]);
  for (const name of [...SHARED, ...OWN].filter((name) => !(name in FIVE))) assert.equal(Object.keys((await loadScenario(name)).prompts).length, 2, name);
});

test('tests are counted in the output of unittest and of go test -v', () => {
  assert.deepEqual(parseUnittestSummary('....\n----\nRan 43 tests in 0.040s\n\nOK\n'), { passed: 43, failed: 0, total: 43 });
  assert.deepEqual(parseUnittestSummary('Ran 47 tests in 0.1s\n\nFAILED (failures=2, errors=1, skipped=3)\n'), { passed: 41, failed: 3, total: 47 });
  assert.deepEqual(parseUnittestSummary('Ran 2 tests in 0.1s\n\nFAILED (failures=1, expected failures=1)\n'), { passed: 1, failed: 1, total: 2 });
  assert.deepEqual(parseUnittestSummary('Ran 2 tests in 0.1s\n\nOK (expected failures=1)\n'), { passed: 2, failed: 0, total: 2 });
  assert.equal(parseUnittestSummary('No module named unittest'), null);
  assert.deepEqual(parseGoSummary('=== RUN   TestA\n--- PASS: TestA (0.00s)\n    --- PASS: TestA/one (0.00s)\n--- FAIL: TestB (0.00s)\nFAIL\n--- SKIP: TestC (0.00s)\n'), { passed: 1, failed: 1, total: 3 });
  assert.equal(parseGoSummary('FAIL\tstockroom/internal/stock [build failed]\n'), null);
});

test('duplicated work is told by the names a Python module or a Go package offers', () => {
  const names = (source, file) => [...extractSymbols(source, file).exported.keys()];
  assert.deepEqual(names('class Loan:\n    def is_open(self): ...\n\ndef _row(): ...\n\nasync def fetch(): ...\n', 'shed/loan.py'), ['Loan', 'fetch']);
  assert.deepEqual(names('type Lot struct {\n\tOnHand int\n}\n\nfunc (l *Ledger) WriteOff(sku string) int {\n}\n\nfunc (Lot) Expired() bool {\n}\n\nfunc New() *Ledger {\n}\n\nfunc byExpiry() {}\n\nvar ErrLot = 1\n', 'stock/lot.go'), ['Lot', 'Ledger.WriteOff', 'Lot.Expired', 'New', 'ErrLot']);
});

test('the monorepo is well over a thousand source files, the same at every call', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-monorepo-'));
  try {
    const { app } = await loadScenario('ts-monorepo');
    const trees = [];
    for (const copy of ['one', 'two']) {
      const root = join(dir, copy);
      cpSync(join(BENCH, app.dir), root, { recursive: true, filter: (source) => !/[/\\](?:node_modules|dist)$/.test(source) });
      const made = await run(process.execPath, [join(BENCH, app.generate), root]);
      assert.equal(made.code, 0, made.stderr);
      const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
      trees.push(files.map((file) => `${file.slice(root.length)} ${sha256(readFileSync(file, 'utf8'))}`));
    }
    assert.ok(trees[0].filter((line) => /\.ts /.test(line)).length > 1200);
    assert.deepEqual(trees[0], trees[1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every prompt asks for what the runner measures: a build and tests that pass, and nothing committed', async () => {
  for (const name of [...SHARED, ...OWN]) {
    const scenario = await loadScenario(name);
    assert.equal(scenario.ok, true, scenario.reason);
    for (const [feature, prompt] of Object.entries(scenario.prompts)) {
      const { build, test: tests } = scenario.app;
      assert.ok(prompt.includes(`\`${build}\` and \`${tests}\` must both pass when you are done. Leave the changes uncommitted`), `${name}/${feature}`);
      assert.match(prompt, /Do not add dependencies( other than that extra)?\./, `${name}/${feature}`);
      assert.doesNotMatch(prompt, /co-?op|other (agent|developer|branch)/i, `${name}/${feature} must not hint at the other side`);
    }
  }
});

test('the toolbar pair moved without a byte changed, so its reports still compare', async () => {
  const scenario = await loadScenario('toolbar');
  const recorded = JSON.parse(readFileSync(join(BENCH, 'results', '2026-12-18T02-27-08Z.json'), 'utf8')).tasks;
  assert.equal(sha256(scenario.prompts['feature-a']), recorded['feature-a'].sha256);
  assert.equal(sha256(scenario.prompts['feature-b']), recorded['feature-b'].sha256);
  assert.equal(DEFAULT_SCENARIO, 'toolbar');
  assert.equal(SUMMARY_DEFAULT, DEFAULT_SCENARIO);
});

test('an unknown, empty or ill-formed scenario is refused with the list of those there are', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-tasks-'));
  try {
    mkdirSync(join(dir, 'half'));
    writeFileSync(join(dir, 'half', 'feature-a.md'), 'Do a thing.\n');
    mkdirSync(join(dir, 'empty'));
    writeFileSync(join(dir, 'empty', 'feature-a.md'), '\n');
    writeFileSync(join(dir, 'empty', 'feature-b.md'), 'Do another.\n');
    assert.match((await loadScenario('half', dir)).reason, /^Unknown scenario "half": no feature-b\.md .* Available: empty, half$/);
    assert.match((await loadScenario('empty', dir)).reason, /no feature-a\.md/);
    assert.match((await loadScenario('../toolbar', dir)).reason, /is not a scenario name/);
    assert.equal((await loadScenario('nowhere', join(dir, 'missing'))).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the command line refuses an unknown scenario, for a dry run too, before starting anything', async () => {
  const script = join(BENCH, 'run.mjs');
  const unknown = await run(process.execPath, [script, '--scenario', 'nope']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown scenario "nope".*Available: field-rename, five-people, five-people-go, five-people-ts, go-inventory, module-split, py-service, toolbar, ts-monorepo/);
  const dry = await run(process.execPath, [script, '--dry-run', '--scenario', 'nope']);
  assert.equal(dry.code, 2);
  assert.match(dry.stderr, /Unknown scenario "nope"/);
});

test('the command line takes --stagger in whole seconds, and refuses anything else before starting', async () => {
  const script = join(BENCH, 'run.mjs');
  for (const value of ['1.5', '-3', 'soon', '3601']) {
    const refused = await run(process.execPath, [script, '--stagger', value]);
    assert.equal(refused.code, 2, value);
  }
  assert.match((await run(process.execPath, [script, '--stagger', '1.5'])).stderr, /--stagger takes a whole number of seconds, from 0 to 3600/);
  assert.match((await run(process.execPath, [script, '--help'])).stdout, /--stagger <s>/);
});

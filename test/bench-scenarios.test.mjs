// #4: the benchmark's scenarios, each a pair of tasks in bench/tasks/<name>/.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './helpers.mjs';
import { DEFAULT_SCENARIO, loadScenario } from '../bench/run.mjs';
import { DEFAULT_SCENARIO as SUMMARY_DEFAULT } from '../bench/summarize.mjs';

const BENCH = join(dirname(fileURLToPath(import.meta.url)), '..', 'bench');
const TASKS = join(BENCH, 'tasks');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

test('the three scenarios bench/README.md describes are there, and nothing else is', () => {
  const names = readdirSync(TASKS, { withFileTypes: true }).map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`).sort();
  assert.deepEqual(names, ['field-rename/', 'module-split/', 'toolbar/']);
  for (const name of ['field-rename', 'module-split', 'toolbar']) assert.deepEqual(readdirSync(join(TASKS, name)).sort(), ['feature-a.md', 'feature-b.md']);
});

test('every prompt asks for what the runner measures: a build and tests that pass, and nothing committed', async () => {
  for (const name of ['field-rename', 'module-split', 'toolbar']) {
    const scenario = await loadScenario(name);
    assert.equal(scenario.ok, true, scenario.reason);
    for (const [feature, prompt] of Object.entries(scenario.prompts)) {
      assert.match(prompt, /`npm run build` and `npm test` must both pass when you are done\. Leave the changes uncommitted/, `${name}/${feature}`);
      assert.match(prompt, /Do not add dependencies\./, `${name}/${feature}`);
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

test('the command line refuses an unknown scenario, and a scenario with a dry run, before starting anything', async () => {
  const script = join(BENCH, 'run.mjs');
  const unknown = await run(process.execPath, [script, '--scenario', 'nope']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown scenario "nope".*Available: field-rename, module-split, toolbar/);
  const dry = await run(process.execPath, [script, '--dry-run', '--scenario', 'toolbar']);
  assert.equal(dry.code, 2);
  assert.match(dry.stderr, /a dry run has none/);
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

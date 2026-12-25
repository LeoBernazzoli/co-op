// node scripts/test-part.mjs 2/6: the tests of one CI machine out of six. The slowest files are dealt first, one to each
// part, and start first: the slowest part is what everybody waits for.
import { readdirSync } from 'node:fs';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

// The slowest in CI on 2026-12-25, slowest first. An old list costs time, never a test.
const SLOW = [
  'restack-part', 'restack-keeps-2', 'imports', 'invite', 'adopt-undone', 'messages', 'restack-keeps-1', 'many-people',
  'restack-keeps', 'adopt-undone-3', 'three-chain', 'restack-keeps-4', 'adopt-undone-2', 'restack-join', 'restack-keeps-3', 'false-stops',
  'five-people-2', 'lock-files', 'five-more', 'added-by-a-teammate', 'adopt-base', 'many-files', 'opencode', 'adopt-restructure-fits',
];
const [part, parts] = process.argv[2].split('/').map(Number);
const rank = (file) => (SLOW.indexOf(file.replace('.test.mjs', '')) + 1 || Infinity);
const all = readdirSync('test').filter((file) => file.endsWith('.test.mjs')).sort((a, b) => (rank(a) === rank(b) ? (a < b ? -1 : 1) : rank(a) - rank(b)));
// Dealt back and forth: 1 2 3 3 2 1.
const files = all.filter((_, i) => part - 1 === (Math.floor(i / parts) % 2 ? parts - 1 - (i % parts) : i % parts)).map((file) => `test/${file}`);

if (!files.length) throw new Error(`no tests for part ${process.argv[2]}`);
run({ files, concurrency: 3 })
  .on('test:fail', () => { process.exitCode = 1; })
  .compose(spec)
  .pipe(process.stdout);

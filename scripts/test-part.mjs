// node scripts/test-part.mjs 2/6: the tests of one CI machine out of six. The slowest files are dealt first, one to each
// part, and start first: the slowest part is what everybody waits for.
import { readdirSync } from 'node:fs';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

// The slowest in CI on 2026-12-25, slowest first. An old list costs time, never a test.
const SLOW = [
  'imports', 'restack-keeps-2', 'adopt-undone', 'restack-keeps-1', 'restack-part', 'messages', 'restack-keeps', 'restack-keeps-3',
  'restack-own', 'many-people', 'restack-keeps-4', 'adopt-base', 'restack-part-2', 'invite', 'three-chain', 'five-more', 'five-people-2',
  'restack-join', 'adopt-undone-3', 'adopt-undone-2', 'false-stops', 'lock-files', 'adopt-restructure-fits', 'three-chain-order', 'm9',
  'added-by-a-teammate', 'three-landed', 'many-files', 'merge-order', 'opencode', 'five-people', 'deleted-by-a-teammate',
  'three-two-teammates', 'three-refused', 'devin-junie-kiro', 'adopt-restructure',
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

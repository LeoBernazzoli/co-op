// node scripts/test-part.mjs 2/6: the tests of one CI machine out of six; `npm test` runs 1/1, all of them. The slowest files are dealt
// first, each to the part that has the least to do, and start first: the slowest part is what everybody waits for.
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

// Seconds in CI on Windows, macOS and Linux, and of a file that is not here: means of the runs of 27 to 29 December 2026, with the speed of
// each machine taken out. An old list costs time, never a test.
const OTHERS = [15, 10, 4];
const SECONDS = {
  'adopt-base': [367, 185, 80], 'false-stops': [332, 169, 68], 'three-landed': [276, 145, 74], 'many-people': [260, 166, 90],
  messages: [242, 157, 87], 'restack-part-2': [241, 118, 45], 'restack-keeps-1': [240, 114, 56], 'adopt-undone': [235, 103, 42],
  invite: [232, 163, 68], 'restack-keeps-2': [232, 113, 49], 'adopt-undone-2': [223, 122, 55], imports: [222, 154, 88],
  'adopt-undone-3': [207, 111, 34], 'restack-own': [207, 92, 35], 'restack-keeps': [205, 94, 50], 'restack-keeps-3': [200, 87, 39],
  'restack-part': [194, 88, 33], 'imports-languages': [172, 100, 51], 'restack-keeps-4': [165, 82, 34], 'deleted-by-a-teammate': [163, 101, 56],
  'messages-taken': [161, 83, 47], 'three-chain': [160, 77, 39], 'restack-keeps-5': [154, 84, 35], 'five-people-2': [138, 68, 27],
  'five-more': [133, 76, 26], 'restack-join': [126, 61, 27], 'adopt-restructure-fits': [122, 60, 22], 'added-by-a-teammate': [104, 51, 22],
  'many-people-late': [103, 119, 80], 'three-two-teammates': [95, 49, 20], 'git-processes': [93, 55, 22], 'three-refused': [91, 63, 43],
  'what-counts': [90, 46, 18], 'lock-files': [88, 63, 23], 'three-chain-order': [85, 39, 15], 'many-files': [80, 55, 16], m9: [76, 43, 18],
  'merge-order': [75, 41, 16], settings: [67, 44, 22], m2: [63, 50, 28], 'devin-junie-kiro': [62, 29, 13], 'pushed-branch': [59, 36, 17],
  forks: [51, 26, 10], 'large-lock-files': [50, 29, 13], 'restack-order': [49, 34, 12], 'adopt-restructure': [46, 31, 12], privacy: [45, 32, 13],
  'daemon-ownership': [42, 51, 35], access: [41, 42, 26], versions: [40, 26, 10], 'first-board': [38, 157, 88], 'which-teammate': [36, 40, 22],
  copilot: [35, 16, 8], cursor: [33, 18, 8], codex: [32, 24, 9], 'ended-session': [30, 21, 10], board: [28, 29, 13], cline: [28, 27, 13],
  loopback: [21, 27, 23], 'relay-liveness': [15, 15, 15], 'five-people': [0, 127, 64], service: [0, 21, 14],
};
const system = { win32: 0, darwin: 1 }[process.platform] ?? 2;
const seconds = (file) => (SECONDS[file.replace('.test.mjs', '')] ?? OTHERS)[system];
const [part, parts] = process.argv[2].split('/').map(Number);
const dealt = Array.from({ length: parts }, () => ({ takes: 0, files: [] }));
for (const file of readdirSync('test').filter((name) => name.endsWith('.test.mjs')).sort((a, b) => seconds(b) - seconds(a) || (a < b ? -1 : 1))) {
  const least = dealt.reduce((a, b) => (b.takes < a.takes ? b : a));
  least.takes += seconds(file);
  least.files.push(`test/${file}`);
}
const files = dealt[part - 1]?.files;

if (!files?.length) throw new Error(`no tests for part ${process.argv[2]}`);
// Four files at once do 1.09 times the work of three on Linux, and each test takes 1.2 times as long: more would only bring tests nearer to
// their time limits. On Windows three took 1.4 times as long as two. CI's machines have four cores; a
// larger one is as busy with half as many files as it has cores.
run({ files, concurrency: Math.max(system === 2 ? 4 : 3, Math.floor(availableParallelism() / 2)) })
  .on('test:fail', () => { process.exitCode = 1; })
  .compose(spec)
  .pipe(process.stdout);

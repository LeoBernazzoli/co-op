// node scripts/test-part.mjs 2/6: the tests of one CI machine out of six. The slowest files are dealt first, each to the
// part that has the least to do, and start first: the slowest part is what everybody waits for.
import { readdirSync } from 'node:fs';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

// Seconds in CI on 2026-12-28 on Windows, macOS and Linux, and of a file that is not here. An old list costs time, never a test.
const OTHERS = [20, 20, 5];
const SECONDS = {
  'adopt-base': [381, 204, 68], 'false-stops': [361, 175, 51], messages: [269, 128, 57], 'three-landed': [269, 120, 46],
  'restack-keeps-2': [253, 126, 46], 'adopt-undone': [253, 108, 37], 'restack-keeps-1': [253, 108, 43], 'restack-part-2': [246, 127, 45],
  'many-people': [220, 173, 67], invite: [210, 155, 72], 'restack-own': [210, 101, 26], 'restack-keeps': [200, 90, 32],
  'restack-keeps-3': [198, 90, 32], 'restack-keeps-4': [192, 89, 34], 'adopt-undone-2': [186, 98, 38], 'messages-taken': [185, 70, 35],
  'restack-part': [182, 76, 32], imports: [179, 171, 63], 'deleted-by-a-teammate': [173, 117, 39], 'restack-keeps-5': [167, 92, 36],
  'adopt-undone-3': [150, 89, 25], 'three-chain': [144, 65, 26], 'imports-languages': [143, 113, 45], 'restack-join': [141, 64, 20],
  'five-more': [138, 65, 23], 'five-people-2': [133, 58, 24], 'adopt-restructure-fits': [121, 58, 23], 'lock-files': [99, 71, 17],
  'added-by-a-teammate': [99, 41, 20], 'three-refused': [93, 54, 35], 'many-people-late': [87, 130, 76], 'three-two-teammates': [82, 47, 17],
  'git-processes': [77, 56, 17], m9: [76, 36, 16], 'three-chain-order': [72, 36, 15], 'many-files': [69, 51, 12], 'devin-junie-kiro': [65, 24, 13],
  'pushed-branch': [63, 33, 10], settings: [62, 51, 18], 'merge-order': [60, 41, 13], m2: [59, 47, 17], 'what-counts': [57, 37, 11],
  forks: [55, 26, 7], 'large-lock-files': [55, 22, 10], 'restack-order': [45, 34, 10], 'adopt-restructure': [45, 20, 10], privacy: [44, 21, 12],
  'first-board': [43, 154, 67], access: [43, 33, 24], cline: [38, 30, 14], 'daemon-ownership': [35, 42, 29], 'which-teammate': [31, 40, 14],
  loopback: [19, 25, 22], 'relay-liveness': [14, 14, 14], 'five-people': [0, 130, 36], service: [0, 20, 14],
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
// On Linux the tests mostly wait: three files at once took 1.1 times as long as one alone. On Windows 1.4 times as long as two.
run({ files, concurrency: system === 2 ? 4 : 3 })
  .on('test:fail', () => { process.exitCode = 1; })
  .compose(spec)
  .pipe(process.stdout);

// node scripts/test-part.mjs 2/6: the tests of one CI machine out of six; `npm test` runs 1/1, all of them. The slowest files are dealt
// first, each to the part that has the least to do, and start first: the slowest part is what everybody waits for.
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

// Seconds in CI on Windows, macOS and Linux, and of a file that is not here: means of three runs of 2 January 2027. An old list costs time, never a test.
const OTHERS = [14, 8, 5];
const SECONDS = {
  'false-stops': [491, 239, 117], 'three-landed': [487, 208, 106], 'adopt-base': [444, 280, 113], 'adopt-undone-3': [427, 204, 97],
  'deleted-by-a-teammate': [396, 211, 101], messages: [374, 226, 118], 'adopt-undone': [349, 128, 70], imports: [340, 227, 116], 'five-more': [301, 155, 90],
  invite: [298, 223, 97], 'restack-part-2': [279, 183, 63], 'many-people': [275, 193, 107], 'adopt-undone-2': [270, 198, 83],
  'restack-keeps-1': [257, 130, 64], 'messages-taken': [249, 116, 72], 'restack-keeps-2': [248, 115, 46], 'restack-own': [244, 92, 39],
  'three-chain': [232, 99, 50], 'restack-keeps-5': [213, 78, 44], 'restack-keeps': [213, 90, 46], graph: [208, 119, 73], 'adopt-rollback': [198, 97, 42],
  'restack-keeps-3': [196, 85, 44], 'restack-keeps-4': [186, 90, 39], 'moved-on-main': [186, 114, 49], 'adopt-moved': [181, 77, 45],
  'restack-part': [180, 79, 41], 'imports-languages': [179, 116, 70], 'large-lock-files': [164, 100, 61], 'cli-input': [160, 88, 67],
  'many-people-late': [154, 173, 116], 'adopt-restructure-fits': [146, 57, 27], 'left-branch': [145, 61, 32], 'restack-join': [144, 77, 29],
  'git-processes': [141, 88, 37], 'five-people-2': [139, 71, 33], 'ended-session': [126, 90, 48], 'many-files': [122, 74, 31], 'what-counts': [121, 46, 25],
  'lock-files': [121, 68, 27], 'added-by-a-teammate': [110, 49, 25], 'three-two-teammates': [101, 44, 19], m9: [101, 44, 25], 'pushed-branch': [98, 43, 21],
  access: [96, 111, 68], 'three-refused': [95, 56, 33], settings: [93, 50, 23], m2: [93, 75, 44], 'first-board': [90, 252, 145], 'shell-writes': [89, 46, 30],
  'three-chain-order': [86, 33, 18], m4: [86, 62, 39], forks: [84, 39, 22], 'merge-order': [77, 38, 16], 'devin-junie-kiro': [76, 31, 19],
  'which-teammate': [72, 69, 42], 'other-mains': [70, 43, 19], privacy: [70, 48, 33], 'restack-order': [63, 34, 15], boundaries: [59, 39, 14],
  versions: [56, 32, 13], 'adopt-restructure': [55, 39, 27], codex: [48, 26, 17], crlf: [46, 22, 12], 'daemon-ownership': [43, 64, 53], board: [43, 33, 22],
  cursor: [40, 14, 8], m3: [37, 27, 15], 'relay-tls': [35, 29, 20], loopback: [23, 26, 24], service: [2, 55, 35], 'five-people': [0, 148, 55],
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

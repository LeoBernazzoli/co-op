// What the plugins for OpenCode, Amp and Cline share: the way to the hook program that Claude Code runs.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** A path in this folder. */
export const here = (path) => fileURLToPath(new URL(path, import.meta.url));

/** The hook program's answer; `{}` without Node.js, or without an answer in time. */
export const hook = (input) =>
  new Promise((done) => {
    // Not process.execPath: that is the agent's own program. In this folder: Windows looks for `node` in the current one first, and the repository's may hold another.
    const child = execFile('node', [here('dist/coop.mjs'), 'hook'], { cwd: here('.'), timeout: 10_000, windowsHide: true }, (error, stdout) => done(error ? '' : stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  })
    .then((said) => (said ? JSON.parse(said) : {}))
    .catch(() => ({}));

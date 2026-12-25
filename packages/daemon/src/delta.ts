/**
 * A large lock file travels as what changed in it against a commit both checkouts have:
 * a dependency more is about a kilobyte of a file of three megabytes.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { LIMITS } from '@coop/protocol';
import { gitResult } from './git.ts';

/** Before line `at` (0-based), `removed` lines go and `text` comes. */
type Change = [at: number, removed: number, text: string];

/** With their line ends, so that joining them gives the text back. */
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** git's diff of two texts, without context. */
export async function diffTexts(before: string, after: string): Promise<string> {
  // The one of the session that started the daemon may have been deleted since.
  mkdirSync(tmpdir(), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), 'coop-delta-'));
  try {
    writeFileSync(join(dir, 'before'), before, { mode: 0o600 });
    writeFileSync(join(dir, 'after'), after, { mode: 0o600 });
    // --no-index exits 1 when the files differ: that is the answer, not a failure.
    const diff = await gitResult(dir, ['-c', 'core.autocrlf=false', 'diff', '--no-index', '-U0', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--', 'before', 'after']);
    if (diff.code !== 0 && diff.code !== 1) throw new Error(`git diff failed (${diff.code})`);
    return diff.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What `diffTexts` says, by lines counted from 0: `removed` lines at `at` of the first text are the `added` lines at `from` of the second. */
export const hunksOf = (diff: string): { at: number; removed: number; from: number; added: number }[] =>
  [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(([, at, removed = '1', from, added = '1']) => ({
    // Of no lines at all, git names the one before.
    at: Number(at) - (removed === '0' ? 0 : 1),
    removed: Number(removed),
    from: Number(from) - (added === '0' ? 0 : 1),
    added: Number(added),
  }));

async function changesBetween(before: string, after: string): Promise<Change[]> {
  const lines = linesOf(after);
  return hunksOf(await diffTexts(before, after)).map(({ at, removed, from, added }) => [at, removed, lines.slice(from, from + added).join('')]);
}

/** Several versions of a file, each as what changed since the one before it, the first since `base`. */
export async function pack(base: string, versions: string[]): Promise<string> {
  const changes = await Promise.all(versions.map((version, i) => changesBetween(versions[i - 1] ?? base, version)));
  return gzipSync(JSON.stringify(changes)).toString('base64');
}

/** The versions `pack` was given. What arrives is not trusted: throws when it does not apply, or makes more than a lock file may be. */
export function unpack(base: string, packed: string): string[] {
  const all = JSON.parse(gunzipSync(Buffer.from(packed, 'base64'), { maxOutputLength: LIMITS.maxLockBytes }).toString()) as Change[][];
  if (!Array.isArray(all) || all.length === 0 || all.length > LIMITS.maxBuiltOn + 1) throw new Error('malformed changes');
  let text = base;
  return all.map((changes) => {
    const lines = linesOf(text);
    const parts: string[] = [];
    let done = 0;
    for (const [at, removed, added] of changes) {
      if (!Number.isInteger(at) || !Number.isInteger(removed) || at < done || removed < 0 || at + removed > lines.length || typeof added !== 'string') throw new Error('malformed changes');
      parts.push(lines.slice(done, at).join(''), added);
      done = at + removed;
    }
    text = parts.join('') + lines.slice(done).join('');
    if (Buffer.byteLength(text) > LIMITS.maxLockBytes) throw new Error('too large');
    return text;
  });
}

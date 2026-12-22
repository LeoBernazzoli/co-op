/**
 * From an import to a file, by the paths alone: shared by the graph and by
 * `coop adopt`, which works without it. No parser may be imported here: this
 * goes into the hooks' bundle too.
 */
import { posix } from 'node:path';

/** Import aliases from tsconfig: `baseUrl` and `paths`, already relative to the repository root. */
export interface Aliases {
  baseUrl: string | null;
  /** `@/*` -> prefix `@/`, suffix ``, targets `src/*`. A pattern without `*` is `exact`. */
  paths: { prefix: string; suffix: string; targets: string[]; exact?: boolean }[];
  /** Per-package configs, `[folder, its aliases]`, deepest folder first: a file takes those of the nearest folder above it. */
  nested?: [string, Aliases][];
}

const EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs'];
/** TypeScript sources are imported by the name of the file they compile to. */
const COMPILED_FROM: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

/** `a.b` -> `a/b`, `.mod` -> `./mod`, `..pkg.mod` -> `../pkg/mod`: the form `resolveAmong` takes. */
export function pythonModule(name: string): string {
  const [, dots = '', rest = ''] = /^(\.*)(.*)$/.exec(name.replace(/[\s\\]/g, '')) ?? [];
  return (dots.length > 1 ? '../'.repeat(dots.length - 1) : dots && './') + rest.replaceAll('.', '/');
}

/** The file among `candidates` that `specifier`, written in `from`, names; null when it names none of them. */
export function resolveAmong(from: string, specifier: string, candidates: ReadonlySet<string>, aliases: Aliases): string | null {
  const bases: string[] = [];
  const python = from.endsWith('.py');
  if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
    bases.push(posix.join(posix.dirname(from), specifier));
  } else if (python) {
    // From the repository root, a `src/` layout, or next to a script run from its own folder.
    bases.push(specifier, `src/${specifier}`, posix.join(posix.dirname(from), specifier));
  } else {
    aliases = aliases.nested?.find(([dir]) => from.startsWith(`${dir}/`))?.[1] ?? aliases;
    for (const alias of aliases.paths) {
      if (alias.exact ? specifier !== alias.prefix : specifier.length < alias.prefix.length + alias.suffix.length) continue;
      if (!specifier.startsWith(alias.prefix) || !specifier.endsWith(alias.suffix)) continue;
      const star = specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length);
      for (const target of alias.targets) bases.push(posix.normalize(target.replace('*', star)));
    }
    if (aliases.baseUrl !== null) bases.push(posix.join(aliases.baseUrl, specifier));
  }
  for (const base of bases) {
    const clean = posix.normalize(base).replace(/^\.\//, '').replace(/\/$/, '');
    if (!clean || clean === '.' || clean.startsWith('../')) continue;
    if (python) {
      // A package hides the module of the same name.
      const file = [`${clean}/__init__.py`, `${clean}.py`].find((path) => candidates.has(path));
      if (file) return file;
      continue;
    }
    if (candidates.has(clean)) return clean;
    for (const extension of EXTENSIONS) if (candidates.has(clean + extension)) return clean + extension;
    const extension = posix.extname(clean);
    for (const source of COMPILED_FROM[extension] ?? []) {
      const candidate = clean.slice(0, -extension.length) + source;
      if (candidates.has(candidate)) return candidate;
    }
    for (const index of EXTENSIONS) if (candidates.has(`${clean}/index${index}`)) return `${clean}/index${index}`;
  }
  return null;
}

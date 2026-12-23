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
  /** Go: every folder with a go.mod, deepest first. */
  modules?: GoModule[];
}

/** `sees`: the import paths that lead into this repository from the files of this module, each with the folder it stands for. */
export interface GoModule {
  dir: string;
  sees: [string, string][];
}

/** Java and C# name a namespace, which no path tells: see `declarers` in graph.ts. */
export const byNamespace = (path: string): boolean => /\.(java|cs)$/.test(path);
/** What a file no longer has may be in another one, with nothing to change where it is used. */
export const movesFreely = (path: string): boolean => path.endsWith('.go') || byNamespace(path);

/** The folder of a file, as the graph writes the package that a folder is: `internal/stock/`, `./` for the root. */
export const packageFolder = (path: string): string => posix.join(posix.dirname(path), '/');

/**
 * The folder of the package that `specifier` names in the Go file `from`, `packageFolder` style; null when it is
 * not in this repository, or is taken from a published version and not from here.
 */
export function goPackage(from: string, specifier: string, modules: readonly GoModule[] = []): string | null {
  const moduleOf = (path: string) => modules.find(({ dir }) => dir === '.' || path.startsWith(`${dir}/`));
  let best: [string, string] | null = null;
  for (const item of moduleOf(from)?.sees ?? []) {
    if ((specifier === item[0] || specifier.startsWith(`${item[0]}/`)) && item[0].length > (best?.[0].length ?? 0)) best = item;
  }
  if (!best) return null;
  const folder = posix.join(best[1], specifier.slice(best[0].length), '/');
  // A folder with a go.mod of its own is another module, whatever is above it.
  return moduleOf(folder)?.dir === best[1] ? folder : null;
}

const EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs'];
/** TypeScript sources are imported by the name of the file they compile to. */
const COMPILED_FROM: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

/** `a.b` -> `a/b`, `.mod` -> `./mod`, `..pkg.mod` -> `../pkg/mod`: the form `resolveAmong` takes. */
export function pythonModule(name: string): string {
  const [, dots = '', rest = ''] = /^(\.*)(.*)$/.exec(name.replace(/[\s\\]/g, '')) ?? [];
  return (dots.length > 1 ? '../'.repeat(dots.length - 1) : dots && './') + rest.replaceAll('.', '/');
}

/** The file among `candidates` that `specifier`, written in `from`, names; null when it names none of them. In Go it names a folder: see `goPackage`. */
export function resolveAmong(from: string, specifier: string, candidates: ReadonlySet<string>, aliases: Aliases): string | null {
  if (from.endsWith('.go')) return goPackage(from, specifier, aliases.modules);
  if (byNamespace(from)) return null;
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

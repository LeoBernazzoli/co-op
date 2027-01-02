/**
 * From an import to a file, by the paths alone: shared by the graph and by
 * `coop adopt`, which works without it. No parser may be imported here: this
 * goes into the hooks' bundle too.
 */
import { posix } from 'node:path';

/** Import aliases from tsconfig: `baseUrl` and `paths`, already relative to the repository root. */
export interface Aliases {
  baseUrl: string | null;
  /** `@/*` -> prefix `@/`, suffix ``, targets `src/*`. A pattern without `*` is `exact`. `guess`: no file of the repository says so. */
  paths: { prefix: string; suffix: string; targets: string[]; exact?: boolean; guess?: boolean }[];
  /** Per-package configs, `[folder, its aliases]`, deepest folder first: a file takes those of the nearest folder above it. */
  nested?: [string, Aliases][];
  /** The packages of this repository by the name in their package.json, each with what it leads to: after a file's own `paths` and `baseUrl`. */
  packages?: Record<string, Aliases['paths']>;
  /** Of those that some folder takes from npm, and not from here: the folders whose package.json asks for it, each with whether it is such a one. */
  published?: Map<string, Map<string, boolean>>;
  /** The names with a `#` that a package.json gives to files of its own, `[folder, its names]`, deepest folder first. A file takes only those of the nearest one above it. */
  imports?: [string, Aliases['paths']][];
  /** Go: every folder with a go.mod, deepest first. */
  modules?: GoModule[];
  /** Rust: the name of every library crate, and the file it starts from. */
  crates?: [string, string][];
  /** Python: what the folders with a pyproject.toml have at their top, each name with the folder it is in: after those above a file. */
  projects?: Record<string, string>;
}

/** `sees`: the import paths that lead into this repository from the files of this module, each with the folder it stands for. */
export interface GoModule {
  dir: string;
  sees: [string, string][];
}

/** Java and C# name a namespace, which no path tells: see `declarers` in graph.ts. */
export const byNamespace = (path: string): boolean => /\.(java|cs)$/.test(path);
/** What a file no longer has may be in another one, with nothing to change where it is used. */
export const movesFreely = (path: string): boolean => /\.(go|rs)$/.test(path) || byNamespace(path);

/** Languages the graph does not read whose types Java and C# use as their own. */
const SAME_PLATFORM: Record<string, RegExp> = { '.java': /\.(kt|scala|groovy)$/, '.cs': /\.razor$/ };
/** Whether `path` may be the Java or C# file `source` written again in such a language, in any folder. `Level.razor.cs` is a part of `Level.razor`. */
export const rewrites = (path: string, source: string): boolean =>
  SAME_PLATFORM[posix.extname(source)]?.test(path) === true && posix.basename(path).split('.')[0] === posix.basename(source).split('.')[0];

/** Rust: whether `path` may be the module that `source` is, or one around it: `a.rs` and `a/mod.rs` for `a/b.rs`. */
export const holdsModule = (path: string, source: string): boolean => {
  const module = (file: string) => file.replace(/(^|\/)(mod|lib|main)\.rs$|\.rs$/, '/').replace(/^\//, '');
  return module(source).startsWith(module(path));
};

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

/** Rust: the file that a module path (`crate::store`, `super`, `self::item`, `other_crate::store`), written in `from`, names; null when no whole file is that module. */
function rustModule(from: string, specifier: string, candidates: ReadonlySet<string>, crates: readonly [string, string][] = []): string | null {
  const first = (paths: string[]): string | null => paths.map((path) => posix.normalize(path)).find((path) => candidates.has(path)) ?? null;
  const rootIn = (dir: string): string | null => crates.find(([, file]) => posix.dirname(file) === dir && candidates.has(file))?.[1] ?? first([`${dir}/lib.rs`, `${dir}/main.rs`]);
  /** Each file of these folders is a program of its own. */
  const isRoot = (file: string): boolean => {
    if (/(^|\/)(lib|main|build)\.rs$/.test(file) || crates.some(([, root]) => root === file)) return true;
    const dir = posix.dirname(file);
    if (!/(^|\/)(tests|examples|benches|bin)$/.test(dir)) return false;
    if (/(^|\/)src\/bin$/.test(dir)) return true;
    const parentDir = posix.dirname(dir);
    return !/(^|\/)src(\/|$)/.test(parentDir) || rootIn(posix.join(parentDir, 'src')) !== null;
  };
  const child = (file: string, name: string): string | null => {
    const dir = isRoot(file) || file.endsWith('/mod.rs') ? posix.dirname(file) : file.slice(0, -3);
    return first([`${dir}/${name}.rs`, `${dir}/${name}/mod.rs`]);
  };
  const parent = (file: string): string | null => {
    if (isRoot(file)) return null;
    const dir = posix.dirname(file.replace(/\/mod\.rs$/, ''));
    return first([`${dir}.rs`, `${dir}/mod.rs`]) ?? rootIn(dir);
  };
  const root = (file: string): string | null => {
    if (isRoot(file)) return file;
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      const found = rootIn(dir);
      if (found || dir === '.') return found;
    }
  };
  const [start = '', ...rest] = specifier.split('::');
  let at = start === 'crate' ? root(from) : start === 'self' ? from : start === 'super' ? parent(from) : (child(from, start) ?? crates.find(([name]) => name === start)?.[1] ?? null);
  for (const part of rest) at = at && (part === 'super' ? parent(at) : child(at, part));
  return at;
}

/** A Vue or Svelte file. Of it only the `<script>` parts are read. */
export const COMPONENT = /\.(vue|svelte)$/i;

const EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs'];
const PLATFORMS = ['.ios', '.android', '.native', '.web'] as const;
/** Whether a path carries a React Native platform suffix (e.g. `Button.ios.tsx`). */
export const hasPlatformSuffix = (path: string): boolean => /\.(?:ios|android|native|web)\.(?:[cm]?[jt]s|[jt]sx|d\.ts)$/.test(path);
/** TypeScript sources are imported by the name of the file they compile to. */
const COMPILED_FROM: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

/** What `ui/dist/forms/button.js`, which is not in git, is most often built from: `ui/src/forms/button`, and without a `src/` `ui/forms/button`. `dist/esm/` and `dist/cjs/` are one build in two formats. */
function builtFrom(path: string): string[] {
  const [, dir = '', format = '', source] = /^(|.*?\/)dist\/((?:esm|cjs)\/)?(.+?)(?:(?:\.d)?\.[cm]?[jt]sx?)?$/.exec(path) ?? [];
  return source ? [`${dir}src/`, dir].flatMap((root) => [...new Set([root + format + source, root + source])]) : [];
}

/**
 * Python's own modules, 3.14, before any of the repository's in an absolute import. Those with modules inside are apart:
 * `code.utils` can only be of the repository. Left out: `test`
 * and `compression`, more often the repository's.
 */
const PYTHON_PACKAGES = new Set(
  (
    'asyncio collections concurrent ctypes curses dbm email encodings ensurepip html http importlib json logging ' +
    'multiprocessing os pathlib pydoc_data re sqlite3 string sysconfig tkinter tomllib turtledemo unittest urllib venv wsgiref xml ' +
    'xmlrpc zipfile zoneinfo'
  ).split(' '),
);
const PYTHON_MODULES = new Set(
  (
    '__future__ abc annotationlib antigravity argparse array ast atexit base64 bdb binascii bisect builtins bz2 cProfile calendar cmath ' +
    'cmd code codecs codeop colorsys compileall configparser contextlib contextvars copy copyreg csv dataclasses datetime decimal ' +
    'difflib dis doctest enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt ' +
    'getpass gettext glob graphlib grp gzip hashlib heapq hmac imaplib inspect io ipaddress itertools keyword linecache locale lzma ' +
    'mailbox marshal math mimetypes mmap modulefinder msvcrt netrc nt ntpath nturl2path numbers opcode operator optparse pdb pickle ' +
    'pickletools pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc pyexpat queue ' +
    'quopri random readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtplib ' +
    'socket socketserver sre_compile sre_constants sre_parse ssl stat statistics stringprep struct subprocess symtable sys syslog ' +
    'tabnanny tarfile tempfile termios textwrap this threading time timeit token tokenize trace traceback tracemalloc tty turtle types ' +
    'typing unicodedata uuid warnings wave weakref webbrowser winreg winsound zipapp zipimport zlib'
  ).split(' '),
);

/** `a.b` -> `a/b`, `.mod` -> `./mod`, `..pkg.mod` -> `../pkg/mod`: the form `resolveAmong` takes. */
export function pythonModule(name: string): string {
  const [, dots = '', rest = ''] = /^(\.*)(.*)$/.exec(name.replace(/[\s\\]/g, '')) ?? [];
  return (dots.length > 1 ? '../'.repeat(dots.length - 1) : dots && './') + rest.replaceAll('.', '/');
}

/**
 * Python: the file next to `from` that `queue/Job`, for `from queue import Job`, names although Python has a module of that name:
 * a script's own folder, one without `__init__.py`, comes first. Only when the file declares the name itself: one that has it from
 * elsewhere, such as a library's typing.py, is not what is meant.
 */
export function besideScript(from: string, specifier: string, has: (path: string) => boolean, declares: (path: string, name: string) => boolean): string | null {
  const cut = specifier.lastIndexOf('/');
  const module = specifier.slice(0, Math.max(0, cut));
  if (!from.endsWith('.py') || !(PYTHON_MODULES.has(module) || PYTHON_PACKAGES.has(module))) return null;
  const [file, init] = [`${module}.py`, '__init__.py'].map((name) => posix.join(posix.dirname(from), name)) as [string, string];
  return file !== from && declares(file, specifier.slice(cut + 1)) && !has(init) ? file : null;
}

/**
 * The file among `candidates` that `specifier`, written in `from`, names; null when it names none of them. In Go it names
 * a folder: see `goPackage`. `known`: where Python's `__init__.py` files are looked for, when `candidates` is only a part. `sure`: no guess.
 */
export function resolveAmong(from: string, specifier: string, candidates: ReadonlySet<string>, aliases: Aliases, known = candidates, sure = false, platforms = true): string | null {
  return resolveAllAmong(from, specifier, candidates, aliases, known, sure, platforms)[0] ?? null;
}

/**
 * Like `resolveAmong`, but for JS/TS imports without a platform suffix also returns every
 * React Native platform file (`.ios`, `.android`, `.native`, `.web`) alongside the plain file.
 * Pass `platforms = false` when the repository has no platform-suffixed files to skip extra lookups.
 */
export function resolveAllAmong(from: string, specifier: string, candidates: ReadonlySet<string>, aliases: Aliases, known = candidates, sure = false, platforms = true): string[] {
  if (from.endsWith('.go')) {
    const folder = goPackage(from, specifier, aliases.modules);
    return folder ? [folder] : [];
  }
  if (from.endsWith('.rs')) {
    const mod = rustModule(from, specifier, candidates, aliases.crates);
    return mod ? [mod] : [];
  }
  if (byNamespace(from)) return [];
  const first = (path: string): string | undefined => {
    const extension = EXTENSIONS.find((extension) => candidates.has(path + extension));
    return extension && path + extension;
  };
  const bases: string[] = [];
  const python = from.endsWith('.py');
  if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
    const base = posix.join(posix.dirname(from), specifier);
    // A relative import of the directory itself cannot name a file beside it.
    if ((EXTENSIONS.includes(posix.extname(from)) || COMPONENT.test(from)) && /\/$|(?:^|\/)\.\.?$/.test(specifier)) {
      if (base === '..' || base.startsWith('../')) return [];
      const found: string[] = [];
      const add = (file: string | undefined) => {
        if (file && !found.includes(file)) found.push(file);
      };
      add(first(posix.join(base, 'index')));
      if (platforms) {
        for (const platform of PLATFORMS) {
          add(first(posix.join(base, `index${platform}`)));
        }
      }
      return found;
    }
    bases.push(base);
  } else if (python) {
    if (PYTHON_MODULES.has(specifier) || PYTHON_PACKAGES.has(specifier.split('/', 1)[0] as string)) return [];
    // From the folders above the file, the nearest first, and the `src/` of each. What is in a package is never imported by its bare name.
    const own = posix.dirname(from);
    const dirs = ['.'];
    for (let dir = own; dir !== '.'; dir = posix.dirname(dir)) if (!known.has(`${dir}/__init__.py`)) dirs.splice(-1, 0, dir);
    // The file's own folder counts for a script run from it: last.
    if (dirs[0] === own) dirs.push(dirs.shift() as string);
    bases.push(...dirs.flatMap((dir) => [posix.join(dir, specifier), posix.join(dir, 'src', specifier)]));
    if (aliases.projects) {
      const parts = specifier.split('/');
      const name = parts[0] as string;
      let project: string | undefined;
      for (let i = parts.length; i > 0 && !project; i--) {
        const key = parts.slice(0, i).join('/');
        if (Object.hasOwn(aliases.projects, key)) project = aliases.projects[key];
      }
      if (project) {
        // Not when the import is of a file nearer by, which may be none of `candidates`.
        const near = dirs.flatMap((dir) => [posix.join(dir, name), posix.join(dir, 'src', name)]);
        if (![...near, ...bases].some((path) => known.has(`${path}.py`) || known.has(`${path}/__init__.py`))) bases.push(posix.join(project, specifier));
      }
    }
  } else {
    const { paths, baseUrl } = aliases.nested?.find(([dir]) => from.startsWith(`${dir}/`))?.[1] ?? aliases;
    const fits = (alias: Aliases['paths'][number]): boolean =>
      (alias.exact ? specifier === alias.prefix : specifier.length >= alias.prefix.length + alias.suffix.length) && specifier.startsWith(alias.prefix) && specifier.endsWith(alias.suffix);
    const follow = (among: Aliases['paths']): void => {
      for (const alias of among) {
        if ((sure && alias.guess) || !fits(alias)) continue;
        const star = specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length);
        for (const target of alias.targets) bases.push(posix.normalize(target.replace('*', star)));
      }
    };
    follow(paths);
    if (baseUrl !== null) bases.push(posix.join(baseUrl, specifier));
    const name = /^(@[^/]+\/)?[^/]+/.exec(specifier)?.[0] ?? '';
    const asked = aliases.published?.get(name);
    let asks = posix.dirname(from);
    while (asked && asks !== '.' && !asked.has(asks)) asks = posix.dirname(asks);
    if (aliases.packages && Object.hasOwn(aliases.packages, name) && !asked?.get(asks)) follow(aliases.packages[name] as Aliases['paths']);
    // Only the first name that fits, as in Node.js: see `ownImports` for their order.
    const own = specifier.startsWith('#') ? aliases.imports?.find(([dir]) => dir === '.' || from.startsWith(`${dir}/`))?.[1].find(fits) : undefined;
    if (own) follow([own]);
  }
  if (!python && !sure) bases.push(...bases.flatMap(builtFrom));
  for (const base of bases) {
    const clean = posix.normalize(base).replace(/^\.\//, '').replace(/\/$/, '');
    if (!clean || clean === '.' || clean.startsWith('../')) continue;
    if (python) {
      // A package hides the module of the same name.
      const file = [`${clean}/__init__.py`, `${clean}.py`].find((path) => candidates.has(path));
      if (file) return [file];
      continue;
    }
    const found: string[] = [];
    const add = (file: string | undefined) => {
      if (file && !found.includes(file)) found.push(file);
    };
    const extension = posix.extname(clean);
    const compiledFrom = COMPILED_FROM[extension] ?? [];
    if (candidates.has(clean)) add(clean);
    else {
      const direct = first(clean);
      if (direct) add(direct);
      else {
        const compiled = compiledFrom.map((source) => clean.slice(0, -extension.length) + source).find((file) => candidates.has(file));
        add(compiled ?? first(`${clean}/index`));
      }
    }
    if (platforms) {
      if (!PLATFORMS.some((p) => clean.endsWith(p)) && !EXTENSIONS.some((ext) => clean.endsWith(ext))) {
        for (const platform of PLATFORMS) {
          add(first(clean + platform) ?? first(`${clean}/index${platform}`));
        }
      } else if (compiledFrom.length) {
        const stem = clean.slice(0, -extension.length);
        if (!PLATFORMS.some((p) => stem.endsWith(p))) {
          for (const platform of PLATFORMS) {
            add(compiledFrom.map((source) => stem + platform + source).find((file) => candidates.has(file)));
          }
        }
      }
    }
    if (found.length) return found;
  }
  return [];
}

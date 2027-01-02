/**
 * The checkout's code graph, as the daemon uses it: kept up to date in the
 * background, asked which symbols a change touches and what is near them.
 *
 * The parser (tree-sitter, a few MB of WebAssembly) lives in its own bundle and
 * is loaded here, by the daemon only: the hook client that runs at every tool
 * call never pays for it. If it cannot be loaded, coop works at file level.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import type { Aliases, Check, CodeGraph, Extractor, FileInfo, Form, GoModule, Heir, ImportInfo, Kin, Signature, SymbolInfo } from '@coop/graph';
import { MAX_LINES_PER_RANGE, TOP_LEVEL, betweenDeclarations, isRead, isTestName, listElement, nodeId, outermost, rootSymbol, shapeOf, splitNodeId, symbolsAt, testsAt } from '@coop/graph/model';
import { COMPONENT, byNamespace, holdsModule, packageFolder, resolveAmong, rewrites } from '@coop/graph/resolve';
import { LIMITS } from '@coop/protocol';
import { BUILD } from './config.ts';
import { fileAt, knownFiles, statOf, type FileHunks } from './git.ts';
import { inMerge, lineEnds, type Together } from './merge.ts';
import { stateDir, type Repo } from './repo.ts';

const MAX_FILES = 8000;
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_BASE_VERSIONS = 400;
/** So many files parsed anew are worth writing down what all of them say for the next daemon. */
const MIN_ANEW = 100;
/** Of a sha1 in base64url. */
const HASH_LENGTH = 27;
/** `coop adopt --all` looks at up to 200 files again and again, each as it uses others and as it is used. */
const MAX_CHECKED = 512;
/** How long one slice of background indexing may keep the daemon busy. */
const SLICE_MS = 25;
const MAX_RELATED_SYMBOLS = 30;
const MAX_PLAN_NAMES = 60;
/** Names that a browser, a test runner or TypeScript may give: a file that no longer declares one can have theirs. */
const AMBIENT = /^(document|location|history|(local|session)Storage|(request|cancel)AnimationFrame|XMLHttpRequest|Node|Element|HTML\w*|\$|jQuery|describe|it|test|expect|jest|vi|(before|after)(Each|All)?|Awaited|NoInfer|Partial|Required|Readonly|Record|Pick|Omit|Exclude|Extract|NonNullable|Parameters|ReturnType)$/;

/** Python code that writes names of its own module: any class in it may be another one by then. */
const WRITES_NAMES = /\b(globals|locals|vars)\(\)\s*(\[[^\]\n]*\]\s*=(?!=)|\.update\()|\bsys\.modules\[\s*__name__\s*\]/;

/** What one symbol being edited is connected to. */
export interface Relations {
  symbol: string;
  uses: Set<string>;
  usedBy: Set<string>;
}

/** JSON with comments and trailing commas, as tsconfig files are written. */
function parseLooseJson(text: string): unknown {
  let out = '';
  let inString = false;
  for (let i = text.startsWith('\uFEFF') ? 1 : 0; i < text.length; i++) {
    const char = text[i] as string;
    if (inString) {
      out += char;
      if (char === '\\') out += text[++i] ?? '';
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += char;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** What `loadAliases` looked at, also where nothing was, and when each was written. */
let looked = new Map<string, string>();

const stampOf = (path: string): string => {
  const stat = statOf(path);
  return `${stat?.mtimeMs}:${stat?.size}`;
};

/** Where a file is that says how imports resolve. Its time is taken before it is read: a change in between counts as one. */
function noted(root: string, file: string): string {
  const path = join(root, file);
  looked.set(path, stampOf(path));
  return path;
}

/** The listed files by whose names alone `loadAliases` says something else. */
const SAYS_ALIASES = /\.(json|py)$|(^|\/)(pnpm-workspace\.yaml|go\.mod|Cargo\.toml|pyproject\.toml)$/;

interface Options {
  baseUrl?: string;
  paths?: Record<string, unknown>;
  /** Folder of the config that declares `paths`: what they are relative to without a `baseUrl`. */
  pathsDir?: string;
  /** The configs it `references`, not those of its parents. */
  references?: string[];
}

/** The config that an `extends` by the name of a package of this repository means; null for any other. */
type Shared = (name: string) => string | null;

const CONFIG_DIR = '${configDir}';

/** Where a path of a config leads: from `dir`, or from `configDir` when it starts with `${configDir}`, as in TypeScript. */
function pathFrom(dir: string, configDir: string, path: string): string {
  const slashed = path.replace(/\\/g, '/');
  return slashed.startsWith(CONFIG_DIR) ? posix.join(configDir, slashed.slice(CONFIG_DIR.length)) : posix.join(dir, slashed);
}

/**
 * `baseUrl` and `paths` of one config, repository-relative, with those it `extends`
 * underneath, by a relative path or through `shared`: what the child declares wins, as in TypeScript.
 * `configDir` is the folder of the config that was asked for first.
 * shortcut: `extends` naming a package that is not in the repository (`@tsconfig/node22`) is skipped, read node_modules when one with `paths` shows up.
 */
function readOptions(root: string, file: string, shared: Shared, configDir = posix.dirname(file), depth = 0): Options {
  const config = parseLooseJson(readFileSync(noted(root, file), 'utf8')) as { extends?: unknown; references?: { path?: unknown }[]; compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
  const dir = posix.dirname(file);
  const merged: Options = {};
  for (const parent of [config.extends].flat()) {
    // The depth limit also ends a cycle.
    if (typeof parent !== 'string' || depth >= 8) continue;
    const path = /^\.\.?\//.test(parent) ? posix.join(dir, parent.endsWith('.json') ? parent : `${parent}.json`) : shared(parent);
    try {
      if (path && !path.startsWith('../')) Object.assign(merged, readOptions(root, path, shared, configDir, depth + 1));
    } catch {
      // A parent that cannot be read takes nothing from the child.
    }
  }
  const options = config.compilerOptions ?? {};
  if (typeof options.baseUrl === 'string') merged.baseUrl = pathFrom(dir, configDir, options.baseUrl);
  if (options.paths && typeof options.paths === 'object') Object.assign(merged, { paths: options.paths, pathsDir: dir });
  merged.references = [config.references].flat().flatMap((item) => (typeof item?.path === 'string' ? posix.join(dir, item.path) : []));
  return merged;
}

/** A pattern of `paths`, `exports` or `imports`, with at most one `*`. */
function aliasOf(pattern: string, targets: string[]): Aliases['paths'][number] {
  const star = pattern.indexOf('*');
  return { prefix: star < 0 ? pattern : pattern.slice(0, star), suffix: star < 0 ? '' : pattern.slice(star + 1), exact: star < 0, targets };
}

function aliasesIn(root: string, dir: string, shared: Shared): Aliases | null {
  const says = (options: Options) => options.paths !== undefined || options.baseUrl !== undefined;
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    try {
      let options = readOptions(root, posix.join(dir, name), shared);
      // A config that only lists others (Vite's, Nuxt 4's): the first beside it or in `.nuxt/` that says where imports lead.
      const dirName = posix.normalize(dir);
      const nuxtDir = posix.join(dir, '.nuxt');
      for (const file of says(options) ? [] : (options.references ?? [])) {
        const refDir = posix.dirname(file);
        if (!file.endsWith('.json') || (refDir !== dirName && refDir !== nuxtDir) || !existsSync(noted(root, file))) continue;
        const beside = readOptions(root, file, shared);
        if (!says(beside)) continue;
        options = beside;
        break;
      }
      const paths: Aliases['paths'] = [];
      for (const [pattern, targets] of Object.entries(options.paths ?? {})) {
        if (!Array.isArray(targets)) continue;
        paths.push(aliasOf(pattern, targets.filter((t): t is string => typeof t === 'string').map((t) => pathFrom(options.baseUrl ?? options.pathsDir ?? '.', dir, t))));
      }
      return { baseUrl: options.baseUrl ?? null, paths };
    } catch {
      // No such file, or not readable as JSON: try the next one.
    }
  }
  return null;
}

/** Null: none there, or gone since it was listed. */
function textOf(root: string, file: string): string | null {
  try {
    return readFileSync(noted(root, file), 'utf8');
  } catch {
    return null;
  }
}

/** What each package.json says by its folder, the root first, which may have none, and then the nearest to it. Null: not to be read, as a template. */
type Manifests = Map<string, Record<string, unknown> | null>;

function manifests(root: string, files: readonly string[], tree?: ReadonlyMap<string, string | null>): Manifests {
  const paths = files.filter((file) => file.endsWith('/package.json')).sort((a, b) => a.split('/').length - b.split('/').length);
  return new Map(['package.json', ...paths].map((file) => {
    try {
      return [posix.dirname(file), JSON.parse((tree?.get(file) ?? textOf(root, file) ?? '{}').replace(/^\uFEFF/, ''))];
    } catch {
      return [posix.dirname(file), null];
    }
  }));
}

/**
 * What an import by the name of a package of this repository (npm, pnpm, Yarn or Bun workspaces) leads to: what its `exports`,
 * `types` or `main` say, and where that is built and not in git, the sources by a guess: `src/index` or `index` for the name alone,
 * `a` for `name/a`, then what the built file is named after, and last `src/a`.
 */
function packages(all: Manifests): NonNullable<Aliases['packages']> {
  const found: NonNullable<Aliases['packages']> = {};
  for (const [dir, config] of all) {
    const name = config?.name;
    // Of two with one name (an example, a fixture) the one nearest to the root.
    if (dir === '.' || !config || typeof name !== 'string' || !name || Object.hasOwn(found, name)) continue;
    const targets = (value: unknown): string[] => (typeof value === 'string' ? [posix.join(dir, value)] : value && typeof value === 'object' ? Object.values(value).flatMap(targets) : []);
    // `dist/text/format.js` is most often built from `src/text/format.ts`, and without a `src/` from `text/format.ts`.
    const sources = (value: unknown): string[] =>
      targets(value).flatMap((path) => {
        const source = /^(?!src\/)[^/]+\/(.+?)((\.d)?\.[cm]?[jt]sx?)?$/.exec(posix.relative(dir, path))?.[1];
        return source ? [posix.join(dir, 'src', source), posix.join(dir, source)] : [];
      });
    const { exports } = config;
    const parts = exports && typeof exports === 'object' && Object.keys(exports).some((key) => key.startsWith('.')) ? Object.entries(exports) : [['.', exports] as const];
    found[name] = [
      ...parts.map(([key, value]) => aliasOf(posix.join(name, key), targets(value))),
      // Without `main` it is the index, and without `exports` any file can be imported by its path.
      aliasOf(name, targets([config.types, config.main ?? (exports ? [] : 'index')])),
      aliasOf(`${name}/*`, targets(exports ? [] : '*')),
      { ...aliasOf(name, targets(['src/index', 'index'])), guess: true },
      // The root first: a folder there is often the entry that the build starts from, and passes on what is in `src/`.
      { ...aliasOf(`${name}/*`, targets('*')), guess: true },
      ...[...parts, ['.', [config.types, config.main]] as const].map(([key, value]) => ({ ...aliasOf(posix.join(name, key), sources(value)), guess: true })),
      { ...aliasOf(`${name}/*`, targets('src/*')), guess: true },
    ];
  }
  return found;
}

/** The globs under `packages:` of a pnpm-workspace.yaml, one on each line as most are written. Another way of writing takes in every folder. */
function pnpmGlobs(text: string): string[] {
  const body = text.split(/^packages:[ \t]*(?:#.*)?\r?$/m)[1]?.split(/^[^\s#-]/m)[0] ?? '';
  const globs = body.split(/\r?\n/).filter((line) => !/^\s*(#.*)?$/.test(line)).map((line) => /^\s*-\s+(?:'([^']+)'|"([^"\\]+)"|([^\s'"!&*|>%@`{[]\S*))\s*(?:#.*)?$/.exec(line)?.slice(1).find(Boolean));
  return globs.length && globs.every((glob) => glob !== undefined) ? globs : ['**'];
}

/** The folders that each workspace of the repository joins, its own the first. One that is not read here, such as an old lerna.json, has every folder below. */
function workspaces(root: string, files: readonly string[], all: Manifests): Set<string>[] {
  const beside = new Set(files.filter((file) => /(^|\/)(pnpm-workspace\.yaml|lerna\.json|rush\.json)$/.test(file)));
  const found = [...new Set([...all.keys(), ...[...beside].map((file) => posix.dirname(file))])].flatMap((top): Set<string>[] => {
    const said = all.get(top) === null ? '**' : all.get(top)?.workspaces;
    const list = (said as { packages?: unknown } | undefined)?.packages ?? said;
    const globs: unknown[] = Array.isArray(list) ? [...list] : said ? ['**'] : [];
    const [yaml, ...others] = ['pnpm-workspace.yaml', 'lerna.json', 'rush.json'].map((name) => posix.join(top, name)) as [string, string, string];
    if (beside.has(yaml)) globs.push(...pnpmGlobs(textOf(root, yaml) ?? ''));
    else if (!said && others.some((file) => beside.has(file))) globs.push('**');
    const rules = globs.map(String).flatMap((glob) => {
      const [leaves, odd] = [glob.startsWith('!'), /[?{}()[\]\\]/.test(glob)];
      if (leaves && odd) return [];
      const pattern = posix.join(top, odd ? '**' : glob.slice(Number(leaves)), '/').replace(/[.+?^${}()|[\]\\]/g, '\\$&');
      return [{ leaves, fits: new RegExp(`^${pattern.replace(/(\*\*\/)+|\*+/g, (stars) => (stars.endsWith('/') ? '(.+/)?' : '[^/]*'))}$`) }];
    });
    // Of the globs that fit the last one counts, as in npm.
    return rules.length ? [new Set([top, ...[...all.keys()].filter((dir) => rules.findLast(({ fits }) => fits.test(`${dir}/`))?.leaves === false)])] : [];
  });
  // Yarn: what a folder of a workspace joins as one itself is in the outer one too.
  for (const inner of found) for (const outer of found) if (outer.has(inner.values().next().value as string)) for (const dir of inner) outer.add(dir);
  return found;
}

/** See `Aliases.published`: asked for by a version or a tag, from a folder that is in no workspace with the package. npm has no package that is private. */
function published(joined: Set<string>[], all: Manifests): NonNullable<Aliases['published']> {
  const home = new Map<unknown, string>([...all].slice(1).reverse().map(([dir, config]) => [config?.name, dir]));
  const found: NonNullable<Aliases['published']> = new Map();
  for (const [dir, config] of all) {
    const around = joined.filter((one) => one.has(dir));
    const asked = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions'].flatMap((list) => Object.entries(config?.[list] ?? {}));
    // To its own files a package is itself, and a package.json that cannot be read may ask for any.
    const here = [...(config ? [config.name] : home.keys())].map((name) => [name, null]);
    for (const [name, version] of [...here, ...asked] as [string, unknown][]) {
      const at = home.get(name);
      if (at === undefined) continue;
      const taken = typeof version === 'string' && /^(npm:.*|(?!\.)[^:/\\]*)$/.test(version) && all.get(at)?.private !== true && !around.some((one) => one.has(at));
      const dirs = found.get(name) ?? new Map<string, boolean>();
      found.set(name, dirs.set(dir, taken && dirs.get(dir) !== false));
    }
  }
  for (const [name, dirs] of found) if (![...dirs.values()].includes(true)) found.delete(name);
  return found;
}

/** See `Shared`: what the package.json says, with or without the `.json`, and for the name alone the package's tsconfig.json. */
function sharedConfigs(files: readonly string[], packages: NonNullable<Aliases['packages']>): Shared {
  const configs = new Set(files.filter((file) => file.endsWith('.json') && !/(^|\/)node_modules\//.test(file)));
  const find = (name: string) => resolveAmong('', name, configs, { baseUrl: null, paths: [], packages }, configs);
  return (name) => (/^[./]/.test(name) ? null : (find(name) ?? find(`${name}.json`) ?? find(`${name}/tsconfig.json`)));
}

/**
 * The names that each package.json, the one in the root too, gives to files of its own: its `imports`, all of which start with a `#`.
 * A folder whose package.json has none is there as well: its files do not get those of a folder above. As in Node.js, a name
 * without a `*` comes before a pattern, and the longer of two patterns before the shorter.
 */
function ownImports(all: Manifests): NonNullable<Aliases['imports']> {
  const found = [...all].sort(([a], [b]) => b.split('/').length - a.split('/').length || Number(a === '.') - Number(b === '.')).map(([dir, config]): [string, Aliases['paths']] => {
    const names = config?.imports;
    // What does not start with `./` is an npm package.
    const targets = (value: unknown): string[] =>
      typeof value === 'string' ? (value.startsWith('./') ? [posix.join(dir, value)] : []) : value && typeof value === 'object' ? Object.values(value).flatMap(targets) : [];
    const paths = Object.entries(names && typeof names === 'object' ? names : {}).filter(([name]) => name.startsWith('#')).map(([name, value]) => aliasOf(name, targets(value)));
    return [dir, paths.sort((a, b) => Number(b.exact) - Number(a.exact) || b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length)];
  });
  return found.some(([, paths]) => paths.length) ? found : [];
}

/**
 * What the Go files of each module can import from this repository: the module itself, those a go.work puts beside
 * it, and those a `replace` takes from a folder. Of any other module the published version is built, not the one here.
 */
function goModules(root: string, files: readonly string[]): GoModule[] {
  const read = (file: string): string => {
    try {
      return readFileSync(noted(root, file), 'utf8').replace(/\/\/.*/g, '');
    } catch {
      return '';
    }
  };
  const dirs = files.filter((file) => /(^|\/)go\.mod$/.test(file)).map((file) => posix.dirname(file)).sort((a, b) => b.length - a.length);
  const mods = new Map(dirs.map((dir) => [dir, read(posix.join(dir, 'go.mod'))]));
  const nameOf = (dir: string): string | undefined => /^\s*module\s+["`]?([^\s"`]+)/m.exec(mods.get(dir) ?? '')?.[1];
  const replaced = (dir: string, text: string): [string, string][] =>
    // With a vendor folder it is the copy in there that is built.
    existsSync(noted(root, posix.join(dir, 'vendor/modules.txt'))) ? [] : [...text.matchAll(/(?:^|[(\n])[ \t]*(?:replace\s+)?([^\s()]+)(?:[ \t]+v\S+)?[ \t]*=>[ \t]*(\.\.?(?:\/\S*)?)[ \t]*(?=\r?\n|\)|$)/g)].map((match) => [match[1] as string, posix.join(dir, match[2] as string)]);
  return dirs.map((dir) => {
    const name = nameOf(dir);
    const sees: [string, string][] = name ? [[name, dir]] : [];
    for (let at = dir; ; at = posix.dirname(at)) {
      const work = read(posix.join(at, 'go.work'));
      if (work) {
        const used = [...work.matchAll(/^\s*use\s*(?:\(([^)]*)\)|(\S+))/gm)].flatMap((match) => (match[1] ?? match[2] ?? '').split(/\s+/).filter(Boolean)).map((path) => posix.join(at, path).replace(/(.)\/$/, '$1'));
        if (used.includes(dir)) {
          for (const other of used) if (other !== dir && nameOf(other)) sees.push([nameOf(other) as string, other]);
          sees.push(...replaced(at, work));
        }
        break;
      }
      if (at === '.') break;
    }
    sees.push(...replaced(dir, mods.get(dir) ?? ''));
    return { dir, sees: sees.map(([path, to]): [string, string] => [path, to.replace(/(.)\/$/, '$1')]).filter(([, to]) => !to.startsWith('..')) };
  });
}

/** The library crates of a Rust repository: the name each has in a path, and the file it starts from. */
function crates(root: string, files: readonly string[]): [string, string][] {
  return files.filter((file) => /(^|\/)Cargo\.toml$/.test(file)).flatMap((file): [string, string][] => {
    let text = '';
    try {
      text = readFileSync(noted(root, file), 'utf8');
    } catch {
      // Gone since it was listed.
    }
    const value = (section: string, key: string): string | undefined => {
      const body = new RegExp(String.raw`^\[${section}\][^\n]*\n((?:(?!\[)[^\n]*(?:\n|$))*)`, 'm').exec(text)?.[1] ?? '';
      return new RegExp(String.raw`^\s*${key}\s*=\s*["']([^"']+)`, 'm').exec(body)?.[1];
    };
    const name = value('lib', 'name') ?? value('package', 'name');
    return name ? [[name.replaceAll('-', '_'), posix.join(posix.dirname(file), value('lib', 'path') ?? 'src/lib.rs')]] : [];
  });
}

/**
 * The modules, packages and namespace folders that the Python projects of this repository (a uv workspace) have, each with its folder:
 * the project's `src/`, or the project itself when nothing is in there. Not one that two of them have: which is meant, no path tells.
 */
function projects(files: readonly string[]): Record<string, string> {
  const dirs = new Set(files.filter((file) => /(^|\/)pyproject\.toml$/.test(file)).map((file) => posix.dirname(file)));
  const packaged = new Set(files.filter((file) => /(^|\/)__init__\.py$/.test(file)).map((file) => posix.dirname(file)));
  const tops = new Map<string, Set<string>>();
  for (const file of dirs.size ? files : []) {
    if (!file.endsWith('.py')) continue;
    let dir = posix.dirname(file);
    while (dir !== '.' && !dirs.has(dir)) dir = posix.dirname(dir);
    const src = posix.join(dir, 'src');
    const top = file.startsWith(`${src}/`) && !packaged.has(src) ? src : dir;
    // What is in a package is never imported by its bare name.
    if (packaged.has(top)) continue;
    const parts = (top === '.' ? file : file.slice(top.length + 1)).split('/');
    const names = tops.get(top) ?? new Set<string>();
    tops.set(top, names);
    if (parts.length === 1) {
      names.add((parts[0] as string).replace(/\.py$/, ''));
    } else {
      let prefix = parts[0] as string;
      names.add(prefix);
      // Descend through namespace folders only; stop at the first real package (`__init__.py`).
      for (let i = 1; i < parts.length - 1; i++) {
        if (packaged.has(posix.join(top, prefix))) break;
        prefix = `${prefix}/${parts[i] as string}`;
        names.add(prefix);
      }
    }
  }
  const found = new Map<string, string | null>();
  for (const [top, names] of tops) {
    // Beside a `src/` are the tests and the scripts of the project, which no other one imports.
    if (tops.has(posix.join(top, 'src'))) continue;
    for (const name of names) found.set(name, found.has(name) ? null : top);
  }
  const unique = new Map([...found].filter((item): item is [string, string] => item[1] !== null));
  // Drop a deeper prefix when a shorter one already names the same project, and drop the root (found without this).
  return Object.fromEntries(
    [...unique].filter(([name, top]) => {
      if (top === '.') return false;
      for (let cut = name.lastIndexOf('/'); cut > 0; cut = name.lastIndexOf('/', cut - 1)) {
        if (unique.get(name.slice(0, cut)) === top) return false;
      }
      return true;
    }),
  );
}

/**
 * `baseUrl` and `paths` of the root tsconfig or jsconfig, and of every other
 * folder of `files` that has one of its own; and the npm packages, the names those give to files of their own, the Go modules, the Rust crates and the Python projects among them.
 * `theirs`: files that only a teammate has, which may be of a Python project that is not here yet.
 */
export function loadAliases(root: string, files: readonly string[] = [], theirs: Iterable<string> = []): Aliases {
  looked = new Map();
  const dirs = new Set(files.filter((file) => /\/[tj]sconfig\.json$/.test(file)).map((file) => posix.dirname(file)));
  const nested: [string, Aliases][] = [];
  const all = manifests(root, files);
  const npm = packages(all);
  const shared = sharedConfigs(files, npm);
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    const aliases = aliasesIn(root, dir, shared);
    if (aliases) nested.push([dir, aliases]);
  }
  const rust = crates(root, files);
  const imports = ownImports(all);
  const taken = published(workspaces(root, files, all), all);
  const python = projects([...files, ...theirs]);
  return { ...(aliasesIn(root, '.', shared) ?? { baseUrl: null, paths: [] }), nested, packages: npm, ...(taken.size && { published: taken }), modules: goModules(root, files), ...(imports.length && { imports }), ...(rust.length && { crates: rust }), ...(Object.keys(python).length && { projects: python }) };
}

/** Rust: functions that a type also has by a derive, or by a trait everyone has in scope. */
const TRAIT_NAMES = new Set('default clone clone_from clone_into eq ne lt le gt ge cmp max min clamp partial_cmp hash fmt type_id borrow_mut from into try_from try_into from_str to_string to_owned as_ref as_mut borrow deref deref_mut drop next into_iter from_iter index add sub mul div neg not serialize deserialize source description'.split(' '));

/** Those with no other function than these and the ones an `impl` writes. */
const PLAIN_TRAITS = /^(Default|Clone|Copy|(Partial)?(Eq|Ord)|Hash|Debug|Display|(Try)?(From|Into)|FromStr|ToString|ToOwned|As(Ref|Mut)|Borrow(Mut)?|Deref(Mut)?|Drop|Index(Mut)?|(Add|Sub|Mul|Div|Rem|Bit(And|Or|Xor)|Sh[lr])(Assign)?|Neg|Not|FromIterator|IntoIterator|Extend|Sum|Product|Send|Sync|Unpin|Error|Serialize|Deserialize)$/;

const isType = (symbol: SymbolInfo): boolean => /^(class|interface|enum|type)$/.test(symbol.kind);

/** Java, C#: the members a type has from one that is in no repository, without a word of them in the text. */
const GIVEN: Record<string, string> = {
  'java.lang.Object': 'equals hashCode toString getClass notify notifyAll wait',
  'java.lang.Enum': 'name ordinal compareTo getDeclaringClass describeConstable values valueOf',
  'java.lang.Record': '',
  AutoCloseable: 'close',
  Callable: 'call',
  Cloneable: '',
  Closeable: 'close',
  Comparable: 'compareTo',
  ...Object.fromEntries(['Exception', 'RuntimeException'].map((name) => [name, 'addSuppressed fillInStackTrace getCause getLocalizedMessage getMessage getStackTrace getSuppressed initCause printStackTrace setStackTrace Data GetBaseException GetObjectData HelpLink HResult InnerException Message SerializeObjectState Source StackTrace TargetSite'])),
  Iterable: 'forEach iterator spliterator',
  Iterator: 'forEachRemaining hasNext next remove',
  Runnable: 'run',
  Serializable: '',
  'java.io.Serializable': '',
  'System.Object': 'Equals GetHashCode GetType ToString ReferenceEquals',
  'System.Enum': 'CompareTo HasFlag GetTypeCode Parse TryParse GetName GetNames GetValues GetUnderlyingType IsDefined Format ToObject',
  'System.Nullable': 'Value HasValue GetValueOrDefault',
  record: 'Deconstruct',
};
/** C#: extension methods of the platform are for these (`Count()`, `ToList()`). */
const ENUMERABLE = /(Enumerable|Queryable|Collection|List|Set|Dictionary|Lookup|Grouping)$/;

/** Whether a file declares the type of `name` in one of these namespaces; true where there are none. */
const inSpaces = (info: FileInfo | null, name: string, spaces: string[] | undefined): boolean =>
  !spaces || info?.symbols.some((symbol) => symbol.name === rootSymbol(name) && spaces.includes(symbol.namespace ?? '')) === true;

/** The namespace a Kotlin, Scala, Groovy or Razor file says it is in. shortcut: null, for any, where a Razor file leaves it to its folder and project; work it out if a class that is gone goes unsaid. */
const spaceIn = (path: string, text: string): string | null =>
  path.endsWith('.razor') ? (/^\uFEFF?@namespace[ \t]+([\w.]+)/m.exec(text)?.[1] ?? null) : [...text.matchAll(/^\uFEFF?package[ \t]+([^\s;{]+)/gm)].map((match) => match[1]).join('.').replaceAll('`', '');

/** Python: the names a call gives that the function does not take, and the parameters it needs and is not given. */
const unfit = (args: NonNullable<Signature['args']>, { count, names }: { count: number; names: string[] }): { extra: string[]; short: string[] } => ({
  extra: names.filter((name) => !args.some((arg) => arg.name === name && arg.by !== 'place')),
  short: args.filter((arg, i) => arg.needed && !(arg.by !== 'name' && i < count) && !(arg.by !== 'place' && names.includes(arg.name))).map((arg) => arg.name),
});

/** Python: how many arguments can be given by position. */
const places = (args: NonNullable<Signature['args']>): number => args.filter((arg) => arg.by !== 'name').length;

/** Python: the calls that `args` takes, of an import. One it does not take was wrong already. */
const taken = (args: NonNullable<Signature['args']>, { calls = [], named = [] }: ImportInfo): { count: number; names: string[] }[] =>
  [...calls.map((count) => ({ count, names: [] })), ...named].filter((call) => {
    const { extra, short } = unfit(args, call);
    return !extra.length && !short.length && call.count <= places(args);
  });

const lacks = (heir: Heir, label: string): boolean => !heir.members.includes(shapeOf(label));

/** Without the members of a type that is one of them. */
const alone = (names: string[]): string[] => names.filter((name) => name === rootSymbol(name) || !names.includes(rootSymbol(name)));

/** Go builds nothing in these. */
const OUTSIDE_GO = /(^|\/)(testdata\/|[._])/;
/** `_windows`, `_linux_amd64`: the end of a file's name that says what it is built for. */
const goPlatform = (path: string): string =>
  /((_(aix|android|darwin|dragonfly|freebsd|illumos|ios|js|linux|netbsd|openbsd|plan9|solaris|wasip1|windows))?(_(386|amd64|arm|arm64|loong64|mips|mipsle|mips64|mips64le|ppc64|ppc64le|riscv64|s390x|wasm))?)(_test)?\.go$/.exec(path)?.[1] ?? '';

/** TypeScript: the one type that a field, an argument or a result of `symbol` is declared with, and where it is from. */
const typeOf = (info: FileInfo | null, symbol: string, step: string): { name: string; array?: string; from?: ImportInfo; result: string } => {
  const text = info?.signatures?.get(symbol)?.shape?.types?.get(step) ?? '';
  const [, name = '', array] = /^(?:readonly\s+)?(\w+)(\[\])?$/.exec(text.replace(/^Promise<(.*)>$/s, '$1').replace(/\s*\|\s*(null|undefined)\b/g, '')) ?? [];
  const from = info?.imports.find((item) => item.local === name);
  return { name, array, from, result: `${text} ${from?.imported} ${from?.from}` };
};

/** What the file itself says of a type of it. */
const kinOf = (info: FileInfo | null, name: string): Kin | undefined => {
  const fields = info?.namedExports?.get(name);
  return fields ? { fields, of: [] } : info?.kin?.get(name);
};

/** The fields read on values of an import, or given by those written out. */
const fieldsOf = ({ fields = [], literals = [] }: ImportInfo): string[] => [...fields, ...literals.flatMap(({ at, gives }) => (at.length || typeof gives === 'number' ? [] : gives))];

export class LocalGraph {
  /** Every file git lists, those the graph does not read too. */
  private known: string[] = [];
  /** What the aliases of the graph were made of: they are made again once it is another. */
  private aliased: { listed: string; looked: Map<string, string> } | null = null;
  /** Whether every file was read once. Until then, what is not in the graph may only be unread. */
  complete = false;
  private stats = new Map<string, string>();
  private queue: string[] = [];
  private pumping = false;
  /** By path, what was read of its text as it is now and as it was before, by their hashes: after a switch of branch often comes the one back. */
  private versions = new Map<string, { hash: string; info: FileInfo | null }[]>();
  /**
   * Until every file was read once: `known`, what the last daemon that read them all, maybe of another worktree, had of each text, by the hash of its
   * path and the text; `lines`, the same of this one; `anew`, how many it had to parse. To parse 3,000 files takes three seconds of processor time.
   */
  private start: { known: Map<string, string>; lines: string[]; anew: number } | null = { known: new Map(), lines: [], anew: 0 };
  private total = 0;
  private leftOut = 0;
  private baseVersions = new Map<string, FileInfo | null>();
  private checked = new Map<string, FileInfo | null>();
  private readonly repo: Repo;
  private readonly graph: CodeGraph;
  private readonly extract: Extractor;
  private readonly supported: (path: string) => boolean;
  private readonly loadGrammars: (paths: Iterable<string>) => Promise<boolean>;
  private readonly typeOf: typeof import('@coop/graph').goType;
  private readonly log: (line: string) => void;

  private constructor(repo: Repo, module: typeof import('@coop/graph'), extract: Extractor, log: (line: string) => void) {
    this.repo = repo;
    this.graph = new module.CodeGraph();
    this.extract = extract;
    this.supported = module.isSupported;
    this.loadGrammars = module.loadGrammars;
    this.typeOf = module.goType;
    this.log = log;
  }

  /** Null when the graph is switched off (`COOP_GRAPH=off`) or its bundle cannot be loaded. */
  static async load(repo: Repo, log: (line: string) => void): Promise<LocalGraph | null> {
    if (/^(off|0|false|no)$/i.test(process.env.COOP_GRAPH?.trim() ?? '')) return null;
    try {
      // A sibling file of the bundle, resolved at run time so that it is not bundled into the hook client.
      const location = new URL('./graph.mjs', import.meta.url).href;
      const module = (await import(location)) as typeof import('@coop/graph');
      // The first rescan after this fills it: see `sync`.
      return new LocalGraph(repo, module, await module.loadExtractor(), log);
    } catch (error) {
      log(`code graph unavailable, working at file level: ${String(error)}`);
      return null;
    }
  }

  get progress(): { indexed: number; total: number; leftOut: number; indexing: boolean } {
    return { indexed: Math.max(0, this.total - this.queue.length), total: this.total, leftOut: this.leftOut, indexing: this.queue.length > 0 };
  }

  get code(): CodeGraph {
    return this.graph;
  }

  isSupported(path: string): boolean {
    return this.supported(path);
  }

  /** Reuse unchanged consumers and providers across hooks. Neither side enters the live graph. */
  private inspect(path: string, text: string, check: Check): FileInfo | null {
    const key = `${check}:${path}:${createHash('sha1').update(text).digest('base64url')}`;
    const cached = this.checked.get(key);
    if (cached !== undefined) return cached;
    let info: FileInfo | null = null;
    try {
      info = this.extract(path, text, check);
    } catch {
      // Even if parsing fails, the normal trial merge and edit policy must still run.
    }
    if (this.checked.size >= MAX_CHECKED) this.checked.delete(this.checked.keys().next().value as string);
    this.checked.set(key, info);
    return info;
  }

  /** A crate can start from a file of its own name, with children beside it instead of under its stem. */
  private rustHoldsModule(module: string, path: string, among?: ReadonlySet<string>): boolean {
    if (holdsModule(module, path)) return true;
    const seen = new Set<string>();
    for (let at: string | null = path; at && !seen.has(at); at = this.graph.resolve(at, 'super', among)) {
      if (at === module) return true;
      seen.add(at);
    }
    return false;
  }

  /** A missing name may be passed on by a wildcard whose target a peer changes at the top level. */
  rustWildcard(path: string, source: string, text: string): boolean {
    return source.endsWith('.rs') && (this.inspect(source, text, 'exports')?.rustGlobs ?? []).some((glob) =>
      !glob.uncertain && (glob.public || this.rustHoldsModule(source, path)));
  }

  /**
   * Resolve named imports in a proposed file without putting it in the checkout's graph.
   * In Go a use names a package: it is asked of the file that declares it here, and of all of `also`, which may have declared it before.
   * `passed`: with the names that it only passes on (`export { a } from './b'`).
   * `asked`: the files that the answer is for, when it is not for all.
   */
  imports(path: string, text: string, also: Iterable<string> = [], passed = false, asked: ReadonlySet<string> = new Set(also)): Map<string, ImportInfo[]> {
    if (path.endsWith('.go')) return this.goImports(path, text, also);
    if (byNamespace(path)) return this.typeImports(path, text, also);
    if (path.endsWith('.rs')) return this.rustImports(path, text, also);
    const result = new Map<string, ImportInfo[]>();
    const add = (source: string, item: ImportInfo) => {
      if (!result.has(source)) result.set(source, []);
      result.get(source)!.push(item);
    };
    const others = new Set(also);
    const objects = new Set<string>();
    const types = new Map<string, ReturnType<LocalGraph['typeAt']>>();
    const families = new Map<string, ReturnType<LocalGraph['family']>>();
    // A component is JavaScript unless its script says otherwise.
    const language = !COMPONENT.test(path) ? path : /^<script\b[^>]*\slang=["']?(ts|typescript)\b/im.test(text) ? '.ts' : '.js';
    const items = [...(this.inspect(path, text, 'imports')?.imports ?? [])];
    for (const item of items) {
      // Of a default import only what its signature asks is compared: nobody is asked about one that is not called or drawn.
      if (item.imported === '*' || (item.imported === 'default' && !item.jsx && !item.calls && !item.literals) || (!item.local && !passed)) continue;
      const sources = item.index ? this.graph.origins(item.index.path, rootSymbol(item.index.name)).map((o) => o.path) : this.graph.resolveImports(path, item);
      for (const source of sources) {
        // Python: `from pkg import sub` is the module pkg/sub.py when there is one, whatever pkg/__init__.py binds.
        const module = `${item.from}/${item.imported}`;
        if (path.endsWith('.py') && this.graph.resolve(path, module)) {
          // With `from .sub import sub` there it is that object: what follows its dot is not of the file.
          if (source && this.graph.origin(source, item.imported).symbol) objects.add(module);
          continue;
        }
        if (!source || source === path || objects.has(item.from)) continue;
        add(source, item);
        // `from models import Loan`, where models/__init__.py has it from models/loan.py: its fields are declared there.
        const origins = this.graph.origins(source, item.imported);
        const origin = origins[0] ?? { path: source, symbol: '' };
        const passes = item.indirect && !item.index ? [] : (this.graph.file(source)?.reexports ?? []);
        // `ui.Button`, where the index has `export * as ui from './ui'`.
        const isSpace = origin.path !== source && passes.some((one) => one.imported === '*' && one.exported === item.imported);
        for (const name of isSpace ? new Set(item.members) : []) if (!item.spared?.includes(name)) items.push({ local: item.local, imported: name, from: item.from, indirect: true, index: { path: source, name: `${item.imported}.${name}` } });
        const stars = passes.some((one) => one.exported === item.imported) ? [] : passes.filter((one) => one.exported === '*');
        // One that is gone here already: any of `also` that the index leads to may have had it.
        const behind = origins.some((o) => o.symbol) ? origins.filter((o) => o.symbol) : stars.flatMap((one) => {
          const targets = this.graph.resolveAll(source, one.from, others);
          return (targets.length ? targets : [source]).map((target) => ({ path: target, symbol: item.imported }));
        });
        for (const { path: at, symbol } of behind) {
          if (at !== source && at !== path) add(at, { ...item, imported: symbol, indirect: true, ...(stars[0] && { index: item.index ?? { path: source, name: item.imported } }) });
        }
        // JavaScript is free to give what nobody asks for.
        for (const { at, gives, part } of /\.[cm]?jsx?$/.test(language) ? [] : (item.literals ?? [])) {
          const key = `${origin.path}#${origin.symbol} ${part} ${at.join(' ')}`;
          // A page draws many components, and to read how each of them is declared takes longer than all the rest.
          if (at.length && !types.has(key)) types.set(key, part && at[0] === '(0)' && !this.names(origin, asked) ? null : this.typeAt(origin, at));
          const type = at.length ? types.get(key) : null;
          if (!type?.symbol || type.path === path) continue;
          add(type.path, { local: item.local, imported: type.symbol, from: item.from, indirect: true, via: type.via, ...(part ? { fields: gives as string[] } : { literals: [{ at: [], gives }] }) });
        }
      }
    }
    for (const [source, uses] of /\.[cm]?tsx?$/.test(language) ? [...result] : []) {
      for (const [i, item] of [...uses].entries()) {
        const fields = item.kin ? [] : fieldsOf(item);
        const of = nodeId(source, item.imported);
        if (fields.length && !families.has(of)) families.set(of, this.family({ path: source, symbol: item.imported }));
        const kin = fields.length ? families.get(of)! : [];
        if (kin.length < 2) continue;
        uses[i] = { ...item, kin };
        for (const at of kin.slice(1)) if (at.path !== path) add(at.path, { local: item.local, imported: at.symbol, from: item.from, indirect: true, via: item.via, fields, kin });
      }
    }
    return result;
  }

  /** TypeScript: a type and those of other files that it is made on, as they are here. Empty when one of them is not known. */
  private family(at: { path: string; symbol: string }, depth = 0): NonNullable<ImportInfo['kin']> {
    const file = join(this.repo.root, at.path);
    if (depth > 9 || !at.symbol || !/\.[cm]?tsx?$/.test(file) || !existsSync(file)) return [];
    const text = readFileSync(file, 'utf8');
    // Reading a large file takes a while: only one whose text may make the type on another.
    if (!depth && !new RegExp(`\\b(?:interface|class)\\s+${at.symbol}\\b[^{]*\\bextends\\b|\\btype\\s+${at.symbol}\\b[^=]*=(?!\\s*\\{)|\\}\\s*&`).test(text)) return [];
    const info = this.inspect(at.path, text, 'exports');
    const own = kinOf(info, at.symbol);
    const parents = (own?.of ?? []).map((parent) => {
      const [name = '', from = ''] = parent.split(/ (.*)/s);
      const source = this.graph.resolve(at.path, from);
      return source ? this.family(this.graph.origin(source, name), depth + 1) : [];
    });
    return own && parents.every((list) => list.length) ? [{ ...at, of: own.of.join() }, ...parents.flat()] : [];
  }

  /** TypeScript: whether what was read on a type may still be in one that it is made on, in any of `versions`; also when one is made on others now. */
  async inheritsField(source: string, name: string, uses: ImportInfo[], versions: (path: string) => Promise<string[] | null>): Promise<boolean> {
    const [symbol = '', field = ''] = name.split('.');
    const items = /\.[cm]?tsx?$/.test(source) ? uses.filter((item) => item.imported === symbol && fieldsOf(item).includes(field)) : [];
    for (const { kin = [{ path: source, symbol, of: '' }] } of items) {
      const gone = await Promise.all(kin.map(async (at) => {
        const texts = await versions(at.path);
        return !!texts?.length && texts.every((text) => {
          const own = kinOf(this.inspect(at.path, text, 'exports'), at.symbol);
          return own?.of.join() === at.of && !own.fields.has(field) && !own.fields.has(`${field}()`);
        });
      }));
      if (!gone.includes(false)) return false;
    }
    return items.length > 0;
  }

  /** The names a file that is not in this checkout uses of the files here, by the file that declares them: as `imports`, with what a default import stands for. */
  uses(path: string, text: string, also: Iterable<string> = []): Map<string, string[]> {
    const result = new Map([...this.imports(path, text, also)].map(([source, items]): [string, string[]] => [source, items.map((item) => item.imported)]));
    for (const item of this.inspect(path, text, 'imports')?.imports ?? []) {
      const sources = item.imported === 'default' ? this.graph.resolveImports(path, item) : [];
      for (const source of sources) {
        for (const origin of this.graph.origins(source, 'default')) {
          if (!origin.symbol) continue;
          const existing = result.get(origin.path) ?? [];
          if (!existing.includes(origin.symbol)) result.set(origin.path, [...existing, origin.symbol]);
        }
      }
    }
    return result;
  }

  /** Whether a declaration is in one of `files`, or names something of them, itself or through a type. With no files, that is not asked. */
  private names({ path, symbol }: { path: string; symbol: string }, files: ReadonlySet<string>): boolean {
    const isOf = (id: string) => files.has(splitNodeId(id).path);
    const isType = (id: string) => /^(interface|type)$/.test(this.graph.symbol(id)?.kind ?? '');
    return !files.size || files.has(path) || this.graph.uses(nodeId(path, symbol)).some((id) => isOf(id) || (isType(id) && this.graph.uses(id).some(isOf)));
  }

  /** TypeScript: the type of what is inside a value of the type `at`, by what the types on the way are declared with here. */
  private typeAt(at: { path: string; symbol: string }, steps: string[]): { path: string; symbol: string; via: NonNullable<ImportInfo['via']> } | null {
    let many = false;
    const via: NonNullable<ImportInfo['via']> = [];
    for (const step of steps) {
      if (step === '[]') {
        if (!many) return null;
        many = false;
        continue;
      }
      if (many || !at.symbol || !existsSync(join(this.repo.root, at.path))) return null;
      const info = this.inspect(at.path, readFileSync(join(this.repo.root, at.path), 'utf8'), 'exports');
      const { name, array, from, result } = typeOf(info, at.symbol, step);
      via.push({ path: at.path, name: `${at.symbol} ${step}`, result });
      const file = from ? this.graph.resolve(at.path, from.from) : at.path;
      if (!name || !file || (!from && !info?.symbols.some((symbol) => symbol.name === name))) return null;
      at = from ? this.graph.origin(file, from.imported) : { path: file, symbol: name };
      many = array !== undefined;
    }
    return many ? null : { ...at, via };
  }

  /** TypeScript: whether the types on the way to a value are written in every one of `versions` as they are here. */
  async leads({ via = [] }: ImportInfo, versions: (path: string) => Promise<string[] | null>): Promise<boolean> {
    for (const { path, name, result } of via) {
      const [symbol = '', step = ''] = name.split(' ');
      const texts = await versions(path);
      if (!texts?.length || texts.some((text) => typeOf(this.inspect(path, text, 'exports'), symbol, step).result !== result)) return false;
    }
    return true;
  }

  /** Rust: the same; a name that a module only passes on (`pub use store::Loan`) is asked of the file that declares it. */
  private rustImports(path: string, text: string, also: Iterable<string>): Map<string, ImportInfo[]> {
    const result = new Map<string, ImportInfo[]>();
    const before = [...also].filter((file) => file.endsWith('.rs') && !this.graph.has(file));
    const among = before.length ? new Set([...this.known, ...before]) : undefined;
    for (let item of this.inspect(path, text, 'imports')?.imports ?? []) {
      if (item.globs) {
        // Of two or more `use module::*`, the one whose module has the name. `settled` asks the others again.
        const files = item.globs.map((from) => this.graph.resolve(path, from, among));
        const having = new Set(files.filter((file) => file && this.graph.origin(file, rootSymbol(item.imported)).symbol));
        if (having.size !== 1) continue;
        const isIt = (_: string, i: number) => having.has(files[i] as string | null);
        item = { ...item, from: item.globs.find(isIt) as string, globs: item.globs.filter((from, i) => !isIt(from, i)) };
      }
      const source = this.graph.resolve(path, item.from, among);
      if (!source || this.graph.resolve(path, `${item.from}::${item.imported}`, among)) continue;
      const root = rootSymbol(item.imported);
      const origin = this.graph.origin(source, root);
      const at = origin.symbol ? origin.path : source;
      if (item.steps) {
        const to = origin.symbol ? this.follow([at], origin.symbol, item.steps) : null;
        if (to && to.path !== path) result.set(to.path, [...(result.get(to.path) ?? []), { ...item, imported: to.name, via: to.via }]);
        continue;
      }
      if (at !== path) result.set(at, [...(result.get(at) ?? []), { ...item, imported: (origin.symbol || root) + item.imported.slice(root.length) }]);
    }
    return result;
  }

  /** Java, C#: the same, of the files that declare the types this one names; those are found by namespace. */
  private typeImports(path: string, text: string, also: Iterable<string>): Map<string, ImportInfo[]> {
    const result = new Map<string, ImportInfo[]>();
    const info = this.inspect(path, text, 'imports');
    const before = [...also].filter((file) => file !== path && posix.extname(file) === posix.extname(path));
    // A partial class itself too: another part may have it.
    const above = new Set(Object.entries(info?.bases ?? {}).flatMap(([own, bases]) => (bases.includes('?') ? [own, ...bases] : bases)));
    const bases = [...above].map((type) => ({ type, files: this.graph.declarers(path, rootSymbol(type), info as FileInfo) }));
    const inherited = new Map<string, SymbolInfo[]>();
    /** What a type of this file has of that name from those it is made on, in this repository. */
    const lent = (name: string): SymbolInfo[] => {
      if (!inherited.has(name)) inherited.set(name, bases.flatMap(({ type, files }) => this.follow(files, type, [name]) ?? []).flatMap((at) => this.graph.symbol(nodeId(at.path, at.name)) ?? []));
      return inherited.get(name) as SymbolInfo[];
    };
    const own = new Set(info?.symbols.filter(isType).map((symbol) => symbol.name.split('.').at(-1)));
    /** Java: another type that a use may be of; `?` for one of this file, or that one of its classes has from a base. */
    const others = (types: string[]): string[] => types.map((type) => (own.has(rootSymbol(type)) || lent(rootSymbol(type)).some(isType) ? '?' : type));
    for (const { name, calls, bare, steps, ...use } of info?.uses ?? []) {
      const heir = use.heir && path.endsWith('.java') ? { ...use.heir, bases: others(use.heir.bases) } : use.heir;
      const beside = use.beside && others(use.beside);
      const [first = '', ...rest] = name.split('.');
      const imported = [info!.imports.find((item) => item.local === first)?.imported ?? first, ...rest].join('.');
      const root = rootSymbol(imported);
      const spaces = this.graph.spacesOf(path, root, info as FileInfo);
      const files = this.graph.declarers(path, root, info).filter((file) => file !== path && !this.graph.file(file)?.broken);
      const declared = (symbol: string): SymbolInfo[] => files.flatMap((file) => this.graph.symbol(nodeId(file, symbol)) ?? []);
      if (bare && !declared(root).some((symbol) => symbol.kind === 'enum')) {
        // A static class is meant when it has the member, unless a base in this repository has a property called like the class.
        const members = rest.length ? [name] : info!.uses!.filter((use) => use.bare && use.name.startsWith(`${first}.`)).map((use) => use.name);
        if (!declared(root).some((symbol) => symbol.isStatic) || !members.some((member) => declared(root + member.slice(first.length)).length)) continue;
        if (lent(first).length) continue;
      }
      // A type inside one of those is nearer than one of the namespace; but what the file imports by name has to be there.
      const isImported = info!.imports.some((item) => item.local === first || rootSymbol(item.imported) === first);
      if (files.length && !isImported && lent(first).some((symbol) => symbol.exported && isType(symbol))) continue;
      const dot = imported.lastIndexOf('.');
      const java = path.endsWith('.java');
      // What the types above an interface or an abstract class ask, a class made on it has to have too.
      const asking = new Set<string>();
      if (java && heir && !calls) this.follow(files, imported, [''], asking);
      for (const at of [...asking].slice(1).map(splitNodeId)) {
        const spaces = [this.graph.symbol(nodeId(at.path, at.symbol))?.namespace ?? ''];
        if (at.path !== path) result.set(at.path, [...(result.get(at.path) ?? []), { local: first, imported: at.symbol, from: '', spaces, heir: { ...heir!, bases: [...heir!.bases, name] }, through: name, indirect: true }]);
      }
      const isMember = steps || (dot > 0 && (!heir || (java && calls)) && !files.some((file) => this.graph.symbol(nodeId(file, imported))) && imported.slice(0, dot).split('.').at(-1) !== imported.slice(dot + 1));
      if (isMember) {
        const at = this.follow(files, steps ? imported : imported.slice(0, dot), steps ?? [imported.slice(dot + 1)]);
        if (at && at.path !== path) result.set(at.path, [...(result.get(at.path) ?? []), { local: first, imported: at.name, from: '', spaces: [this.graph.symbol(nodeId(at.path, at.name))?.namespace ?? ''], calls, via: at.via, ...(heir && { heir }), ...(at.through && { through: at.through }), ...(beside && { beside }) }]);
        if (steps) continue;
      }
      // One that is nowhere may have been in what changed here, in one of those namespaces.
      const lost = files.length ? [] : before.filter((file) => this.graph.file(file)?.symbols.some((symbol) => spaces.includes(symbol.namespace ?? '')) ?? true);
      for (const source of files.length ? files : lost) result.set(source, [...(result.get(source) ?? []), { local: first, imported, from: '', spaces, calls, heir, ...(beside && { beside }) }]);
    }
    return result;
  }

  /**
   * Java, C#, Rust: the member that `steps` lead to from a value of the type `name`, or in Rust from the function of that
   * name, by the types this checkout's declarations are written with; null when one does not tell. `through`: the type
   * at the end, when it has the member from one it extends. `asking`: filled with that type and those it extends, up to a
   * class that is not abstract, which has what they ask.
   */
  private follow(files: string[], name: string, steps: string[], asking?: Set<string>): { path: string; name: string; via: NonNullable<ImportInfo['via']>; through?: string } | null {
    const via: NonNullable<ImportInfo['via']> = [];
    const rust = files[0]?.endsWith('.rs') === true;
    const isType = (symbol: SymbolInfo | null): boolean => /^(class|interface|enum)$/.test(symbol?.kind ?? '');
    /** The declarations of a member, in the type or in the nearest one it extends. */
    const member = (at: { files: string[]; type: string }, step: string, seen = new Set<string>()): { path: string; type: string; symbols: SymbolInfo[] } | null => {
      const [last, isCall] = [step.replace('()', ''), step.endsWith('()')];
      for (const path of at.files) {
        const file = this.graph.file(path);
        const full = at.type ? `${at.type}.${last}` : last;
        // Asked first whether there is one: a base can have thousands of members.
        const symbols = file && this.graph.symbol(nodeId(path, full)) ? file.symbols.filter((symbol) => symbol.name === full) : [];
        if (symbols.length) {
          // A Java record gives a zero-argument accessor method for each component stored as a field.
          const isRecord = file?.bases?.[at.type]?.includes('java.lang.Record') === true;
          return { path, type: at.type, symbols: symbols.filter((symbol) => !isCall || /^(method|function)$/.test(symbol.kind) || (isRecord && symbol.kind === 'field')) };
        }
      }
      // `Store`, `Store<T>` and `Store<T, K>` are one name here, each made on the next.
      const key = `${at.files[0]}#${at.type}`;
      const own = asking && this.graph.symbol(key);
      if (rust || seen.has(key) || (own && own.kind !== 'interface' && !own.isAbstract)) return null;
      seen.add(key);
      for (const path of at.files) {
        for (const base of this.graph.file(path)?.bases?.[at.type] ?? []) {
          const above = typeAt(path, at.type, base);
          const found = above && member(above, step, seen);
          if (found) return found;
        }
      }
      return null;
    };
    /** The type that `text` names where `owner` is declared. */
    const typeAt = (path: string, owner: string, text: string): { files: string[]; type: string } | null => {
      const info = this.graph.file(path);
      let bare = text.replace(/\s+/g, ' ').replace(rust ? /^(&\s?('\w+\s)?(mut\s)?)+/ : /\?$/, '');
      if (rust) bare = /^(?:Box|Rc|Arc)<(.*)>$/.exec(bare)?.[1] ?? bare;
      bare = bare.replace(/<.*>$/, '');
      if (!info || !/^[\p{L}_][\w$]*((\.|::)[\p{L}_][\w$]*)*$/u.test(bare)) return null;
      if (rust) {
        if (bare === 'Self') return { files: [path], type: owner };
        if (this.graph.symbol(nodeId(path, bare))) return { files: [path], type: bare };
        const cut = bare.lastIndexOf('::');
        const item = cut < 0 ? info.imports.find((one) => one.local === bare) : { from: bare.slice(0, cut), imported: bare.slice(cut + 2) };
        const source = item && this.graph.resolve(path, item.from);
        const origin = source ? this.graph.origin(source, item.imported) : null;
        return origin?.symbol ? { files: [origin.path], type: origin.symbol } : null;
      }
      for (let around = owner; around; around = around.slice(0, Math.max(0, around.lastIndexOf('.')))) if (isType(this.graph.symbol(nodeId(path, `${around}.${bare}`)))) return { files: [path], type: `${around}.${bare}` };
      const files = this.graph.declarers(path, rootSymbol(bare));
      return files.length ? { files, type: bare } : null;
    };
    let at: { files: string[]; type: string } | null = { files, type: name };
    let [path, owner, text] = ['', '', ''];
    for (const [index, step] of steps.slice(0, -1).entries()) {
      // ConfigureAwait on a library Task changes where an await continues, not the value it gives.
      // Keep following repository-defined methods in the ordinary way.
      if (!at && files[0]?.endsWith('.cs') && step === 'ConfigureAwait()' && steps[index + 1] === 'await' && /^(?:Value)?Task<.*>$/s.test(text)) continue;
      const inner = step === 'await' ? (rust ? text : /^(?:Value)?Task<(.*)>$/s.exec(text)?.[1]) : step === '?' || (rust && /^(unwrap|expect)\(\)$/.test(step)) ? /^(?:\w+::)*(?:Option|Result)<([^,<]+(?:<.*>)?)(?:,.*)?>$/s.exec(text)?.[1] : undefined;
      if (step === '[]' && !rust) {
        const element = listElement(text);
        if (!element) return null;
        text = element;
      } else if (inner !== undefined) text = inner;
      else {
        // The function itself: `open()?`.
        const found: ReturnType<typeof member> = !at ? null : step === '()' ? member({ files, type: '' }, `${name}()`) : member(at, step);
        const first: SymbolInfo | undefined = found?.symbols[0];
        // `Ledger.Kind`, a type inside the other.
        if (found && first && isType(first)) {
          at = { files: [found.path], type: first.name };
          continue;
        }
        const result = first?.result;
        if (!found || !first || !result || found.symbols.some((symbol) => symbol.result !== result)) return null;
        [path, owner, text] = [found.path, found.type, result];
        via.push({ path, name: first.name, result });
      }
      at = typeAt(path, owner, text);
    }
    const last = steps.at(-1) as string;
    const found = at && member(at, last, asking);
    return found?.symbols.length ? { path: found.path, name: `${found.type}.${last}`, via, ...(found.type !== at?.type && { through: at?.type }) } : null;
  }

  private goImports(path: string, text: string, also: Iterable<string>): Map<string, ImportInfo[]> {
    const result = new Map<string, ImportInfo[]>();
    const info = this.inspect(path, text, 'imports');
    // Go builds nothing in these: what is in them may be wrong on purpose.
    if (!info?.uses?.length || OUTSIDE_GO.test(path)) return result;
    const here = packageFolder(path);
    const declared = new Set(info.symbols.map((symbol) => symbol.name));
    const folders = new Map<string, string | null>([['', here]]);
    const folderOf = (of: string): string | null => {
      if (!folders.has(of)) folders.set(of, this.graph.qualified(path, info.imports, of));
      return folders.get(of) ?? null;
    };
    // By folder, and apart what is used as a name of the file's own package (`local` is empty) and through an import.
    const wanted = new Map<string, { folder: string; own: boolean; items: ImportInfo[] }>();
    const want = (folder: string, own: boolean, item: Pick<ImportInfo, 'imported' | 'calls' | 'literals' | 'via'>) => {
      // A declaration of this very file that is written otherwise now: the steps followed the one on disk.
      if (item.via?.some((at) => at.path === path && !info.symbols.some((symbol) => symbol.name === at.name && symbol.result === at.result))) return;
      if (own && (declared.has(item.imported) || info.open?.includes(rootSymbol(item.imported)))) return;
      const key = `${folder}${own}`;
      if (!wanted.has(key)) wanted.set(key, { folder, own, items: [] });
      wanted.get(key)!.items.push({ local: own ? '' : folder, from: folder, ...item });
    };
    const dots = info.imports.filter((item) => item.local === '.').flatMap((item) => this.graph.resolve(path, item.from) ?? []);
    const beside = (name: string): boolean =>
      this.graph.filesOf(here).some((file) => file !== path && this.visible(path, info, file, this.graph.file(file), true) && this.graph.symbol(nodeId(file, name)));
    // A package-level declaration shadows a predeclared name regardless of its position or file.
    const appendShadowed = info.uses.some((item) => item.builtinAppend) && (declared.has('append') || info.imports.some((item) => item.local === 'append') || beside('append'));
    // `import .` brings only the exported names, and none that the file's own package declares: Go refuses to build that.
    const brought = (name: string): boolean =>
      name.split('.').every((part) => /^\p{Lu}/u.test(part)) && !declared.has(rootSymbol(name)) && !beside(rootSymbol(name));
    for (const { of, name, calls, literals, held, steps = [], builtinAppend } of info.uses) {
      if (builtinAppend && appendShadowed) continue;
      const folder = folderOf(of);
      if (dots.length && !of && !held && !steps.length && brought(name)) for (const dot of dots) want(dot, false, { imported: name, calls, literals });
      if (folder && !held && !steps.length) want(folder, !of, { imported: name, calls, literals });
      else if (folder) this.followGo(folder, name, held === true, steps, (to, imported, via) => want(to, to === here && !of, { imported, calls, via }));
      else {
        // Not an import of this repository: `Type.Method`, or a member of `Default`, a variable of the package.
        // `Type.Method(value, 1)`: what it is called on is the first argument.
        if (!held && !steps.length) want(here, true, { imported: `${of}.${name}`, calls: calls?.map((count) => count - 1) });
        this.followGo(here, of, true, [name, ...steps], (to, imported, via) => want(to, to === here, { imported, calls, via }));
      }
    }
    const before = new Set([...also].filter((file) => file.endsWith('.go')));
    for (const { folder, own, items } of wanted.values()) {
      for (const source of new Set([...this.graph.filesOf(folder), ...[...before].filter((file) => packageFolder(file) === folder)])) {
        if (source === path || !this.visible(path, info, source, this.graph.file(source), own)) continue;
        const asked = before.has(source) ? items : items.filter((item) => this.graph.symbol(nodeId(source, item.imported)));
        if (asked.length) result.set(source, [...(result.get(source) ?? []), ...asked]);
      }
    }
    return result;
  }

  /** Go: the member that `steps` lead to (see `Use`), by the types this checkout's declarations are written with; nothing when one does not tell. */
  private followGo(folder: string, name: string, held: boolean, steps: string[], found: (folder: string, member: string, via: ImportInfo['via']) => void): void {
    const via: NonNullable<ImportInfo['via']> = [];
    let type: { folder: string; name: string; many: boolean; channel?: true; sequence?: 'slice' | 'array' } | null = held ? null : { folder, name, many: false };
    /** A function named and not called yet. */
    let returns: typeof type = null;
    const enter = (at: string, declaration: string): boolean => {
      const holders = this.graph.filesOf(at).filter((file) => this.graph.symbol(nodeId(file, declaration)));
      const symbol = holders.length === 1 ? this.graph.symbol(nodeId(holders[0] as string, declaration)) : null;
      const path = holders[0] as string;
      const next = symbol?.result ? this.typeOf(symbol.result) : null;
      const to = next?.of ? this.graph.qualified(path, this.graph.file(path)?.imports ?? [], next.of) : at;
      if (!symbol?.result || !next || !to) return false;
      via.push({ path, name: declaration, result: symbol.result });
      const value = { folder: to, name: next.name, many: next.many, channel: next.channel, sequence: next.sequence };
      // `Levels(x)`: a type is no value.
      if (symbol.kind === 'type' && !type) return false;
      [type, returns] = symbol.kind === 'function' || symbol.kind === 'method' ? [null, value] : [value, null];
      return true;
    };
    /** Find the collection underlying a named type, for example `type Levels []Level`. */
    const collection = (): typeof type => {
      for (let depth = 0; type && !type.many; depth++) if (depth > 5 || !enter(type.folder, type.name)) return null;
      return type;
    };
    const element = (): typeof type => {
      const value = collection();
      return value && !value.channel ? { folder: value.folder, name: value.name, many: false } : null;
    };
    if (held && !enter(folder, name)) return;
    for (const step of steps.slice(0, -1)) {
      if (step === '()') [type, returns] = [returns, null];
      else if (step === '[]') type = element();
      else if (step === '[:]' || step === 'append()') {
        const value = collection();
        type = value?.sequence && (step === '[:]' || value.sequence === 'slice') ? { ...value, sequence: 'slice' } : null;
      } else if (step === '<-') type = type?.many && type.channel ? { folder: type.folder, name: type.name, many: false } : null;
      else if (!type || type.many || !enter(type.folder, `${type.name}.${step}`)) return;
      if (!type && !returns) return;
    }
    if (type && !type.many) found(type.folder, `${type.name}.${steps.at(-1)}`, via);
  }

  /** Go: whether a file sees what `source` declares, as a file of the same package or as one that imports it. */
  private visible(path: string, info: FileInfo, source: string, from: FileInfo | null, own: boolean): boolean {
    const test = source.endsWith('_test.go');
    // The tests of a package, in it or beside it (`package x_test`), see what its test files declare.
    if (!own) return (!test || (path.endsWith('_test.go') && packageFolder(path) === packageFolder(source))) && from?.package !== 'main';
    return (!test || path.endsWith('_test.go')) && (from?.package ?? info.package) === info.package;
  }

  /**
   * Go: the part of `names`, gone from `source` (or, with `asks`, that ask for more there: what `gained` found, less what
   * a type here has from elsewhere), that the package has nowhere
   * once both sides are together. A declaration may have moved to the file next to it, be there once per platform, or come
   * from an embedded type. `theirs`: a teammate's versions of files, null for one they deleted; `changed`: the files changed here.
   * Whatever cannot be read leaves nothing to say.
   */
  settled(path: string, text: string, source: string, names: string[], uses: ImportInfo[], theirs: ReadonlyMap<string, string | null>, changed: ReadonlySet<string>, asks?: Map<string, string[]>): string[] {
    const info = this.inspect(path, text, 'imports');
    if (!info) return [];
    const types = byNamespace(source);
    const folder = packageFolder(source);
    const versions = new Map<string, (FileInfo | null)[]>();
    const versionsOf = (file: string): (FileInfo | null)[] => {
      const known = versions.get(file);
      if (known) return known;
      const found: (FileInfo | null)[] = [];
      const other = theirs.get(file);
      if (typeof other === 'string') found.push(this.inspect(file, other, 'exports'));
      if ((other === undefined || changed.has(file)) && existsSync(join(this.repo.root, file))) {
        if (this.graph.has(file)) this.refresh(file);
        const mine = this.graph.file(file);
        // One git ignores, or past the limits of the graph, can declare a name too.
        found.push(mine ? (mine.broken ? null : mine) : this.inspect(file, readFileSync(join(this.repo.root, file), 'utf8'), 'exports'));
      }
      versions.set(file, found);
      return found;
    };
    /** Whether a use still leads to the same type: every declaration on its way holds or returns what it did. */
    const leads = ({ via = [] }: ImportInfo): boolean =>
      via.every((at) => versionsOf(at.path).length > 0 && versionsOf(at.path).every((one) => one?.symbols.some((symbol) => symbol.name === at.name) && one.symbols.every((symbol) => symbol.name !== at.name || symbol.result === at.result)));
    const has = (one: FileInfo | null, name: string): boolean => one?.symbols.some((symbol) => symbol.name === name) === true;
    try {
      if (source.endsWith('.rs')) {
        const all = [...new Set([source, ...theirs.keys()])].filter((file) => file.endsWith('.rs') && file !== path).map((file) => ({ file, one: versionsOf(file) }));
        if (all.some(({ one }) => one.includes(null))) return [];
        const read = all.flatMap(({ file, one }) => one.map((each) => ({ file, one: each as FileInfo })));
        /** What this checkout has of `source`: an enum of which a derive co-op does not know still writes every variant. */
        let written: ReadonlySet<string> | undefined;
        const variants = (): ReadonlySet<string> => (written ??= new Set((existsSync(join(this.repo.root, source)) ? this.inspect(source, readFileSync(join(this.repo.root, source), 'utf8'), 'exports') : null)?.variants ?? []));
        const before = new Set([...this.known, source]);
        const isHere = (file: string) => theirs.get(file) != null || ((!theirs.has(file) || changed.has(file)) && existsSync(join(this.repo.root, file)));
        const now = new Set(before);
        for (const file of [source, ...changed, ...theirs.keys()]) isHere(file) ? now.add(file) : now.delete(file);
        const checked = new Map<string, (FileInfo | null)[]>();
        const exportsAt = (file: string): (FileInfo | null)[] => {
          const known = checked.get(file);
          if (known) return known;
          const other = theirs.get(file);
          const texts = typeof other === 'string' ? [other] : [];
          if ((other === undefined || changed.has(file)) && existsSync(join(this.repo.root, file))) texts.push(readFileSync(join(this.repo.root, file), 'utf8'));
          const found = texts.map((text) => this.inspect(file, text, 'exports'));
          checked.set(file, found);
          return found;
        };
        const inFile = (file: string, name: string): boolean => {
          const versions = exportsAt(file);
          return versions.length > 0 && versions.every((one) => one && !one.broken && !one.rustAlternates?.includes(name) && one.imports.some((item) => item.local === name && item.imported === '*' && item.from === `self::${name}`));
        };
        const globFile = (at: string, from: string): string | null => {
          const parts = from.split('::');
          const first = parts[0] as string;
          const found = this.graph.resolve(at, from, now);
          if (!found || !now.has(found)) return null;
          // A file of this name is not necessarily the module: an inline or `#[path]` declaration can stand in for it.
          if (!/^(crate|self|super)$/.test(first) && this.graph.resolve(at, `self::${first}`, now) && !inFile(at, first)) return null;
          for (let i = 1; i < parts.length; i++) {
            const name = parts[i] as string;
            if (name === 'super') continue;
            const parent = this.graph.resolve(at, parts.slice(0, i).join('::'), now);
            if (!parent || !now.has(parent) || !inFile(parent, name)) return null;
          }
          return found;
        };
        const gives = (one: FileInfo | null, found: string, at: string, name: string, depth: number): boolean => {
          if (!one || one.broken || one.namedExports?.has('*') || one.symbols.some((symbol) => symbol.name === name)) return true;
          if (one.imports.some((item) => item.local === name && (item.imported === '*' || depth > 5 || stands(found, item.from, item.imported, depth + 1)))) return true;
          return (one.rustGlobs ?? []).some((glob) => {
            if (!glob.public && !this.rustHoldsModule(found, at, now)) return false;
            if (glob.uncertain || depth > 5) return true;
            const target = globFile(found, glob.from);
            if (!target) return true;
            const versions = exportsAt(target);
            return !versions.length || versions.some((each) => gives(each, target, found, name, depth + 1));
          });
        };
        const stands = (at: string, from: string, name: string, depth = 0): boolean => {
          const found = this.graph.resolve(at, from, now);
          if (found && now.has(found)) {
            const text = theirs.get(found) ?? readFileSync(join(this.repo.root, found), 'utf8');
            return gives(this.inspect(found, text, 'exports'), found, at, name, depth);
          }
          // Only a crate's root, by this checkout's Cargo.toml, leads to a file that is gone: the crate may have moved.
          if (found) return true;
          // A path that never led anywhere here is of another crate, or of a module that a macro declares.
          if (!this.graph.resolve(at, from, before)) return true;
          const cut = from.lastIndexOf('::');
          return cut > 0 && depth <= 5 && stands(at, from.slice(0, cut), from.slice(cut + 2), depth + 1);
        };
        // Another `use module::*` may bring the name too, now or after the merge.
        uses = uses.filter((item) => !item.globs?.some((from) => stands(path, from, rootSymbol(item.imported))));
        return names.filter((name) => uses.some((item) => item.imported === name.replace(/\(.*/s, '') && leads(item)) && (asks || name.endsWith(')') || this.rustSettled(name, source, uses, read, (item) => stands(path, item.from, item.imported), variants)));
      }
      if (types) {
        // The file is gone, but may have been written again in a language that is not read (#169).
        const again = asks || versionsOf(source).length ? [] : [...new Set([...this.known, ...changed, ...theirs.keys()])].filter((file) => rewrites(file, source)).flatMap((file) => {
          const other = theirs.get(file);
          const here = (other === undefined || changed.has(file)) && existsSync(join(this.repo.root, file)) ? readFileSync(join(this.repo.root, file), 'utf8') : null;
          return [other, here].filter((one) => typeof one === 'string').map((one) => spaceIn(file, one));
        });
        return names.filter((name) => {
          const plain = name.replace(/\(.*/s, '');
          const items = uses.filter((item) => item.imported === plain && leads(item));
          if (!items.length) return false;
          if (again.some((space) => space === null || items.some((item) => item.spaces?.includes(space)))) return false;
          return this.typeSettled(plain, path, info, source, items, [...theirs.keys()], versionsOf, plain === name ? asks : new Map());
        });
      }
      const dir = join(this.repo.root, folder);
      const there = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.go')).map((file) => posix.join(folder, file)) : [];
      const files = [...new Set([...there, ...[...theirs.keys()].filter((file) => file.endsWith('.go') && packageFolder(file) === folder)])].filter((file) => file !== path);
      return names.filter((name) => {
        const items = uses.filter((item) => item.imported === name || (item.literals && item.imported === rootSymbol(name)));
        const own = items.some((item) => !item.local);
        const seen = files.map((file) => versionsOf(file).filter((one) => this.visible(path, info, file, one, own))).filter((all) => all.length);
        if (seen.some((all) => all.includes(null))) return false;
        if (seen.filter((all) => all.some((one) => has(one, name))).length !== (asks ? 1 : 0)) return false;
        const type = rootSymbol(name);
        const inPackage = own && has(info, type);
        // Without its type, the member is no news; and a type that embeds another may have it from there.
        if (type !== name && !(inPackage || seen.some((all) => all.every((one) => has(one, type))))) return false;
        if (type !== name && seen.some((all) => all.some((one) => one?.open?.includes(type)))) return false;
        return items.some(leads);
      });
    } catch {
      return [];
    }
  }

  /** Rust: the same for one name. What a path names is in that file or nowhere; but a type may have a function from an `impl` in another file, or a member through a trait, a `Deref` or a macro. `variants`: the `Type.Variant` of `source` that no derive writes. */
  private rustSettled(name: string, source: string, uses: ImportInfo[], versions: { file: string; one: FileInfo }[], stands: (item: ImportInfo) => boolean, variants: () => ReadonlySet<string>): boolean {
    // An `impl` writes what its trait declares and nothing else.
    if (uses.some((item) => item.imported === name && item.heir && name.includes('.'))) return versions.some(({ file, one }) => file === source && one.symbols.some((symbol) => symbol.name === rootSymbol(name) && symbol.kind === 'interface'));
    const [type, last] = [rootSymbol(name), name.slice(name.lastIndexOf('.') + 1)];
    const has = (one: FileInfo, name: string) => one.symbols.some((symbol) => symbol.name === name);
    if (type === name) return uses.some((item) => item.imported === name && !stands(item));
    if (!this.complete) return false;
    // While every version of `source` declares the type, one of that name in another file is another (each crate has its `Config`), with members of its own.
    const sole = versions.every(({ file, one }) => file !== source || has(one, type));
    const its = versions.filter(({ file, one }) => file === source || !sole || !has(one, type));
    // `type Level = Stock<u32>`: its members are those of the other.
    if (its.some(({ one }) => one.symbols.some((symbol) => symbol.name === type && symbol.kind === 'type'))) return false;
    if (TRAIT_NAMES.has(last) || !versions.some(({ file, one }) => file === source && has(one, type))) return false;
    // A variant is written in the enum, or nowhere: a derive that co-op does not know gives the type functions, not variants.
    if (its.some(({ one }) => has(one, name) || has(one, `${type}.deref`) || (one.open?.includes(type) && !(one.variants?.some((each) => rootSymbol(each) === type) && variants().has(name))))) return false;
    if (versions.some(({ one }) => one.symbols.some((owner) => owner.kind === 'interface' && has(one, `${owner.name}.${last}`)))) return false;
    // A trait gives more functions than an `impl` of it writes: those of one of this repository are known by name, of another (`Iterator`) not.
    const traits = its.flatMap(({ one }) => one.bases?.[type] ?? []).filter((trait) => !PLAIN_TRAITS.test(trait));
    const known = (trait: string): boolean => versions.some(({ one }) => one.symbols.some((symbol) => symbol.name === trait && symbol.kind === 'interface')) || this.graph.find(trait, 200).some((id) => this.graph.symbol(id)?.kind === 'interface');
    if (!traits.every(known)) return false;
    const elsewhere = [`${type}.${last}`, `${type}.deref`].flatMap((name) => this.graph.find(name, 200)).some((id) => !id.startsWith(`${source}#`) && !(sole && this.graph.symbol(nodeId(splitNodeId(id).path, type))));
    return !elsewhere && !this.graph.find(last, 200).some((id) => this.graph.symbol(id.slice(0, id.lastIndexOf('.')))?.kind === 'interface');
  }

  /** Java, C#: the same for one name. A type may be declared by another file by now, or a member come from a type it extends, from code a tool writes, or in C# from an extension method. */
  private typeSettled(name: string, path: string, info: FileInfo, source: string, uses: ImportInfo[], theirs: string[], versionsOf: (file: string) => (FileInfo | null)[], asks?: Map<string, string[]>): boolean {
    if (!this.complete) return false;
    const java = source.endsWith('.java');
    const spaces = new Set(uses.flatMap((item) => item.spaces ?? []));
    const dot = name.lastIndexOf('.');
    const [owner, last] = [name.slice(0, Math.max(0, dot)), name.slice(dot + 1)];
    const others = theirs.filter((file) => byNamespace(file));
    const declares = (one: FileInfo, name: string, among?: ReadonlySet<string>): boolean => one.symbols.some((symbol) => symbol.name === name && (!among || among.has(symbol.namespace ?? '')));
    /** Of the files that may declare the type `name`, each version there is. */
    const versions = (type: string): FileInfo[] => {
      const found = [...new Set([source, ...this.graph.named(source, rootSymbol(type)), ...others])].filter((file) => file !== path).flatMap(versionsOf);
      if (found.includes(null)) throw new Error('one of them cannot be read');
      return (found as FileInfo[]).filter((one) => declares(one, type));
    };
    const isInterface = (one: FileInfo, type: string): boolean => one.symbols.some((symbol) => symbol.name === type && symbol.kind === 'interface');
    /** Java: what `type` means where `from` declares `owner`, and its name there. None when that is not plain, of another repository, or of this file. */
    const meant = (type: string, from: FileInfo, owner: string): [FileInfo[], string] => {
      const [, space, short = type] = /^((?:[^\p{Lu}.][^.]*\.)+)(.+)$/u.exec(type) ?? [];
      const root = rootSymbol(short);
      const up = (name: string): string => name.slice(0, Math.max(0, name.lastIndexOf('.')));
      for (let around = space ? '' : up(owner); around; around = up(around)) {
        if (from.symbols.some((symbol) => symbol.name === `${around}.${root}` && isType(symbol))) return [[from], `${around}.${short}`];
        // One that the type around it has from a base; a constructor there has the name of its type too.
        const found = this.follow(this.graph.named(source, rootSymbol(owner)).filter((file) => versionsOf(file).includes(from)), around, [root]);
        if (found && isType(this.graph.symbol(nodeId(found.path, found.name)) as SymbolInfo)) return [[], type];
      }
      const item = space ? { from: space.slice(0, -1), imported: root } : from.imports.find((one) => one.local === root);
      const name = (item?.imported ?? root) + short.slice(root.length);
      for (const place of item ? [item.from] : [...(from.sees ?? []), 'java.lang']) {
        const all = versions(name).filter((one) => declares(one, name, new Set([place])));
        if (all.length || declares(info, name, new Set([place]))) return [all, name];
      }
      return [[], name];
    };
    /** Whether `type` may have the member from a type it extends; in C# any of that name will do, and a class does not lend those of its interfaces. */
    const inheritsMember = (one: FileInfo, type: string, lent = java || isInterface(one, type), depth = 0): boolean => (one.bases?.[type] ?? []).some((base) => lends(base, last, lent, depth, one, type));
    /** Whether `lends` came by the type that asks. */
    let isAbove = false;
    const lends = (base: string, member: string, lent: boolean, depth = 0, from?: FileInfo, owner = ''): boolean => {
      // One that this file declares is not among the versions, but another type of its name may be.
      const [all, type] = depth < 8 ? (java && from ? meant(base, from, owner) : [declares(info, base) ? [] : versions(base), base]) : [[], base];
      // The type that asks for it does not give it.
      if (type === name && all[0] && versionsOf(source).includes(all[0])) {
        isAbove = true;
        return false;
      }
      if (all.length) return all.some((other) => ((lent || !isInterface(other, type)) && declares(other, `${type}.${member}`)) || (other.bases?.[type] ?? []).some((next) => lends(next, member, lent, depth + 1, other, type)));
      const given = java && base === 'Object' ? 'java.lang.Object' : base;
      if (Object.hasOwn(GIVEN, given)) return (GIVEN[given] as string).split(' ').includes(member);
      return lent || ENUMERABLE.test(base) || !/(^|\.)I\p{Lu}/u.test(base);
    };
    if (declares(info, rootSymbol(name))) return false;
    const maker = owner !== '' && last === owner.slice(owner.lastIndexOf('.') + 1);
    // The constructor the language gives is declared nowhere: its type is.
    const held = asks && maker ? owner : name;
    const holding = versions(held).filter((one) => declares(one, held, spaces));
    if (asks ? holding.length !== 1 : holding.length > 0) return false;
    // What a type has to write, not the method it writes over one: that has `calls`.
    const heirs = uses.flatMap(({ calls, heir, through }) => (calls || !heir ? [] : [{ ...heir, through }]));
    if (asks?.has(name) && heirs.length) {
      const parts = (asks.get(name) as string[]).filter((part) => heirs.some((heir) => {
        // The base in between may be made on another type by now.
        isAbove = !heir.through;
        return lacks(heir, part) && !heir.bases.some((base) => lends(base, part.replace(/\(.*/s, ''), java, 0, info)) && isAbove;
      }));
      asks.set(name, parts);
      return parts.length > 0;
    }
    if (others.flatMap(versionsOf).some((one) => one?.extensions?.includes(last))) return false;
    if (!owner) return true;
    if (uses.every((item) => (item.through && lends(item.through, last, java)) || [...(item.heir?.bases ?? []), ...(item.beside ?? [])].some((base) => lends(base, last, java, 0, info)))) return false;
    const owners = versions(owner).filter((one) => declares(one, owner, spaces));
    if (!owners.length || this.graph.find(last, 200).some((id) => this.graph.file(splitNodeId(id).path)?.extensions?.includes(last))) return false;
    // A constructor is never one of another type, but a tool may write one more.
    // And a struct can always be made with nothing: `new Level()`.
    const bare = uses.some((item) => item.calls?.includes(0));
    if (maker) return !owners.some((one) => one.bases?.[owner]?.some((base) => base === '?' || (bare && base === 'System.Nullable')));
    return !owners.some((one) => inheritsMember(one, owner));
  }

  /** What `merged` has twice and neither of the `sides` it was made from (#202). */
  doubled(path: string, merged: string, sides: string[]): string[] {
    const twice = this.inspect(path, merged, 'exports')?.repeated ?? [];
    return alone(twice.filter((name) => !sides.some((side) => this.inspect(path, side, 'exports')?.repeated?.includes(name))));
  }

  /** What `merged` uses and does not import any more, though one of the `sides` it was made from did (#202). */
  unimported(path: string, merged: string, sides: string[]): string[] {
    const now = this.inspect(path, merged, 'imports');
    const before = sides.map((side) => this.inspect(path, side, 'imports'));
    if (!now || before.includes(null)) return [];
    const imports = (info: FileInfo | null) => info?.imports ?? [];
    if (path.endsWith('.go')) {
      const used = new Set(now.uses?.map((use) => use.of));
      const nameOf = (item: ImportInfo) => item.local || this.graph.packageName(item, this.graph.resolve(path, item.from));
      const names = new Set(now.imports.map(nameOf));
      // An import of another repository by whose name nothing goes: its package has another name, and may be any of these.
      if (now.imports.some((item) => !item.local && !this.graph.resolve(path, item.from) && !used.has(nameOf(item)))) return [];
      const declared = (name: string) => [path, ...this.graph.filesOf(packageFolder(path))].some((file) => this.graph.symbol(nodeId(file, name))) || now.symbols.some((symbol) => symbol.name === name);
      return [...new Set(before.flatMap(imports).map(nameOf))].filter((name) => used.has(name) && !names.has(name) && !declared(name));
    }
    const python = path.endsWith('.py');
    if (!python && !/\.[cm]?[jt]sx?$/.test(path)) return [];
    const has = (info: FileInfo | null, name: string) => imports(info).some((item) => item.local === name);
    let lost = [...new Set(before.flatMap(imports).map((item) => item.local))].filter((name) => !has(now, name) && (python || !(name in globalThis)));
    // Python: `from x import *` may bring any name.
    const bound = python && lost.length ? this.inspect(path, merged, 'exports')?.namedExports : null;
    if (bound) lost = lost.filter((name) => !bound.has(name) && !bound.has('*'));
    const free = lost.length ? this.inspect(path, merged, 'names')?.free : null;
    // A side that used it without the import had it from elsewhere.
    return lost.filter((name) => free?.includes(name) && !sides.some((side, i) => !has(before[i] ?? null, name) && this.inspect(path, side, 'names')?.free?.includes(name)));
  }

  /**
   * TypeScript, JavaScript: what `side` declares at the top of the file, `other` took out, and `merged`, made of the two, still uses (#600).
   * An import is for `unimported`. shortcut: nothing of a plain script, whose names may be in another one; read those when one is missed.
   */
  undeclared(path: string, merged: string, side: string, other: string): string[] {
    if (!/\.[cm]?[jt]sx?$/.test(path) || !/^(import|export)\b|\brequire\(|\bexports\b/m.test(merged)) return [];
    const now = this.inspect(path, merged, 'names');
    // `window.load = load`, `'load' in globalThis`, `/* global load */`: it may be there all the same.
    const asGlobal = merged.split('\n').filter((line) => /\b(window|globalThis|globals?)\b|\bself[.[]|\bin self\b/.test(line)).join('\n');
    const given = new Set([...asGlobal.split(/[^\w$]+/), ...(now?.imports ?? []).map((item) => item.local)]);
    const names = (now?.free ?? []).filter((name) => !given.has(name) && !(name in globalThis) && !AMBIENT.test(name));
    // Of nearly every file none is left, and its two sides need no reading.
    const [was, there] = names.length ? [side, other].map((text) => this.inspect(path, text, 'names')) : [];
    return names.filter((name) => there && was?.declared?.includes(name) && !was.imports.some((item) => item.local === name) && !there.free?.includes(name));
  }

  /** `imports` of what a merge made of a file, with those of the `sides` it was made from that it lost and still uses (#297). `from`: where the file was before one side moved it. */
  mergedImports(path: string, merged: string, sides: string[], also: Iterable<string> = [], from = path): Map<string, ImportInfo[]> {
    const found = this.imports(path, merged, also);
    const lost = this.unimported(path, merged, sides);
    for (const side of lost.length ? sides : []) {
      for (const at of new Set([path, from])) for (const [source, items] of this.imports(at, side, also)) found.set(source, [...(found.get(source) ?? []), ...items.filter((item) => lost.includes(item.local))]);
    }
    return found;
  }

  /** Go: what this file declares at the top level of its package and no file of the package does here. */
  adds(path: string, text: string): string[] {
    const others = this.graph.filesOf(packageFolder(path)).filter((file) => file !== path);
    return this.declares(path, text).filter((name) => !others.some((file) => this.graph.symbol(nodeId(file, name))));
  }

  /** Go: the names a file declares that its package can have once. */
  declares(path: string, text: string): string[] {
    const info = OUTSIDE_GO.test(path) ? null : this.inspect(path, text, 'imports');
    return !info || info.broken ? [] : info.symbols.map((symbol) => symbol.name).filter((name) => name !== 'init');
  }

  /**
   * Go: the part of `names`, which `text` adds, that another file of the package declares too, as `theirs` now and not in `base`:
   * a name that was there is one that moved. Only of two files that every build with the one has the other in.
   */
  sameInPackage(path: string, text: string, names: string[], source: string, theirs: string, base: string | null): string[] {
    const [mine, other] = [this.inspect(path, text, 'imports'), this.inspect(source, theirs, 'imports')];
    if (OUTSIDE_GO.test(source) || !mine || !other || other.broken || mine.package !== other.package || mine.build !== other.build || goPlatform(path) !== goPlatform(source)) return [];
    const had = base === null ? null : this.inspect(source, base, 'imports');
    const has = (info: FileInfo | null, name: string) => info?.symbols.some((symbol) => symbol.name === name) === true;
    // Each file of such a folder is a program of its own.
    if (mine.package === 'main' && has(mine, 'main') && has(other, 'main')) return [];
    return alone(names.filter((name) => has(other, name) && !has(had, name)));
  }

  /** `source` as it is in `tree` for a file that imports its package by name: of a package that moved, package.json and all, the name leads to the new folder. */
  inMovedPackage(path: string, source: string, uses: ImportInfo[], tree: ReadonlyMap<string, string | null>): string | null {
    const files = [...tree.keys()].filter((file) => tree.get(file) !== null);
    const aliases = { baseUrl: null, paths: [], packages: packages(manifests(this.repo.root, files, tree)) };
    const found = new Set(uses.map(({ from, index }) => {
      const at = from.startsWith('.') ? null : resolveAmong(path, from, new Set(files), aliases);
      // What an index passes on is as far from it as it was.
      return at && posix.join(at, posix.relative(index?.path ?? source, source));
    }));
    const [at] = found;
    return (found.size === 1 && at && tree.get(at)) || null;
  }

  /**
   * The files of `gone`, no longer in the checkout, that this file imports and nothing here stands in for (#93).
   * With `changed`, the files of both branches: gone once the two are merged, and nothing new stands in either. When the merge
   * has the file at `path` and not at `was`, also those that its imports led to from there and no longer do (#297).
   */
  lost(path: string, text: string, gone: ReadonlySet<string>, changed: string[] = [], was = path): Set<string> {
    const found = new Set<string>();
    if (!gone.size && was === path) return found;
    const before = was === path ? gone : new Set([...this.known, ...changed]);
    // `./data` may lead to data.json, data.vue or data.ios.tsx, as a bundler is set, and `.data` to what data.pyx builds.
    const among = changed.length ? new Set([...this.known, ...changed].filter((file) => !gone.has(file)).flatMap((file) => [file, file.replace(/\.(json|vue|svelte|pyx|(ios|android|native|web)\.\w+)$/, COMPONENT.test(path) ? '.ts' : posix.extname(path))])) : undefined;
    /** Where a path that is not relative starts may be set anew, or have moved with the file: what the path says of it is then at the end of another. */
    const elsewhere = (file: string, from: string) => changed.some((other) => /(^|\/)((package|[^/]*(config|base|paths)[^/]*|[^/]*configs?\/[^/]*)\.json|pyproject\.toml|setup\.(py|cfg)|Pipfile|requirements[^/]*\.txt)$/.test(other) || (other !== file && other.endsWith(`/${file}`.slice(Math.max(0, `/${file}`.lastIndexOf(`/${from}`))))));
    const isPackage = (file: string) => file.endsWith('/__init__.py') && [...(among ?? [])].some((other) => other.startsWith(file.slice(0, -'__init__.py'.length)));
    for (const { from, names } of this.inspect(path, text, 'imports')?.modules ?? []) {
      const add = (file: string) => (from.startsWith('.') || !elsewhere(file, from)) && found.add(file);
      const now = this.graph.resolve(path, from, among);
      // A package that is built takes its sources from where its build says: one gone from where they were guessed to be is no loss (#333).
      const whole = now ? null : this.graph.resolve(was, from, before, true);
      // A folder without its __init__.py is a package still, as long as it has a file.
      if (whole && !names.length && !isPackage(whole)) add(whole);
      for (const name of names) {
        if (this.graph.resolve(path, `${from}/${name}`, among)) continue;
        const own = this.graph.resolve(was, `${from}/${name}`, before);
        const source = own && isPackage(own) ? null : (own ?? whole);
        // `from pkg import name`: pkg/__init__.py may supply what pkg/name.py was, and one of theirs is not here to be read.
        if (source && !(now && (changed.includes(now) || this.mayExport(now, name)))) add(source);
      }
    }
    return found;
  }

  /**
   * TypeScript, JavaScript, Python: the files that `consumer`, changed on the side `whose`, imports by their path and that are not there in the merge
   * (#297): the other side deleted or moved them, or moved `consumer`, to `at`, from where the path leads nowhere. Not when the other side's own
   * version, or `base` where it has none, does the same: that one is theirs to bring up to date. `changed`: also files that git was not told of.
   */
  nowhere(all: Together, consumer: string, whose: 'ours' | 'theirs', changed: string[], base: string | null): { source: string; at?: string }[] {
    const placed = inMerge(all, consumer);
    const other = all[whose === 'ours' ? 'theirs' : 'ours'];
    // One that git ignores from now on is made by their build, for all that can be told from here.
    if (!placed || (whose === 'ours' && [...other.keys()].some((path) => posix.basename(path) === '.gitignore'))) return [];
    const { at } = placed;
    const either = [...new Set([...all.files.keys(), ...changed])];
    const gone = new Set(either.filter((path) => all.files.get(path) === null));
    const there = other.get(at);
    const theirs = there == null ? this.lost(consumer, other.get(consumer) ?? base ?? '', gone, either) : this.lost(at, there, gone, either);
    return [...this.lost(at, placed.text, gone, either, consumer)]
      .filter((source) => all[whose].get(source) !== null && !theirs.has(source))
      .map((source) => (gone.has(source) ? { source } : { source, at }));
  }

  private mayExport(path: string, name: string): boolean {
    const exports = this.inspect(path, readFileSync(join(this.repo.root, path), 'utf8'), 'exports')?.namedExports;
    return !exports || exports.has(name) || exports.has('*');
  }

  /**
   * Whether the index `path` still gives `name` to those who import it, by what it re-exports with `export *` too, or that cannot be told.
   * `versions`: the texts a file can have after the merge, none when it is gone, null when that is not known. `also`: files that may be there besides those here.
   */
  async gives({ path, name }: { path: string; name: string }, versions: (path: string) => Promise<string[] | null>, also: string[], among = new Set([...this.known, ...also]), seen = new Set<string>()): Promise<boolean> {
    if (seen.has(path)) return false;
    seen.add(path);
    const texts = path.endsWith('.d.ts') ? null : await versions(path);
    if (!texts) return true;
    for (const text of texts) {
      const info = this.inspect(path, text, 'exports');
      if (!info?.namedExports || info.namedExports.has(name) || info.namedExports.has('?') || /\bexport =/.test(text)) return true;
      // `ui.Button`: what the file behind `export * as ui from './ui'` gives.
      const [space, member] = name.split('.');
      if (member) {
        const from = info.reexports.find((one) => one.imported === '*' && one.exported === space)?.from;
        const nexts = from ? await this.leadsTo(path, from, versions, among) : null;
        if (nexts === null) return true;
        let allHave = true;
        for (const next of nexts) {
          if (!(await this.gives({ path: next, name: member }, versions, also, among))) {
            allHave = false;
            break;
          }
        }
        if (allHave) return true;
        continue;
      }
      for (const { exported, from } of info.reexports) {
        if (exported !== '*') continue;
        const nexts = await this.leadsTo(path, from, versions, among);
        if (nexts === null) return true;
        let allHave = true;
        for (const next of nexts) {
          if (!(await this.gives({ path: next, name }, versions, also, among, seen))) {
            allHave = false;
            break;
          }
        }
        if (allHave) return true;
      }
    }
    return false;
  }

  /** Whether a file with this text gives names that it does not write: `export * from './a'`. */
  isOpen(path: string, text: string): boolean {
    return this.inspect(path, text, 'exports')?.namedExports?.has('*') === true;
  }

  /** The files that an index has names `from` in the merge: of one that is gone another may have the place (`ui.ts`, now `ui/index.ts`). */
  private async leadsTo(path: string, from: string, versions: (path: string) => Promise<string[] | null>, among: Set<string>): Promise<string[] | null> {
    const nexts = this.graph.resolveAll(path, from, among, true);
    if (!nexts.length) return null;
    const kept: string[] = [];
    for (const next of nexts) {
      if ((await versions(next))?.join('') !== '') kept.push(next);
    }
    if (kept.length) return kept;
    const fallback = this.graph.resolveAll(path, from, new Set([...among].filter((file) => !nexts.includes(file))), true);
    return fallback.length ? fallback : nexts;
  }

  /** Only report names present here and absent there, `open(id)` when `open` is there and takes no such call any more, and in Python `open(id=)` when it has no such parameter and `open(id)` when it takes fewer by position. A star re-export could still supply a name, but not what is in a type that both versions write themselves. */
  removed(path: string, here: string, there: string, imports: ImportInfo[]): string[] {
    const was = this.inspect(path, here, 'exports');
    const before = was?.namedExports;
    const now = this.inspect(path, there, 'exports');
    const after = now?.namedExports;
    if (!before || !after) return [];
    const isOpen = after.has('*');
    // In Rust a member is a name of the file too.
    if (isOpen && (path.endsWith('.rs') || WRITES_NAMES.test(here + there))) return [];
    const missing = new Set<string>();
    const fits = (form: Form, count: number): boolean => form.min <= count && count <= form.max;
    for (const { imported, calls = [], heir, spaces } of imports) {
      // Java: a field of that name is no method.
      const next = now?.takes?.get(imported) ?? (path.endsWith('.java') && after.has(imported) ? [] : undefined);
      if (!next || !inSpaces(was, imported, spaces)) continue;
      for (const count of calls) {
        const old = was?.takes?.get(imported)?.find((form) => fits(form, count));
        if (!old || next.some((form) => fits(form, count))) continue;
        // What `gained` tells: which parameter is missing, or which form a type has to write now.
        const [owner, last] = [imported.slice(0, imported.lastIndexOf('.')), imported.slice(imported.lastIndexOf('.') + 1)];
        if (heir ? now?.needs?.get(owner)?.some((label) => label.startsWith(`${last}(`)) : was?.signatures?.has(imported) && now?.signatures?.has(imported) && count < (next[0] as Form).min) continue;
        missing.add(`${imported}(${old.params.join(', ')})`);
      }
    }
    for (const item of isOpen ? [] : imports) {
      const [old, next] = [was?.signatures?.get(item.imported)?.args, now?.signatures?.get(item.imported)?.args];
      if (!old || !next) continue;
      for (const call of taken(old, item)) {
        const { extra, short } = unfit(next, call);
        for (const name of extra) missing.add(`${item.imported}(${name}=)`);
        // With a parameter missing too, `gained` tells that.
        if (call.count > places(next) && !short.length) missing.add(`${item.imported}(${old.map((arg) => arg.name).join(', ')})`);
      }
    }
    for (const { imported, fields = [], members = [], reads = [], literals = [], indirect, index, spaces } of imports) {
      // `export { default } from './Row'` may be a default export of the file itself now.
      if (imported === 'default' || !before.has(imported) || !inSpaces(was, imported, spaces)) continue;
      if (!after.has(imported)) {
        // Its `export *` may give it now: `gives` is asked before it is told.
        if ((!isOpen || /\.[cm]?[jt]sx?$/.test(path)) && (!indirect || index)) missing.add(imported);
        // In JavaScript a class also has what its code gives it: `this.total = 0`.
      } else if (!/\.([cm]?jsx?|vue|svelte)$/.test(path)) {
        const [had, has] = [was?.signatures?.get(imported)?.shape?.required, now?.signatures?.get(imported)?.shape?.required];
        for (const { gives } of literals) if (had && has && gives === had.size && has.size < gives) for (const name of had) if (!has.has(name)) missing.add(`${imported}.${name}`);
        const [own, owns] = [was?.enums?.get(imported), now?.enums?.get(imported)];
        for (const name of members) if (own?.has(name) && owns && !owns.has(name) && !owns.has(`${name}()`)) missing.add(`${imported}.${name}`);
        const [all, left] = [was?.classes?.get(imported), now?.classes?.get(imported)];
        for (const name of new Set(all && left ? reads : [])) {
          if (!all!.has(name) || left!.has(name) || left!.has(`${name}?`)) continue;
          // Given beside the class: `setattr(loan, key, value)`, `loan.due = None`, or by its name: `alias(Loan, 'renew', 'extend')`.
          const beside = new RegExp(`((?<![.\\w])setattr|\\b__setattr__)\\((?!\\s*self\\b)|(?<!\\bself)\\.(__dict__|${name}\\s*([,:][^=\\n]*)?=(?!=))`);
          const quotes = (text: string): number => text.split(new RegExp(`(?:'${name}'|"${name}")`)).length;
          if (!beside.test(there) && quotes(there) <= quotes(here)) missing.add(`${imported}.${name}`);
        }
        const oldFields = kinOf(was, imported)?.fields;
        const newFields = kinOf(now, imported)?.fields;
        if (!oldFields || !newFields) continue;
        for (const key of fieldsOf({ fields, literals } as ImportInfo)) if (oldFields.has(key) && !newFields.has(key) && !newFields.has(`${key}()`)) missing.add(`${imported}.${key}`);
      }
    }
    return [...missing];
  }

  /**
   * What an imported function asks for in `now` and not in `was`, and a use in the importing file does not give:
   * required props missing from a `<Name />`, required fields missing from a value of an imported type, required parameters past the arguments of a call that `was` accepted.
   * By imported name. Not for JavaScript, where a missing argument still runs.
   * `most`: also the arguments of such a call that are too many for `now`, in TypeScript and Go. For the others `removed` tells them.
   */
  gained(path: string, was: string, now: string, imports: ImportInfo[], most = false): Map<string, string[]> {
    const found = new Map<string, string[]>();
    const from = /\.([mc]?tsx?|py|go|java|cs|rs)$/.test(path) ? this.inspect(path, was, 'exports') : null;
    const before = from?.signatures;
    const after = before && this.inspect(path, now, 'exports')?.signatures;
    if (!before || !after) return found;
    for (const item of imports) {
      const { imported, jsx = [], calls = [], literals = [], spaces, heir } = item;
      if (!inSpaces(from, imported, spaces)) continue;
      const needed = heir && from?.needs?.get(imported);
      if (needed) {
        const had = new Set(needed.map(shapeOf));
        const parts = (this.inspect(path, now, 'exports')?.needs?.get(imported) ?? []).filter((part) => !had.has(shapeOf(part)) && lacks(heir, part));
        if (parts.length) found.set(imported, [...new Set([...(found.get(imported) ?? []), ...parts])]);
      }
      const old = before.get(imported);
      const next = after.get(imported);
      if (!old || !next || heir) continue;
      const parts = new Set<string>();
      if (old.props && next.props) for (const given of jsx) for (const prop of next.props) if (!old.props.has(prop) && !given.includes(prop)) parts.add(prop);
      if (old.shape && next.shape) {
        const fresh = [...next.shape.required].filter((name) => !old.shape!.required.has(name));
        for (const { at, gives } of literals) {
          // Only one that was right before is told: a mock may give the part it needs.
          if (at.length || (typeof gives !== 'number' && [...old.shape.required].some((name) => !gives.includes(name)))) continue;
          // Without names it has to give every field.
          for (const name of fresh) if (typeof gives === 'number' ? gives === old.shape.required.size && gives < next.shape.required.size : !gives.includes(name)) parts.add(name);
        }
      }
      // A parameter put in the middle: the new ones by name, not the last ones.
      const added = next.params.filter((param) => !old.params.includes(param));
      if (old.args && next.args) {
        const [had, has] = [old.args, next.args];
        for (const call of taken(had, item)) {
          const { short } = unfit(has, call);
          const fresh = has.filter(({ name, needed }) => needed && !had.some((arg) => arg.name === name && arg.needed) && !call.names.includes(name)).map((arg) => arg.name);
          for (const param of short.length === fresh.length ? fresh : short) parts.add(param);
        }
      } else for (const count of calls) {
        if (count < old.params.length) continue;
        if (most && count <= (old.max ?? 0) && count > (next.max ?? Infinity)) parts.add(`argument ${count}`);
        const short = next.params.slice(count);
        for (const param of short.length === added.length ? added : short) parts.add(param);
      }
      if (parts.size) found.set(imported === 'default' ? item.local : imported, [...parts]);
    }
    return found;
  }

  /** Look at the whole repository again: new and removed files, and anything changed behind our back. `untracked`: see `knownFiles`. */
  async sync(untracked?: string[]): Promise<void> {
    const known = await knownFiles(this.repo.root, untracked);
    this.known = known;
    const sources = known.filter(this.supported);
    const files = sources.slice(0, MAX_FILES);
    try {
      // What was looked at without its grammar, a first file in a new language, is looked at again.
      if (await this.loadGrammars(sources)) for (const seen of [this.stats, this.versions, this.baseVersions, this.checked]) seen.clear();
    } catch (error) {
      this.log(`a language of this repository cannot be read, its files are handled per file: ${String(error)}`);
    }
    try {
      const lines = this.start && !this.start.known.size ? (await readFile(this.shared, 'utf8')).split('\n') : [];
      // Another build may read a file in another way, and without its last line the file is not whole.
      if (lines.shift() === BUILD && lines.pop() === BUILD) for (const line of lines) this.start?.known.set(line.slice(0, HASH_LENGTH), line.slice(HASH_LENGTH));
    } catch {
      // None yet.
    }
    // Those past the limit too: an import leads to them all the same. Not in Python, where what is in a file decides where its name leads.
    this.graph.setUniverse(sources.filter((path, i) => i < MAX_FILES || !path.endsWith('.py')));
    // In a large repository they take 50 ms and more, and a hook waits for it after each commit and switch of branch.
    const listed = known.filter((path) => SAYS_ALIASES.test(path)).join('\n');
    if (listed !== this.aliased?.listed || [...this.aliased.looked].some(([path, stamp]) => stampOf(path) !== stamp)) {
      this.graph.setAliases(loadAliases(this.repo.root, known));
      // A copy: `inMovedPackage` notes what it reads too, and would hide a change.
      this.aliased = { listed, looked: new Map(looked) };
    }
    const present = new Set(files);
    for (const path of this.stats.keys()) {
      if (present.has(path)) continue;
      this.stats.delete(path);
      this.graph.delete(path);
    }
    for (const path of this.versions.keys()) if (!present.has(path)) this.versions.delete(path);
    this.total = files.length;
    this.leftOut = sources.length - files.length;
    this.queue = files;
    this.pump();
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    const slice = () => {
      const until = Date.now() + SLICE_MS;
      while (this.queue.length > 0 && Date.now() < until) this.refresh(this.queue.pop() as string);
      if (this.queue.length > 0) return void setImmediate(slice);
      this.pumping = false;
      this.complete = true;
      if (this.start && this.start.anew >= MIN_ANEW) void this.share(this.start.lines);
      this.start = null;
    };
    setImmediate(slice);
  }

  /** In the git folder of the main clone, which all its worktrees have. */
  private get shared(): string {
    const { gitDir } = this.repo;
    return join(basename(dirname(gitDir)) === 'worktrees' ? dirname(dirname(gitDir)) : gitDir, 'coop', 'graph.jsonl');
  }

  private async share(lines: string[]): Promise<void> {
    // Another daemon may be reading the last one, or writing its own. The next one of this checkout removes what a killed one leaves.
    const own = join(stateDir(this.repo), 'graph.jsonl.new');
    try {
      // In a clone of another user, as for root in a container, co-op could not start for that user once the folder is there.
      if (process.getuid && statSync(dirname(dirname(this.shared))).uid !== process.getuid()) return;
      // That folder alone: a clone that is being removed is not made again.
      await mkdir(dirname(this.shared), { mode: 0o700 }).catch(() => {});
      await writeFile(own, [BUILD, ...lines, BUILD].join('\n'), { mode: 0o600 });
      await rename(own, this.shared);
    } catch (error) {
      this.log(`what the code says is not kept for the next daemon: ${String(error)}`);
      await rm(own, { force: true }).catch(() => {});
    }
  }

  /** Reads what an edit of `paths` is told about before the rest, until `until`: these files, those they import, then `others`. */
  async readFirst(paths: string[], others: Iterable<string>, until: number): Promise<void> {
    if (this.complete) return;
    const known = new Set(this.known.filter(this.supported));
    for (const path of paths) if (known.has(path)) this.refresh(path);
    const imported = paths.flatMap((path) => (this.graph.file(path)?.imports ?? []).map((item) => this.graph.resolveImport(path, item) ?? ''));
    let pause = Date.now() + SLICE_MS;
    for (const path of new Set([...imported, ...others])) {
      if (Date.now() >= until) return;
      if (Date.now() >= pause) {
        await new Promise((resolve) => setImmediate(resolve));
        pause = Date.now() + SLICE_MS;
      }
      if (known.has(path)) this.refresh(path);
    }
  }

  /** Re-read one file if it changed on disk since it was last parsed. */
  refresh(path: string): void {
    let signature: string;
    try {
      const stat = statSync(join(this.repo.root, path));
      if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) throw new Error('not a source file');
      signature = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      this.stats.delete(path);
      this.versions.delete(path);
      this.graph.delete(path);
      return;
    }
    if (this.stats.get(path) === signature) return;
    this.stats.set(path, signature);
    let info: FileInfo | null = null;
    try {
      const text = readFileSync(join(this.repo.root, path), 'utf8');
      const hash = createHash('sha1').update(`${path}\0${text}`).digest('base64url');
      const before = this.versions.get(path) ?? [];
      const now = before.find((one) => one.hash === hash) ?? { hash, info: this.read(path, text, hash) };
      this.versions.set(path, [now, ...before.filter((one) => one !== now)].slice(0, 2));
      info = now.info;
    } catch (error) {
      this.log(`could not parse ${path}: ${String(error)}`);
    }
    if (info) this.graph.set(path, info);
    else this.graph.delete(path);
  }

  private read(path: string, text: string, hash: string): FileInfo | null {
    const known = this.start?.known.get(hash);
    const said = known ?? JSON.stringify(this.extract(path, text));
    if (this.start && !known) this.start.anew++;
    // Null: it could not be read, and another time it may.
    if (said !== 'null') this.start?.lines.push(hash + said);
    // A copy: V8 makes a long name a slice of the text it is from, and would keep the whole file in memory for it.
    return JSON.parse(said) as FileInfo | null;
  }

  private async baseVersion(base: string, path: string): Promise<FileInfo | null> {
    const key = `${base}:${path}`;
    const known = this.baseVersions.get(key);
    if (known !== undefined) return known;
    const text = await fileAt(this.repo.root, base, path);
    let info: FileInfo | null = null;
    try {
      if (text !== null && text.length <= MAX_SOURCE_BYTES) info = this.extract(path, text);
    } catch {
      // Unparseable at the base: only the current side is used.
    }
    if (this.baseVersions.size >= MAX_BASE_VERSIONS) this.baseVersions.delete(this.baseVersions.keys().next().value as string);
    this.baseVersions.set(key, info);
    return info;
  }

  /**
   * The declarations a changed file's diff touches: on the current side, and on
   * the base side, so that a function that was removed or renamed is still
   * named. Undefined when nothing can be said and the whole file must be assumed.
   */
  async changedSymbols(path: string, base: string | null, hunks: FileHunks | undefined): Promise<string[] | undefined> {
    if (!this.supported(path)) return undefined;
    this.refresh(path);
    const current = this.graph.file(path);
    const names = new Set<string>();
    if (!hunks) {
      // New and untracked: everything it declares.
      if (!current) return undefined;
      for (const name of outermost(current)) names.add(name);
      if (names.size === 0 && current.scripts?.length !== 0) names.add(TOP_LEVEL);
    } else {
      if (current) for (const name of testsAt(current, hunks.newRanges)) names.add(name);
      if (current && hunks.added.some(([first, last]) => betweenDeclarations(current, first - 1, last + 1))) names.add(TOP_LEVEL);
      if (base && hunks.oldRanges.length > 0) {
        const before = await this.baseVersion(base, path);
        if (before) for (const name of testsAt(before, hunks.oldRanges)) names.add(name);
        else if (!current) return undefined;
      }
    }
    if (names.size === 0) return undefined;
    const ordered = [...names].filter((name) => name !== TOP_LEVEL && !isTestName(name));
    const tests = [...names].filter(isTestName);
    // Too many to name: as an older version, which has `(top level)` for them all. It is there in any case, for the older ones: see `meant`.
    if (tests.length && ordered.length + tests.length + 1 < LIMITS.maxSymbols) return names.has(TOP_LEVEL) ? [...ordered, ...tests, TOP_LEVEL] : [TOP_LEVEL, ...ordered, ...tests];
    if (names.has(TOP_LEVEL) || tests.length) ordered.push(TOP_LEVEL);
    return ordered.slice(0, LIMITS.maxSymbols);
  }

  /**
   * Which declarations an edit is about to touch: where the text an Edit replaces is in the
   * file as it is now, or what a Write leaves different in it. Null when that cannot be told
   * (a notebook, a text that is not there or not known): the whole file is then assumed. None when it is all in a part that is not read.
   * `tests`: name these too, to compare with a light that does.
   */
  editTargets(tool: string, input: Record<string, unknown>, path: string, tests = false): string[] | null {
    if (!this.supported(path)) return null;
    const edits: { old: unknown; now: unknown; all: unknown }[] =
      tool === 'Edit'
        ? [{ old: input.old_string, now: input.new_string, all: input.replace_all }]
        : tool === 'MultiEdit' && Array.isArray(input.edits)
          ? (input.edits as Record<string, unknown>[]).map((edit) => ({ old: edit?.old_string, now: edit?.new_string, all: edit?.replace_all }))
          : [];
    // A translated patch says which lines it changes (translate.ts).
    const known = Array.isArray(input.lines) ? (input.lines as [number, number][]) : [];
    const content = tool === 'Write' && known.length === 0 ? input.content : undefined;
    if (edits.length === 0 && known.length === 0 && typeof content !== 'string') return null;
    let text: string;
    try {
      text = readFileSync(join(this.repo.root, path), 'utf8');
    } catch {
      return null;
    }
    this.refresh(path);
    const info = this.graph.file(path);
    if (!info) return null;

    const lineOf = (offset: number): number => {
      let line = 1;
      for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) line++;
      return line;
    };
    // Claude Code's Edit matches `\n` against a CRLF file: look in LF, where the lines are the same.
    const crlf = lineEnds(text) === 'crlf';
    if (crlf) text = text.replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    /** Whether an `Edit` only adds, between two declarations. */
    let top = false;
    const ranges: [number, number][] = [...known];
    for (const edit of edits) {
      const all = edit.all;
      const old = crlf && typeof edit.old === 'string' ? edit.old.replace(/\r\n/g, '\n') : edit.old;
      if (typeof old !== 'string' || !old.trim()) return null;
      const lead = old.length - old.trimStart().length;
      const body = old.trim().length;
      let at = text.indexOf(old);
      if (at < 0) return null;
      while (at >= 0) {
        // In whole lines, with three of those below: git puts what is added as far down as it goes.
        const rest = text.slice(at + old.length).trimEnd().split('\n', 4).join('\n');
        const was = (old + rest).split('\n');
        const now = (String(edit.now ?? '').replace(/\r\n/g, '\n') + rest).split('\n');
        let kept = 0;
        while (kept < was.length && was[kept] === now[kept]) kept++;
        // The text it replaces is all still there, around what it adds.
        const inserts = now.length > was.length && was.slice(kept).every((line, i) => line === now[now.length - was.length + kept + i]);
        const [first, last] = [lineOf(at + lead), lineOf(at + lead + body - 1)];
        const after = lineOf(at) + kept - 1;
        const [above, below] = [lines[after - 1], lines[after]].map((line) => line?.trim() === '');
        // Not next to a blank line: git mostly merges what goes there, and that is where most of what is added goes.
        if (inserts && (after >= lines.length - 1 || (!above && !below)) && betweenDeclarations(info, after, after + 1)) top = true;
        // The comment of a declaration is outside it.
        let under = after + 1;
        while (first <= after && after < last && /^\s*(\/[/*]|\*|#)/.test(lines[under - 1] ?? '')) under++;
        // Below a blank line it is next to the declaration under it only. The blank line counts when the text it replaces has it.
        const apart = inserts && above && !below && betweenDeclarations(info, after, under);
        ranges.push(apart ? [Math.max(first, after < last ? after : after + 1), under] : [first, last]);
        if (all !== true) break;
        at = text.indexOf(old, at + old.length);
      }
    }
    if (typeof content === 'string') {
      const old = text.replace(/\r\n/g, '\n').split('\n');
      const next = content.replace(/\r\n/g, '\n').split('\n');
      const most = Math.min(old.length, next.length);
      let start = 0;
      while (start < most && old[start] === next[start]) start++;
      let end = 0;
      while (end < most - start && old.at(-1 - end) === next.at(-1 - end)) end++;
      if (start + end === 0 || (start === old.length && start === next.length)) return null;
      ranges.push([start + 1, old.length - end]);
    }
    if (ranges.some(([first, last]) => last - first > MAX_LINES_PER_RANGE)) return null;
    // A range that ends before it starts is an insertion. It counts as a change to the lines around it: a decorator belongs to the
    // one below. No declaration is on line 0.
    const touched = ranges.map(([first, last]): [number, number] => (last < first ? [last, first] : [first, last]));
    const names = tests ? testsAt(info, touched) : symbolsAt(info, touched, Infinity);
    if (!touched.every(([first, last]) => isRead(info, first, last))) return names.length ? null : [];
    if (!names.includes(TOP_LEVEL) && (top || ranges.some(([first, last]) => last < first && betweenDeclarations(info, last, first)))) names.push(TOP_LEVEL);
    // All of them: one left out would let through an edit of what a teammate is changing.
    return names;
  }

  /** What the symbols being edited use and are used by. With no known targets: every top-level declaration of the file. */
  relations(path: string, targets: string[] | null): Relations[] {
    const info = this.graph.file(path);
    // Java, C#: of two types with one name the nearer is meant, and that one may be unread.
    if (!info || (byNamespace(path) && !this.complete)) return [];
    const names = (targets ?? outermost(info)).filter((name) => name !== TOP_LEVEL);
    return names.slice(0, MAX_RELATED_SYMBOLS).map((symbol) => {
      const id = nodeId(path, symbol);
      return { symbol, uses: new Set(this.graph.uses(id)), usedBy: new Set(this.graph.usedBy(id)) };
    });
  }

  /**
   * Declarations a plan names in code spans (`Toolbar`, `Store.add`), by file.
   * Only a name that identifies exactly one declaration of the repository counts.
   */
  namedIn(text: string): Map<string, string[]> {
    const found = new Map<string, string[]>();
    const tried = new Set<string>();
    for (const match of text.matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)(?:\(\))?`/g)) {
      const name = match[1] as string;
      if (name.length < 3 || tried.has(name)) continue;
      if (tried.size >= MAX_PLAN_NAMES) break;
      tried.add(name);
      const ids = this.graph.find(name, 2);
      const { path, symbol } = splitNodeId(ids[0] ?? '');
      if (ids.length !== 1 || !symbol) continue;
      found.set(path, [...(found.get(path) ?? []), symbol]);
    }
    return found;
  }
}

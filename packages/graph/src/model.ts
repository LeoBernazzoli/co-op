/** What is read out of one source file. Plain data: no parser types leak past the extractor. */

export type SymbolKind = 'function' | 'class' | 'method' | 'field' | 'variable' | 'interface' | 'type' | 'enum' | 'namespace';

export interface SymbolInfo {
  /** `Name` for a top-level declaration, `Class.member` for a class member. */
  name: string;
  kind: SymbolKind;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  exported: boolean;
  /** Identifiers used inside the symbol, other than its own name. */
  refs: string[];
  /** `object.property` accesses on plain identifiers: how a namespace import is used. */
  memberRefs: string[];
  /** Go, Java, C#, Rust: the text of its type, or for a function of the (first) type it returns. Go: for a type, of the one it is made from (`[]Level`). */
  result?: string;
  /** Java, C#: the namespace its outermost type is in; none for the global one. */
  namespace?: string;
  /** C#: a static class, which no value has as its type. */
  isStatic?: true;
  /** Java: an abstract class, which leaves what is asked of it to those made on it. */
  isAbstract?: true;
}

/** Go, only for an import check: a name the file uses and does not declare in a scope of its own. */
export interface Use {
  /** The qualifier it is written with; empty for a name of the file's own package. */
  of: string;
  /** `Name` or `Type.member`. */
  name: string;
  /** The argument count of each call of it, as in `ImportInfo.calls`. */
  calls?: number[];
  /**
   * What is used is the member at the end of these steps: a member's name, `()` for what a function returns, `[]` for an
   * element, `[:]` or `append()` for a Go slice. They start from a value of the type `name`, or, when `held`,
   * from the declaration `name` itself.
   * In Java and C# a method's step has its `()` with it, and `await` is one.
   */
  steps?: string[];
  held?: true;
  /** Go: the use depends on `append` being the builtin, not a name of the package. */
  builtinAppend?: true;
  literals?: Literal[];
  /** C#: its first name may also be a property from a base: `typeImports` tells. */
  bare?: true;
  heir?: Heir;
  /** Java: the interfaces beside the base it is asked of, and for a method written alone the types of `import static shop.Tools.*`: it may be one of theirs. */
  beside?: string[];
}

/** Java, C#, Rust: a type of the file that has to have what the type it is made on asks for: a class of an interface, an `impl` of a trait. */
export interface Heir {
  /** What it has, as `shapeOf` writes it. */
  members: string[];
  /** The other types it may have a member from. */
  bases: string[];
}

/** `onOpen(id, at)` -> `onOpen/2`: a member written for one number of parameters does not stand in for another. */
export const shapeOf = (label: string): string => label.replace(/\((.*)\)$/s, (_, params: string) => `/${params ? params.split(', ').length : 0}`);

export interface ImportInfo {
  /** The name it has in this file; in Go empty when it is the name of the package it comes from. */
  local: string;
  /** The name it has where it comes from; `default`, or `*` for a namespace import. */
  imported: string;
  from: string;
  /** Only for an import check. Fields used on values explicitly typed with this import, or in TypeScript made with `new Name()`; in Python also those given by keyword to `Name(...)`. */
  fields?: string[];
  /** TypeScript, Python: what is read on the import itself, `Status.Active`. Only those of an enum or a TypeScript class are compared, and of `export * as ui` in an index. */
  members?: string[];
  /** TypeScript, JavaScript: those of `members` that the code asks for first, or that the file itself supplies. */
  spared?: string[];
  /** Python: what is read on the import itself or on a value of it, where the code neither asks first nor goes on without it. Only those of a class in `classes` are compared. */
  reads?: string[];
  /** Only for an import check. The attribute names of each `<Name ... />`, with `children` when it has any, and the argument count of each `name(...)`; none for a use with a spread. */
  jsx?: string[][];
  calls?: number[];
  /** Python: each call with keywords: how many arguments come before them, and their names. */
  named?: { count: number; names: string[] }[];
  literals?: Literal[];
  /** Only its fields and calls are compared: that the name is not there says nothing, it may come from elsewhere. */
  indirect?: true;
  /** The file it was imported from, and its name there, `ui.Button` for one behind its `export * as ui`, when that has it by an `export *`: gone when `LocalGraph.gives` finds it nowhere. */
  index?: { path: string; name: string };
  /** Java, C#: the namespaces it can be in for this file. */
  spaces?: string[];
  heir?: Heir;
  /** Rust: the modules of a file's `use module::*` lines when it has two or more, one of which brings the name; `LocalGraph.imports` says which, and leaves the others here. */
  globs?: string[];
  /** Rust, on the way to `via`: as in `Use`, where a method's step has its `()` with it, and `?` and `await` are steps. */
  steps?: string[];
  /** Java, C#: the type it was used on, which had it from the one it is asked of. */
  through?: string;
  /** As in `Use`. */
  beside?: string[];
  /** `imported` is a member of a type that these declarations lead to, as long as each holds or returns that `result`. */
  via?: { path: string; name: string; result: string }[];
  /** TypeScript: the type it was used on and those that one is made on, each with its own `of` here: any of them may have a field. */
  kin?: { path: string; symbol: string; of: string }[];
}

/** TypeScript: what a type has, and those of other files that it is made on, `extends Row` or `Row & { ... }`, as `Row ./row`. */
export interface Kin {
  fields: Set<string>;
  of: string[];
}

/** Only for an import check: a value of an imported type written out whole, with no spread. */
export interface Literal {
  /** TypeScript: the fields that lead to it from a value of the type, `[]` for an element: `['quote', 'lines', '[]']`. From a function or a class: `(0)` is its first argument, `()` what it gives. */
  at: string[];
  /** These are read there: it may have others. */
  part?: true;
  /** The fields it gives; in Go how many, when they are given without their names. */
  gives: string[] | number;
}

/** What an exported function asks of its callers, or an exported type of its values. */
export interface Signature {
  /** Its leading required parameters, by name. */
  params: string[];
  /** TypeScript, Go: of a function, the most arguments a call of it can have. */
  max?: number;
  /** The required fields of its first parameter (a component's props), when that is a closed object shape of the same file. */
  props: Set<string> | null;
  /** Python: all its parameters, in order. `by`: the one way it can be given, when there is only one. */
  args?: { name: string; needed: boolean; by?: 'place' | 'name' }[];
  /** Of a type: the fields every value written out has to give (Go: all of them, in order). TypeScript: `types` has the text of each field's type. */
  shape?: { required: Set<string>; types?: Map<string, string> };
}

/** One of the functions of a name: its parameters, and how many arguments a call of it can have. */
export interface Form {
  params: string[];
  min: number;
  max: number;
  /** The constructor the language gives. */
  made?: true;
}

export interface ReExportInfo {
  /** The name this file gives it; `*` for `export * from`. */
  exported: string;
  /** The name it has in the source file; `*` for a whole namespace. */
  imported: string;
  from: string;
}

/** What a file is read for besides the graph: `names` is TypeScript's and Python's only. */
export type Check = 'imports' | 'exports' | 'names';

export interface FileInfo {
  symbols: SymbolInfo[];
  /** TypeScript: its calls of `describe`, `it` and `test` with a plain title. `name` is a digest: it is sent, and a title is text of the code. */
  tests?: (SymbolInfo & { title: string })[];
  imports: ImportInfo[];
  reexports: ReExportInfo[];
  /** Vue, Svelte: the lines of each `<script>` part, its tags too. Nothing else of the file is read. */
  scripts?: [number, number][];
  /** The local symbol that is the default export, if it is one. */
  defaultExport: string | null;
  /** exported name -> local symbol, for `export { a as b }`. */
  exportAliases: Record<string, string>;
  /** Go: the name in its `package` clause. */
  package?: string;
  /** Java, C#: the namespaces whose types this file names without more, the nearest first. */
  sees?: string[];
  /** C#: those a `global using` of this file adds to the others of its project. */
  global?: string[];
  /** C#: the names of its extension methods, and in a check also the words in its `#else` parts, which are not parsed: a member may be there after all. */
  extensions?: string[];
  /** Java, C#: type -> those it has members from, also the ones every type has (`java.lang.Object`); `?` when that cannot be told. Rust: type -> the traits implemented for it. */
  bases?: Record<string, string[]>;
  /** Not TypeScript nor Python: part of it could not be parsed, so what is not listed may be there. */
  broken?: true;
  /** Go: its types that have members this file does not list: with an embedded type, or made from another type. Rust: its types that a derive or an attribute co-op does not know may give members to. */
  open?: string[];
  /** Rust, only for an export check: module-level wildcard imports and whether other modules can see them. A path that may name a type or an alias is unknown. */
  rustGlobs?: { from: string; public: boolean; uncertain?: true }[];
  /** Rust, only for an export check: inline modules and modules whose file may be named by an attribute. */
  rustAlternates?: string[];
  /** Rust, only for an export check: the `Type.Variant` of its enums whose variants are all written here, though a derive co-op does not know may give the type more functions; none of an enum whose attribute is not a derive. */
  variants?: string[];
  /** Go, only for an import check. */
  uses?: Use[];
  /** Only for an import check. Every module named anywhere in the file, also without a binding (`import './a'`, `export * from './a'`). `names`: Python's `from a import b, c`, where each may be a module of its own. */
  modules?: { from: string; names: string[] }[];
  /** Only for an export check. `?`: there may be others that are not here. Null means the name exists but its fields are unknown. `name()` is a member of a Python class that is not a field, or one of a TypeScript class that only the class can use. */
  namedExports?: Map<string, Set<string> | null>;
  /** TypeScript, only for an export check: the exported types that are made on those of other files. In `namedExports` their fields are unknown. */
  kin?: Map<string, Kin>;
  /** TypeScript, Python, only for an export check: the exported enums of which every member is known. In TypeScript also the classes, with their static members, and the constants that are an object, with its keys. */
  enums?: Map<string, Set<string>>;
  /** Python, only for an export check: the classes of which every method and attribute is known. `name?`: a method of it uses `self.name`, so it may have it. */
  classes?: Map<string, Set<string>>;
  /** TypeScript, Go, only for an export check: what the file declares, imports or exports twice, where the language takes it once. */
  repeated?: string[];
  /** TypeScript, Python, only for a `names` check: the names it uses and binds nowhere, its imports aside. */
  free?: string[];
  /** TypeScript, only for a `names` check: the names it declares at the top, also in a pattern (`const { a } = b`). */
  declared?: string[];
  /** Go: its `//go:build` lines, when it has any. */
  build?: string;
  /** Only for an export check. The exported functions whose signature could be read. */
  signatures?: Map<string, Signature>;
  /** Java, C#, Rust, only for an export check: each function with every form of it there is. */
  takes?: Map<string, Form[]>;
  /** Java, C#, Rust, only for an export check: by type, the members without a body that another made on it has to write, `onOpen(id, at)`; null for a type that is there twice. */
  needs?: Map<string, string[] | null>;
}

/** Where a change falls when it is outside every declaration: imports, top-level statements. */
export const TOP_LEVEL = '(top level)';

/** Whether a name is one of `FileInfo.tests`: `test 3f9a1c`, in a describe `test 3f9a1c.77ab01`. */
export const isTestName = (name: string): boolean => /^test [0-9a-f]{6}/.test(name);

/** `symbolsAt` with the tests as declarations, and those next to the lines: git conflicts where one of two people adds a test and the other changes the next one. */
export function testsAt(info: FileInfo, ranges: readonly (readonly [number, number])[]): string[] {
  const { tests = [] } = info;
  const beside = tests.filter((test) => ranges.some(([first, last]) => (test.startLine > last && test.startLine <= last + 2) || (test.endLine < first && test.endLine >= first - 2)));
  return [...new Set([...symbolsAt({ ...info, symbols: [...info.symbols, ...tests] }, ranges, Infinity), ...beside.map((test) => test.name)])];
}

/** A light's names as they are meant: `(top level)` comes first when only its tests are there, for older versions, which know no tests. */
export const meant = (names: string[]): string[] => (names[0] === TOP_LEVEL && names.length > 1 ? names.slice(1) : names);

/** `path#Symbol`, the id a symbol has on every machine. A bare path is the file itself. */
export const nodeId = (path: string, symbol?: string): string => (symbol ? `${path}#${symbol}` : path);

export function splitNodeId(id: string): { path: string; symbol: string } {
  // A folder can have a `#` in its name (`C#/Price.cs`), and a declaration has no `/`.
  const hash = id.indexOf('#', id.lastIndexOf('/') + 1);
  return hash < 0 ? { path: id, symbol: '' } : { path: id.slice(0, hash), symbol: id.slice(hash + 1) };
}

/** The element a Java or C# loop gets from an array or a list with one known element type. */
export function listElement(text: string): string | null {
  const type = text.replace(/\s+/g, '').replace(/\?$/, '');
  const inner = type.endsWith('[]') ? type.slice(0, -2) : /^(?:List|IReadOnlyList|IList|IEnumerable|ArrayList|Iterable)<(.+)>$/.exec(type)?.[1];
  return inner && /^\p{Lu}[\w$]*(\.\p{Lu}[\w$]*)*$/u.test(inner) ? inner : null;
}

/** `Class.member` -> `Class`. */
export const rootSymbol = (symbol: string): string => symbol.split('.', 1)[0] ?? symbol;

/** What a whole new file adds: its declarations, without the members of a type that is one of them. A Go method may be in another file than its type. */
export function outermost(info: FileInfo): string[] {
  const names = new Set(info.symbols.map((symbol) => symbol.name));
  return [...names].filter((name) => !name.includes('.') || !names.has(rootSymbol(name)));
}

/** Two symbol names denote overlapping code: the same one, or a class and one of its members. */
export const symbolsOverlap = (a: string, b: string): boolean => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/** Whether all these lines are in a part of the file that is read. */
export const isRead = ({ scripts }: FileInfo, first: number, last = first): boolean => !scripts || scripts.some(([from, to]) => from <= first && last <= to);

/** `symbolsAt` looks no further into a range. */
export const MAX_LINES_PER_RANGE = 5000;

/**
 * The innermost symbol on each line of the given ranges (1-based, inclusive).
 * A change inside a method names the method, not its class. A line that is not read has no name.
 */
export function symbolsAt(info: FileInfo, ranges: readonly (readonly [number, number])[], limit = 24): string[] {
  const found = new Set<string>();
  for (const [start, end] of ranges) {
    const last = Math.min(end, start + MAX_LINES_PER_RANGE);
    for (let line = start; line <= last; line++) {
      let best: SymbolInfo[] = [];
      for (const symbol of info.symbols) {
        if (symbol.startLine > line || line > symbol.endLine) continue;
        const wider = best[0] ? symbol.endLine - symbol.startLine - (best[0].endLine - best[0].startLine) : -1;
        if (wider < 0) best = [symbol];
        // `const { a, b } = c`: a change of it may be one of either.
        else if (wider === 0 && !symbol.name.includes('.')) best.push(symbol);
      }
      if (!best.length && isRead(info, line)) found.add(TOP_LEVEL);
      for (const symbol of best) found.add(symbol.name);
    }
  }
  const names = [...found].filter((name) => name !== TOP_LEVEL);
  if (found.has(TOP_LEVEL)) names.push(TOP_LEVEL);
  return names.slice(0, limit);
}

/**
 * Whether something added between these two lines is outside every declaration around it. It counts as top-level code then:
 * what two people add at one place has two names, and git a conflict.
 */
export function betweenDeclarations(info: FileInfo, before: number, after: number): boolean {
  const [above = '', below = ''] = [before, after].map((line) => rootSymbol(symbolsAt(info, [[line, line]])[0] ?? ''));
  return above !== '' && below !== '' && above !== below;
}

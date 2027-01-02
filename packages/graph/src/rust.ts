/**
 * Reading a Rust file. A file is a module, so a path is an import: `use crate::store::Loan`, and as well the
 * `store::open` of an expression. Both are recorded as `Loan` or `open` from the path before it: see `rustModule`.
 */
import type { Node } from 'web-tree-sitter';
import { shapeOf, type FileInfo, type ImportInfo, type SymbolKind } from './model.ts';
import { MAX_NESTED, emptyInfo, named, namesUnder, symbolOf, type At } from './syntax.ts';

const ITEMS: Record<string, SymbolKind> = {
  function_item: 'function',
  function_signature_item: 'function',
  struct_item: 'class',
  union_item: 'class',
  enum_item: 'enum',
  trait_item: 'interface',
  type_item: 'type',
  associated_type: 'type',
  const_item: 'variable',
  static_item: 'variable',
  mod_item: 'namespace',
  macro_definition: 'function',
};
/** What Rust gives to every file: nearer than nothing, and a module that has one of its own is rare. */
const PRELUDE = new Set(
  ('Self Option Some None Result Ok Err Vec String Box ToOwned ToString Copy Send Sized Sync Unpin Drop Fn FnMut FnOnce AsyncFn AsyncFnMut AsyncFnOnce AsMut AsRef From Into TryFrom TryInto ' +
    'Iterator Extend IntoIterator DoubleEndedIterator ExactSizeIterator FromIterator Future IntoFuture Default Clone Eq Ord PartialEq PartialOrd Debug Hash drop size_of size_of_val align_of align_of_val').split(' '),
);
const capital = (name: string | undefined): boolean => /^\p{Lu}/u.test(name ?? '');

/** `store::item::{Item as It, *}` -> its paths, each with the name it has here. */
function usePaths(node: Node | null, before: string[]): { path: string[]; local: string }[] {
  if (!node) return [];
  const parts = (path: Node | null | undefined): string[] => (path ? path.text.replace(/\s+/g, '').split('::').filter(Boolean) : []);
  switch (node.type) {
    case 'use_list':
      return named(node).flatMap((item) => usePaths(item, before));
    case 'scoped_use_list':
      return usePaths(node.childForFieldName('list'), [...before, ...parts(node.childForFieldName('path'))]);
    case 'use_wildcard':
      return [{ path: [...before, ...parts(named(node)[0]), '*'], local: '*' }];
    case 'use_as_clause':
      return usePaths(node.childForFieldName('path'), before).map(({ path }) => ({ path, local: node.childForFieldName('alias')?.text ?? '' }));
    default: {
      // `use a::b::{self, C}`
      const path = [...before, ...parts(node)];
      if (path.length > 1 && path.at(-1) === 'self') path.pop();
      return [{ path, local: path.at(-1) ?? '' }];
    }
  }
}

export function extractRust(root: Node, check?: 'imports' | 'exports'): FileInfo {
  const info = emptyInfo();
  if (root.hasError) info.broken = true;
  const locals = new Map<string, string[]>();
  /** Two functions have a `use` of their own for it. */
  const unclear = new Set<string>();
  let repoGlob = false;
  /** The modules of which the file brings everything. */
  const globs = new Map<string, string[]>();
  const exportedGlobs: { parts: string[]; public: boolean }[] = [];
  const seen = new Set<string>();
  /** What a path names: up to the first type in it, whose variants and functions answer for it. */
  const bring = (path: string[], local: string): string[] => {
    const type = path.findIndex(capital);
    const whole = type >= 0 && type < path.length - 1 ? path.slice(0, type + 1) : path;
    if (whole.length > 1 && !/^(std|core|alloc)$/.test(whole[0] as string)) info.imports.push({ local, imported: whole.at(-1) as string, from: whole.slice(0, -1).join('::') });
    return whole;
  };

  /** The items around a node that are modules written in this file: a `super` there leads out of the innermost one. Asked of one node after the other, as `node.parent` looks for it from the root down. */
  const modules = root.descendantsOfType('mod_item').filter((node): node is Node => node !== null).reverse();
  const around: Node[] = [];
  const modulesAround = (node: Node): number => {
    const leave = (at: number): void => { while (around.length && around.at(-1)!.endIndex <= at) around.pop(); };
    while (modules.length && modules.at(-1)!.startIndex < node.startIndex) {
      leave(modules.at(-1)!.startIndex);
      around.push(modules.pop()!);
    }
    leave(node.startIndex);
    return around.length;
  };
  const fromFile = (path: string[], depth: number): string[] => {
    let up = 0;
    while (path[up] === 'super') up++;
    if (!up || !depth) return path;
    return up <= depth ? ['self', ...path.slice(up)] : path.slice(depth);
  };

  for (const node of root.descendantsOfType('use_declaration')) {
    if (!node) continue;
    const depth = modulesAround(node);
    const isPublic = !depth && named(node).some((child) => child.type === 'visibility_modifier');
    for (const { path, local } of usePaths(node.childForFieldName('argument'), [])) {
      const whole = bring(fromFile(path, depth), local);
      if (!depth && local === '*' && !/^(std|core|alloc)$/.test(whole[0] ?? '')) repoGlob = true;
      if (!depth && local === '*') globs.set(path.join(), path.slice(0, -1));
      if (check === 'exports' && local === '*' && node.parent?.type === 'source_file') exportedGlobs.push({ parts: path.slice(0, -1), public: isPublic });
      // What a module inside brings is not for the code around it, which alone is followed.
      if (local !== '*' && (whole.length > 1 || whole[0] !== local) && !(depth && check === 'imports')) {
        if (locals.has(local) && locals.get(local)?.join() !== whole.join()) unclear.add(local);
        locals.set(local, whole);
      }
      if (whole.length > 1 && isPublic) info.reexports.push({ exported: local, imported: whole.at(-1) as string, from: whole.slice(0, -1).join('::') });
    }
  }

  const refs = (node: Node, depth: number): Set<string> => {
    const pick = ({ type, parent, text, field }: At): string | null => {
      if (type === 'identifier' || type === 'type_identifier') return /_(item|variant)$|^associated_type$/.test(parent) && field() === 'name' ? '' : text();
      if (type !== 'scoped_identifier' && type !== 'scoped_type_identifier') return null;
      if (parent === type) return null;
      const written = text().replace(/\s+/g, '');
      // `<T as Trait>::f`, `Vec::<T>::new`: the names in it.
      if (!/^[\w:]+$/.test(written)) return null;
      const path = written.split('::').filter(Boolean);
      const [first = '', ...rest] = path;
      if (first === 'Self') return '';
      if (capital(first)) return first;
      const known = locals.get(first);
      const local = depth ? `${written} ${depth}` : written;
      if (!seen.has(local)) {
        seen.add(local);
        bring(known ? [...known, ...rest] : fromFile(path, depth), local);
      }
      return local;
    };
    return namesUnder(node, pick);
  };

  /** What a member uses whatever it says: its type, when the `impl` is not in the file of the type. */
  let of = new Set<string>();
  const types = new Set(named(root).flatMap((node) => (/^(struct|union|enum|trait|type)_item$/.test(node.type) ? [node.childForFieldName('name')?.text] : [])));
  const items = (body: Node | null, owner: string, depth: number, open: boolean): void => {
    if (owner.split('.').length > MAX_NESTED) return;
    /** Its attributes, which are written before it. */
    let first: Node | undefined;
    for (const node of named(body)) {
      if (node.type === 'attribute_item') {
        first ??= node;
        continue;
      }
      const start = first ?? node;
      first = undefined;
      const add = (name: string, kind: SymbolKind, range = node, from = start) => {
        const symbol = symbolOf(name, kind, range, check ? new Set() : new Set([...of, ...refs(range, depth)]), open || range.namedChildren.some((child) => child?.type === 'visibility_modifier'), from);
        const result = /^(function(_signature)?|const|static)_item$|^field_declaration$/.test(range.type) ? (range.childForFieldName('return_type') ?? range.childForFieldName('type'))?.text : undefined;
        if (result) symbol.result = result;
        info.symbols.push(symbol);
      };
      if (node.type === 'foreign_mod_item') items(node.childForFieldName('body'), owner, depth, open);
      if (node.type === 'impl_item') {
        // `impl fmt::Display for store::Loan<T>`: it is of `Loan`.
        const type = /^(?:&\s*(?:'\w+\s*)?(?:mut\s+)?)?(?:\w+\s*::\s*)*(\w+)/.exec(node.childForFieldName('type')?.text ?? '')?.[1];
        if (!type) continue;
        const trait = node.childForFieldName('trait')?.text.replace(/<.*/s, '').split('::').at(-1)?.trim();
        if (trait) ((info.bases ??= {})[type] ??= []).push(trait);
        const name = owner ? `${owner}.${type}` : type;
        // Its first line is of the type too, when that is in this file.
        if (owner || types.has(type)) add(name, 'class');
        else of = refs(node.childForFieldName('type') as Node, depth);
        items(node.childForFieldName('body'), name, depth, node.childForFieldName('trait') !== null);
        of = new Set();
        continue;
      }
      const kind = ITEMS[node.type];
      const own = node.childForFieldName('name')?.text;
      if (!kind || !own) continue;
      const name = owner ? `${owner}.${own}` : own;
      const inner = node.childForFieldName('body');
      if (node.type === 'mod_item' && !inner) {
        // `mod store;`: the file of that name.
        info.imports.push({ local: own, imported: '*', from: `self::${own}` });
        continue;
      }
      add(name, kind === 'function' && owner && /^(impl|trait)_item$/.test(node.parent?.parent?.type ?? '') ? 'method' : kind);
      if (node.type === 'mod_item') items(inner, name, depth + 1, false);
      else if (node.type === 'trait_item') items(inner, name, depth, true);
      else if (inner && /^(struct|union|enum)_item$/.test(node.type)) {
        let above: Node | undefined;
        for (const part of named(inner)) {
          if (part.type === 'attribute_item') {
            above ??= part;
            continue;
          }
          const partName = part.childForFieldName('name')?.text;
          if (partName) add(`${name}.${partName}`, 'field', part, above ?? part);
          above = undefined;
        }
      }
    }
  };
  items(root, '', 0, false);
  if (check === 'exports') {
    if (exportedGlobs.length) info.rustGlobs = exportedGlobs.map(({ parts, public: visible }) => ({
      from: parts.join('::'), public: visible,
      ...(parts.some(capital) || locals.has(parts[0] ?? '') ? { uncertain: true } : {}),
    }));
    exportsOf(root, info, locals);
  }
  if (check === 'imports') usesOf(root, info, locals, unclear, repoGlob, [...globs.values()]);
  return info;
}

// ---- what a change breaks ----------------------------------------------------------------------

/** Attributes and derives that give a type no function of a name of its own. */
const PLAIN = /^(derive|doc|allow|expect|warn|deny|cfg|repr|non_exhaustive|must_use|serde|error|default|Debug|Clone|Copy|PartialEq|Eq|PartialOrd|Ord|Hash|Default|Serialize|Deserialize|Error|thiserror)$/;

const paramsOf = (list: Node): string[] =>
  named(list).flatMap((param) => (param.type === 'self_parameter' ? ['self'] : param.type === 'parameter' ? [param.childForFieldName('pattern')?.text.replace(/,\s*/g, ' ') ?? '_'] : []));

/** What the body of a trait or of an `impl` declares, a function with its parameters; null when a macro may declare more. */
function membersOf(node: Node): { node: Node; label: string }[] | null {
  const items = named(node.childForFieldName('body'));
  if (items.some((item) => item.type === 'macro_invocation')) return null;
  return items.flatMap((item) => {
    const name = item.childForFieldName('name')?.text;
    if (!name) return [];
    const params = item.childForFieldName('parameters');
    return [{ node: item, label: params ? `${name}(${paramsOf(params).join(', ')})` : name }];
  });
}

/** The names others can use from this file, `Type.member` too, but for what a type has by a trait: that is not its own to lose. */
function exportsOf(root: Node, info: FileInfo, locals: Map<string, string[]>): void {
  const names = (info.namedExports = new Map<string, null>());
  const needs: NonNullable<FileInfo['needs']> = (info.needs = new Map());
  const signatures = (info.signatures = new Map());
  const takes: NonNullable<FileInfo['takes']> = (info.takes = new Map());
  // What a macro declares is not written here. Wildcards are checked where a name is used.
  if (named(root).some((node) => /^macro_invocation|expression_statement$/.test(node.type))) names.set('*', null);
  for (const name of locals.keys()) names.set(name, null);
  for (const item of info.reexports) if (item.exported !== '*') names.set(item.exported, null);
  const twice = new Set<string>();
  const callable = (node: Node, name: string): void => {
    names.set(name, null);
    const list = node.childForFieldName('parameters');
    if (list) {
      const params = paramsOf(list);
      takes.set(name, [...(takes.get(name) ?? []), { params, min: params.length, max: params.length }]);
    }
    if (twice.has(name)) signatures.delete(name);
    else if (node.type === 'function_item' || node.type === 'function_signature_item') {
      signatures.set(name, { params: paramsOf(list as Node), props: null });
    }
    twice.add(name);
  };
  let attributes: Node[] = [];
  const wordsOf = (attribute: Node): string[] => attribute.text.replace(/\b(doc|serde|error|cfg|repr|allow|expect)\b[^]*/, '$1').match(/\w+/g) ?? [];
  for (const node of named(root)) {
    if (node.type === 'attribute_item') {
      attributes.push(node);
      continue;
    }
    const name = node.childForFieldName('name')?.text;
    const type = node.type === 'impl_item' ? /^\w+/.exec(node.childForFieldName('type')?.text ?? '')?.[0] : name;
    const words = attributes.flatMap(wordsOf);
    const given = /^(struct|enum|union|impl)_item$/.test(node.type) && words.some((word) => !PLAIN.test(word));
    if (type && given) (info.open ??= []).push(type);
    // A derive writes functions of a type, and no variant of an enum: only an attribute that is not a derive, whose macro
    // may write the whole enum anew, leaves the variants unknown.
    const exact = given && node.type === 'enum_item' && attributes.every((attribute) => /^#\[\s*derive\b/.test(attribute.text) || wordsOf(attribute).every((word) => PLAIN.test(word)));
    if (name && node.type === 'mod_item' && (node.childForFieldName('body') || attributes.some((attribute) => /\bpath\s*=/.test(attribute.text)))) (info.rustAlternates ??= []).push(name);
    attributes = [];
    if (node.type === 'foreign_mod_item') for (const item of named(node.childForFieldName('body'))) names.set(item.childForFieldName('name')?.text ?? '', null);
    // shortcut: a macro that is gone is never told, since an exported one may be in any file of the crate; look for it there if one is missed.
    if (name && (ITEMS[node.type] || node.type === 'mod_item') && node.type !== 'macro_definition') callable(node, name);
    const members = name && node.type === 'trait_item' ? membersOf(node) : null;
    if (name && members) {
      for (const { node: item, label } of members) callable(item, `${name}.${label.replace(/\(.*/s, '')}`);
      // One that is there in some builds only is not asked for.
      const always = members.filter(({ node: item }) => /^(function_signature_item|associated_type|const_item)$/.test(item.type) && !item.childForFieldName('value') && item.previousNamedSibling?.type !== 'attribute_item');
      needs.set(name, needs.has(name) ? null : always.map(({ label }) => label));
    }
    if (!type || node.childForFieldName('trait')) continue;
    if (!/^(struct|enum|union|impl)_item$/.test(node.type)) continue;
    const body = named(node.childForFieldName('body'));
    const macro = body.some((item) => item.type === 'macro_invocation');
    if (macro) (info.open ??= []).push(type);
    for (const item of body) {
      const own = item.childForFieldName('name')?.text;
      if (own) callable(item, `${type}.${own}`);
      if (exact && !macro && own) (info.variants ??= []).push(`${type}.${own}`);
    }
  }
}

/** What the paths of a file name in a type (`Loan::new`, `Kind::Open`), the calls of what it imports, and the members of values whose type is written in the same function, or in the struct of `self`. */
function usesOf(root: Node, info: FileInfo, locals: Map<string, string[]>, unclear: Set<string>, repoGlob: boolean, globs: string[][]): void {
  const found = new Map<string, ImportInfo>();
  const heirs: ImportInfo[] = [];
  /** Declared here: no import, whatever its name. Nor is one that `unclear` says is two. A member hides no name, `enum Shape { Circle(Circle) }`, unless a `use Shape::*` brings it. */
  const starred = globs.some((path) => path.some(capital));
  const own = new Set([...unclear, ...info.symbols.flatMap(({ name }) => (starred || !name.includes('.') ? [name.slice(name.lastIndexOf('.') + 1)] : []))]);
  for (const node of root.descendantsOfType(['type_parameter', 'const_parameter'])) own.add(node?.childForFieldName('name')?.text ?? '');
  /** The module that a name without a path can only come from, by the one `use module::*`; `*` when there are more. With one of the standard library, or the variants of an enum, it may be from there. */
  const glob = globs.some((path) => /^(std|core|alloc)$/.test(path[0] ?? '') || path.some(capital)) ? undefined : globs.length > 1 ? ['*'] : globs[0];
  if (glob) {
    // Declared further in, by a macro, or as a crate: it is nearer than what the `*` brings.
    for (const node of root.descendantsOfType([...Object.keys(ITEMS), 'extern_crate_declaration'])) own.add((node?.childForFieldName('alias') ?? node?.childForFieldName('name'))?.text ?? '');
    for (const node of named(root)) {
      const macro = node.type === 'expression_statement' ? named(node)[0] : node;
      if (macro?.type === 'macro_invocation') for (const id of macro.descendantsOfType('identifier')) own.add(id?.text ?? '');
    }
  }
  /** The whole path of a name that the file brings, by its name or with a `*`. */
  const brought = (name: string): string[] | undefined => (own.has(name) ? undefined : (locals.get(name) ?? (glob && name && !PRELUDE.has(name) ? [...glob, name] : undefined)));
  const use = (path: string[], member?: string, calls?: number): void => {
    const far = path.indexOf('>');
    const steps = far < 0 ? undefined : [...path.slice(far + 1), member as string];
    if (steps) path = path.slice(0, far);
    if (path.length < 2 || /^(std|core|alloc|Self)$/.test(path[0] as string)) return;
    const imported = [path.at(-1), ...(member && !steps ? [member] : [])].join('.');
    const from = path.slice(0, -1).join('::');
    const key = `${from}::${imported} ${steps ?? ''}`;
    if (!found.has(key)) found.set(key, { local: '', imported, from, ...(steps && { steps }) });
    if (calls !== undefined) (found.get(key)!.calls ??= []).push(calls);
  };
  /** The whole path of what `written` names, as an import of it. */
  const pathOf = (written: string): string[] | null => {
    const [first = '', ...rest] = written.replace(/\s+/g, '').split('::').filter(Boolean);
    // `store::open`: a module, which the path itself leads to.
    const known = rest.length && !capital(first) ? (own.has(first) ? undefined : locals.get(first)) : brought(first);
    return known ? [...known, ...rest] : rest.length && !capital(first) && !own.has(first) ? [first, ...rest] : null;
  };
  /** The path of a type, through the references and the boxes that lend its members. */
  const typePath = (text: string | undefined): string[] | null => {
    const bare = (text ?? '').replace(/^(&\s*('\w+\s*)?(mut\s+)?)+/, '');
    const boxed = /^(?:Box|Rc|Arc)<(.*)>$/s.exec(bare)?.[1] ?? bare;
    const path = /^[\w:\s]+(<.*>)?$/s.test(boxed) ? pathOf(boxed.replace(/<.*/s, '')) : null;
    return path && path.findIndex(capital) === path.length - 1 ? path : null;
  };
  /** A list value in `names`: `Vec<Level>`, `[Level]`, `[Level; 3]`, each with any `&` or `&mut`. A `Vec` the file declares or brings itself is not a list. */
  const listPath = (text: string | undefined): string[] | null => {
    const bare = (text ?? '').replace(/^(&\s*('\w+\s*)?(mut\s+)?)+/, '').trim();
    const inner = /^Vec<(.*)>$/s.exec(bare)?.[1] ?? /^\[(.*)\]$/s.exec(bare)?.[1];
    const element = inner?.replace(/;\s*[^;]+$/, '').trim();
    const path = inner === undefined || own.has('Vec') || locals.has('Vec') || !element || /[<,\[\]]/.test(element) ? null : typePath(element);
    return path && [...path, '>', '[]'];
  };

  /** The path of the type a name has, and after a `>` the steps that lead from it to the value. */
  type Names = Map<string, string[] | null>;
  const step = (from: string[] | null, name: string | undefined) => from && name ? [...from, ...(from.includes('>') ? [] : ['>']), name] : null;
  const bind = (names: Names, name: string, type: string[] | null): void => {
    const before = names.get(name);
    names.set(name, before === undefined || before?.join() === type?.join() ? type : null);
  };
  const unknown = (names: Names, pattern: Node | null | undefined): void => {
    for (const id of pattern?.descendantsOfType(['identifier', 'shorthand_field_identifier']) ?? []) bind(names, id?.text ?? '', null);
  };
  const bindWrapped = (names: Names, pattern: Node | null | undefined, value: Node | null | undefined): boolean => {
    if (repoGlob || pattern?.type !== 'tuple_struct_pattern') return false;
    const parts = named(pattern);
    const variant = parts[0];
    if (parts.length !== 2 || variant?.type !== 'identifier' || !/^(Some|Ok)$/.test(variant.text) || own.has(variant.text) || locals.has(variant.text)) return false;
    let variable = parts[1];
    while (variable && /^(mut_pattern|ref_pattern)$/.test(variable.type)) {
      const inner = named(variable).filter((child) => child.type !== 'mutable_specifier');
      if (inner.length !== 1) return false;
      variable = inner[0];
    }
    if (variable?.type !== 'identifier') return false;
    bind(names, variable.text, step(valueOf(value), '?'));
    return true;
  };
  const collect = (node: Node, names: Names): void => {
    if (node.type === 'mod_item') return;
    if (/^(parameter|let_declaration|const_item|static_item)$/.test(node.type)) {
      const pattern = node.childForFieldName('pattern') ?? node.childForFieldName('name');
      const value = node.childForFieldName('value');
      const type = node.childForFieldName('type');
      if (pattern?.type === 'identifier') bind(names, pattern.text, type ? typePath(type.text) ?? listPath(type.text) : valueOf(value));
      else if (!bindWrapped(names, pattern, value)) unknown(names, pattern);
    } else if (node.type === 'let_condition') {
      const pattern = node.childForFieldName('pattern');
      if (!bindWrapped(names, pattern, node.childForFieldName('value'))) unknown(names, pattern);
    } else if (node.type === 'match_pattern') {
      const match = node.parent?.parent?.parent;
      if (match?.type !== 'match_expression' || !bindWrapped(names, named(node)[0], match.childForFieldName('value'))) unknown(names, node);
    } else if (node.type === 'for_expression') {
      const list = valueOf(node.childForFieldName('value'));
      const pattern = node.childForFieldName('pattern');
      if (list?.slice(-2).join() === '>,[]' && pattern?.type === 'identifier') bind(names, pattern.text, list.slice(0, -2));
      else unknown(names, pattern);
    } else if (/^(closure_parameters|function_item)$/.test(node.type)) {
      const part = node.type === 'function_item' ? node.childForFieldName('name') : node;
      unknown(names, part);
    }
    for (const child of named(node)) collect(child, names);
  };

  /** By struct of this file, what its fields hold. */
  const fields = new Map<string, Names>();
  /** What the functions of this file give, `Desk.open()` for one of a type. */
  const given: Names = new Map();
  const owners = new Map<number, string>();
  // As in visit, skip inline modules: their names and what `super` means belong to them.
  let skipTo = 0;
  for (const node of root.descendantsOfType(['mod_item', 'struct_item', 'impl_item', 'function_item'])) {
    if (!node || node.startIndex < skipTo) continue;
    if (node.type === 'mod_item') skipTo = node.endIndex;
    else if (node.type === 'struct_item') {
      const names: Names = new Map();
      for (const item of named(node.childForFieldName('body'))) bind(names, item.childForFieldName('name')?.text ?? '', typePath(item.childForFieldName('type')?.text));
      const name = node.childForFieldName('name')?.text ?? '';
      fields.set(name, fields.has(name) ? new Map() : names);
    } else if (node.type === 'impl_item') {
      const type = /^\w+/.exec(node.childForFieldName('type')?.text ?? '')?.[0];
      for (const item of named(node.childForFieldName('body'))) owners.set(item.id, `${type}.`);
    } else {
      bind(given, `${owners.get(node.id) ?? ''}${node.childForFieldName('name')?.text}()`, typePath(node.childForFieldName('return_type')?.text));
    }
  }

  let names: Names = new Map();
  let self = '';
  const valueOf = (node: Node | null | undefined): string[] | null => {
    if (node?.type === 'identifier') return names.get(node.text) ?? null;
    switch (node?.type) {
      case 'field_expression': {
        const [value, name] = [node.childForFieldName('value'), node.childForFieldName('field')?.text ?? ''];
        if (value?.type === 'self') return fields.get(self)?.get(name) ?? null;
        const from = valueOf(value);
        // The list itself is not what a loop gives.
        return from?.slice(-2).join() === '>,[]' ? null : step(from, name);
      }
      case 'call_expression': {
        const called = node.childForFieldName('function');
        if (called?.type === 'field_expression') {
          const [value, name] = [called.childForFieldName('value'), `${called.childForFieldName('field')?.text}()`];
          if (value?.type === 'self') return given.get(`${self}.${name}`) ?? null;
          const from = valueOf(value);
          // A list lends its elements to `iter()`, `iter_mut()` and `into_iter()`.
          return from?.slice(-2).join() === '>,[]' ? (/^(iter|iter_mut|into_iter)\(\)$/.test(name) && !named(node.childForFieldName('arguments')).length ? from : null) : step(from, name);
        }
        if (called?.type === 'identifier') return names.has(called.text) ? null : own.has(called.text) ? (given.get(`${called.text}()`) ?? null) : step(brought(called.text) ?? null, '()');
        const path = called?.type === 'scoped_identifier' && /^[\w:\s]+$/.test(called.text) ? pathOf(called.text) : null;
        const type = path ? path.findIndex(capital) : -1;
        return !path || (type >= 0 && type !== path.length - 2) ? null : type < 0 ? step(path, '()') : step(path.slice(0, -1), `${path.at(-1)}()`);
      }
      case 'try_expression':
        return step(valueOf(named(node)[0]), '?');
      case 'await_expression':
        return step(valueOf(named(node)[0]), 'await');
      case 'struct_expression':
        return typePath(node.childForFieldName('name')?.text);
      case 'parenthesized_expression':
      case 'reference_expression':
        return valueOf(named(node).at(-1));
      case 'unary_expression':
        return node.text.startsWith('*') ? valueOf(named(node)[0]) : null;
      default:
        return null;
    }
  };
  const visit = (node: Node, parent: Node): void => {
    if (node.type === 'use_declaration' || node.type === 'attribute_item' || node.type === 'macro_definition') return;
    // `super` in a module written in this file is another module: only what the file itself says is followed.
    if (node.type === 'mod_item') return;
    // What a macro is given can be anything.
    if (glob && /^(token_tree|label|lifetime)$/.test(node.type)) return;
    const outer = { names, self };
    if (node.type === 'impl_item') {
      self = /^\w+/.exec(node.childForFieldName('type')?.text ?? '')?.[0] ?? '';
      const trait = typePath(node.childForFieldName('trait')?.text);
      const members = trait && trait.length > 1 && !/^(std|core|alloc)$/.test(trait[0] as string) ? membersOf(node) : null;
      const heir = { members: (members ?? []).map(({ label }) => shapeOf(label)), bases: [] };
      const [name, from] = [trait?.at(-1) as string, trait?.slice(0, -1).join('::') ?? ''];
      if (members) heirs.push({ local: '', imported: name, from, heir });
      for (const { label } of members ?? []) heirs.push({ local: '', imported: `${name}.${label.replace(/\(.*/s, '')}`, from, heir, ...(label.endsWith(')') && { calls: [Number(shapeOf(label).split('/')[1])] }) });
    }
    if ((node.type === 'function_item' || (glob && /^(const|static)_item$/.test(node.type))) && parent.type !== 'block') collect(node, (names = new Map()));
    const called = parent.type === 'generic_function' ? parent.parent : parent;
    const args = called?.type === 'call_expression' && called.childForFieldName('function')?.startIndex === node.startIndex && called.childForFieldName('function')?.endIndex === (parent.type === 'generic_function' ? parent : node).endIndex ? named(called.childForFieldName('arguments')).filter((arg) => arg.type !== 'attribute_item').length : undefined;
    if (node.type === 'scoped_identifier' || node.type === 'scoped_type_identifier') {
      const path = pathOf(node.text);
      const type = path && /^[\w:*]+$/.test(path.join('::')) ? path.findIndex(capital) : -1;
      if (path && type >= 0) use(path.slice(0, type + 1)), path[type + 1] && use(path.slice(0, type + 1), path[type + 1], path.length === type + 2 ? args : undefined);
      else if (path && /^[\w:*]+$/.test(path.join('::'))) use(path, undefined, args);
      return;
    }
    if ((node.type === 'identifier' && !names.has(node.text)) || node.type === 'type_identifier') {
      // The name in `open!()`, the `Item` in `Iterator<Item = u32>`, a parameter and a variant are none of the file's.
      const other = (parent.type === 'macro_invocation' ? parent.childForFieldName('macro') : parent.type === 'parameter' ? parent.childForFieldName('pattern') : /^(type_binding|enum_variant)$/.test(parent.type) ? parent.childForFieldName('name') : null)?.id === node.id;
      const path = other ? undefined : brought(node.text);
      // One that is brought by its name is told of anyway: here only how it is called.
      if (path && (args !== undefined || !locals.has(node.text))) use(path, undefined, args);
    } else if (node.type === 'field_expression') {
      const type = valueOf(node.childForFieldName('value'));
      const name = node.childForFieldName('field');
      // A list is not what a loop over it gives; its own members are no use of its elements.
      const isList = type?.slice(-2).join() === '>,[]';
      // A method takes `self` too.
      if (type && !isList && name?.type === 'field_identifier') use(type, name.text, args === undefined ? undefined : args + 1);
    } else if (node.type === 'struct_expression' || node.type === 'struct_pattern') {
      const type = typePath(node.childForFieldName(node.type === 'struct_expression' ? 'name' : 'type')?.text);
      const parts = node.type === 'struct_expression' ? named(node.childForFieldName('body')) : named(node);
      for (const part of type ? parts : []) {
        const name = part.type === 'shorthand_field_initializer' ? named(part).at(-1) : (part.childForFieldName('field') ?? part.childForFieldName('name'));
        if (/^(shorthand_field_initializer|field_initializer|field_pattern)$/.test(part.type) && name) use(type as string[], name.text);
      }
    }
    for (const child of named(node)) visit(child, node);
    ({ names, self } = outer);
  };
  for (const child of named(root)) visit(child, root);
  info.imports = [...info.imports.filter((item) => item.local !== '*' && item.imported !== '*' && !item.local.includes('::')), ...[...found.values(), ...heirs].map((item) => (item.from === '*' ? { ...item, globs: globs.map((path) => path.join('::')) } : item))];
}

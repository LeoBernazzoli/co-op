/**
 * Reading a Java or a C# file: everything is in a type, and a type is in a namespace (Java's package), which no folder
 * tells and which its files share without an import. What a name means is looked for in graph.ts, by `sees`.
 */
import type { Node } from 'web-tree-sitter';
import { listElement, rootSymbol, shapeOf, type FileInfo, type Form, type SymbolInfo, type SymbolKind, type Use } from './model.ts';
import { MAX_NESTED, MAX_TOGETHER, emptyInfo, field, named, namesUnder, symbolOf, type At } from './syntax.ts';

const TYPES: Record<string, SymbolKind> = {
  class_declaration: 'class',
  record_declaration: 'class',
  struct_declaration: 'class',
  union_declaration: 'class',
  interface_declaration: 'interface',
  annotation_type_declaration: 'interface',
  enum_declaration: 'enum',
  delegate_declaration: 'type',
};
const MEMBERS: Record<string, SymbolKind> = {
  method_declaration: 'method',
  constructor_declaration: 'method',
  compact_constructor_declaration: 'method',
  annotation_type_element_declaration: 'method',
  indexer_declaration: 'method',
  field_declaration: 'field',
  constant_declaration: 'field',
  property_declaration: 'field',
  event_declaration: 'field',
  event_field_declaration: 'field',
  enum_constant: 'field',
  enum_member_declaration: 'field',
};
/** What stands around members without being one. */
const AROUND = new Set(['enum_body_declarations', 'preproc_if', 'preproc_elif', 'preproc_else', 'declaration_list', 'ERROR']);

/** What a Java class has from Object, for itself and for those made on it: gone from a base it still compiles there, not on a value. */
const FOR_HEIRS = /^(clone|finalize)$/;

const plain = (text: string): string => text.replace(/\s+/g, '').replace(/^global::/, '');
/** `a.b.Outer.Inner` in Java, where only a type has a capital: the package, and the type in it. */
const splitType = (path: string): [string, string] => {
  const parts = path.split('.');
  const at = parts.findIndex((part) => /^\p{Lu}/u.test(part));
  const type = at < 0 ? parts.length - 1 : at;
  return [parts.slice(0, type).join('.'), parts.slice(type).join('.')];
};

export function extractTypes(root: Node, language: 'java' | 'c_sharp', check?: 'imports' | 'exports'): FileInfo {
  const info = emptyInfo();
  if (root.hasError) info.broken = true;
  const java = language === 'java';
  const using: string[] = [];
  const spaces: string[] = [];

  // A type has a capital; of the rest only what a static import brings can be told. In C# `loan.Status` is not the type `Status`.
  const pick = ({ type, parent, text, field }: At): string | null => {
    if (type !== 'identifier' && type !== 'type_identifier') return null;
    const name = text();
    if (!/^\p{Lu}/u.test(name)) return java && info.imports.some((item) => item.local === name) ? name : '';
    const own = java ? /_(declaration|constant)$/.test(parent) : parent !== 'qualified_name' && parent !== 'attribute';
    return own && field() === 'name' ? '' : name;
  };

  const add = (name: string, kind: SymbolKind, range: Node, space: string, result?: string): SymbolInfo => {
    const symbol = symbolOf(name, kind, range, check ? new Set() : namesUnder(range, pick), !range.children.some((child) => /^(modifiers?)$/.test(child?.type ?? '') && /\bprivate\b/.test(child?.text ?? '')));
    if (space) symbol.namespace = space;
    if (result) symbol.result = result;
    info.symbols.push(symbol);
    return symbol;
  };

  const members = (body: Node | null, owner: string, space: string): void => {
    for (const node of named(body)) {
      if (TYPES[node.type]) declare(node, owner, space);
      else if (AROUND.has(node.type)) members(node, owner, space);
      else if (node.type === 'extension_declaration') {
        // `extension(Level l) { ... }`, from C# 14.
        const inner = named(node).find((child) => child.type === 'extension_body') ?? null;
        (info.extensions ??= []).push(...named(inner).flatMap((child) => child.childForFieldName('name')?.text ?? []));
        members(inner, owner, space);
      }
      const kind = MEMBERS[node.type];
      if (!kind) continue;
      if (!java && node.type === 'method_declaration' && /^\(\s*(\[[^\]]*\]\s*)?this\s/.test(node.childForFieldName('parameters')?.text ?? '')) (info.extensions ??= []).push(node.childForFieldName('name')?.text ?? '');
      const list = java ? field(node, 'declarator') : named(named(node).find((child) => child.type === 'variable_declaration')).filter((child) => child.type === 'variable_declarator');
      const names = list.length ? list.map((item) => item.childForFieldName('name')?.text) : [node.type === 'indexer_declaration' ? 'this' : node.childForFieldName('name')?.text];
      const holder = java || !list.length ? node : named(node).find((child) => child.type === 'variable_declaration');
      // `int size[]` in Java: its name says a part of its type.
      const result = list.some((item) => item.childForFieldName('dimensions')) || node.type === 'indexer_declaration' ? undefined : node.type === 'enum_constant' ? owner : (holder?.childForFieldName('returns') ?? holder?.childForFieldName('type'))?.text;
      // `int a, b, c`: read once for all of them.
      let one: SymbolInfo | undefined;
      for (const [i, name] of names.entries()) {
        if (one && name) info.symbols.push({ ...one, name: `${owner}.${name}`, ...(i * one.refs.length > MAX_TOGETHER && { refs: [] }) });
        else if (name) one = add(`${owner}.${name}`, kind, node, space, result);
      }
    }
  };
  const declare = (node: Node, owner: string, space: string): void => {
    const own = node.childForFieldName('name')?.text;
    if (!own || owner.split('.').length > MAX_NESTED) return;
    const name = owner ? `${owner}.${own}` : own;
    ((info.bases ??= {})[name] ??= []).push(...basesOf(node, java), ...givenBy(node, java));
    const symbol = add(name, TYPES[node.type] as SymbolKind, node, space);
    if (!java && node.children.some((child) => child?.type === 'modifier' && child.text === 'static')) symbol.isStatic = true;
    if (node.type === 'union_declaration') add(`${name}.Value`, 'field', node, space);
    if (node.type === 'record_declaration') {
      const parameters = node.childForFieldName('parameters') ?? named(node).find((child) => child.type === 'parameter_list');
      for (const parameter of named(parameters)) {
        const part = parameter.childForFieldName('name') ?? named(parameter).find((child) => child.type === 'variable_declarator')?.childForFieldName('name');
        if (part) add(`${name}.${part.text}`, 'field', parameter, space, parameter.childForFieldName('type')?.text);
      }
    }
    members(node.childForFieldName('body'), name, space);
  };

  /** `import a.b.C`, `import static a.b.C.m`, `import a.b.*`; `using A.B`, `using static A.B.C`, `using L = A.B.C`. */
  const bring = (node: Node): void => {
    const parts = named(node).filter((child) => child.type !== 'asterisk');
    const path = plain(parts.at(-1)?.text ?? '').replace(/<.*/s, '');
    const words = new Set(node.children.map((child) => child?.type));
    const alias = java ? undefined : node.childForFieldName('name')?.text;
    if (java ? words.has('asterisk') && !words.has('static') && !/(^|\.)\p{Lu}/u.test(path) : !alias && !words.has('static')) {
      if (words.has('global')) (info.global ??= []).push(path);
      using.push(path);
      return;
    }
    const dot = path.lastIndexOf('.');
    const [from, imported] = java ? splitType(path) : [path.slice(0, Math.max(0, dot)), path.slice(dot + 1)];
    if (imported) info.imports.push({ local: words.has('asterisk') || (!java && !alias) ? '*' : (alias ?? path.slice(dot + 1)), imported, from });
  };

  const inside = (node: Node, space: string): void => {
    for (const child of named(node)) {
      if (child.type === 'package_declaration') space = plain(named(child).at(-1)?.text ?? ''), spaces.push(space);
      else if (child.type === 'import_declaration' || child.type === 'using_directive') bring(child);
      else if (child.type.endsWith('namespace_declaration')) {
        const name = plain(child.childForFieldName('name')?.text ?? '');
        const full = space ? `${space}.${name}` : name;
        // `namespace A.B` sees what is in `A` too, and in what is around it, which is there already.
        for (let at = full; at && at !== space; at = at.slice(0, Math.max(0, at.lastIndexOf('.')))) spaces.push(at);
        inside(child.childForFieldName('body') ?? child, full);
      } else if (TYPES[child.type]) declare(child, '', space);
      else if (AROUND.has(child.type)) inside(child, space);
    }
  };
  inside(root, '');
  if (check === 'imports') info.uses = usesOf(root, java, info);
  if (check === 'exports') {
    if (!java) for (const part of root.descendantsOfType('preproc_else')) (info.extensions ??= []).push(...new Set(part?.text.match(/[\p{L}_][\p{L}\p{N}_]*/gu)));
    info.namedExports = new Map(info.symbols.map((symbol) => [symbol.name, null]));
    info.needs = new Map();
    info.takes = formsOf(root, java, info.needs);
    // Of one that is there more than once, or takes any number, no parameter is the missing one.
    info.signatures = new Map([...info.takes].flatMap(([name, forms]) => {
      const [form, other] = forms.filter((one) => !one.made);
      return form && !other && form.max < Infinity ? [[name, { params: form.params.slice(0, form.min), props: null }]] : [];
    }));
    // A constructor that is gone leaves the one the language gives, or a tool: only what it asks for is compared.
    for (const name of info.namedExports.keys()) if (isConstructor(name)) info.namedExports.delete(name);
  }
  info.sees = [...new Set([...spaces, ...(java && spaces.length ? [] : ['']), ...using])];
  return info;
}

// ---- what a change breaks ----------------------------------------------------------------------

/** `Loan.Loan`, `Shop.Loan.Loan`. */
const isConstructor = (name: string): boolean => /(?:^|\.)([^.]+)\.\1$/.test(name);
const modifiersOf = (node: Node): string => node.children.filter((child) => /^(modifiers?|attribute_list)$/.test(child?.type ?? '')).map((child) => child?.text).join(' ');

/** The types a type has members from, as written; `?` when others can add some: a tool that writes code (Lombok), another part of a partial type. */
function basesOf(node: Node, java: boolean): string[] {
  const lists = named(node).filter((child) => /^(superclass|super_interfaces|extends_interfaces|base_list)$/.test(child.type));
  const types = lists.flatMap((list) => named(list)).flatMap((item) => (item.type === 'type_list' ? named(item) : [item])).filter((item) => item.type !== 'argument_list');
  // Scene<Map<K, V>>.Input<T> contributes Scene.Input. Skip only the argument lists.
  const names = types.map((type) => {
    const text = type.text;
    if (!text.includes('<')) return plain(text);
    let name = '', from = 0;
    for (const args of type.descendantsOfType(java ? 'type_arguments' : 'type_argument_list')) {
      if (!args || args.startIndex - type.startIndex < from) continue; // nested in a list already skipped
      name += text.slice(from, args.startIndex - type.startIndex);
      from = args.endIndex - type.startIndex;
    }
    return plain(name + text.slice(from));
  });
  const written = modifiersOf(node);
  const made = java ? /@(lombok\.(\w+\.)*)?(Data|Value|Getter|Setter|Builder|SuperBuilder|With|Accessors|Delegate|FieldNameConstants|StandardException|\w*Constructor)\b/.test(node.text) : /\bpartial\b/.test(written);
  return made ? [...names, '?'] : names;
}

/** The types it has members from without writing it. */
function givenBy(node: Node, java: boolean): string[] {
  const type = node.type === 'enum_declaration' ? 'Enum' : null;
  if (java) return ['java.lang.Object', ...(type ? ['java.lang.Enum'] : []), ...(node.type === 'record_declaration' ? ['java.lang.Record'] : [])];
  const struct = type || node.type === 'struct_declaration' || node.type === 'union_declaration' || node.children.some((child) => child?.type === 'struct');
  // `Level?` of a struct is another type, with members of its own.
  return ['System.Object', ...(type ? ['System.Enum'] : []), ...(struct ? ['System.Nullable'] : []), ...(node.type === 'record_declaration' ? ['record'] : [])];
}

/** What a type declares and one made on it may have to: a method with its parameters, a property by its name. */
function membersOf(type: Node, java: boolean): { node: Node; label: string }[] {
  const inner = (at: Node | null | undefined): Node[] => named(at).flatMap((child) => (AROUND.has(child.type) ? inner(child) : [child]));
  const found = inner(type.childForFieldName('body') ?? named(type).find((child) => child.type === 'class_body')).flatMap((node) => {
    const name = node.childForFieldName('name')?.text;
    if (node.type === 'method_declaration') {
      const list = node.childForFieldName('parameters') as Node;
      // What `params` stands before is in the list itself.
      const names = [...named(list).filter((child) => /^(formal_|spread_)?parameter$/.test(child.type)).map((child) => (child.childForFieldName('name') ?? named(child).at(-1)?.childForFieldName('name'))?.text ?? '_'), ...field(list, 'name').map((child) => child.text)];
      return [{ node, label: `${name}(${names.join(', ')})` }];
    }
    if (java) return [];
    if (node.type === 'event_field_declaration') return named(named(node).find((child) => child.type === 'variable_declaration')).flatMap((child) => (child.type === 'variable_declarator' ? [{ node, label: child.childForFieldName('name')?.text ?? '' }] : []));
    return /^(property|indexer|event)_declaration$/.test(node.type) ? [{ node, label: name ?? 'this' }] : [];
  });
  const first = type.type === 'record_declaration' ? (type.childForFieldName('parameters') ?? named(type).find((child) => child.type === 'parameter_list')) : null;
  for (const node of named(first)) found.push({ node, label: `${node.childForFieldName('name')?.text}${java ? '()' : ''}` });
  if (type.type === 'union_declaration') found.push({ node: type.childForFieldName('name') ?? type, label: 'Value' });
  return found;
}

/** How many arguments each constructor of a class gives the one of the class it is made on. */
function givenAbove(type: Node, java: boolean): number[] {
  const makers = named(type.childForFieldName('body')).filter((node) => node.type === 'constructor_declaration' && !/\bstatic\b/.test(modifiersOf(node)));
  const count = (node: Node | undefined): number => named(named(node).find((child) => child.type === 'argument_list')).length;
  const given = makers.flatMap((maker) => {
    const call = java ? named(maker.childForFieldName('body'))[0] : named(maker).find((child) => child.type === 'constructor_initializer');
    if (!call || (java && call.type !== 'explicit_constructor_invocation')) return [0];
    return /^(:\s*)?this\b/.test(call.text) ? [] : [count(call)];
  });
  const first = java ? undefined : named(type).find((child) => child.type === 'parameter_list');
  return first || !makers.length ? [count(named(type).find((child) => child.type === 'base_list'))] : given;
}

/** Whether a type made on the one that declares this member has to write it. */
function isNeeded(node: Node, inInterface: boolean, java: boolean): boolean {
  const written = modifiersOf(node);
  if (/\babstract\b/.test(written)) return true;
  if (!inInterface || /\b(static|default|private|sealed)\b/.test(written) || node.childForFieldName('body') || node.childForFieldName('value')) return false;
  return java || !named(node.childForFieldName('accessors')).some((accessor) => accessor.childForFieldName('body'));
}

/** Every form of each method and constructor, by name; and what each type asks of one made on it, in `needs`. */
function formsOf(root: Node, java: boolean, needs: Map<string, string[] | null>): Map<string, Form[]> {
  const found = new Map<string, Form[]>();
  const add = (name: string, form: Form) => found.set(name, [...(found.get(name) ?? []), form]);
  const visit = (node: Node, owner: string): void => {
    for (const child of named(node)) {
      const own = child.childForFieldName('name')?.text ?? '';
      const list = child.childForFieldName('parameters') ?? named(child).find((part) => part.type === 'parameter_list');
      const type = TYPES[child.type] !== undefined;
      const maker = `${owner}${own}.${own}`;
      // `Result<T>` beside `Result` has the same name here.
      const makers = found.get(maker)?.length;
      if (list && own && (type || child.type === 'method_declaration' || child.type === 'constructor_declaration') && child.type !== 'delegate_declaration') {
        // A record, or a class with its constructor in the first line.
        const name = type ? maker : `${owner}${own}`;
        const params: string[] = [];
        let min = 0;
        let max = 0;
        for (const parameter of named(list)) {
          if (parameter.type === 'attribute_list' || parameter.type === 'receiver_parameter') continue;
          // In C# what comes after the name is its default; `params` leaves its parts in the list itself.
          if (parameter.type !== (java ? 'formal_parameter' : 'parameter')) {
            if (max < Infinity) params.push('...');
            max = Infinity;
            continue;
          }
          max++;
          if (java || !parameter.children.some((part) => part?.type === '=')) min++;
          params.push(parameter.childForFieldName('name')?.text ?? '_');
        }
        if (child.type !== 'constructor_declaration' || !/\bstatic\b/.test(modifiersOf(child))) add(name, { params, min, max });
      }
      if (type) {
        const direct = membersOf(child, java).filter(({ node }) => node.parent?.type.startsWith('preproc_') !== true && isNeeded(node, child.type === 'interface_declaration', java));
        needs.set(`${owner}${own}`, needs.has(`${owner}${own}`) ? null : direct.map(({ label }) => label));
        visit(child.childForFieldName('body') ?? child, `${owner}${own}.`);
        // A record gives `total()` for each of its parts.
        if (java && child.type === 'record_declaration') {
          for (const part of named(list)) {
            const name = `${owner}${own}.${(part.childForFieldName('name') ?? named(part).at(-1)?.childForFieldName('name'))?.text}`;
            if (!found.get(name)?.some((form) => form.max === 0)) add(name, { params: [], min: 0, max: 0 });
          }
        }
        if (/^(class|record|struct)_declaration$/.test(child.type) && (found.get(maker)?.length === makers || child.type === 'struct_declaration')) add(maker, { params: [], min: 0, max: 0, made: true });
        // `new Pet(cat)`: a union has a constructor for each of its types, and the empty one of a struct.
        if (child.type === 'union_declaration') add(maker, { params: ['value'], min: 0, max: 1, made: true });
      } else if (AROUND.has(child.type) || child.type.endsWith('namespace_declaration')) visit(child, owner);
    }
  };
  visit(root, '');
  return found;
}

/** Java and C#: the type a name was declared with, null when its text does not tell; with the steps that lead from it to the value, a space before each (`Ledger find() level`). */
type Names = Map<string, { type: string | null; element: string | null }>;
interface Scope {
  fields: Names;
  /** It has members that are not written here. */
  open: boolean;
  /** Java: the class it is made on, and the interfaces it writes beside that. */
  above?: string;
  beside?: string[];
}

/**
 * The types a file names, and the members it uses of them, where a declaration of the file says the type of what is
 * before the dot. A name declared in two ways in one method, or without a type (`var x = f()`, `x -> ...`), says nothing.
 */
function usesOf(root: Node, java: boolean, info: FileInfo): Use[] {
  const uses = new Map<string, Use>();
  const heirs: Use[] = [];
  const own = new Set(info.symbols.filter((symbol) => symbol.kind !== 'method' && symbol.kind !== 'field').map((symbol) => symbol.name.slice(symbol.name.lastIndexOf('.') + 1)));
  for (const node of root.descendantsOfType(['type_parameter', 'class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration', 'struct_declaration', 'union_declaration'])) {
    const name = node?.childForFieldName('name') ?? (node?.type === 'type_parameter' ? named(node).find((child) => child.type === 'type_identifier') : null);
    if (name) own.add(name.text);
  }
  let scopes: Scope[] = [];
  let locals: Names = new Map();
  /** How many are around the place of what has methods that no one writes here: the body of a class without a name (`new Other() { ... }`), an enum (`name()`). */
  let untold = 0;
  /** Java: the types of `import static shop.Tools.*`. */
  const starred = java ? named(root).flatMap((child) => (child.type === 'import_declaration' && /\bstatic\b.*\*/s.test(child.text) ? plain(named(child)[0]?.text ?? '') : [])) : [];
  /** Java and C#: the types of `import static shop.Tools.*` and `using static Shop.Tools`. */
  const staticStars = (java
    ? [...root.descendantsOfType('import_declaration')].flatMap((child) => {
        const words = new Set(child.children.map((part) => part?.type));
        if (!words.has('static') || !words.has('asterisk')) return [];
        const path = splitType(plain(named(child).filter((part) => part.type !== 'asterisk').at(-1)?.text ?? ''))[1];
        return path ? [path] : [];
      })
    : [...root.descendantsOfType('using_directive')].flatMap((child) => {
        const words = new Set(child.children.map((part) => part?.type));
        if (!words.has('static') || child.childForFieldName('name')) return [];
        const path = plain(named(child).filter((part) => part.type !== 'asterisk').at(-1)?.text ?? '').replace(/<.*/s, '');
        const imported = path.slice(path.lastIndexOf('.') + 1);
        return imported ? [imported] : [];
      }));

  const use = (path: string, calls?: number, bare?: true, beside: string[] = []): void => {
    const [name = '', ...steps] = path.split(' ');
    if (own.has(name.split('.', 1)[0] as string)) return;
    const key = `${path}${bare ?? ''}${beside}`;
    if (!uses.has(key)) uses.set(key, { of: '', name, ...(bare && { bare }), ...(steps.length && { steps }), ...(beside.length && { beside }) });
    if (calls !== undefined) (uses.get(key)!.calls ??= []).push(calls);
  };
  /** The type a node names, without what it is made of; null for a list, an array or a name with its namespace. */
  const typeName = (node: Node | null | undefined): string | null => {
    const text = plain(node?.text ?? '').replace(java ? /<.*>$/s : /<.*>\??$|\?$/s, '');
    return /^\p{Lu}[\w$]*(\.\p{Lu}[\w$]*)*$/u.test(text) && !own.has(text.split('.', 1)[0] as string) ? text : null;
  };
  const bind = (names: Names, name: string | undefined, type: string | null, written?: Node | null): void => {
    if (!name) return;
    const element = written ? listElement(written.text) : null;
    const before = names.get(name);
    names.set(name, {
      type: before && before.type !== type ? null : type,
      element: before && before.element !== element ? null : element,
    });
  };
  const made = (node: Node | null | undefined): string | null => (node?.type === 'object_creation_expression' ? typeName(node.childForFieldName('type')) : null);
  /** Every name `node` declares, however deep. */
  const collect = (node: Node, names: Names): void => {
    const type = node.childForFieldName(node.type === 'instanceof_expression' ? 'right' : 'type');
    if (/^(field|constant|local_variable|variable)_declaration$/.test(node.type)) {
      for (const item of named(node)) {
        if (item.type !== 'variable_declarator') continue;
        const written = item.childForFieldName('dimensions') ? null : type;
        bind(names, item.childForFieldName('name')?.text, written?.text === 'var' ? typeOf(java ? item.childForFieldName('value') : named(item).at(-1)) : typeName(written), written);
      }
    } else if (type?.text === 'var' && node.type === 'resource') {
      const name = node.childForFieldName('name');
      if (name?.type === 'identifier') bind(names, name.text, typeOf(node.childForFieldName('value')));
    } else if (type?.text === 'var' && node.type === (java ? 'enhanced_for_statement' : 'foreach_statement')) {
      const source = node.childForFieldName(java ? 'value' : 'right');
      const name = node.childForFieldName(java ? 'name' : 'left');
      if (name?.type === 'identifier') bind(names, name.text, elementOf(source));
    } else if (/^(type_pattern|record_pattern_component)$/.test(node.type)) {
      // `case Loan x`, and `Loan x` in `case Page(Loan x, var y)`: the type is the part before the name.
      const [written, name] = named(node);
      if (name?.type === 'identifier') bind(names, name.text, typeName(written));
    } else if (/^(lambda_expression|inferred_parameters|spread_parameter)$/.test(node.type)) {
      for (const item of node.type === 'lambda_expression' ? field(node, 'parameters') : named(node)) {
        if (/^(identifier|implicit_parameter|variable_declarator)$/.test(item.type)) bind(names, item.childForFieldName('name')?.text ?? item.text, null);
      }
    } else if (!/^(member_\w+_expression|qualified_name|scoped_identifier|method_invocation|argument|(marker_)?annotation|attribute|variable_declarator|(?!catch_)\w+_(declaration|constant))$/.test(node.type)) {
      // `Loan x`, `out Loan x`, `is Loan x`, `from x in ...`, `var (x, y)`.
      for (const name of field(node, node.type === 'foreach_statement' ? 'left' : 'name')) if (name.type === 'identifier') bind(names, name.text, typeName(type), type);
    }
    for (const child of named(node)) collect(child, names);
  };

  /** Undefined when nothing here declares it. */
  const lookup = (name: string, part: 'type' | 'element' = 'type'): string | null | undefined => {
    if (locals.has(name)) return locals.get(name)?.[part];
    for (const scope of scopes) {
      if (scope.fields.has(name)) return scope.fields.get(name)?.[part];
      // It may be a field from its base, whatever a type around it has of that name.
      if (scope.open && (name.endsWith(')') || !/^\p{Lu}/u.test(name))) return null;
    }
    return undefined;
  };
  /** A bare name that a static wildcard import may bring from each of its classes. */
  const wild = (name: string, calls?: number): void => {
    if (!staticStars.length || own.has(name) || locals.has(name) || info.imports.some((item) => item.local === name)) return;
    if (scopes.some((scope) => scope.open || scope.fields.has(name) || scope.fields.has(`${name}()`))) return;
    for (const item of staticStars) use(`${item}.${name}`, calls);
  };
  /** The type a path names, when nothing of that name is declared here. */
  const typeAt = (node: Node): string | null => {
    const path = plain(node.text);
    return /^\p{Lu}[\w$]*(\.\p{Lu}[\w$]*)*$/u.test(path) && lookup(path.split('.', 1)[0] as string) === undefined ? path : null;
  };
  /** One step from the value or the type `object` is; in C#, a type's name may be that of a property a base has. */
  const step = (object: Node | null | undefined, name: string | undefined): string | null => {
    const from = object && name ? (typeOf(object) ?? (java || !scopes.some((scope) => scope.open) ? typeAt(object) : null)) : null;
    return from && !own.has(rootSymbol(from.split(' ', 1)[0] as string)) ? `${from} ${name}` : null;
  };
  /** The type of the value an expression gives. */
  const typeOf = (node: Node | null | undefined): string | null => {
    switch (node?.type) {
      case 'identifier':
        return lookup(node.text) ?? null;
      case 'parenthesized_expression':
      case 'postfix_unary_expression':
        return node.type === 'parenthesized_expression' || node.text.endsWith('!') ? typeOf(named(node)[0]) : null;
      case 'cast_expression':
        return typeName(node.childForFieldName('type'));
      case 'as_expression':
        return typeName(node.childForFieldName('right'));
      case 'object_creation_expression':
        return made(node);
      case 'field_access':
      case 'member_access_expression': {
        const object = node.childForFieldName(java ? 'object' : 'expression');
        const name = node.childForFieldName(java ? 'field' : 'name')?.text ?? '';
        return /^this\s*\./.test(node.text) && (!object || object.text === 'this') ? (scopes[0]?.fields.get(name)?.type ?? null) : step(object, name);
      }
      case 'method_invocation':
      case 'invocation_expression': {
        const called = java ? node : node.childForFieldName('function');
        const name = called?.type === 'identifier' ? called : called?.childForFieldName('name');
        const object = called?.childForFieldName(java ? 'object' : 'expression');
        const method = `${(name?.type === 'generic_name' ? named(name)[0] : name)?.text}()`;
        if (!/^(method_invocation|member_access_expression|identifier)$/.test(called?.type ?? '')) return null;
        if (java && name?.text === 'verify') {
          const imported = object?.type === 'identifier'
            ? object.text === 'Mockito' && lookup('Mockito') === undefined
              && info.imports.some((item) => item.local === 'Mockito' && item.imported === 'Mockito' && item.from === 'org.mockito')
            : !object && !locals.has('verify') && !scopes.some((scope) => scope.fields.has('verify') || scope.fields.has('verify()'))
              && info.imports.some((item) => item.from === 'org.mockito'
                && ((item.local === 'verify' && item.imported === 'Mockito.verify') || (item.local === '*' && item.imported === 'Mockito')));
          if (imported) return typeOf(named(node.childForFieldName('arguments'))[0]);
        }
        return object && object.text !== 'this' ? step(object, method) : ((object ? scopes[0]?.fields.get(method)?.type : lookup(method)) ?? null);
      }
      case 'await_expression': {
        const value = typeOf(named(node)[0]);
        return value?.includes(' ') ? `${value} await` : null;
      }
      default:
        return null;
    }
  };
  const elementOf = (source: Node | null): string | null => {
    if (!source) return null;
    if (source.type === 'identifier') {
      const element = lookup(source.text, 'element');
      if (element) return element;
    }
    if (source.type === (java ? 'field_access' : 'member_access_expression') && source.childForFieldName(java ? 'object' : 'expression')?.text === 'this') {
      return scopes[0]?.fields.get(source.childForFieldName(java ? 'field' : 'name')?.text ?? '')?.element ?? null;
    }
    // A member of another type: only the declaration in the other file tells what the loop gets.
    const type = typeOf(source);
    return type?.includes(' ') ? `${type} []` : null;
  };
  const member = (object: Node | null | undefined, name: string | undefined, calls?: number): void => {
    if (!object || !name) return;
    const type = typeOf(object);
    if (type) use(`${type}${type.includes(' ') ? ' ' : '.'}${name}`, calls);
    if (type && !type.includes(' ')) return;
    // `Loan.of()`, `Loan.Kind.OPEN`: a type, when nothing of that name is declared here.
    const path = typeAt(object);
    if (!path) return;
    // In C# it may as well be a property that comes from a base.
    const bare = !java && scopes.some((scope) => scope.open) ? true : undefined;
    use(path, undefined, bare);
    use(`${path}.${name}`, calls, bare);
  };
  const argumentsOf = (node: Node): number | undefined => {
    const list = node.childForFieldName('arguments');
    return list ? named(list).length : undefined;
  };
  const isType = (node: Node, parent: Node): boolean =>
    java
      ? node.type === 'type_identifier' || node.type === 'scoped_type_identifier'
      : (node.type === 'identifier' || node.type === 'qualified_name' || node.type === 'generic_name') &&
        (/^(base_list|type_argument_list|nullable_type|array_type|type_parameter_constraint|union_case_list)$/.test(parent.type) || [...field(parent, 'type'), ...field(parent, 'returns')].some((type) => type.id === node.id));
  const NAMES = new Set([
    'annotation', 'marker_annotation', 'attribute',
    'annotation_type_element_declaration', 'class_declaration', 'compact_constructor_declaration', 'constructor_declaration',
    'delegate_declaration', 'enum_constant', 'enum_declaration', 'enum_member_declaration', 'event_declaration',
    'event_field_declaration', 'file_scoped_namespace_declaration', 'indexer_declaration', 'interface_declaration',
    'local_function_statement', 'method_declaration', 'namespace_declaration', 'property_declaration', 'record_declaration',
    'struct_declaration', 'type_parameter', 'union_declaration', 'variable_declarator',
  ]);
  const DECLARES = new Set([
    'catch_formal_parameter', 'declaration_expression', 'declaration_pattern', 'formal_parameter', 'parameter', 'spread_parameter',
  ]);
  /** Whether this identifier writes a name of the program instead of using one. */
  const writes = (node: Node, parent: Node): boolean => {
    const at = (name: string): boolean => parent.childForFieldName(name)?.id === node.id;
    if ((NAMES.has(parent.type) && at('name')) || (DECLARES.has(parent.type) && (at('name') || named(parent).length === 1))) return true;
    if (parent.type === 'labeled_statement' || /^(break|continue|goto)_statement$/.test(parent.type)) return true;
    if (parent.type === 'instanceof_expression' && at('name')) return true;
    if (parent.type === 'argument' && at('name')) return true;
    if (parent.type === 'element_value_pair' && at('key')) return true;
    if (parent.type === 'assignment_expression' && at('left') && parent.parent?.type === 'initializer_expression') return true;
    // `new { Max = 1 }`, `order with { Max = 1 }`, `order is { Max: 1 }`, `[Limit(Max = 1)]`: a member of that. `new { Max }` reads it.
    if (/^(anonymous_object_creation_expression|with_initializer|subpattern|attribute_argument)$/.test(parent.type) && /^[=:]$/.test(node.nextSibling?.type ?? '')) return true;
    // Of an enum it is a constant of what the `switch` is on.
    if (parent.type === 'switch_label') return true;
    return parent.type === 'ERROR';
  };
  /** Whether this identifier is a qualifier or member name that another branch already reads. */
  const elsewhere = (node: Node, parent: Node): boolean => {
    const at = (name: string): boolean => parent.childForFieldName(name)?.id === node.id;
    if (parent.type === 'method_invocation' && at('name')) return true;
    if (parent.type === 'invocation_expression' && at('function')) return true;
    if (parent.type === 'field_access' && at('field')) return true;
    if (parent.type === 'member_access_expression' && at('name')) return true;
    if (parent.type === 'member_binding_expression' && at('name')) return true;
    if (parent.type === 'generic_name' || parent.type === 'qualified_name' || parent.type === 'alias_qualified_name') return true;
    if (parent.type === 'method_reference') return named(parent).at(-1)?.id === node.id;
    return false;
  };
  /**
   * Java: `check(order)`, `this.check(order)` and `super.check(order)` on a class of this file, which has it from the one
   * it is made on. Told only when that is the one place it can come from: one of the classes around the place has one
   * base, none of them writes a method of that name, and no static import names one. Whether an interface beside the base
   * or `import static shop.Tools.*` brings one, `typeSettled` tells.
   */
  const fromAbove = (name: string, aside: 'this' | 'super' | '', calls?: number): void => {
    if (untold || FOR_HEIRS.test(name)) return;
    const open = scopes.filter((scope) => scope.open);
    const above = open.length === 1 ? open[0]?.above : undefined;
    // `super` is the base of the class it is written in; what a class around that one has is not it.
    if (!above || (aside === 'super' && open[0] !== scopes[0]) || own.has(rootSymbol(above))) return;
    // What may be another one of that name: a static import, a method written around the place, a part of a record.
    if (!aside && info.imports.some((item) => item.local === name)) return;
    if (aside !== 'super' && scopes.some(({ fields }) => fields.has(`${name}()`) || fields.has(name))) return;
    use(`${above}.${name}`, calls, undefined, aside === 'super' ? [] : [...(open[0]?.beside ?? []), ...(aside ? [] : starred)]);
  };

  const visit = (node: Node, parent: Node): void => {
    if (TYPES[node.type] && node.type !== 'delegate_declaration') return declare(node);
    if (node.type.endsWith('import_declaration') || node.type === 'using_directive' || node.type === 'package_declaration') return;
    if (isType(node, parent)) {
      const type = typeName(node);
      if (type) use(type);
      if (node.type !== 'generic_name') return;
    }
    if (!java && node.type === 'qualified_name' && parent.type === 'is_expression' && parent.childForFieldName('right')?.id === node.id) {
      // `x is Kind.Done` is parsed as a type name even when it names a constant; only follow an unshadowed type.
      const qualifier = node.childForFieldName('qualifier');
      const name = node.childForFieldName('name');
      if (qualifier && name?.type === 'identifier' && typeAt(qualifier)) member(qualifier, name.text);
    }
    if (!java && node.type === 'identifier' && (parent.type === 'constant_pattern' || (/^(is|as)_expression$/.test(parent.type) && parent.childForFieldName('right')?.id === node.id))) {
      // A name declared here (e.g. `const int Folder = 1;`) is a constant, not a type.
      const type = typeAt(node);
      if (parent.type === 'constant_pattern') wild(node.text);
      if (type) use(type);
      return;
    }
    if (java && node.type === 'switch_label') {
      // Both a switch rule and a statement group put the label directly under the switch block's child.
      const expression = parent.parent?.parent;
      const selector = expression?.type === 'switch_expression' ? expression.childForFieldName('condition') : null;
      for (const label of named(node)) if (label.type === 'identifier') member(selector, label.text);
    } else if (node.type === 'method_invocation') {
      const object = node.childForFieldName('object');
      const name = node.childForFieldName('name')?.text ?? '';
      const calls = argumentsOf(node);
      const aside = !object ? ('' as const) : object.text === 'this' ? ('this' as const) : object.text === 'super' ? ('super' as const) : null;
      if (aside === null) member(object, name, calls);
      else {
        // `max(1)` of a static import, unless a method of that name can be there without one.
        if (!object && info.imports.some((item) => item.local === name) && !scopes.some((scope) => scope.open) && !info.symbols.some((symbol) => symbol.name.endsWith(`.${name}`))) use(name, calls);
        if (!object && !info.imports.some((item) => item.local === name)) wild(name, calls);
        if (java && name) fromAbove(name, aside, calls);
      }
    } else if (!java && node.type === 'invocation_expression') {
      const called = node.childForFieldName('function');
      const name = called?.type === 'identifier' ? called : called?.type === 'generic_name' ? named(called).find((child) => child.type === 'identifier') : null;
      if (name) wild(name.text, argumentsOf(node));
    } else if (node.type === 'method_reference') {
      const [object, name] = named(node);
      if (object?.type === 'identifier') {
        if (name) member(object, name.text);
        else {
          const path = typeAt(object);
          if (path) use(path);
        }
      }
    } else if (node.type === 'field_access') member(node.childForFieldName('object'), node.childForFieldName('field')?.text);
    else if (node.type === 'member_access_expression') {
      const name = node.childForFieldName('name');
      member(node.childForFieldName('expression'), (name?.type === 'generic_name' ? named(name)[0] : name)?.text, parent.type === 'invocation_expression' ? argumentsOf(parent) : undefined);
    } else if (node.type === 'conditional_access_expression') {
      // `loan?.Due`, `loan?.Free()`
      const [object, then] = named(node);
      const call = then?.type === 'invocation_expression' ? then.childForFieldName('function') : then;
      if (call?.type === 'member_binding_expression') member(object, call.childForFieldName('name')?.text, then === call ? undefined : argumentsOf(then as Node));
    } else if (node.type === 'object_creation_expression') {
      const type = made(node);
      if (named(node).some((child) => child.type === 'class_body')) inherit(node, [plain(node.childForFieldName('type')?.text ?? '').replace(/<.*/s, '')], ['java.lang.Object']);
      if (type) {
        use(`${type}.${type.slice(type.lastIndexOf('.') + 1)}`, argumentsOf(node));
        for (const item of named(node.childForFieldName('initializer'))) if (item.type === 'assignment_expression' && item.childForFieldName('left')?.type === 'identifier') use(`${type}.${item.childForFieldName('left')?.text}`);
      }
    } else if (!java && node.type === 'attribute') {
      // `[Audited("cart")]` makes an `AuditedAttribute`: the end of the name may be left out.
      const name = plain(node.childForFieldName('name')?.text ?? '').replace(/<.*>$/s, '');
      if (/^\p{Lu}[\w$]*(\.\p{Lu}[\w$]*)*$/u.test(name)) {
        const type = name.endsWith('Attribute') ? name : `${name}Attribute`;
        // `Name = "a"` sets a property, and is not given to the constructor.
        const given = named(named(node).find((child) => child.type === 'attribute_argument_list')).filter((item) => item.children[1]?.type !== '=');
        use(type);
        use(`${type}.${type.slice(type.lastIndexOf('.') + 1)}`, given.length);
      }
    } else if (staticStars.length && node.type === 'identifier' && !writes(node, parent) && !elsewhere(node, parent)) {
      const qualifier = (parent.type === 'field_access' && parent.childForFieldName('object')?.id === node.id)
        || (parent.type === 'member_access_expression' && parent.childForFieldName('expression')?.id === node.id)
        || (parent.type === 'method_invocation' && parent.childForFieldName('object')?.id === node.id);
      if (!(qualifier && typeAt(node))) wild(node.text);
    }
    for (const child of named(node)) {
      const body = node.type === 'object_creation_expression' && child.type === 'class_body';
      if (body) untold++;
      visit(child, node);
      if (body) untold--;
    }
  };
  /** What a type of this file has to have, or says it takes over, from each type it is made on. */
  const inherit = (node: Node, bases: string[], given: string[]): void => {
    // shortcut: each base with all the others; of a type made on hundreds nothing is asked, until there is code that has one.
    if (bases.includes('?') || bases.length > 100) return;
    const members = membersOf(node, java);
    const whole = node.type !== 'interface_declaration' && !/\babstract\b/.test(modifiersOf(node)) && !(java && node.descendantsOfType('enum_constant').some((item) => item?.childForFieldName('body')));
    for (const base of bases) {
      if (!/^\p{Lu}[\w$]*(\.\p{Lu}[\w$]*)*$/u.test(base) || own.has(rootSymbol(base))) continue;
      const heir = { members: members.map(({ label }) => shapeOf(label)), bases: [...bases.filter((other) => other !== base), ...given] };
      if (whole) heirs.push({ of: '', name: base, heir });
      for (const { node: member, label } of members) {
        if (java && FOR_HEIRS.test(label.replace(/\(.*/s, ''))) continue;
        const only = named(member).find((child) => child.type === 'explicit_interface_specifier');
        if (only ? plain(only.text).replace(/<.*|\.$/s, '') === base : (java ? /@Override\b/ : /\boverride\b/).test(modifiersOf(member))) heirs.push({ of: '', name: `${base}.${label.replace(/\(.*/s, '')}`, heir, ...(label.endsWith(')') && { calls: [Number(shapeOf(label).split('/')[1])] }) });
      }
    }
    // The class it extends: in C# a name tells it from an interface.
    const above = node.type === 'class_declaration' && (!java || node.childForFieldName('superclass')) ? bases[0] : undefined;
    if (above && /^(?!I\p{Lu})\p{Lu}[\w$]*(\.\p{Lu}[\w$]*)*$/u.test(above)) for (const given of givenAbove(node, java)) use(`${above}.${above.slice(above.lastIndexOf('.') + 1)}`, given);
  };
  const declare = (node: Node): void => {
    if (scopes.length > MAX_NESTED) return;
    const before = { scopes, locals, untold };
    if (node.type === 'enum_declaration') untold++;
    inherit(node, basesOf(node, java), givenBy(node, java));
    const fields: Names = new Map();
    const body = node.childForFieldName('body');
    const parts = (at: Node | null): Node[] => named(at).flatMap((child) => (AROUND.has(child.type) ? parts(child) : [child]));
    // The parameters of a record or of its first line are there in the whole of it.
    for (const child of named(node)) if (/^(formal_parameters|parameter_list)$/.test(child.type)) collect(child, fields);
    for (const item of parts(body)) {
      if (/^(field|constant|event_field)_declaration$/.test(item.type)) for (const inner of java ? [item] : named(item)) collectOwn(inner, fields);
      else if (item.type === 'property_declaration') bind(fields, item.childForFieldName('name')?.text, typeName(item.childForFieldName('type')), item.childForFieldName('type'));
      else if (item.type === 'method_declaration') bind(fields, `${item.childForFieldName('name')?.text}()`, typeName(item.childForFieldName(java ? 'type' : 'returns')));
    }
    // What a class has from a C# interface is not used through the class.
    const bases = basesOf(node, java).filter((name) => java || node.type === 'interface_declaration' || !/(^|\.)I\p{Lu}/u.test(name));
    // Java: the class it is made on, which comes first: `check(1)` there leads to it.
    const above = java && node.type === 'class_declaration' && node.childForFieldName('superclass') && /^\p{Lu}[\w$]*(\.\p{Lu}[\w$]*)*$/u.test(bases[0] as string) ? bases[0] : undefined;
    scopes = [{ fields, open: java ? bases.length > 0 : bases.length > 0 || /\bpartial\b/.test(modifiersOf(node)), ...(above && { above, beside: bases.slice(1) }) }, ...scopes];
    for (const child of named(node)) if (child.id !== body?.id) visit(child, node);
    for (const item of parts(body)) {
      locals = new Map();
      if (!TYPES[item.type] && !/^(field|property)_declaration$/.test(item.type)) collect(item, locals);
      // What a value or an accessor declares, a lambda's parameter, is not a field.
      else if (!TYPES[item.type]) for (const child of named(item)) for (const inner of named(child)) collect(inner, locals);
      visit(item, body as Node);
    }
    ({ scopes, locals, untold } = before);
  };
  /** The names a field declaration gives, without those its value declares. */
  const collectOwn = (node: Node, names: Names): void => {
    const type = node.childForFieldName('type');
    for (const item of named(node)) {
      if (item.type !== 'variable_declarator') continue;
      const written = item.childForFieldName('dimensions') ? null : type;
      bind(names, item.childForFieldName('name')?.text, typeName(written), written);
    }
  };

  // An import is a use of its own.
  for (const item of info.imports) for (const name of new Set([rootSymbol(item.imported), item.imported])) use(name);
  // The statements of a C# file without a class are one method: each sees what the others declare, and a type below them does not.
  const main: Names = new Map();
  locals = main;
  for (const child of named(root)) if (child.type === 'global_statement') collect(child, main);
  for (const child of named(root)) {
    locals = child.type === 'global_statement' ? main : new Map();
    visit(child, root);
  }
  return [...uses.values(), ...heirs];
}

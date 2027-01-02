/** Extra syntax read only for a comparison with a sharing teammate. */
import type { Node } from 'web-tree-sitter';
import type { ImportInfo, Kin, Signature } from './model.ts';

/** `isOrder(): this is Order`: after a call of it the value has more than its type says. */
const SAYS_MORE = /^:\s*(asserts\s+)?this\s+is\b/;

/** The name of a field or a method in an object type; null for what is neither, and where the type may have more than it lists. */
function plainKey(member: Node): string | null {
  const key = member.childForFieldName('name');
  return /^(property|method)_signature$/.test(member.type) && /^(property_identifier|string)$/.test(key?.type ?? '') && !SAYS_MORE.test(member.childForFieldName('return_type')?.text ?? '') ? memberName(key!) : null;
}

/** The type that another is made on, by name, null for what has none. `Omit<Cart, 'total'>` has no others than `Cart`; `Pick` has what it lists, also when `Cart` lost it. */
function parentName(type: Node | null): string | null {
  const name = type?.type === 'generic_type' ? type.childForFieldName('name') : type;
  if (/^(Omit|Partial|Required|Readonly)$/.test(name?.text ?? '')) return parentName(type?.childForFieldName('type_arguments')?.firstNamedChild ?? null);
  return /^(type_)?identifier$/.test(name?.type ?? '') ? name!.text : null;
}

/** With what each has from the types of its own file: `of` is left with those of others. */
export function withParents(own: Map<string, Kin | null>): Map<string, Kin | null> {
  const found = new Map<string, Kin | null>();
  const close = (name: string): Kin | null => {
    if (found.has(name)) return found.get(name)!;
    // For one that is made on itself.
    found.set(name, null);
    const kin = own.get(name);
    const parents = kin?.of.map((parent) => (own.has(parent) ? close(parent) : { fields: new Set<string>(), of: [parent] }));
    if (kin && parents!.every((parent) => parent !== null)) found.set(name, { fields: new Set([kin, ...parents!].flatMap((one) => [...one!.fields])), of: parents!.flatMap((parent) => parent!.of) });
    return found.get(name)!;
  };
  for (const name of own.keys()) close(name);
  return found;
}

/** Only explicit object shapes, and what they are made on. Computed fields may still exist. One that every object has is there as `name()`: nobody is told that it is gone. */
export function declaredFields(root: Node): Map<string, Kin | null> {
  const shapes = new Map<string, Kin | null>();
  for (const statement of root.namedChildren) {
    const node = statement?.type === 'export_statement' ? statement.childForFieldName('declaration') : statement;
    if (node?.type !== 'interface_declaration' && node?.type !== 'type_alias_declaration') continue;
    const name = node.childForFieldName('name')?.text;
    if (!name) continue;
    const body = node.childForFieldName('body') ?? node.childForFieldName('value');
    if (!body) continue;
    const flat = (part: Node | null): (Node | null)[] => (part?.type === 'intersection_type' ? part.namedChildren.flatMap(flat) : [part]);
    const parts = [...flat(body), ...(node.namedChildren.find((child) => child?.type === 'extends_type_clause')?.namedChildren ?? [])];
    const bodies = parts.filter((part) => /^(interface_body|object_type)$/.test(part?.type ?? ''));
    const of = parts.filter((part) => !bodies.includes(part)).map(parentName);
    if (shapes.has(name) || of.includes(null)) {
      shapes.set(name, null);
      continue;
    }
    const fields = new Set<string>();
    shapes.set(name, { fields, of: of as string[] });
    for (const member of bodies.flatMap((part) => part!.namedChildren)) {
      if (!member || member.type === 'comment') continue;
      const key = plainKey(member);
      if (key === null) {
        shapes.set(name, null);
        break;
      }
      fields.add(key in Object.prototype ? `${key}()` : key);
    }
  }
  return shapes;
}

/** The members of each enum at the top of the file; null for one that is only declared, is in several parts, or shares its name with a namespace: it may have others. */
export function enumMembers(root: Node): Map<string, Set<string> | null> {
  const found = new Map<string, Set<string> | null>();
  for (const statement of root.namedChildren) {
    const outer = statement?.type === 'export_statement' ? statement.childForFieldName('declaration') : statement?.type === 'expression_statement' ? statement.firstNamedChild : statement;
    const node = outer?.type === 'ambient_declaration' ? outer.firstNamedChild : outer;
    const name = node?.childForFieldName('name')?.text;
    if (!name || !/^(enum_declaration|internal_module|module)$/.test(node.type)) continue;
    const members = (node.childForFieldName('body')?.namedChildren ?? []).filter((member) => member?.type !== 'comment').map((member) => member?.childForFieldName('name') ?? member);
    const sure = node === outer && node.type === 'enum_declaration' && !found.has(name) && members.every((member) => /^(property_identifier|string)$/.test(member?.type ?? ''));
    found.set(name, sure ? new Set(members.map((member) => member!.text.replace(/^(["'])(.*)\1$/, '$2'))) : null);
  }
  return found;
}

/** Without its quotes. A file that cannot be read with a variable called `using` is read with `usin_` for it, and for some members of that name too. */
const memberName = (name: Node): string => name.text.replace(/^(["'])(.*)\1$/, '$2').replace(/^usin_$/, 'using');

/** What gives an object keys from outside: `ROUTES.cart = 1`, `ROUTES['cart'] = 1`, `Object.assign(ROUTES, more)`. */
function givenLater(root: Node): Set<string> {
  const names = new Set<string>();
  /** The object without what TypeScript writes around it: `(ROUTES as any)`. */
  const bare = (node: Node | null): Node | null => {
    if (node?.type === 'type_assertion') return bare(node.lastNamedChild);
    return node && /^(parenthesized|as|satisfies|non_null)_expression$/.test(node.type) ? bare(node.firstNamedChild) : node;
  };
  for (const node of root.descendantsOfType(['assignment_expression', 'augmented_assignment_expression', 'call_expression'])) {
    const target = node?.type === 'call_expression' ? null : bare(node?.childForFieldName('left') ?? null);
    if (target && /^(member|subscript)_expression$/.test(target.type)) names.add(bare(target.childForFieldName('object'))?.text ?? '');
    else if (/^(Object\s*\.\s*(assign|definePropert(y|ies)|setPrototypeOf)|Reflect\s*\.\s*(set|defineProperty|setPrototypeOf))$/.test(node?.childForFieldName('function')?.text ?? '')) names.add(bare(node!.childForFieldName('arguments')?.firstNamedChild ?? null)?.text ?? '');
  }
  return names;
}

/** The keys of each constant at the top of the file that is an object written there: `const ROUTES = { cart: 1 } as const`. Not of one that may have others: with a spread, a computed key or a type of its own, or that the file adds to. */
export function objectKeys(root: Node): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const statement of root.namedChildren) {
    const node = statement?.type === 'export_statement' ? statement.childForFieldName('declaration') : statement;
    if (node?.type !== 'lexical_declaration' || node.childForFieldName('kind')?.text !== 'const') continue;
    for (const constant of node.namedChildren) {
      const name = constant?.childForFieldName('name');
      if (name?.type !== 'identifier' || constant!.childForFieldName('type')) continue;
      let value = constant!.childForFieldName('value');
      // `as const` has no type behind it, `as Routes` has one.
      while (value?.type === 'satisfies_expression' || value?.type === 'parenthesized_expression' || (value?.type === 'as_expression' && value.lastChild?.type === 'const')) value = value.namedChildren.find((child) => child?.type !== 'comment') ?? null;
      if (value?.type !== 'object') continue;
      const parts = value.namedChildren.filter((part) => part?.type !== 'comment');
      const keys = parts.map((part) => (part?.type === 'shorthand_property_identifier' ? part : (part?.childForFieldName('key') ?? part?.childForFieldName('name'))));
      if (!keys.every((key) => /^(shorthand_property_identifier|property_identifier|string|number)$/.test(key?.type ?? ''))) continue;
      const names = keys.map((key) => memberName(key!));
      if (!names.includes('__proto__')) found.set(name.text, new Set(names.map((key) => (key in Object.prototype ? `${key}()` : key))));
    }
  }
  if (found.size) for (const name of givenLater(root)) found.delete(name);
  return found;
}

/** What a class has: on its values, and on itself. One that only the class can use, or that every object has, is there as `name()`: nobody is told of it, nor that it is gone. */
type Members = Kin & { statics: Set<string> };

/** What makes a parameter of a constructor a field too: `private`, `readonly`. */
const fieldModifier = (param: Node | null): Node | null => param?.children.find((child) => /^(accessibility_modifier|override_modifier|readonly)$/.test(child?.type ?? '')) ?? null;

const isStaticMember = (member: Node): boolean => member.children.some((child) => child?.type === 'static');

/** Null where the text does not tell all of them: with a base class that has no name, an index signature, a computed name, or a method that says what else `this` is. */
function membersOf(node: Node): Members | null {
  const base = node.namedChildren.find((part) => part?.type === 'class_heritage')?.namedChildren.find((part) => part?.type !== 'implements_clause');
  const of = base ? parentName(base.childForFieldName('value')) : undefined;
  if (of === null) return null;
  const members: Members = { fields: new Set(), statics: new Set(), of: of ? [of] : [] };
  const isHidden = (modifier: Node | null) => modifier?.type === 'accessibility_modifier' && modifier.text !== 'public';
  for (const member of node.childForFieldName('body')?.namedChildren ?? []) {
    if (!member || /^(comment|decorator|class_static_block)$/.test(member.type)) continue;
    const key = member.childForFieldName('name');
    if (key?.type === 'computed_property_name' && /^\[\s*Symbol\./.test(key.text)) continue;
    // `[key: string]: number` has another kind of name.
    if (!/^((private_)?property_identifier|string|number)$/.test(key?.type ?? '') || SAYS_MORE.test(member.childForFieldName('return_type')?.text ?? '')) return null;
    const name = memberName(key!);
    const isStatic = isStaticMember(member);
    members[isStatic ? 'statics' : 'fields'].add(name in (isStatic ? Function : Object).prototype || member.namedChildren.some(isHidden) ? `${name}()` : name);
    // `constructor(readonly total: number)`
    for (const param of name === 'constructor' ? (member.childForFieldName('parameters')?.namedChildren ?? []) : []) {
      const modifier = fieldModifier(param);
      if (modifier) members.fields.add(`${memberName(param!.childForFieldName('pattern')!)}${isHidden(modifier) ? '()' : ''}`);
    }
  }
  return members;
}

/** The classes at the top of the file. Null also for one that is only declared, is in several parts, or is given more from outside: `Object.assign(Cart.prototype, more)`. */
export function classMembers(root: Node): Map<string, Members | null> {
  const found = new Map<string, Members | null>();
  const seen = new Set<string>();
  const given = new Set([...root.text.matchAll(/\bObject\.(?:assign|define\w+)\(\s*([\w$]+)|(?<![\w$]|\bObject\.create\()([\w$]+)\.prototype\b/g)].map(([, whole, values]) => whole ?? values));
  for (const statement of root.namedChildren) {
    const outer = statement?.type === 'export_statement' ? statement.childForFieldName('declaration') : statement?.type === 'expression_statement' ? statement.firstNamedChild : statement;
    const node = outer?.type === 'ambient_declaration' ? outer.firstNamedChild : outer;
    const name = node?.childForFieldName('name')?.text;
    if (!node || !name) continue;
    const isClass = /^(abstract_)?class_declaration$/.test(node.type);
    const isWhole = isClass && node === outer && !seen.has(name) && !given.has(name);
    if (isClass || found.has(name)) found.set(name, isWhole ? membersOf(node) : null);
    seen.add(name);
  }
  return found;
}

/** What is there twice and may be only once. Not so: overloads, interfaces, namespaces and enums, which merge, and a type and a value of one name. */
export function repeated(root: Node): string[] {
  const count = new Map<string, number>();
  const add = (space: string, name: string | undefined): void => {
    if (name) count.set(`${space} ${name}`, (count.get(`${space} ${name}`) ?? 0) + 1);
  };
  const specifiers = (node: Node, type: string, space: string): void => {
    for (const item of node.descendantsOfType(type)) add(space, (item?.childForFieldName('alias') ?? item?.childForFieldName('name'))?.text);
  };
  for (const statement of root.namedChildren) {
    const node = statement?.type === 'export_statement' ? (statement.childForFieldName('declaration') ?? statement) : statement;
    const name = node?.childForFieldName('name')?.text;
    if (node?.type === 'import_statement') {
      specifiers(node, 'import_specifier', 'import');
      add('import', node.namedChildren.find((child) => child?.type === 'import_clause')?.namedChildren.find((child) => child?.type === 'identifier')?.text);
    } else if (node?.type === 'export_statement') specifiers(node, 'export_specifier', 'export');
    else if (/^(generator_)?function_declaration$/.test(node?.type ?? '')) add('value', name);
    else if (node?.type === 'lexical_declaration') {
      for (const item of node.namedChildren) if (item?.childForFieldName('name')?.type === 'identifier') add('value', item.childForFieldName('name')?.text);
    } else if (/^(abstract_)?class_declaration$/.test(node?.type ?? '')) add('value', name), add('type', name);
    else if (node?.type === 'type_alias_declaration') add('type', name);
    const body = /^(interface|type_alias)_declaration$/.test(node?.type ?? '') ? (node?.childForFieldName('body') ?? node?.childForFieldName('value')) : null;
    // By its place too: two interfaces of one name may both have the field.
    if (body && /^(interface_body|object_type)$/.test(body.type)) for (const member of body.namedChildren) if (member?.type === 'property_signature') add(`${body.id}`, `${name}.${member.childForFieldName('name')?.text}`);
  }
  return [...new Set([...count].filter(([, times]) => times > 1).map(([key]) => key.slice(key.indexOf(' ') + 1)))];
}

/** What a name directly in one of these is bound by: patterns, and Python's parameters, targets and imports. */
const BINDS = /_pattern$|^(infer_type|parameters|lambda_parameters|typed_parameter|pattern_list|as_pattern_target|dotted_name|aliased_import|global_statement|nonlocal_statement)$/;

const NAMES = new Set(['identifier', 'type_identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern']);

/** What is around the name of a declaration of the file itself, in no function, class or block. */
const AT_TOP = /^(program|(export|expression)_statement|\w+_declaration|function_signature|internal_module|variable_declarator)$|_pattern$/;

/** `free`: the names a file uses and binds in none of its scopes, its imports aside. One that is bound anywhere is left out, wherever it is used. `declared`: TypeScript's, those it binds at the top. */
export function freeNames(root: Node): { free: string[]; declared: string[] } {
  const used = new Set<string>();
  const bound = new Set<string>();
  const declared = new Set<string>();
  /** The nodes around, innermost last, and for a tuple or a list what it is a part of. Not `node.parent`, which looks for it from the root down. */
  const around: { node: Node; target: Node }[] = [];
  const read = (node: Node, { node: parent, target }: { node: Node; target: Node }): void => {
    // `React.ReactNode` is a type of a global when React is not imported.
    if (/^(import_specifier|import_clause|namespace_import|nested_type_identifier|jsx_namespace_name)$/.test(parent.type)) return;
    // `<label>` is a tag of HTML, whatever is named so.
    if (/^jsx_.*_element$/.test(parent.type) && /^[a-z]/.test(node.text)) return;
    const is = (field: string) => parent.childForFieldName(field)?.id === node.id;
    // `export { a as b }` uses `a`, and with a `from` nothing of this file.
    if (parent.type === 'export_specifier') {
      if (is('name') && !around.at(-3)?.node.childForFieldName('source')) used.add(node.text);
      return;
    }
    // Python: `f(name=1)`, `a.name`.
    if ((parent.type === 'keyword_argument' && is('name')) || is('attribute')) return;
    // Python: `with x as (a, b)`, `def f[T]`.
    const isParameter = parent.type === 'type' && around.at(-2)?.node.type === 'type_parameter' && around.at(-3)?.node.type.endsWith('_definition') === true;
    // `typeof a === 'function'`: the file goes on without it.
    const isAsked = parent.type === 'unary_expression' && parent.childForFieldName('operator')?.text === 'typeof';
    const binds =
      isAsked || isParameter || target.type === 'as_pattern_target' || node.type.endsWith('_pattern') || BINDS.test(parent.type) || is('pattern') || is('parameter') || (is('name') && !parent.type.startsWith('jsx_')) || (/^(for_(in_)?statement|for_in_clause|(augmented_)?assignment)$/.test(parent.type) && is('left'));
    (binds ? bound : used).add(node.text);
    if (binds && around.every((one) => AT_TOP.test(one.node.type))) declared.add(node.text);
  };
  const cursor = root.walk();
  walk: for (;;) {
    const above = around.at(-1);
    if (NAMES.has(cursor.nodeType)) {
      if (above) read(cursor.currentNode, above);
    } else if (cursor.nodeIsNamed) {
      const node = cursor.currentNode;
      if (cursor.gotoFirstChild()) {
        around.push({ node, target: above && /^(tuple|list)$/.test(node.type) ? above.target : node });
        continue;
      }
    }
    for (;;) {
      if (!around.length) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      around.pop();
    }
  }
  cursor.delete();
  return { free: [...used].filter((name) => !bound.has(name)), declared: [...declared] };
}

/** The fields and methods without `?` of an object type, but for those that every object has; null when it has anything else. */
function requiredFields(body: Node | undefined): Set<string> | null {
  if (!body) return null;
  const fields = new Set<string>();
  for (const member of body.namedChildren) {
    if (!member || member.type === 'comment') continue;
    const key = plainKey(member);
    if (key === null) return null;
    if (!member.children.some((child) => child?.type === '?') && !(key in Object.prototype)) fields.add(key);
  }
  return fields;
}

/** A constant typed as a function component: its props are the first type argument of `FC<Props>` or `FunctionComponent<Props>` (#674). */
const COMPONENT_TYPE = /^(React\.)?(FC|FunctionComponent)$/;

/**
 * What each top-level function asks of its callers (#85), and each type of its values (#202). `shapes` is `declaredFields(root)`, with parents.
 * What a function with overloads, or a constant with a type other than a function component (`const parse: Parse = ...`), asks is written there and not in its own parameters.
 * shortcut: overloads, `memo()` and `forwardRef()` are not read; add them if such a component is missed.
 */
export function signatures(root: Node, shapes: Map<string, Kin | null>): Map<string, Signature> {
  const bodies = new Map<string, Node>();
  const functions: [string, Node, Node?][] = [];
  const overloaded = new Set<string>();
  /** The constructors of each class. */
  const classes = new Map<string, (Node | null)[]>();
  const textOf = (type: Node | null | undefined): string => type?.firstNamedChild?.text ?? '';
  const typesOf = (params: (Node | null)[]): Map<string, string> => new Map(params.map((param, i) => [`(${i})`, textOf(param?.childForFieldName('type'))]));
  for (const statement of root.namedChildren) {
    const value = statement?.type === 'export_statement' ? statement.childForFieldName('value') : null;
    // `export default ({ title }: Props) => ...`
    if (value?.type === 'arrow_function' || value?.type === 'function_expression') functions.push(['default', value]);
    const node = statement?.type === 'export_statement' ? statement.childForFieldName('declaration') : statement;
    if (!node) continue;
    const name = node.childForFieldName('name')?.text;
    if (node.type === 'interface_declaration' || node.type === 'type_alias_declaration') {
      const body = node.childForFieldName('body') ?? node.childForFieldName('value');
      if (name && body && shapes.get(name)?.of.length === 0) bodies.set(name, body);
    } else if (node.type === 'function_signature') {
      if (name) overloaded.add(name);
    } else if (node.type === 'function_declaration') {
      if (name) functions.push([name, node]);
    } else if (/^(abstract_)?class_declaration$/.test(node.type)) {
      if (name) classes.set(name, (node.childForFieldName('body')?.namedChildren ?? []).filter((member) => member?.childForFieldName('name')?.text === 'constructor'));
    } else if (node.type === 'lexical_declaration') {
      for (const declarator of node.namedChildren) {
        const id = declarator?.childForFieldName('name');
        const value = declarator?.childForFieldName('value');
        if (id?.type !== 'identifier' || (value?.type !== 'arrow_function' && value?.type !== 'function_expression')) continue;
        const type = declarator?.childForFieldName('type');
        // A constant typed as a function component still says what its props are; any other type on a constant says it instead of the parameters (#674).
        if (type && !COMPONENT_TYPE.test(type.firstNamedChild?.childForFieldName('name')?.text ?? '')) continue;
        functions.push([id.text, value, type ?? undefined]);
      }
    }
  }
  const found = new Map<string, Signature>();
  for (const [name, fn, declared] of functions) {
    if (overloaded.has(name)) continue;
    const list = fn.childForFieldName('parameters')?.namedChildren.filter((child): child is Node => child !== null && child.type !== 'comment' && child.childForFieldName('pattern')?.type !== 'this');
    if (!list) continue;
    const params: string[] = [];
    for (const param of list) {
      const pattern = param.childForFieldName('pattern');
      if (param.type !== 'required_parameter' || param.childForFieldName('value') || !pattern || pattern.type === 'rest_pattern') break;
      params.push(pattern.type === 'identifier' ? pattern.text : `argument ${params.length + 1}`);
    }
    const type = params.length ? list[0]?.childForFieldName('type')?.firstNamedChild : null;
    const ofType = (of: Node | null | undefined) => (of?.type === 'object_type' ? requiredFields(of) : of?.type === 'type_identifier' ? requiredFields(bodies.get(of.text)) : null);
    const props = declared ? ofType(declared.firstNamedChild?.childForFieldName('type_arguments')?.firstNamedChild) : ofType(type);
    const types = typesOf(list).set('()', textOf(fn.childForFieldName('return_type')));
    if (declared) types.set('(0)', textOf(declared.firstNamedChild?.childForFieldName('type_arguments')));
    found.set(name, { params, props, max: list.some((param) => param.childForFieldName('pattern')?.type === 'rest_pattern') ? Infinity : list.length, shape: { required: new Set(), types } });
  }
  for (const [name, makers] of classes) {
    const list = makers.length === 1 ? makers[0]!.childForFieldName('parameters')?.namedChildren.filter((child) => child?.type !== 'comment') : undefined;
    if (list) found.set(name, { params: [], props: null, shape: { required: new Set(), types: typesOf(list) } });
  }
  for (const [name, body] of bodies) {
    const required = requiredFields(body);
    const types = new Map(body.namedChildren.map((member) => [member?.childForFieldName('name')?.text ?? '', member?.childForFieldName('type')?.firstNamedChild?.text ?? '']));
    if (required) found.set(name, { ...(found.get(name) ?? { params: [], props: null }), shape: { required, types } });
  }
  return found;
}

/** What a type is around its first argument, whose fields are the same. */
const SAME_FIELDS = /^(React\.)?(Readonly|Required|Promise|PropsWithChildren)$/;

/**
 * Follow simple annotated bindings, including the element of a typed array
 * in a for-of loop or a direct array callback, and what a pattern or a field of
 * an object type of this file (a component's props) holds. Matching the spelling of a
 * property alone is not enough. An untyped binding shadows an outer one.
 * Returns what is read straight on a call that always runs, by the call: `f` of `require('./a').f`.
 */
export function importedFields(root: Node, imports: ImportInfo[]): Map<number, string> {
  const direct = new Map<number, string>();
  if (imports.length === 0 && !/\b(?:require|import)\b/.test(root.text)) return direct;
  const byName = new Map(imports.map((item) => [item.local, item]));
  /** A value of an import, or of an object type of this file, by what its fields hold. */
  type Binding = { item?: ImportInfo; /** As in `Literal`. */ at?: string[]; fields?: Map<string, Binding | null>; array: boolean };
  const bindings = new Map<string, Binding | null>();
  const scopes: Map<string, Binding | null>[] = [];
  /** In how many scopes under the top of the file each name is bound. */
  const inner = new Map<string, number>();
  /** Every name that something else than an import has, anywhere in the file. */
  const bound = new Set<string>();
  const bind = (id: Node | null, binding: Binding | null) => {
    // The keys and default values of a pattern bind nothing.
    if (id?.type.endsWith('_pattern') && id.type !== 'shorthand_property_identifier_pattern') {
      const part = id.childForFieldName('left') ?? id.childForFieldName('value');
      if (part) bind(part, binding);
      else for (const inner of id.namedChildren) {
        // `const { load = other } = api`: it works without that name of the module.
        const isSpared = binding?.item?.imported === '*' && /assignment_pattern$/.test((inner?.childForFieldName('value') ?? inner)?.type ?? '');
        bind(inner, id.type === 'object_pattern' && inner && !isSpared ? fieldOf(binding, inner.childForFieldName('key') ?? inner.childForFieldName('left') ?? inner) : null);
      }
    }
    if (id?.type !== 'identifier' && id?.type !== 'shorthand_property_identifier_pattern' && id?.type !== 'this') return;
    bound.add(id.text);
    const scope = scopes.at(-1)!;
    if (!scope.has(id.text)) {
      scope.set(id.text, bindings.get(id.text) ?? null);
      if (scopes.length > 1) inner.set(id.text, (inner.get(id.text) ?? 0) + 1);
    }
    bindings.set(id.text, binding);
    values.clear();
  };
  /** Reads a field: what it holds, when the type is written in this file. */
  const fieldOf = (of: Binding | null, key: Node | null): Binding | null => {
    if (!of || of.array || !/^((shorthand_)?property_identifier(_pattern)?|string_fragment)$/.test(key?.type ?? '')) return null;
    if (of.item && of.at) (of.item.literals ??= []).push({ at: of.at, gives: [key!.text], part: true });
    else if (of.item) (of.item.fields ??= []).push(key!.text);
    return of.fields?.get(key!.text) ?? null;
  };
  /** One of a list. Whether what a call gives is one is looked up where the function is. */
  const elementOf = (list: Binding | null): Binding | null => (list?.array ? { ...list, array: false } : list?.at ? { ...list, at: [...list.at, '[]'] } : null);
  const imported = (name: Node | null | undefined): ImportInfo | undefined => (name?.type === 'identifier' && !inner.get(name.text) ? byName.get(name.text) : undefined);
  /** What `valueOf` said since a name was last bound: of `a.b.c.d` each part is asked for all that is before it. */
  const values = new Map<number, Binding | null>();
  /** `doc`, `props.doc`, without counting it as read. */
  const valueOf = (node: Node | null | undefined): Binding | null => {
    if (node?.type === 'identifier' || node?.type === 'this') return bindings.get(node.text) ?? null;
    if (node?.type === 'new_expression') {
      const item = byName.get(node.childForFieldName('constructor')?.text ?? '');
      return item && item.imported !== '*' ? { item, array: false } : null;
    }
    if (!node || !/^(await|non_null|member|call)_expression$/.test(node.type)) return null;
    const known = values.get(node.id);
    if (known !== undefined) return known;
    let value: Binding | null = null;
    if (node.type === 'call_expression') {
      const callee = node.childForFieldName('function');
      if (callee?.type === 'member_expression' && /^(filter|slice|sort|toSorted|reverse|toReversed)$/.test(callee.childForFieldName('property')?.text ?? '')) {
        const element = elementOf(valueOf(callee.childForFieldName('object')));
        value = element && { ...element, array: true };
      }
      // At the top of the file `const { f } = require('./a')` is the import itself.
      const item = imported(callee);
      if (item && item.imported !== '*') value = { item, at: ['()'], array: false };
    } else {
      const member = node.type === 'member_expression';
      const of = valueOf(member ? node.childForFieldName('object') : node.firstNamedChild);
      value = member ? (!of?.array && of?.fields?.get(node.childForFieldName('property')?.text ?? '')) || null : of;
    }
    values.set(node.id, value);
    return value;
  };
  /** From `cart instanceof Order`, `'vat' in cart` or `isOrder(cart)` on, a value may have what its own type has not. */
  const narrow = (node: Node | null | undefined): void => {
    const of = valueOf(node);
    // A module has the names that it has.
    if (!of || of.item?.imported === '*') return;
    while (node?.type === 'member_expression') node = node.childForFieldName('object');
    bind(node ?? null, null);
  };
  /** What `this` is in each member of a class of this file, by its node. */
  const selves = new Map<number, Binding>();
  /** What a callback is called with, by its node and then by that of its first parameter: "rows.map(row => ...)" and "rows.map((row) => ...)". */
  const elements = new Map<number, Binding>();
  /** The object types of this file, each read when it is first named: one may hold another, or itself. */
  const own = new Map<string, Node[]>();
  for (const statement of root.namedChildren) {
    const node = statement?.type === 'export_statement' ? statement.childForFieldName('declaration') : statement;
    const name = /^(interface|type_alias)_declaration$/.test(node?.type ?? '') ? node?.childForFieldName('name')?.text : undefined;
    const body = node?.childForFieldName('body') ?? node?.childForFieldName('value');
    if (!name || !body) continue;
    if (!own.has(name)) own.set(name, []);
    for (const part of body.type === 'intersection_type' ? body.namedChildren : [body]) if (part) own.get(name)!.push(part);
  }
  const known = new Map<string, Binding>();
  const fieldsIn = (bodies: Node[], fields: Map<string, Binding | null>): Binding => {
    for (const member of bodies.flatMap((body) => (/^(interface_body|object_type)$/.test(body.type) ? body.namedChildren : []))) {
      if (member?.type === 'property_signature') fields.set(member.childForFieldName('name')?.text ?? '', typeOf(member.childForFieldName('type')));
    }
    return { fields, array: false };
  };
  /** `T`, `T[]`, `T | null` or `Promise<T>` of an import or of an object type of this file. */
  const typeOf = (type: Node | null | undefined): Binding | null => {
    if (type?.type === 'type_annotation' || type?.type === 'readonly_type' || type?.type === 'parenthesized_type') return typeOf(type.firstNamedChild);
    if (type?.type === 'object_type') return fieldsIn([type], new Map());
    if (type?.type === 'union_type') {
      const parts = type.namedChildren.filter((part) => !/^(null|undefined)$/.test(part?.text ?? ''));
      return parts.length === 1 ? typeOf(parts[0]) : null;
    }
    const array = type?.type === 'array_type';
    const name = type?.type === 'generic_type' ? (type.childForFieldName('name')?.text ?? '') : '';
    if (array || /^(Readonly)?Array$/.test(name)) {
      const one = typeOf(array ? type?.firstNamedChild : type?.childForFieldName('type_arguments')?.firstNamedChild);
      return one && !one.array ? { ...one, array: true } : null;
    }
    if (SAME_FIELDS.test(name)) return typeOf(type?.childForFieldName('type_arguments')?.firstNamedChild);
    if (type?.type !== 'type_identifier') return null;
    const item = byName.get(type.text);
    if (item) return { item, array: false };
    if (!known.has(type.text) && own.has(type.text)) {
      const fields = new Map<string, Binding | null>();
      known.set(type.text, { fields, array: false });
      fieldsIn(own.get(type.text)!, fields);
    }
    return known.get(type.text) ?? null;
  };
  /** What a value written out gives, and those written inside it, down to where a spread or a computed key hides something. */
  const written = (value: Node | null | undefined, item: ImportInfo, at: string[] = []): void => {
    if (value?.type === 'parenthesized_expression') written(value.firstNamedChild, item, at);
    else if (value?.type === 'array') for (const element of value.namedChildren) written(element, item, [...at, '[]']);
    else if (value?.type === 'object') {
      const gives: string[] = [];
      let whole = true;
      for (const member of value.namedChildren) {
        if (!member || member.type === 'comment') continue;
        const key = member.type === 'shorthand_property_identifier' ? member : (member.childForFieldName('key') ?? (member.type === 'method_definition' ? member.childForFieldName('name') : null));
        const name = key && /^(shorthand_property_identifier|property_identifier|string)$/.test(key.type) ? memberName(key) : null;
        if (name === null) whole = false;
        else gives.push(name), written(member.childForFieldName('value'), item, [...at, name]);
      }
      if (whole) (item.literals ??= []).push({ at, gives });
    }
  };
  /** Of an array only what is in a literal array is a value of the type. */
  const checked = (value: Node | null, type: Binding | null | undefined): void => {
    if (!type?.item) return;
    if (type.array && value?.type === 'array') for (const element of value.namedChildren) written(element, type.item);
    else if (!type.array) written(value, type.item);
  };
  /** What the function around each scope returns, where it says so. */
  const returns: (Binding | null)[] = [];
  /** Of `const api = require('./api')`: `api` when it is given another value, `api.name` when the code works without it. */
  const unsure = new Set<string>();
  /** What `import * as api` brings: followed as `const api = require('./api')` is, where nothing else in the file has the name. */
  const stars = new Set<ImportInfo>();
  /** The modules of `import('./a').then(...)` that no other import of the file names: only the names read on them are an import. */
  const modules: ImportInfo[] = [];
  /** The whole module that `import('./a')` gives, as `import * as a` binds it. */
  const moduleOf = (from: string): ImportInfo => {
    const local = `import ${from}`;
    let item = byName.get(local);
    if (!item) {
      item = { local, imported: '*', from };
      byName.set(local, item);
      modules.push(item);
    }
    return item;
  };
  /** What `spared` gave, by its node: the expression around it comes first. */
  const without = new Set<number>();
  /** How deep the outermost node around is that may not run. */
  let maybe = 0;
  /** Whether the element just begun has something between its tags. */
  let filled = false;
  const cursor = root.walk();
  let depth = 0;
  const scoped = new Set(['program', 'statement_block', 'catch_clause', 'function_declaration', 'function_expression', 'generator_function_declaration', 'generator_function', 'arrow_function', 'method_definition', 'public_field_definition', 'class_static_block', 'for_in_statement', 'function_type', 'constructor_type', 'function_signature', 'method_signature', 'abstract_method_signature', 'call_signature', 'construct_signature']);
  walk: for (;;) {
    const kind = cursor.nodeType;
    if (depth && !maybe && !ALWAYS.test(kind)) maybe = depth;
    const part = SPARES.has(kind) ? spared(cursor.currentNode) : null;
    if (part) without.add(part.id);
    if (scoped.has(kind)) {
      scopes.push(new Map());
      returns.push(/^(function|arrow|method|generator)_/.test(kind) ? typeOf(cursor.currentNode.childForFieldName('return_type')) : (returns.at(-1) ?? null));
      // In a function, and in a method of an object, `this` is another.
      if (OWN_THIS.test(kind)) {
        scopes.at(-1)!.set('this', bindings.get('this') ?? null);
        bindings.set('this', selves.get(cursor.currentNode.id) ?? null);
      }
    }
    if (kind === 'required_parameter' || kind === 'optional_parameter' || kind === 'variable_declarator') {
      const node = cursor.currentNode;
      const type = node.childForFieldName('type');
      const binding = typeOf(type);
      const inferred = !type && kind === 'required_parameter' ? elements.get(node.id) : null;
      const value = node.childForFieldName('value');
      const whole = scopes.length === 1 ? byName.get(node.childForFieldName('name')?.text ?? '') : undefined;
      bind(node.childForFieldName('pattern') ?? node.childForFieldName('name'), whole?.imported === '*' ? { item: whole, array: false } : binding ?? inferred ?? (type || kind !== 'variable_declarator' ? null : valueOf(value)));
      // `const [docs, setDocs] = useState<Doc[]>([])`
      if (/^(React\.)?useState$/.test(value?.childForFieldName('function')?.text ?? '')) bind(node.childForFieldName('name')?.firstNamedChild ?? null, typeOf(value?.childForFieldName('type_arguments')?.firstNamedChild));
      checked(value, binding);
    } else if (kind === 'program') {
      // `const api = require('./api')`: known in the functions above it too.
      for (const item of cursor.currentNode.namedChildren.flatMap((child) => (/^(lexical|variable)_declaration$/.test(child?.type ?? '') ? child!.namedChildren : []))) {
        const name = item?.childForFieldName('name') ?? null;
        const whole = byName.get(name?.text ?? '');
        if (whole?.imported === '*') bind(name, { item: whole, array: false });
      }
      for (const item of imports) if (item.imported === '*' && !bindings.has(item.local)) stars.add(item), bindings.set(item.local, { item, array: false });
    } else if (kind === 'statement_block') {
      // Known in the whole block, before it too.
      for (const child of cursor.currentNode.namedChildren) {
        for (const item of child?.type === 'lexical_declaration' ? child.namedChildren : child?.type.endsWith('function_declaration') ? [child] : []) bind(item?.childForFieldName('name') ?? null, null);
      }
    } else if (kind === 'class_body') {
      const fields = new Map<string, Binding | null>();
      for (const member of cursor.currentNode.namedChildren) {
        if (!member || isStaticMember(member)) continue;
        selves.set(member.id, { fields, array: false });
        const params = member.childForFieldName('name')?.text === 'constructor' ? member.childForFieldName('parameters')?.namedChildren.filter(fieldModifier) : null;
        for (const field of params ?? (member.type === 'public_field_definition' ? [member] : [])) {
          const [type, value] = [field?.childForFieldName('type'), field?.childForFieldName('value')];
          fields.set((field?.childForFieldName('name') ?? field?.childForFieldName('pattern'))?.text ?? '', type ? typeOf(type) : value?.type === 'new_expression' ? valueOf(value) : null);
        }
      }
    } else if (kind === 'catch_clause') {
      bind(cursor.currentNode.childForFieldName('parameter'), null);
    } else if (kind === 'return_statement') {
      checked(cursor.currentNode.firstNamedChild, returns.at(-1));
    } else if (kind === 'arrow_function') {
      const arrow = cursor.currentNode;
      const parameter = arrow.childForFieldName('parameter');
      const given = elements.get(arrow.id);
      const first = given && arrow.childForFieldName('parameters')?.firstNamedChild;
      if (parameter) bind(parameter, given ?? null);
      else if (first) elements.set(first.id, given);
      checked(arrow.childForFieldName('body'), returns.at(-1));
    } else if (kind === 'for_in_statement') {
      const node = cursor.currentNode;
      const list = node.childForFieldName('operator')?.text === 'of' ? valueOf(node.childForFieldName('right')) : null;
      bind(node.childForFieldName('left'), elementOf(list));
    } else if (kind === 'member_expression') {
      const node = cursor.currentNode;
      const [object, property] = [node.childForFieldName('object'), node.childForFieldName('property')];
      const of = valueOf(object);
      fieldOf(of, property);
      const whole = !of && object?.type === 'identifier' ? byName.get(object.text) : undefined;
      const needed = () => !without.has(node.id) && !isChained(node);
      if (whole && property) {
        (whole.members ??= []).push(property.text);
        if (!needed()) (whole.spared ??= []).push(property.text);
      }
      if (of?.item?.imported === '*' && !needed()) unsure.add(`${of.item.local}.${property?.text}`);
      let target = object;
      let isAwaited = false;
      while (target?.type === 'parenthesized_expression') target = target.firstNamedChild;
      if (target?.type === 'await_expression') {
        isAwaited = true;
        target = target.firstNamedChild;
        while (target?.type === 'parenthesized_expression') target = target.firstNamedChild;
      }
      const isImport = target?.type === 'call_expression' && target.childForFieldName('function')?.type === 'import';
      if (property && needed() && (isImport ? (isAwaited || inType(node)) : (!maybe && object?.type === 'call_expression'))) {
        direct.set(target!.id, property.text);
      }
    } else if (kind === 'lookup_type') {
      // `Cart['total']`
      const [type, key] = cursor.currentNode.namedChildren;
      fieldOf(typeOf(type), key?.firstNamedChild?.firstNamedChild ?? null);
    } else if (kind === 'nested_type_identifier' || kind === 'nested_identifier') {
      // `api.Options`, and the `api.ui` of `api.ui.Props`.
      const node = cursor.currentNode;
      const [object, property] = [node.childForFieldName('module') ?? node.childForFieldName('object'), node.childForFieldName('name') ?? node.childForFieldName('property')];
      const whole = object?.type === 'identifier' ? byName.get(object.text) : undefined;
      if (whole && property) (whole.imported === '*' ? (whole.fields ??= []) : (whole.members ??= [])).push(property.text);
    } else if (kind === 'binary_expression') {
      const [left, operator, right] = ['left', 'operator', 'right'].map((field) => cursor.currentNode.childForFieldName(field));
      const item = operator?.type === 'in' && left?.type === 'string' && right?.type === 'identifier' ? (bindings.get(right.text)?.item ?? byName.get(right.text)) : null;
      if (item) unsure.add(`${item.local}.${left!.text.slice(1, -1)}`), (item.spared ??= []).push(left!.text.slice(1, -1));
      if (operator?.type === 'instanceof' || operator?.type === 'in') narrow(operator.type === 'in' ? right : left);
    } else if (kind === 'assignment_expression') {
      const left = cursor.currentNode.childForFieldName('left');
      const item = left?.type === 'identifier' ? bindings.get(left.text)?.item : null;
      if (item) unsure.add(item.local);
    } else if (NAMED.has(kind)) {
      const name = cursor.currentNode.childForFieldName('name') ?? cursor.currentNode.firstNamedChild;
      if (/identifier$/.test(name?.type ?? '')) bound.add(name!.text);
    } else if (kind === 'jsx_element') filled = cursor.currentNode.namedChildCount > 2;
    else if (kind === 'jsx_self_closing_element' || kind === 'jsx_opening_element' || kind === 'call_expression' || kind === 'new_expression') {
      // How an imported function is used: what its signature is checked against (#85).
      const node = cursor.currentNode;
      const callee = node.childForFieldName('name') ?? node.childForFieldName('function') ?? node.childForFieldName('constructor');
      const item = imported(callee);
      const args = node.childForFieldName('arguments');
      const arrow = args?.type === 'arguments' ? args.firstNamedChild : null;
      const method = callee?.childForFieldName('property')?.text ?? '';
      const slots = /^(map|filter|find|some|every|forEach|flatMap)$/.test(method) ? [0] : /^(sort|toSorted)$/.test(method) ? [0, 1] : method === 'reduce' ? [1] : null;
      if (slots && arrow?.type === 'arrow_function') {
        const element = elementOf(valueOf(callee?.childForFieldName('object')));
        if (element) {
          const params = arrow.childForFieldName('parameters')?.namedChildren.filter((child) => child && child.type !== 'comment');
          if (params) {
            for (const index of slots) if (params[index]?.type === 'required_parameter') elements.set(params[index]!.id, element);
          } else if (slots.includes(0)) elements.set(arrow.id, element);
        }
      }
      // `import('./a').then((m) => m.f)`: the callback is called with the module, as `const { f } = await import('./a')` is.
      const then = (args?.namedChildren ?? []).find((child) => child && child.type !== 'comment');
      const from = method === 'then' ? literalImport(callee?.childForFieldName('object')) : null;
      if (from && /^(arrow_function|function_expression)$/.test(then?.type ?? '')) {
        const whole = moduleOf(from);
        const parameter = then!.childForFieldName('parameter');
        const first = then!.childForFieldName('parameters')?.namedChildren.find((child) => child && child.type !== 'comment');
        if (parameter) elements.set(then!.id, { item: whole, array: false });
        else if (first) elements.set(first.id, { item: whole, array: false });
      }
      const known = args?.namedChildren.filter(valueOf);
      const check = (callee?.childForFieldName('property') ?? callee)?.text ?? '';
      if (known?.length && check !== 'isArray' && (/^((is|has)[A-Z]|assert)/.test(check) || decides(node))) known.forEach(narrow);
      const given = (args || kind === 'call_expression' ? (args?.type === 'arguments' ? args.namedChildren : null) : node.childrenForFieldName('attribute'))?.filter((child) => child?.type !== 'comment');
      if (item && given && !given.some((child) => child?.type === 'jsx_expression' || child?.type === 'spread_element')) {
        if (kind === 'call_expression') (item.calls ??= []).push(given.length);
        if (args) given.forEach((value, i) => written(value, item, [`(${i})`]));
        // What stands between the tags is the `children` prop.
        else if (kind !== 'new_expression') {
          const props = given.map((child) => (child?.firstNamedChild ? memberName(child.firstNamedChild) : ''));
          (item.jsx ??= []).push([...props, ...(filled && kind === 'jsx_opening_element' ? ['children'] : [])]);
          // Its type need not have a `key`, a `ref` or a name with a `-`.
          const gives = props.filter((name) => !/^(key|ref|children|)$|-/.test(name));
          if (gives.length) (item.literals ??= []).push({ at: ['(0)'], gives, part: true });
        }
      }
    }
    if (cursor.gotoFirstChild()) {
      depth++;
      continue;
    }
    for (;;) {
      if (scoped.has(cursor.nodeType)) {
        for (const [id, previous] of scopes.pop()!) {
          bindings.set(id, previous);
          if (scopes.length) inner.set(id, inner.get(id)! - 1);
        }
        values.clear();
        returns.pop();
      }
      if (maybe === depth) maybe = 0;
      if (depth === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      depth--;
    }
  }
  cursor.delete();
  for (const item of imports) {
    if (!bound.has(item.local)) continue;
    delete item.members;
    if (item.imported !== '*') delete item.fields;
  }
  for (const { local } of stars) if (bound.has(local)) unsure.add(local);
  const supplied = new Set([...root.text.matchAll(SUPPLIED)].map(([, from]) => from));
  for (const item of supplied.size ? [...imports, ...modules] : []) if (supplied.has(item.from)) unsure.add(item.local), (item.spared = item.members);
  for (const { local, from, fields } of [...imports, ...modules].filter((item) => item.imported === '*' && !unsure.has(item.local))) {
    // No identifier has a space: what a `require()` or `import()` of the whole module is called stays apart from its names.
    for (const name of new Set(fields)) if (!unsure.has(`${local}.${name}`)) imports.push({ local: local.includes(' ') ? `import ${from} ${name}` : local, imported: name, from });
  }
  return direct;
}

/** A module that the file itself gives names: `vi.mock('./api', () => ({ load }))`, `declare module './api' { ... }`. */
const SUPPLIED = /\b(?:declare\s+module|(?:vi|jest)\.(?:doMock|mock|unstable_mockModule)\((?:\s*import\()?)\s*['"]([^'"\n]+)['"]\)?\s*[,{]/g;

/** The part of an expression that the code works without: it asks if that is there (`if (api.f)`, `api.f && ...`, `typeof api.f`, `api.f !== undefined`, `api.f?.()`), or sets it. */
function spared(node: Node): Node | null {
  if (/^(call|member|subscript)_expression$/.test(node.type)) {
    const on = node.childForFieldName('function') ?? node.childForFieldName('object');
    return on?.type === 'member_expression' && isChained(node) ? on : null;
  }
  if (node.type === 'binary_expression' && !/^(&&|\|\||\?\?)$/.test(node.childForFieldName('operator')?.text ?? '') && !/^(undefined|null)$/.test(node.childForFieldName('right')?.type ?? '')) return null;
  return node.childForFieldName('left') ?? node.childForFieldName('condition') ?? node.childForFieldName('argument') ?? node.firstNamedChild;
}

/** Whether `node` is in a TypeScript type position (not a runtime expression). */
function inType(node: Node): boolean {
  for (let up = node.parent, child = node; up; child = up, up = up.parent) {
    if (up.type === 'type_query' || up.type === 'type_annotation' || up.type === 'type_predicate_annotation' || up.type === 'asserts_annotation' || up.type === 'type_arguments' || up.type === 'constraint' || up.type === 'default_type' || up.type === 'implements_clause') return true;
    if (up.type === 'type_alias_declaration') return up.childForFieldName('value')?.id === child.id;
    if (up.type === 'as_expression' || up.type === 'satisfies_expression') {
      return up.namedChildren.filter((part) => part && part.type !== 'comment').at(-1)?.id === child.id;
    }
    if (!/(?:_type|type_)/.test(up.type) && up.type !== 'asserts') return false;
  }
  return false;
}
const isChained = (node: Node): boolean => node.children.some((child) => child?.type === '?.' || child?.type === 'optional_chain');

/** The module of `import('./a')` with a literal path and nothing else: the object of a `.then`. */
function literalImport(node: Node | null | undefined): string | null {
  if (node?.type !== 'call_expression' || node.childForFieldName('function')?.type !== 'import') return null;
  const parts = (node.childForFieldName('arguments')?.namedChildren ?? []).filter((child) => child && child.type !== 'comment');
  const [argument, more] = parts;
  if (argument?.type !== 'string' || more) return null;
  return (argument.namedChildren.find((child) => child?.type === 'string_fragment')?.text ?? argument.text.slice(1, -1)) || null;
}
const SPARES = new Set(['call_expression', 'member_expression', 'subscript_expression', 'binary_expression', 'ternary_expression', 'unary_expression', 'parenthesized_expression', 'assignment_expression']);

/** Whether what runs hangs on the answer of this call: a check may have any name. */
const decides = (node: Node): boolean => {
  const up = node.parent;
  return !!up && (up.childForFieldName('condition')?.id === node.id || /^(&&|\|\|)$/.test(up.childForFieldName('operator')?.text ?? '') || (/^(parenthesized|unary)_expression$/.test(up.type) && decides(up)));
};

/** What has a `this` of its own. */
const OWN_THIS = /^((generator_)?function(_declaration|_expression)?|(method|public_field)_definition|class_static_block)$/;

/** What has a name of its own that `importedFields` binds to nothing. */
const NAMED = new Set(['class_declaration', 'abstract_class_declaration', 'class', 'enum_declaration', 'internal_module', 'module', 'function_expression', 'generator_function', 'import_alias', 'type_alias_declaration', 'interface_declaration', 'type_parameter', 'infer_type']);

/** Where code always runs when its file is loaded: not in a function, a branch or a `try`. */
const ALWAYS = /^((member|call|new|assignment)_expression|arguments|object|pair|array|variable_declarator|(lexical|variable)_declaration|expression_statement)$/;

/** Whether `value` is a function of the file that it exports and otherwise only calls: then it has no name that `exports.name =` does not give it. */
function isOnlyCalled(root: Node, value: Node | null | undefined): boolean {
  const name = value?.text;
  if (value?.type !== 'identifier' || !root.namedChildren.some((node) => /^(generator_)?function_declaration$/.test(node?.type ?? '') && node!.childForFieldName('name')?.text === name)) return false;
  const text = root.text;
  // Its declaration has a `(` after it, as a call has: what is left is the export.
  return root.descendantsOfType(['identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern']).filter((node) => node?.text === name && !/^\s*\(/.test(text.slice(node!.endIndex, node!.endIndex + 20))).length === 1;
}

/**
 * What a CommonJS file gives: every `exports.name` in it and the keys of `module.exports = { name }`.
 * With `*` when anything else is done with `exports` or `module`: more names may come from there.
 */
export function commonNames(root: Node): Set<string> {
  const names = new Set<string>();
  /** The `module` and `exports` that what is around them, which comes first, accounts for. */
  const known = new Set<number>();
  /** What else than an object is exported whole. */
  const whole: (Node | null | undefined)[] = [];
  const is = (node: Node | null, name: string) => node?.type === 'identifier' && node.text === name;
  const isExports = (node: Node | null) => is(node, 'exports') || (node?.type === 'member_expression' && is(node.childForFieldName('object'), 'module') && node.childForFieldName('property')?.text === 'exports');
  for (const node of root.descendantsOfType(['expression_statement', 'member_expression', 'binary_expression', 'identifier', 'shorthand_property_identifier'])) {
    if (node?.type === 'expression_statement') {
      // `exports = module.exports = { name }`
      const all = node.firstNamedChild;
      let value = all;
      for (let left = value?.childForFieldName('left'); value?.type === 'assignment_expression' && left && isExports(left); left = value?.childForFieldName('left')) {
        known.add(left.id);
        value = value.childForFieldName('right');
      }
      if (value === all) continue;
      while (value?.type === 'assignment_expression') value = value.childForFieldName('right');
      if (value?.type !== 'object') whole.push(value);
      for (const member of value?.type === 'object' ? value.namedChildren : []) {
        const key = member?.childForFieldName('key') ?? member?.childForFieldName('name') ?? member;
        if (member?.type !== 'comment') names.add(/^(shorthand_property_identifier|property_identifier|string)$/.test(key?.type ?? '') ? key!.text.replace(/^(["'])(.*)\1$/, '$2') : '*');
      }
    } else if (node?.type === 'member_expression') {
      const object = node.childForFieldName('object')!;
      const property = node.childForFieldName('property')?.text ?? '*';
      if (isExports(object)) names.add(property);
      // `module.parent`
      if (isExports(object) || (is(object, 'module') && (property !== 'exports' || known.has(node.id)))) known.add(object.id);
    } else if (node?.type === 'binary_expression') {
      // `require.main === module`
      for (const side of [node.childForFieldName('left'), node.childForFieldName('right')]) if (is(side, 'module')) known.add(side!.id);
    } else if (node && !known.has(node.id) && /^(module|exports)$/.test(node.text)) names.add('*');
  }
  if (whole.length > 1 || (whole.length && !isOnlyCalled(root, whole[0]))) names.add('*');
  // Every object has `toString`, whoever writes it, and every function `call`.
  for (const name of names) if (name in (whole.length ? Function.prototype : {})) names.delete(name);
  return names;
}

// ---- Python ----------------------------------------------------------------------------------

const children = (node: Node | null | undefined): Node[] => (node?.namedChildren ?? []).filter((child): child is Node => child !== null && child.type !== 'comment' && child.type !== 'line_continuation');

/** Whether an `extra` configuration value forbids or ignores unknown fields (so no unstated names exist). */
const isClosedExtra = (value: Node | null | undefined): boolean => {
  if (!value) return false;
  if (value.type === 'string') return /^(["'])(forbid|ignore)\1$/.test(value.text);
  if (value.type === 'attribute') return /^(?:[A-Za-z_]\w*\.)*Extra\.(forbid|ignore)$/.test(value.text);
  return false;
};

/** Whether a `model_config` value may add or rename fields (`extra` other than forbid/ignore, `alias_generator`, or anything not read literally). */
function hasModelConfig(value: Node | null): boolean {
  if (!value) return true;
  if (value.type === 'call') {
    const callee = value.childForFieldName('function')?.text ?? '';
    const args = value.childForFieldName('arguments');
    if (!/(^|\.)ConfigDict$|^dict$/.test(callee) || args?.type !== 'argument_list') return true;
    return children(args).some((arg) => {
      if (arg.type !== 'keyword_argument') return true;
      const name = arg.childForFieldName('name')?.text ?? '';
      return name === 'alias_generator' || (name === 'extra' && !isClosedExtra(arg.childForFieldName('value')));
    });
  }
  if (value.type === 'dictionary') {
    return children(value).some((entry) => {
      if (entry.type !== 'pair' || entry.childForFieldName('key')?.type !== 'string') return true;
      const key = entry.childForFieldName('key')!.text.replace(/^(["'])(.*)\1$/, '$2');
      return key === 'alias_generator' || (key === 'extra' && !isClosedExtra(entry.childForFieldName('value')));
    });
  }
  return true;
}

/** Whether a nested `class Config:` may add or rename fields. */
function hasModelConfigClass(definition: Node): boolean {
  const body = definition.childForFieldName('body');
  if (!body || children(definition.childForFieldName('superclasses')).length) return true;
  for (const statement of children(body)) {
    const inner = statement.type === 'expression_statement' ? children(statement)[0] : statement;
    if (inner?.type === 'assignment') {
      const left = inner.childForFieldName('left');
      if (left?.type !== 'identifier' || /^(alias_generator|fields)$/.test(left.text)) return true;
      if (left.text === 'extra' && !isClosedExtra(inner.childForFieldName('right'))) return true;
    } else if (inner?.type !== 'string' && inner?.type !== 'pass_statement') return true;
  }
  return false;
}

/** Whether a field annotation or value gives the field another name (`alias`, `validation_alias`, `serialization_alias`). */
const hasFieldAlias = (node: Node | null): boolean =>
  node?.descendantsOfType('keyword_argument').some((arg) => /^(validation_|serialization_)?alias$/.test(arg?.childForFieldName('name')?.text ?? '')) ?? false;

/**
 * The annotated attributes of a class whose shape its body tells in full; null for any other. What else it has
 * (methods, properties, plain attributes) is there as `name()`: a field may live on as one.
 */
export function pythonFields(definition: Node, decorators: Node[], isEnum = false, isModel = false, isPlain = false): Set<string> | null {
  const body = definition.childForFieldName('body');
  if (!body || (!isEnum && !isModel && children(definition.childForFieldName('superclasses')).length)) return null;
  if (!decorators.every((item) => /^@\s*(dataclasses\.)?dataclass\s*(\(|$)/.test(item.text))) return null;
  // Attributes made by hand: any name may exist.
  if ((isPlain ? /__(new|getattr|getattribute|setattr|dict|slots)__|__class__\s*=[^=]|\b(setattr|vars|update_wrapper)\(/ : /__(init|new|getattr|getattribute|setattr|dict)__|\bsetattr\(/).test(body.text)) return null;
  const fields = new Set<string>();
  let annotated = false;
  for (const statement of children(body)) {
    const node = statement.type === 'decorated_definition' ? statement.childForFieldName('definition') : statement;
    const inner = node?.type === 'expression_statement' ? children(node)[0] : node;
    if (inner?.type === 'assignment') {
      const left = inner.childForFieldName('left');
      if (left?.type !== 'identifier' || inner.childForFieldName('right')?.type === 'assignment') return null;
      if (isModel) {
        if (left.text === 'model_config') {
          if (hasModelConfig(inner.childForFieldName('right'))) return null;
          fields.add('model_config()');
          continue;
        }
        if (hasFieldAlias(inner.childForFieldName('type')) || hasFieldAlias(inner.childForFieldName('right'))) return null;
      }
      const field = inner.childForFieldName('type') !== null;
      annotated ||= field;
      fields.add(field ? left.text : `${left.text}()`);
    } else if (inner?.type === 'function_definition' || inner?.type === 'class_definition') {
      if (isModel && inner.type === 'class_definition' && inner.childForFieldName('name')?.text === 'Config' && hasModelConfigClass(inner)) return null;
      fields.add(`${inner.childForFieldName('name')?.text}()`);
      for (const item of inner.descendantsOfType('assignment')) {
        const set = /^self\.(\w+)$/.exec(item?.childForFieldName('left')?.text ?? '');
        if (set) fields.add(`${set[1]}()`);
      }
    } else if (inner?.type !== 'string' && inner?.type !== 'pass_statement') return null;
  }
  return annotated || isEnum || isPlain ? fields : null;
}

/** What `str` and `int` have. shortcut: also left out of an enum that is made on neither, tell them apart when a member named `title` or `count` is missed. */
const PYTHON_VALUE = new Set(
  'as_integer_ratio bit_count bit_length capitalize casefold center conjugate count denominator encode endswith expandtabs find format format_map from_bytes imag index is_integer isalnum isalpha isascii isdecimal isdigit isidentifier islower isnumeric isprintable isspace istitle isupper join ljust lower lstrip maketrans numerator partition real removeprefix removesuffix replace rfind rindex rjust rpartition rsplit rstrip split splitlines startswith strip swapcase title to_bytes translate upper zfill'.split(' '),
);

/** The members and methods of an `Enum` whose bases add no others; null when its body may. Without the names that are there also when the body does not give them. */
export function pythonEnum(definition: Node): Set<string> | null {
  const names = pythonFields(definition, [], true);
  return names && new Set([...names].map((name) => name.replace('()', '')).filter((name) => !name.startsWith('_') && !PYTHON_VALUE.has(name)));
}

/** Every name that a class made on no other has, itself or its values, and as `name?` each that it uses on `self`; null when its body does not tell. */
export function pythonMembers(definition: Node): Set<string> | null {
  const names = pythonFields(definition, [], false, false, true);
  return names && new Set([...[...names].map((name) => name.replace('()', '')), ...[...definition.text.matchAll(/\bself\.([\p{L}\p{N}_]+)/gu)].map(([, name]) => `${name}?`)]);
}

/** The parameters of a function, of a method without `self`; null when `*args` or `**kwargs` take what is given, or part of them cannot be read. */
export function pythonSignature(definition: Node, isMethod = false): Signature | null {
  const args: NonNullable<Signature['args']> = [];
  let by: 'name' | undefined;
  for (const param of children(definition.childForFieldName('parameters'))) {
    const name = param.childForFieldName('name') ?? (param.type === 'typed_parameter' ? param.firstNamedChild : param);
    if (param.type === 'positional_separator') for (const arg of args) arg.by = 'place';
    else if (param.type === 'keyword_separator') by = 'name';
    else if (name?.type !== 'identifier') return null;
    else args.push({ name: name.text, needed: !param.childForFieldName('value'), ...(by && { by }) });
  }
  if (isMethod) args.shift();
  return { params: args.filter((arg) => arg.needed && arg.by !== 'name').map((arg) => arg.name), props: null, args };
}

/** What a call of a class asks for: what its own `__init__` takes. Null when a base gives it that, or something else may take the call. */
export function pythonConstructor(definition: Node): Signature | null {
  const bases = children(definition.childForFieldName('superclasses'));
  // `Status(1)` looks a member up, and a metaclass may answer the call itself.
  if (bases.some((base) => /(Enum|Flag)$/.test(base.text) || (base.type === 'keyword_argument' && !/=\s*(abc\.)?ABCMeta$/.test(base.text)))) return null;
  const made: Node[] = [];
  for (const statement of children(definition.childForFieldName('body'))) {
    const method = statement.type === 'function_definition' ? statement.childForFieldName('name')?.text : undefined;
    if (method === '__init__') made.push(statement);
    // Not the one that a docstring shows.
    else if (method ? method === '__new__' : statement.type !== 'class_definition' && statement.firstNamedChild?.type !== 'string' && /\bdef\s+__(init|new)__|\b__(init|new)__\s*=/.test(statement.text)) return null;
  }
  if (made.length === 1) return pythonSignature(made[0]!, true);
  return made.length || bases.length ? null : { params: [], props: null, args: [] };
}

/** An import itself (`name`), a value of an imported class (`one`), or a collection of such values (`many`). */
type Typed = { item: ImportInfo; is: 'name' | 'one' | 'many' };
interface Scope {
  /** What each name is bound to, read once the whole file is known; null when it cannot be told. */
  names: Map<string, (() => Typed | null) | null>;
  parent: Scope | null;
  /** The names of a class body are not seen from its methods. */
  isClass: boolean;
  /** True for a method's first parameter, false for another binding of self. */
  self?: boolean;
  annotations?: Set<string>;
}

const PYTHON_SCOPES = new Set(['function_definition', 'class_definition', 'lambda', 'list_comprehension', 'set_comprehension', 'dictionary_comprehension', 'generator_expression']);
const PYTHON_COLLECTIONS = /^(typing\.)?(list|set|frozenset|List|Set|FrozenSet|Sequence|Iterable|Iterator|Collection)$/;
const PYTHON_TUPLES = /^(?:(?:typing|builtins)\.)?(tuple|Tuple)$/;
/** The arguments of `Name[...]` at the top level, so a comma inside a note or a nested type stays where it is. */
function pythonTypeArgs(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let quote = '';
  for (let i = 0; i < inner.length; i += 1) {
    const c = inner[i];
    if (quote) {
      if (c === quote && inner[i - 1] !== '\\') quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '(') depth += 1;
    else if (c === ']' || c === ')') depth -= 1;
    else if (c === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(inner.slice(start).trim());
  return parts;
}

/**
 * `importedFields` for Python: the fields read on a value whose class is an import, by its annotation or by
 * `x = Class(...)`, or given by keyword to the class, and what each call gives. A name bound twice in a
 * scope is followed no further. `module.name` becomes an import of its own.
 */
export function importedPythonFields(root: Node, imports: ImportInfo[]): void {
  if (imports.length === 0) return;
  const top: Scope = { names: new Map(), parent: null, isClass: false };
  let scope = top;
  const bind = (name: string | undefined, value: (() => Typed | null) | null = null, where = scope) => {
    if (name === 'self') where.self = false;
    if (name) where.names.set(name, where.names.has(name) ? null : value);
  };
  /** As written in the code: `import a.b` is used as `a.b.name`. */
  const byName = new Map<string, ImportInfo>();
  for (const item of imports) {
    const dotted = item.imported === '*' && item.from.startsWith(`${item.local}/`);
    const name = dotted ? item.from.replaceAll('/', '.') : item.local;
    // `import a.b` and `import a.c` both bind `a`, and to the same package.
    if (!dotted || !top.names.has(item.local) || byName.has(name)) bind(item.local, () => ({ item, is: 'name' }));
    byName.set(name, item);
  }
  const lookup = (name: string, from: Scope): Typed | null => {
    for (let at: Scope | null = from; at; at = at.parent) {
      if (at.isClass && at !== from) continue;
      const value = at.names.get(name);
      if (value === undefined) continue;
      // `[x for x in x]` must not ask for itself.
      at.names.set(name, null);
      const found = value?.() ?? null;
      // Asked for again, also from a scope inside this one, it is known: nothing is bound any more.
      for (const { names } of [at, from]) names.set(name, found && (() => found));
      return found;
    }
    from.names.set(name, null);
    return null;
  };
  /** The import that `text`, a name or `module.name`, stands for. */
  const imported = (text: string, from: Scope): ImportInfo | null => {
    if (!/^[\w.]+$/.test(text) || lookup(text.split('.', 1)[0] as string, from)?.is !== 'name') return null;
    const known = byName.get(text);
    if (known) return known;
    const dot = text.lastIndexOf('.');
    const module = byName.get(text.slice(0, dot));
    if (dot < 0 || !module) return null;
    const name = text.slice(dot + 1);
    const item: ImportInfo = { local: text, imported: name, from: module.imported === '*' ? module.from : `${module.from}/${module.imported}` };
    imports.push(item);
    byName.set(text, item);
    return item;
  };
  /** The type `raw` stands for, looking through quotes, `| None`, `Optional` and `Annotated`. */
  const typeOf = (raw: string, from: Scope, depth: number): Typed | null => {
    if (depth > 8) return null;
    let text = raw.trim();
    if (/^(["'])(.*)\1$/s.test(text)) text = text.slice(1, -1).trim();
    text = text.replace(/\s*\|\s*None$|^None\s*\|\s*/, '');
    const optional = /^(?:typing\.)?Optional\[(.*)\]$/s.exec(text);
    if (optional) return typeOf(optional[1] as string, from, depth + 1);
    const generic = /^([\w.]+)\[(.*)\]$/s.exec(text);
    if (!generic) {
      const item = imported(text, from);
      return item && { item, is: 'one' };
    }
    const collection = generic[1] as string;
    const args = pythonTypeArgs(generic[2] as string);
    if (/^(?:typing\.)?Annotated$/.test(collection) && args.length > 1) return typeOf(args[0] as string, from, depth + 1);
    const many = PYTHON_COLLECTIONS.test(collection) || (PYTHON_TUPLES.test(collection) && args.length === 2 && args[1] === '...');
    if (!many) return null;
    const item = typeOf(args[0] as string, from, depth + 1);
    return item?.is === 'one' ? { item: item.item, is: 'many' } : null;
  };
  const annotated = (node: Node | null | undefined, from: Scope): Typed | null => node ? typeOf(node.text, from, 0) : null;
  /** Follow one step from self. Class bodies do not inherit fields from the module. */
  const selfField = (node: Node, from: Scope): Typed | null => {
    const object = node.childForFieldName('object');
    if (object?.type !== 'identifier' || object.text !== 'self') return null;
    const field = node.childForFieldName('attribute')?.text;
    if (!field || lookup(`self.${field}?`, from)) return null;
    for (let at: Scope | null = from; at; at = at.parent) {
      if (at.isClass || at.self === false) return null;
      if (at.self && at.parent) {
        return at.parent.annotations?.has(field) ? lookup(field, at.parent) : null;
      }
    }
    return null;
  };
  const later: (() => void)[] = [];
  /** Record a `name.field` lookup (from an `attribute` or a match/case `dotted_name`). */
  const noteMember = (object: Node | null, objectName: string, field: string, startIndex: number, from: Scope) => {
    const isNeeded = startIndex >= caught && !field.startsWith('_');
    later.push(() => {
      const value = object ? selfField(object, from) : lookup(objectName, from);
      if (isNeeded && value && value.is !== 'many' && !lookup(`${objectName}?`, from) && !lookup(`${value.item.local}?`, from)) (value.item.reads ??= []).push(field);
      if (value?.is === 'one') (value.item.fields ??= []).push(field);
      else if (value?.is === 'name') {
        (value.item.members ??= []).push(field);
        // `views.index`, where `views` may be a module: it is asked of the file only when there is one.
        imported(`${objectName}.${field}`, from);
      }
    });
  };
  /** Up to where an `AttributeError` is caught. */
  let caught = 0;
  /** How many `case_pattern` nodes we are inside. */
  let patterns = 0;
  const cursor = root.walk();
  let depth = 0;
  walk: for (;;) {
    const kind = cursor.nodeType;
    if (kind === 'case_pattern') patterns++;
    if (kind === 'function_definition' || kind === 'class_definition') bind(cursor.currentNode.childForFieldName('name')?.text);
    if (PYTHON_SCOPES.has(kind)) scope = { names: new Map(), parent: scope, isClass: kind === 'class_definition' };
    const here = scope;
    if (kind === 'parameters' || kind === 'lambda_parameters') {
      const params = children(cursor.currentNode);
      for (const param of params) {
        const name = param.childForFieldName('name') ?? (param.type === 'identifier' ? param : param.firstNamedChild);
        const type = param.childForFieldName('type');
        if (name?.type === 'identifier') bind(name.text, type && (() => annotated(type, here)));
        else bind(name?.firstNamedChild?.text);
        if (kind === 'parameters' && here.parent?.isClass && param === params[0] && name?.text === 'self') {
          const definition = cursor.currentNode.parent?.parent;
          here.self = definition?.type !== 'decorated_definition' || !children(definition).some((part) =>
            part.type === 'decorator' && /^(?:builtins\.)?(?:staticmethod|classmethod)$/.test(part.firstNamedChild?.text ?? ''));
        }
      }
    } else if (kind === 'assignment' || kind === 'augmented_assignment' || kind === 'for_statement' || kind === 'for_in_clause') {
      const node = cursor.currentNode;
      const left = node.childForFieldName('left');
      const right = node.childForFieldName('right');
      if (left?.type !== 'identifier') {
        // Every name in it, also those only read (`rows[i] = x`): they are followed no further.
        if (left && left.type !== 'attribute') for (const id of left.descendantsOfType('identifier')) bind(id?.text);
      } else if (kind === 'assignment') {
        const type = node.childForFieldName('type');
        if (type) {
          if (here.isClass) (here.annotations ??= new Set()).add(left.text);
          bind(left.text, () => annotated(type, here));
        } else if (right?.type === 'call') {
          bind(left.text, () => {
            const item = imported(right.childForFieldName('function')?.text ?? '', here);
            return item && { item, is: 'one' };
          });
        } else bind(left.text);
      } else if (kind !== 'augmented_assignment' && (right?.type === 'identifier' || right?.type === 'attribute')) {
        bind(left.text, () => {
          const list = right.type === 'identifier' ? lookup(right.text, here) : selfField(right, here);
          return list?.is === 'many' ? { item: list.item, is: 'one' } : null;
        });
      } else bind(left.text);
    } else if (kind === 'named_expression') bind(cursor.currentNode.childForFieldName('name')?.text);
    else if (kind === 'as_pattern_target') for (const id of cursor.currentNode.descendantsOfType('identifier')) bind(id?.text);
    else if ((kind === 'import_statement' || kind === 'import_from_statement') && scope !== top) {
      for (const item of cursor.currentNode.childrenForFieldName('name')) bind(item?.childForFieldName('alias')?.text ?? item?.text.split('.', 1)[0]);
    } else if (kind === 'global_statement' || kind === 'nonlocal_statement') {
      for (const id of children(cursor.currentNode)) for (let at: Scope | null = scope; at; at = at.parent) at.names.set(id.text, null);
    } else if (kind === 'attribute') {
      const node = cursor.currentNode;
      const object = node.childForFieldName('object');
      const field = node.childForFieldName('attribute')?.text;
      if ((object?.type === 'identifier' || object?.type === 'attribute') && field) {
        noteMember(object.type === 'attribute' ? object : null, object.text, field, node.startIndex, here);
      }
    } else if (kind === 'dotted_name' && patterns) {
      const node = cursor.currentNode;
      const parts = children(node);
      if (parts.length === 2 && parts[0]!.type === 'identifier' && parts[1]!.type === 'identifier' && node.parent?.type !== 'class_pattern') {
        noteMember(null, parts[0]!.text, parts[1]!.text, node.startIndex, here);
      }
    } else if (kind === 'try_statement' || kind === 'with_statement') {
      const parts = children(cursor.currentNode);
      if (parts.some((part) => /^(except|with)_clause$/.test(part.type) && /^[^:]*\bAttributeError\b/.test(part.text))) caught = Math.max(caught, parts.find((part) => part.type === 'block')?.endIndex ?? 0);
    } else if (kind === 'match_statement') {
      const node = cursor.currentNode;
      const subjects = node.childrenForFieldName('subject');
      const hasClass = (pattern: Node | null | undefined): boolean => {
        if (!pattern) return false;
        if (pattern.type === 'class_pattern') return true;
        if (pattern.type === 'case_pattern' || pattern.type === 'as_pattern' || pattern.type === 'union_pattern') return children(pattern).some(hasClass);
        return false;
      };
      const clauses = children(node.childForFieldName('body')).filter((part) => part.type === 'case_clause');
      const onePattern = (clause: Node) => {
        const patterns = children(clause).filter((part) => part.type === 'case_pattern');
        return patterns.length === 1 && children(patterns[0]!).some(hasClass);
      };
      if (subjects.length === 1 && subjects[0] && clauses.some(onePattern)) {
        here.names.set(`${subjects[0].text}?`, () => ({ item: imports[0]!, is: 'name' }));
      }
    } else if (kind === 'comparison_operator') {
      const raw = cursor.currentNode.children.filter((child) => child && child.type !== 'comment' && child.type !== 'line_continuation');
      for (const [i, part] of raw.entries()) {
        if (!part || part.type !== 'call' || part.childForFieldName('function')?.text !== 'type') continue;
        const adjacent = raw[i - 1]?.type === 'is' || raw[i - 1]?.type === '==' || raw[i + 1]?.type === 'is' || raw[i + 1]?.type === '==';
        if (!adjacent) continue;
        const list = part.childForFieldName('arguments');
        const args = list?.type === 'argument_list' ? children(list) : [];
        if (args.length === 1 && args[0]) here.names.set(`${args[0].text}?`, () => ({ item: imports[0]!, is: 'name' }));
      }
    } else if (kind === 'call') {
      const node = cursor.currentNode;
      const callee = node.childForFieldName('function')?.text ?? '';
      const list = node.childForFieldName('arguments');
      const args = list?.type === 'argument_list' ? children(list) : [];
      // `loan?`: what it has is asked first, or made here.
      if (/^(hasattr|getattr|setattr|isinstance)$/.test(callee) && args[0]) here.names.set(`${args[0].text}?`, () => ({ item: imports[0]!, is: 'name' }));
      // Code that asks whether a field is there works without it.
      if (callee === 'hasattr' && args[0]?.type === 'identifier') here.names.set(args[0].text, null);
      else if (list?.type === 'argument_list') {
        later.push(() => {
          const item = imported(callee, here);
          if (!item) return;
          const names = args.filter((arg) => arg.type === 'keyword_argument').map((arg) => arg.childForFieldName('name')?.text ?? '');
          if (names.length) (item.fields ??= []).push(...names);
          if (list.hasError || args.some((arg) => arg.type === 'list_splat' || arg.type === 'dictionary_splat')) return;
          if (names.length) (item.named ??= []).push({ count: args.length - names.length, names });
          else (item.calls ??= []).push(args.length);
        });
      }
    }
    if (cursor.gotoFirstChild()) {
      depth++;
      continue;
    }
    for (;;) {
      if (cursor.nodeType === 'case_pattern') patterns--;
      if (PYTHON_SCOPES.has(cursor.nodeType)) scope = scope.parent ?? top;
      if (depth === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      depth--;
    }
  }
  cursor.delete();
  for (const use of later) use();
}

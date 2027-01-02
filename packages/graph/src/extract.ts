/**
 * Reading one source file with tree-sitter: its declarations, what each of them
 * refers to, and its imports and exports.
 *
 * This is syntax only. A reference is "this name is used here": a local variable
 * that shadows an import still counts as a use of the import. That is the right
 * trade for a relevance filter, where a rare false "these two are related" costs
 * one line of context and a missed one costs a merge conflict.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import { Language, Parser, type Node, type Tree } from 'web-tree-sitter';
import { classMembers, commonNames, declaredFields, enumMembers, freeNames, importedFields, importedPythonFields, objectKeys, pythonConstructor, pythonEnum, pythonFields, pythonMembers, pythonSignature, repeated, signatures, withParents } from './fields.ts';
import { extractGo } from './go.ts';
import type { Check, FileInfo, ImportInfo, Signature, SymbolKind } from './model.ts';
import { COMPONENT, pythonModule } from './resolve.ts';
import { extractRust } from './rust.ts';
import { MAX_REFS, MAX_TOGETHER } from './syntax.ts';
import { extractTypes } from './types.ts';

type Grammar = 'typescript' | 'tsx' | 'python' | 'go' | 'java' | 'c_sharp' | 'rust';

/** The TSX grammar also reads plain JavaScript and JSX. */
const GRAMMARS: Record<string, Grammar> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.jsx': 'tsx',
  '.js': 'tsx',
  '.mjs': 'tsx',
  '.cjs': 'tsx',
  '.vue': 'typescript',
  '.svelte': 'typescript',
  '.py': 'python',
  '.go': 'go',
  '.java': 'java',
  '.cs': 'c_sharp',
  '.rs': 'rust',
};
/** The npm package each grammar's .wasm comes from: scripts/build.mjs copies it from there. */
const PACKAGES: Record<Grammar, string> = {
  typescript: 'tree-sitter-typescript',
  tsx: 'tree-sitter-typescript',
  python: 'tree-sitter-python',
  go: 'tree-sitter-go',
  java: 'tree-sitter-java',
  c_sharp: 'tree-sitter-c-sharp',
  rust: 'tree-sitter-rust',
};

/**
 * The code of a Vue or Svelte file: what its `<script>` parts say, each on the lines it has there, and where they are. A part starts a line
 * and is in no comment or other part: an example in `<docs>` is not code. The first `</script` ends it, as in a browser.
 */
function scriptsOf(source: string): { code: string; lines: [number, number][]; grammar: Grammar } {
  const lineAt = (offset: number): number => source.slice(0, offset).split('\n').length;
  const ends = new Map([...source.matchAll(/^<\/([\w:.-]+)/gm)].map((end) => [end[1], end.index]));
  const starts = /<!--|^<([a-z][\w:.-]*)/gim;
  const lines: [number, number][] = [];
  let [code, line, grammar]: [string, number, Grammar] = ['', 1, 'typescript'];
  for (let start = starts.exec(source); start; start = starts.exec(source)) {
    const name = start[1];
    if (name?.toLowerCase() === 'script') {
      const tag = /^(?:"[^"]*"|'[^']*'|[^>"'])*>/.exec(source.slice(starts.lastIndex))?.[0] ?? '';
      const from = starts.lastIndex + tag.length;
      const length = tag.endsWith('/>') ? 0 : source.slice(from).search(/<\/script/i);
      if (!tag || length < 0) break;
      if (!/\slang=["']?(ts|typescript)\b/i.test(tag)) grammar = 'tsx';
      const src = /\ssrc=("[^"\n]+"|'[^'\n]+')/.exec(tag)?.[1];
      code += '\n'.repeat(lineAt(from) - line) + (src ? `export * from ${src};` : '') + source.slice(from, from + length);
      line = lineAt(from + length);
      lines.push([lineAt(start.index), line]);
      starts.lastIndex = from + length;
    } else if (!name || (ends.get(name) ?? 0) > start.index) {
      const end = source.indexOf(name ? `\n</${name}` : '-->', start.index);
      if (end < 0) break;
      starts.lastIndex = end;
    }
  }
  return { code, lines, grammar };
}

const grammarOf = (path: string): Grammar | undefined => GRAMMARS[extname(path).toLowerCase()];

/** Not the code of others that Go keeps in `vendor/`, often committed: nobody works on it. */
export const isSupported = (path: string): boolean => grammarOf(path) !== undefined && !/(^|\/)vendor\/.*\.go$/i.test(path);

/** Parses a file's text; null when the language is not supported or the text cannot be parsed. */
export type Extractor = (path: string, source: string, check?: Check) => FileInfo | null;

/** The .wasm files sit next to the bundle when installed, the grammars packed as .br, and in node_modules when run from source. */
function wasm(file: string, pkg: string): string {
  const bundled = join(dirname(fileURLToPath(import.meta.url)), file);
  return existsSync(bundled) ? bundled : createRequire(import.meta.url).resolve(`${pkg}/${file.replace(/\.br$/, '')}`);
}

/** `new(3)`, a value given to `new` as from Go 1.26, which the grammar takes for an error. Not `new(T)`, nor a function or a method called `new`. */
const GO_NEW_VALUE =
  /(?<!\.|func |\) )\bnew\((?!\s*(?:(?:\*|\[\w*\]|map\[[\w.*]+\]|(?:<-)?chan(?:<-)? )*[\p{L}_]\w*(?:\.\w+)?(?:\[[\p{L}_*[][^{()"]*\])?|\w+ [\w.[\]]+|(?:struct|interface) ?\{[^}]*\})\s*\))/gu;

/** What `withoutDefaults` goes over as a whole: strings, comments, where type parameters start, and the signs in them. */
const PYTHON_TOKEN =
  /("""|''')(?:\\[^]|[^\\])*?\1|"(?:\\[^]|[^"\\\n])*"|'(?:\\[^]|[^'\\\n])*'|#.*|\b(?:class|def|type)\s+[\p{L}_][\p{L}\p{N}_]*\s*\[|[:=!<>]=|=\s*\*|[[\](){},:=]/gu;

/** The same code without the defaults of type parameters, as from Python 3.13. What one names still counts as used: `[T = A]` becomes `[T : A]`, and `[T: A = B]` becomes `[T: A | B]`. */
function withoutDefaults(source: string): string {
  let depth = 0;
  let bounded = false;
  let given = false;
  return source.replace(PYTHON_TOKEN, (token) => {
    if (/^(class|def|type)\b/.test(token)) {
      if (depth === 0) bounded = given = false;
      depth += 1;
      return token;
    }
    if (depth === 0) return token;
    if (token === '[' || token === '(' || token === '{') {
      depth += 1;
      return token;
    }
    if (token === ']' || token === ')' || token === '}') {
      depth -= 1;
      return token;
    }
    if (depth !== 1) return token;
    if (token === ',') bounded = given = false;
    else if (token === ':') bounded = true;
    else if (token.startsWith('=') && token !== '==' && !given) {
      given = true;
      return (bounded ? '|' : ':') + token.slice(1).replace('*', ' ');
    }
    return token;
  });
}

/** What can hold a bracket that is not one of the type's, and the brackets. A `;` outside of them ends the statement. */
const TYPE_PARTS = /\/\/.*|\/\*[^]*?\*\/|'[^'\n]*'|"[^"\n]*"|`[^`]*`|=>|[<>()[\]{};]/g;

/** How long type arguments can be, in characters: a hook waits for this, and a `<` that compares may be followed by a whole file. */
const MAX_TYPE_ARGUMENTS = 2_000;

/** The end of the type arguments that open at `start`; -1 when that `<` opens none. */
function typeArgumentsEnd(source: string, start: number): number {
  let depth = 0;
  TYPE_PARTS.lastIndex = start;
  for (let part = TYPE_PARTS.exec(source); part && part.index < start + MAX_TYPE_ARGUMENTS; part = TYPE_PARTS.exec(source)) {
    if (/^[<([{]$/.test(part[0])) depth++;
    else if (/^[>)\]}]$/.test(part[0]) && --depth === 0) return part[0] === '>' ? part.index + 1 : -1;
    else if (part[0] === ';' && depth === 1) return -1;
  }
  return -1;
}

/** `<{ of: User[] }>` as `<User         >`: the names it uses, as long and with as many lines. Null when it is no type. */
function plainTypeArguments(text: string, parser: Parser): string | null {
  const tree = parser.parse(`type _ = _${text}`, null, { progressCallback: ({ hasError }) => hasError });
  if (!tree) {
    parser.reset();
    return null;
  }
  try {
    const args = tree.rootNode.descendantsOfType('type_arguments')[0];
    if (tree.rootNode.hasError || !args) return null;
    const names = new Set<string>();
    const visit = (node: Node): void => {
      const whole = node.type === 'call_expression' ? requested(node) !== null : /^(member_expression|nested_type_identifier|nested_identifier)$/.test(node.type) ? /^[\p{L}\p{N}_$.]+$/u.test(node.text) : REFERENCE_TYPES.has(node.type);
      if (whole) names.add(node.text);
      else for (const child of named(node)) visit(child);
    };
    visit(args);
    // The grammar takes an `import()` for a type only after another one.
    const plain = [...names].join('|').replace(/^(?=import\b|$)/, (_, at, all) => (all ? '0|' : '0'));
    const lines = '\n'.repeat(text.split('\n').length - 1);
    return `<${plain.padEnd(text.length - 2 - lines.length)}${lines}>`;
  } finally {
    tree.delete();
  }
}

/** ``styled.div<{ on: boolean }>`...` ``, ``sql<User[]>`...` `` and `original<typeof import('./a')>()`, which the grammars of TypeScript take for comparisons. */
function withPlainTypeArguments(source: string, parser: Parser): string {
  let out = '';
  let done = 0;
  for (const { index } of source.matchAll(/(?<=[\p{L}\p{N}_$)\]])</gu)) {
    if (index < done) continue;
    const end = typeArgumentsEnd(source, index);
    if (end < 0) continue;
    const text = source.slice(index, end);
    if (!/^\s*`/.test(source.slice(end, end + 100)) && !(source[end] === '(' && /^<\s*(typeof\s+)?import\b/.test(text))) continue;
    const plain = plainTypeArguments(text, parser);
    if (plain === null) continue;
    out += source.slice(done, index) + plain;
    done = end;
  }
  return out + source.slice(done);
}

/** `f<[string?]>()` as `f<[(string)?]>()`: a grammar error only when the tuple has one optional element, and only in a call. */
function withParenthesizedOptionalTuples(source: string, parser: Parser, failed: Tree | null): string {
  if (!failed) return source;
  const texts = failed.rootNode
    .descendantsOfType(['comment', 'string_fragment', 'regex', 'regex_pattern', 'jsx_text'])
    .map((node) => [node.startIndex, node.endIndex] as const)
    .sort((left, right) => left[0] - right[0]);
  const edits: { at: number; text: string }[] = [];
  const prefix = 'type _ = _';
  let textIndex = 0;
  for (const { index } of source.matchAll(/(?<=[\p{L}\p{N}_$)\]])</gu)) {
    while (textIndex < texts.length && texts[textIndex]![1] <= index) textIndex++;
    if (textIndex < texts.length && texts[textIndex]![0] <= index) continue;
    const end = typeArgumentsEnd(source, index);
    if (end < 0) continue;
    const call = /\s*\(/uy;
    call.lastIndex = end;
    if (!call.test(source)) continue;
    const text = source.slice(index, end);
    if (!text.includes('?') || !text.includes('[')) continue;
    const argsTree = parser.parse(`${prefix}${text}`, null, { progressCallback: ({ hasError }) => hasError });
    if (!argsTree) {
      parser.reset();
      continue;
    }
    try {
      if (argsTree.rootNode.hasError) continue;
      const args = argsTree.rootNode.descendantsOfType('type_arguments')[0];
      if (!args) continue;
      for (const tuple of args.descendantsOfType('tuple_type')) {
        const elements = named(tuple).filter((child) => !child.type.endsWith('comment'));
        if (elements.length !== 1 || elements[0]!.type !== 'optional_type') continue;
        const optional = elements[0]!;
        const type = optional.namedChildren.find((child): child is Node => child !== null && !child.type.endsWith('comment'));
        if (!type || type.type === 'parenthesized_type') continue;
        const open = index + type.startIndex - prefix.length;
        const close = index + optional.endIndex - 1 - prefix.length;
        if (source[close] !== '?') continue;
        edits.push({ at: open, text: '(' }, { at: close, text: ')' });
      }
    } finally {
      argsTree.delete();
    }
  }
  if (!edits.length) return source;
  let out = source;
  for (const edit of edits.sort((left, right) => right.at - left.at)) {
    out = out.slice(0, edit.at) + edit.text + out.slice(edit.at);
  }
  return out;
}

/** What `withPlainImportTypes` goes over as a whole: comments and texts, one without an end too, or each would be looked for to the end of the file; an import type, with the bracket after it; a list of types that is not written to its end; and the brackets. */
const IMPORT_TYPE_PARTS =
  /\/\/.*|\/\*[^]*?(?:\*\/|$)|\b(?:keyof|readonly)(?=\s+import\()|\bimport\(\s*(?:'[^'\n]*'|"[^"\n]*")\s*\)((?:\s*\.\s*[\p{L}\p{N}_$]+)+)(?:(?=\[)|(<)(?!\s*>))|'[^'\n]*'|"[^"\n]*"|`[^`]*(?:`|$)|=>|[<,]\s*>|[<>()[\]{}]/gu;

/**
 * `import('./a').Row[]` and `import('./a').Page<Item, Key>`, of which the grammar takes only what stands before the bracket, as `import('./a')   |[]`
 * and `import('./a')    |[Item, Key]`: the names they use, in their places. In one pass, however deep they are in each other.
 */
function withPlainImportTypes(source: string): string {
  const open: string[] = [];
  let whole = true;
  const plain = source.replace(IMPORT_TYPE_PARTS, (part: string, name?: string, angle?: string) => {
    if (/^(keyof|readonly)$/.test(part)) return ' '.repeat(part.length);
    if (name) {
      if (angle) open.push('import');
      return `${part.slice(0, part.lastIndexOf(name))}${name.replace(/[^\n]/g, ' ').slice(0, -1)}|${angle ? '[' : ''}`;
    }
    // Brackets count only between the `<` and the `>` of an import type.
    if (!open.length) return part;
    if (/^[<([{]$/.test(part)) open.push(part);
    else if (/^[>)\]}]$/.test(part)) {
      const from = open.pop();
      if (from === 'import' && part === '>') return ']';
      whole &&= /^(<>|\(\)|\[\]|\{\})$/.test(`${from}${part}`);
    } else if (/^[<,]\s*>$/.test(part)) whole = false;
    return part;
  });
  return whole && !open.length ? plain : source;
}

/** What `withOverloadsApart` goes over: comments and texts as a whole, one without an end too; words; and signs. */
const TYPE_TOKENS = /(\/\/.*|\/\*[^]*?(?:\*\/|$))|'(?:[^'\\\n]+|\\.)*'?|"(?:[^"\\\n]+|\\.)*"?|`(?:[^`\\]+|\\[^])*`?|[\p{L}\p{N}_$]+|=>|\S/gu;
/** The words in a type that it cannot end with. */
const BEFORE_A_TYPE = /^(?:abstract|asserts|extends|import|infer|is|keyof|new|readonly|typeof|unique)$/;

/**
 * An `interface` or a `type` with `;` in the space before a line that starts with `<T>(`, where the line before it has none: for TypeScript the
 * line break ends the type there, and the grammar takes `<T>` for a part of it. Only there: in a value, and in JSX, such a line goes on.
 */
function withOverloadsApart(source: string): string {
  let out = '';
  let done = 0;
  // The brackets that are open since the `interface` or the `type`; null outside of one.
  let open: string[] | null = null;
  // Past the `=` of a `type`.
  let assigned = false;
  // What comes before the token, comments aside, and where that ends.
  let last = '';
  let end = 0;
  for (const { 0: token, 1: comment, index } of source.matchAll(TYPE_TOKENS)) {
    if (comment) continue;
    const word = /^[\p{L}\p{N}_$]/u.test(token);
    // Whether a type can end with what comes before.
    const ended = last !== '=>' && /[\p{L}\p{N}_$'"`>)\]}]$/u.test(last) && !BEFORE_A_TYPE.test(last);
    if (!open) {
      if (word && /^(interface|type)$/.test(last)) {
        open = [];
        assigned = false;
      }
    } else if (!open.length && (assigned ? /^[;,=]$/.test(token) || (ended && (word ? !/^(extends|is)$/.test(token) : /^[({]$/.test(token))) : !word && !/^[<{.,=]$/.test(token))) {
      // What cannot go on with it is the next statement: nothing else says where a `type` ends.
      open = null;
    } else if (/^[<([{]$/.test(token)) {
      if (token === '<' && ended && open.at(-1) === '{') {
        const gap = source.slice(end, index);
        if (gap.includes('\n')) {
          out += source.slice(done, end) + gap.replace(/[^\n]/g, ' ').replace(' ', ';');
          done = index;
        }
      }
      open.push(token);
    } else if (/^[>)\]}]$/.test(token)) {
      const pair = `${open.pop()}${token}`;
      if (!/^(<>|\(\)|\[\]|\{\})$/.test(pair) || (pair === '{}' && !assigned && !open.length)) open = null;
    } else if (token === '=' && !open.length) assigned = true;
    last = token;
    end = index + token.length;
  }
  return out + source.slice(done);
}

/** What `withoutUnsupportedJava` goes over as a whole, comments and strings; an import of a module, as from Java 25; a type-use annotation just before varargs `...`, which the grammar takes for an error; and where a type begins. Not `import module.Cart;`, where `module` is a package. */
const JAVA_TOKEN =
  /\/\/.*|\/\*[^]*?\*\/|"(?:\\.|[^"\\\n])*"|\bimport\s+module\s+[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*\s*;|@(?:[\p{L}_$][\p{L}\p{N}_$]*\.)*[\p{L}_$][\p{L}\p{N}_$]*(?:\s*\([^()]*\))?|\{/gu;
const JAVA_ANNOTATION = /@(?:[\p{L}_$][\p{L}\p{N}_$]*\.)*[\p{L}_$][\p{L}\p{N}_$]*(?:\s*\([^()]*\))?/yu;
const JAVA_SPACE = /\s*/y;

/** The same code with spaces for `import module java.base;` and annotations before a varargs `...`. Imports come before the first type: nothing is taken out after that. */
function withoutUnsupportedJava(source: string): string {
  let inType = false;
  const beforeVarargs = new Map<number, boolean>();
  const scanVarargs = (start: number): boolean => {
    let pos = start;
    const seen: number[] = [];
    let result = false;
    for (;;) {
      if (beforeVarargs.has(pos)) {
        result = beforeVarargs.get(pos)!;
        break;
      }
      seen.push(pos);
      JAVA_SPACE.lastIndex = pos;
      pos += JAVA_SPACE.exec(source)![0].length;
      if (source.startsWith('...', pos)) {
        result = true;
        break;
      }
      JAVA_ANNOTATION.lastIndex = pos;
      if (!JAVA_ANNOTATION.test(source)) break;
      pos = JAVA_ANNOTATION.lastIndex;
    }
    for (const at of seen) beforeVarargs.set(at, result);
    return result;
  };
  return source.replace(JAVA_TOKEN, (token: string, offset: number) => {
    if (token.startsWith('@')) {
      return (beforeVarargs.has(offset) ? beforeVarargs.get(offset)! : scanVarargs(offset)) ? token.replace(/./g, ' ') : token;
    }
    inType ||= token === '{';
    return token.startsWith('import') && !inType ? token.replace(/./g, ' ') : token;
  });
}

/** What `readableRust` goes over as a whole: comments, strings, char literals, `unsafe extern ... {`, `safe fn`/`safe static`, and `&raw` (not `&raw const`/`&raw mut`). */
const RUST_TOKEN =
  /\/\/.*|\/\*[^]*?\*\/|\b(?:b|c)?r(#*)"[^]*?"\1|(?:\b(?:b|c))?"(?:\\[^]|[^"\\])*"|(?:\bb)?'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|[^])|[^'\\\n])'|\bunsafe(?=\s+extern(?:\s+"[^"\n]*")?\s*\{)|\bsafe(?=\s+(?:fn|static)\b)|&+(?=raw\b(?!\s+(?:const|mut)\b))/gu;

/** The same Rust code, as long, with spaces for `unsafe` in `unsafe extern ... {`, `safe` before `fn`/`static`, and `&` touching `raw` (not `&raw const` / `&raw mut`). */
function readableRust(source: string): string {
  return source.replace(RUST_TOKEN, (token) => {
    if (token === 'unsafe') return '      ';
    if (token === 'safe') return '    ';
    return token.startsWith('&') ? ' '.repeat(token.length) : token;
  });
}

/** `lazy import json`, `lazy from a import b`, as from Python 3.15: the word, which the grammar does not know. */
const PYTHON_LAZY_IMPORT = /^([ \t]*)lazy([ \t]+)(import|from)\b/gm;

/** The same code with the word `lazy` given up for spaces after the keyword: the indentation, which counts in Python, stays, and so does the line. */
function withoutLazy(source: string): string {
  return source.replace(PYTHON_LAZY_IMPORT, (_, indent: string, gap: string, keyword: string) => indent + keyword + ' '.repeat(4 + gap.length));
}

/** The same code, as long, with a variable called `using` under another name: the grammar takes each of them for the declaration. */
function withPlainUsing(source: string): string {
  if (!/\busing\b/.test(source)) return source;
  // Those that are open, with a backtick for the `${` of a template. After a comma a name stands between braces, and a variable between the others.
  const brackets: string[] = [];
  let out = '';
  let i = 0;

  const scanTemplate = (): void => {
    const start = i;
    while (i < source.length) {
      const ch = source[i];
      if (ch === '\\') {
        i += i + 1 < source.length ? 2 : 1;
      } else if (ch === '`') {
        i += 1;
        out += source.slice(start, i);
        return;
      } else if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        brackets.push('`');
        out += source.slice(start, i);
        return;
      } else {
        i += 1;
      }
    }
    out += source.slice(start);
  };

  const token =
    /\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|'(?:\\[^]|[^'\\\n])*'|"(?:\\[^]|[^"\\\n])*"|`|[{}()[\]]|\bfor\s*\(\s*(?:await\s+)?using(?=\s+[\p{L}_$][\p{L}\p{N}_$]*\s+(?:of|in)\b)|\busing\b/gu;

  while (i < source.length) {
    token.lastIndex = i;
    const match = token.exec(source);
    if (!match) {
      out += source.slice(i);
      break;
    }
    if (match.index > i) out += source.slice(i, match.index);
    const part = match[0];
    i = match.index + part.length;

    if (part === '`') {
      out += part;
      scanTemplate();
      continue;
    }
    if (part === '{' || part === '(' || part === '[') {
      brackets.push(part);
      out += part;
      continue;
    }
    if (part === ')' || part === ']') {
      if (brackets.at(-1) === (part === ')' ? '(' : '[')) brackets.pop();
      out += part;
      continue;
    }
    if (part === '}') {
      out += part;
      // What a regular expression or a text left open is closed with the braces around it.
      while (brackets.length && !'{`'.includes(brackets.at(-1)!)) brackets.pop();
      if (brackets.pop() === '`') scanTemplate();
      continue;
    }
    if (part !== 'using' && !part.startsWith('for')) {
      out += part;
      continue;
    }
    if (part.startsWith('for')) {
      out += part.replace(/\bawait\b/, '     ').replace(/\busing$/, 'const');
      continue;
    }

    const before = source.slice(Math.max(0, match.index - 200), match.index);
    const after = source.slice(i, i + 200);
    const isUsingDecl =
      /(?:^|[;{}\n)]|=>)\s*(?:await\s+)?$/u.test(before) &&
      /^\s+[\p{L}_$][\p{L}\p{N}_$]*\s*(?::[^=\n;{}()]*)?=/u.test(after);
    if (isUsingDecl) {
      const typed = /^\s+[\p{L}_$][\p{L}\p{N}_$]*\s*:/u.test(after);
      if (typed) {
        if (/\bawait\s+$/.test(before)) out = out.replace(/\bawait(\s+)$/, '     $1');
        out += 'const';
      } else {
        out += part;
      }
      continue;
    }

    const isPreservedName =
      /(?<!\.)\.\s*$/u.test(before) ||
      /(?:^|[^\p{L}\p{N}_$.])(?:function\s*\*?|class|interface|type|enum|namespace|const|let|var|import|export|as)\s+$/u.test(before) ||
      (brackets.at(-1) === '{' &&
        /(?:^|[,{;])\s*(?:(?:readonly|public|private|protected|static|abstract|override|async|get|set)\s+|\*\s*)?$/u.test(before) &&
        /^\s*(?:[?!]?\s*(?::(?!=)|\((?:[^()]|\([^()]*\))*\)\s*[:{])|[,}]|\bas\b)/u.test(after));
    out += isPreservedName ? part : 'usin_';
  }
  return out;
}

/** The same code, as long, without what a grammar takes for an error although the language does not. */
function readable(source: string, grammar: Grammar, parser: Parser, failed: Tree | null = null): string {
  // `len` takes any value, and is no name of the package either.
  if (grammar === 'go') return source.replace(GO_NEW_VALUE, 'len(');
  if (grammar === 'python') return withoutDefaults(withoutLazy(source));
  if (grammar === 'java') return withoutUnsupportedJava(source);
  if (grammar === 'rust') return readableRust(source);
  if (grammar !== 'typescript' && grammar !== 'tsx') return source;
  // `<p>Terms & conditions</p>`, `href="?a=1&b=2"`: a `|` can stand wherever a lone `&` does. And `export type * from './a'`.
  const tuples = withParenthesizedOptionalTuples(source, parser, failed);
  return withPlainTypeArguments(withPlainImportTypes(withPlainUsing(withOverloadsApart(tuples.replace(/(?<!&)&(?![&=])/g, '|').replace(/\bexport type \*/g, 'export      *')))), parser);
}

/** What starts a comment, or a raw string of Rust, and what ends it. */
const COMMENT = { start: /\/\*/g, end: '*/' };
const RAW_STRING = { start: /r#+(?=")/g, end: '"#' };

/** So many of them without an end take no time. In most files they are in a text, such as `'src/*'`, and need no second look. */
const FEW_OPEN = 20;

/**
 * The same code, as long, with signs that no language knows for the starts of comments that never end. At each of those the parser looks for the end
 * up to the end of the file, and it need not report an error while it does: 12 kB of Go took 12 seconds. In a text the signs change nothing but the text.
 */
function withoutOpenComments(source: string, grammar: Grammar): string {
  if (grammar === 'python') return source;
  // The comments of Rust are looked for in one pass by its grammar, but not by `RUST_TOKEN`.
  return (grammar === 'rust' ? [COMMENT, RAW_STRING] : [COMMENT]).reduce((text, { start, end }) => {
    const last = text.lastIndexOf(end);
    const rest = text.slice(last < 0 ? 0 : last + end.length);
    if ((rest.match(start)?.length ?? 0) <= FEW_OPEN) return text;
    return text.slice(0, text.length - rest.length) + rest.replace(start, (open) => '\u0001'.repeat(open.length));
  }, source);
}

/** How long a text with an error in it may hold the parser, which some of them slow down a hundred times: after that it is one that cannot be read. Of processor time: on a busy machine the same text gives the same answer. */
const MAX_BROKEN_MS = 300;

let loading: Promise<Extractor> | null = null;
const parsers = new Map<Grammar, Parser>();

/** Load what these files need and is not loaded yet: a repository pays for its own languages only. True when there was something to load. */
export async function loadGrammars(paths: Iterable<string>): Promise<boolean> {
  await loadExtractor();
  const packages = new Set([...paths].map(grammarOf).map((grammar) => grammar && PACKAGES[grammar]));
  // Both of TypeScript's at once: the first .tsx of a repository is checked before it is written.
  const missing = (Object.keys(PACKAGES) as Grammar[]).filter((grammar) => packages.has(PACKAGES[grammar]) && !parsers.has(grammar));
  for (const grammar of missing) {
    const parser = new Parser();
    const file = wasm(`tree-sitter-${grammar}.wasm.br`, PACKAGES[grammar]);
    parser.setLanguage(await Language.load(file.endsWith('.br') ? brotliDecompressSync(readFileSync(file)) : file));
    parsers.set(grammar, parser);
  }
  return missing.length > 0;
}

/** The extractor reads the languages `loadGrammars` was asked for; a file of any other gives null. */
export function loadExtractor(): Promise<Extractor> {
  loading ??= (async () => {
    await Parser.init({ locateFile: () => wasm('web-tree-sitter.wasm', 'web-tree-sitter') });
    return (path, text, check) => {
      const component = COMPONENT.test(path) ? scriptsOf(text) : null;
      const [source, grammar] = component ? [component.code, component.grammar] : [text, grammarOf(path)];
      const parser = grammar && parsers.get(grammar);
      if (!parser) return null;
      const start = process.cpuUsage();
      const parse = (text: string): Tree | null => {
        // A text without an error is read to its end, however long it takes. A check answers null for one with an error: it need not wait.
        const tree = parser.parse(text, null, { progressCallback: ({ hasError }) => hasError && (check !== undefined || process.cpuUsage(start).user > MAX_BROKEN_MS * 1000) });
        // Or the next text is taken for the rest of this one.
        if (!tree) parser.reset();
        return tree;
      };
      const read = (text: string): Tree | null => {
        const tree = parse(text);
        if (tree && !tree.rootNode.hasError) return tree;
        const again = readable(text, grammar, parser, tree);
        if (again === text) return tree;
        tree?.delete();
        return parse(again);
      };
      const closed = withoutOpenComments(source, grammar);
      let tree = read(closed);
      if (closed !== source && tree && !tree.rootNode.hasError) {
        // They were all in texts, and what those say counts.
        tree.delete();
        tree = read(source);
      }
      if (!tree) return null;
      try {
        // A half-written declaration is not evidence that an export is gone.
        if (check && tree.rootNode.hasError) return null;
        if (check === 'names') return grammar === 'python' ? extractPython(tree.rootNode, check) : /^(go|java|c_sharp|rust)$/.test(grammar ?? '') ? null : extract(tree.rootNode, check);
        if (grammar === 'go') return extractGo(tree.rootNode, check);
        if (grammar === 'java' || grammar === 'c_sharp') return extractTypes(tree.rootNode, grammar, check);
        if (grammar === 'rust') return extractRust(tree.rootNode, check);
        const info = grammar === 'python' ? extractPython(tree.rootNode, check) : extract(tree.rootNode, check);
        if (component) {
          info.scripts = component.lines;
          // Nobody writes it: the file is its own default export.
          info.namedExports?.set('default', null);
          // Two parts may each have a name, and Vue takes the same import twice.
          info.repeated = component.lines.length > 1 ? [] : info.repeated?.filter((name) => !info.imports.some((item) => item.local === name));
        }
        return info;
      } finally {
        tree.delete();
      }
    };
  })();
  return loading;
}

const NOTHING: Used = { refs: [], memberRefs: [] };
const REFERENCE_TYPES = new Set(['identifier', 'type_identifier', 'shorthand_property_identifier']);
const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);
const DECLARATION_KINDS: Record<string, SymbolKind> = {
  function_declaration: 'function',
  generator_function_declaration: 'function',
  function_signature: 'function',
  class_declaration: 'class',
  abstract_class_declaration: 'class',
  class: 'class',
  interface_declaration: 'interface',
  type_alias_declaration: 'type',
  enum_declaration: 'enum',
  internal_module: 'namespace',
  module: 'namespace',
};
const MEMBER_KINDS: Record<string, SymbolKind> = {
  method_definition: 'method',
  method_signature: 'method',
  abstract_method_signature: 'method',
  public_field_definition: 'field',
};

const named = (node: Node): Node[] => node.namedChildren.filter((child): child is Node => child !== null);

function stringValue(node: Node | null): string {
  if (!node) return '';
  const fragment = named(node).find((child) => child.type === 'string_fragment');
  return fragment ? fragment.text : node.text.slice(1, -1);
}

/** The module of `require('./a')` or `import('./a')`; null for any other call, and for an argument that is not a string literal. */
function requested(call: Node | null): string | null {
  if (call?.type === 'await_expression') call = named(call)[0] ?? null;
  if (call?.type !== 'call_expression') return null;
  const callee = call.childForFieldName('function');
  const [argument, more] = named(call.childForFieldName('arguments') ?? call);
  if ((callee?.type !== 'import' && callee?.text !== 'require') || argument?.type !== 'string' || more) return null;
  return stringValue(argument) || null;
}

/** `const x = require('./a')`, `const { f, g: h } = await import('./a')`: an import under another spelling. */
function requireInto(declarator: Node, info: FileInfo, nested = false): boolean {
  const value = declarator.childForFieldName('value');
  if (nested) {
    const call = value?.type === 'await_expression' ? named(value)[0] : null;
    if (call?.type !== 'call_expression' || call.childForFieldName('function')?.type !== 'import') return false;
  }
  const from = requested(value);
  const name = declarator.childForFieldName('name');
  if (!from || !name) return false;
  if (!nested && name.type === 'identifier') info.imports.push({ local: name.text, imported: '*', from });
  else if (name.type !== 'object_pattern') return false;
  for (const part of named(name)) {
    const [key, target] = [part.childForFieldName('key'), part.childForFieldName('value')];
    const [imported, local] =
      part.type === 'shorthand_property_identifier_pattern' ? [part.text, part.text]
      : part.type === 'pair_pattern' && key?.type === 'property_identifier' && target?.type === 'identifier' ? [key.text, target.text]
      : [];
    // No identifier has a space: a nested binding stays apart from a top-level one of the same name.
    if (imported && local) info.imports.push({ local: nested ? `import ${from} ${imported}` : local, imported, from });
  }
  return true;
}

type Used = { refs: string[]; memberRefs: string[] };

/**
 * Every name used under `node`, walked with a cursor so no node objects are built for the tree.
 * A `require()` or `import()` met on the way becomes an import of the whole file, used by this node.
 */
function references(node: Node, info: FileInfo): Used {
  const refs = new Set<string>();
  const memberRefs = new Set<string>();
  const nested: ImportInfo[] = [];
  const cursor = node.walk();
  let depth = 0;
  walk: for (;;) {
    const type = cursor.nodeType;
    if (type === 'import' || (type === 'identifier' && cursor.nodeText === 'require')) {
      let from: string | null = null;
      if (cursor.currentFieldName === 'function') {
        // The call it is the start of. Not `node.parent`, which looks for it from the root down.
        cursor.gotoParent();
        from = requested(cursor.currentNode);
        cursor.gotoFirstChild();
      }
      // No identifier has a space: the name cannot meet a real one.
      const local = `import ${from}`;
      if (from && refs.size < MAX_REFS) {
        if (!refs.has(local) && !info.imports.some((item) => item.local === local)) info.imports.push({ local, imported: '*', from });
        refs.add(local);
      }
    } else if (type === 'import_from_statement' || type === 'import_statement') nested.push(...pythonImports(cursor.currentNode));
    else if (REFERENCE_TYPES.has(type)) {
      if (refs.size < MAX_REFS) refs.add(cursor.nodeText);
    } else if (type === 'member_expression' || type === 'attribute' || type === 'nested_type_identifier' || type === 'nested_identifier') {
      // `ns.thing`, as a value or as a type: only meaningful when `ns` is a namespace import.
      const current = cursor.currentNode;
      const object = current.childForFieldName('object') ?? current.childForFieldName('module');
      const property = current.childForFieldName('property') ?? current.childForFieldName('name') ?? current.childForFieldName('attribute');
      if (object?.type === 'identifier' && property && memberRefs.size < MAX_REFS) memberRefs.add(`${object.text}.${property.text}`);
    }
    if (cursor.gotoFirstChild()) {
      depth++;
      continue;
    }
    for (;;) {
      if (depth === 0) break walk;
      if (cursor.gotoNextSibling()) break;
      cursor.gotoParent();
      depth--;
    }
  }
  cursor.delete();
  const members = [...memberRefs];
  // The same import again, in another method of a class, says nothing new.
  for (const item of new Map(nested.map((one) => [`${one.local} ${one.imported} ${one.from}`, one])).values()) {
    // shortcut: of thousands in one declaration the first ones, until there is code that has them.
    if (refs.size + memberRefs.size > 4 * MAX_REFS) break;
    // Python: an import in a function binds the name there only, so it gets one that no other code can have.
    const local = `import ${info.imports.length} ${item.local}`;
    info.imports.push({ ...item, local });
    refs.add(local);
    for (const member of members) if (member.startsWith(`${item.local}.`)) memberRefs.add(local + member.slice(item.local.length));
  }
  return { refs: [...refs], memberRefs: [...memberRefs] };
}

function add(info: FileInfo, name: string, kind: SymbolKind, range: Node, exported: boolean, body: Node, self = name, used = references(body, info)): void {
  info.symbols.push({
    name,
    kind,
    startLine: range.startPosition.row + 1,
    endLine: range.endPosition.row + 1,
    exported,
    refs: used.refs.filter((ref) => ref !== self),
    memberRefs: used.memberRefs,
  });
}

function members(owner: string, body: Node, info: FileInfo, exported: boolean): void {
  for (const member of named(body)) {
    const kind = MEMBER_KINDS[member.type];
    const name = member.childForFieldName('name');
    if (!kind || !name || (name.type !== 'property_identifier' && name.type !== 'private_property_identifier')) continue;
    add(info, `${owner}.${name.text}`, kind, member, exported, member, name.text);
  }
}

/** The names a variable or a pattern binds: `a`, `{ a, b: c = 1, ...d }`, `[a, [b]]`. */
function boundNames(node: Node | null): string[] {
  if (!node) return [];
  if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') return [node.text];
  if (!node.type.endsWith('_pattern')) return [];
  const part = node.childForFieldName('left') ?? node.childForFieldName('value');
  return part ? boundNames(part) : named(node).flatMap(boundNames);
}

/**
 * Record what `node` declares. `outer` is the whole statement (with its `export`
 * and decorators), which is the range a developer thinks of as "the function".
 * Returns the names declared.
 */
function declare(node: Node, outer: Node, info: FileInfo, exported: boolean): string[] {
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    const declarators = named(node).filter((child) => child.type === 'variable_declarator');
    const names: string[] = [];
    for (const declarator of declarators) {
      // An exported one is still this file's declaration; `references` picks its require() up as a use.
      if (!exported && requireInto(declarator, info)) continue;
      const bound = boundNames(declarator.childForFieldName('name'));
      if (!bound.length) continue;
      const value = declarator.childForFieldName('value');
      const used = references(declarator, info);
      for (const [i, name] of bound.entries()) add(info, name, value && FUNCTION_VALUES.has(value.type) ? 'function' : 'variable', declarators.length === 1 ? outer : declarator, exported, declarator, name, i * used.refs.length > MAX_TOGETHER ? NOTHING : used);
      names.push(...bound);
    }
    return names;
  }
  if (node.type === 'ambient_declaration') {
    const inner = named(node)[0];
    return inner ? declare(inner, outer, info, exported) : [];
  }
  const kind = DECLARATION_KINDS[node.type];
  const name = node.childForFieldName('name')?.text;
  if (!kind || !name || !/^[\w$.]+$/.test(name)) return [];
  add(info, name, kind, outer, exported, node);
  if (kind === 'class') {
    const body = node.childForFieldName('body');
    if (body) members(name, body, info, exported);
  }
  return [name];
}

function importInto(node: Node, info: FileInfo): void {
  const from = stringValue(node.childForFieldName('source'));
  const clause = named(node).find((child) => child.type === 'import_clause');
  if (!from || !clause) return;
  for (const part of named(clause)) {
    if (part.type === 'identifier') info.imports.push({ local: part.text, imported: 'default', from });
    else if (part.type === 'namespace_import') {
      const local = named(part).find((child) => child.type === 'identifier');
      if (local) info.imports.push({ local: local.text, imported: '*', from });
    } else if (part.type === 'named_imports') {
      for (const specifier of named(part)) {
        const name = specifier.type === 'import_specifier' ? specifier.childForFieldName('name')?.text : undefined;
        if (name) info.imports.push({ local: specifier.childForFieldName('alias')?.text ?? name, imported: name, from });
      }
    }
  }
}

/** `[local, exported]` pairs from `export { a as b }` and `export default a`, applied once every symbol is known. */
type LocalExports = [string, string][];

function exportInto(node: Node, info: FileInfo, localExports: LocalExports): void {
  const isDefault = node.children.some((child) => child?.type === 'default');
  const from = stringValue(node.childForFieldName('source'));

  const declaration = node.childForFieldName('declaration');
  if (declaration) {
    const names = declare(declaration, node, info, true);
    if (!isDefault) {
      // An unrecognized declaration (e.g. destructuring) can still export the old name.
      if (!names.length) info.namedExports?.set('*', null).set('?', null);
      for (const name of names) info.namedExports?.set(name, null);
      return;
    }
    if (names[0]) info.defaultExport = names[0];
    else {
      // `export default class {}`, `export default function () {}`
      add(info, 'default', DECLARATION_KINDS[declaration.type] ?? 'function', node, true, declaration);
      info.defaultExport = 'default';
    }
    return;
  }

  const value = node.childForFieldName('value');
  if (value) {
    if (value.type === 'identifier') localExports.push([value.text, 'default']);
    else {
      add(info, 'default', FUNCTION_VALUES.has(value.type) ? 'function' : 'variable', node, true, value);
      info.defaultExport = 'default';
    }
    return;
  }

  const clause = named(node).find((child) => child.type === 'export_clause');
  if (clause) {
    for (const specifier of named(clause)) {
      const name = specifier.type === 'export_specifier' ? specifier.childForFieldName('name')?.text : undefined;
      if (!name) continue;
      const exported = specifier.childForFieldName('alias')?.text ?? name;
      if (from) info.reexports.push({ exported, imported: name, from });
      else localExports.push([name, exported]);
    }
    return;
  }

  if (from) {
    // `export * from './x'` and `export * as ns from './x'`
    const namespace = named(node).find((child) => child.type === 'namespace_export');
    const name = namespace ? named(namespace).find((child) => child.type === 'identifier')?.text : undefined;
    info.reexports.push({ exported: name ?? '*', imported: '*', from });
  }
}

/** The test that a statement is, and those in it. `it.each` and a title made at run time name none. */
function testsInto(statement: Node, info: FileInfo, around = 'test ', titles = ''): void {
  const call = statement.type === 'expression_statement' ? named(statement)[0] : undefined;
  const called = call?.childForFieldName('function');
  if (!called || !/^(identifier|member_expression)$/.test(called.type) || !/^(describe|it|test)(\.\w+)*$/.test(called.text)) return;
  const [title, ...rest] = named(call!.childForFieldName('arguments')!);
  if (!title || !/^(string|template_string)$/.test(title.type) || title.text.includes('${')) return;
  const path = `${titles}\0${title.text.slice(1, -1)}`;
  const name = around + createHash('sha1').update(path).digest('hex').slice(0, 6);
  (info.tests ??= []).push({ name, title: title.text.slice(1, -1).replace(/\s+/g, ' '), kind: 'function', startLine: statement.startPosition.row + 1, endLine: statement.endPosition.row + 1, exported: false, refs: [], memberRefs: [] });
  // A name has a limit: what is deeper is its describe's.
  if (name.length < 100) for (const part of rest) for (const inner of named(part.childForFieldName('body') ?? part)) testsInto(inner, info, `${name}.`, path);
}

function extract(root: Node, check?: Check): FileInfo {
  const info: FileInfo = { symbols: [], imports: [], reexports: [], defaultExport: null, exportAliases: {} };
  if (check === 'exports') info.namedExports = new Map();
  const localExports: LocalExports = [];
  const topLevel = new Set<number>();
  for (const statement of named(root)) {
    if (statement.type === 'import_statement') importInto(statement, info);
    else if (check === 'imports') {
      if (statement.childForFieldName('source')) exportInto(statement, info, localExports);
      for (const declarator of named(statement)) {
        if (declarator.type === 'variable_declarator') {
          topLevel.add(declarator.id);
          requireInto(declarator, info);
        }
      }
    } else if (statement.type === 'export_statement') exportInto(statement, info, localExports);
    else if (statement.type === 'expression_statement') {
      // `namespace X {}` is wrapped in an expression statement.
      const inner = named(statement)[0];
      if (inner && (inner.type === 'internal_module' || inner.type === 'module')) declare(inner, statement, info, false);
      // `require('./setup')`, `import('./a').then(...)` at the top level: used by the file.
      else {
        references(statement, info);
        if (!check) testsInto(statement, info);
      }
    } else declare(statement, statement, info, false);
  }
  for (const [local, exported] of localExports) {
    if (exported !== 'default') info.namedExports?.set(exported, null);
    let known = false;
    for (const symbol of info.symbols) {
      if (symbol.name !== local && !symbol.name.startsWith(`${local}.`)) continue;
      symbol.exported = true;
      known = true;
    }
    if (!known) continue;
    if (exported === 'default') info.defaultExport = local;
    else if (exported !== local) info.exportAliases[exported] = local;
  }
  if (check === 'imports') {
    const direct = importedFields(root, info.imports);
    const seen = new Set<string>();
    // Passed on under no name of this file: `export { a } from './b'` needs `a` as an import does.
    for (const { imported, from } of info.reexports) info.imports.push({ local: '', imported, from });
    info.modules = [];
    for (const node of root.descendantsOfType(['import_statement', 'import_require_clause', 'export_statement', 'call_expression', 'variable_declarator'])) {
      if (!node) continue;
      if (node.type === 'variable_declarator') {
        if (!topLevel.has(node.id)) {
          const before = info.imports.length;
          requireInto(node, info, true);
          for (let i = info.imports.length - 1; i >= before; i--) {
            const item = info.imports[i]!;
            const key = `${item.from}\0${item.imported}`;
            if (seen.has(key)) info.imports.splice(i, 1);
            else seen.add(key);
          }
        }
        continue;
      }
      const from = stringValue(node.childForFieldName('source')) || requested(node);
      if (from) info.modules.push({ from, names: [] });
      // `const f = require('./a').f`: no identifier has a space, as above.
      const name = direct.get(node.id);
      if (from && name) info.imports.push({ local: `import ${from} ${name}`, imported: name, from });
    }
  }
  if (check === 'names') Object.assign(info, freeNames(root));
  if (info.namedExports) {
    const classes = classMembers(root);
    const kin = withParents(new Map([...declaredFields(root), ...classes]));
    const asked = signatures(root, kin);
    const enums = enumMembers(root);
    const objects = objectKeys(root);
    info.kin = new Map();
    info.signatures = new Map();
    info.enums = new Map();
    for (const name of info.namedExports.keys()) {
      const local = Object.hasOwn(info.exportAliases, name) ? info.exportAliases[name]! : name;
      const own = classes.get(local);
      const members = enums.get(local) ?? (own?.of.length ? null : own?.statics) ?? objects.get(local);
      if (members) info.enums.set(name, members);
      const type = kin.get(local);
      info.namedExports.set(name, type?.of.length === 0 ? type.fields : null);
      const from = (parent: string) => info.imports.find((item) => item.local === parent);
      if (type?.of.length) info.kin.set(name, { fields: type.fields, of: type.of.map((parent) => `${from(parent)?.imported} ${from(parent)?.from}`) });
      const signature = asked.get(local);
      if (signature) info.signatures.set(name, signature);
    }
    // A default export by its own name too: to who has it through an index it is that one.
    const main = info.defaultExport && asked.get(info.defaultExport);
    if (main) for (const name of ['default', info.defaultExport!]) if (!info.namedExports.has(name)) info.signatures.set(name, main);
    for (const item of info.reexports) info.namedExports.set(item.exported, null);
    const isModule = named(root).some((node) => node.type === 'export_statement');
    // `?`: what CommonJS gives is not compared behind an index. Its code says so: the word alone may be in a comment or a path, `from './exports/svg'`.
    if (!isModule || /\bexports\b/.test(root.text)) for (const name of commonNames(root)) info.namedExports.set(isModule ? '?' : name, null).set('?', null);
    info.repeated = repeated(root);
  }
  return info;
}

// ---- Python ----------------------------------------------------------------------------------

/** Statements whose blocks still run at module level: what they import and define is the module's. */
const PYTHON_BLOCKS = new Set(['if_statement', 'elif_clause', 'else_clause', 'try_statement', 'except_clause', 'finally_clause', 'with_statement', 'for_statement', 'while_statement', 'block']);

/** The plain names of a target: `a`, `a, (b, *c)`, not `a.b` nor `a[0]`. */
const targetNames = (target: Node | null): string[] =>
  target?.type === 'identifier' ? [target.text] : target && /_pattern$|^(pattern_list|tuple|list|as_pattern_target)$/.test(target.type) ? named(target).flatMap(targetNames) : [];

/** The plain names an assignment binds: `A = B = 1`, `a, b = 1, 2`, `x: int`. */
function pythonTargets(assignment: Node): string[] {
  const names: string[] = [];
  for (let node: Node | null = assignment; node?.type === 'assignment'; node = node.childForFieldName('right')) names.push(...targetNames(node.childForFieldName('left')));
  return names;
}

/** The exceptions that catch an import that fails. */
const IMPORT_FAILS = /\b(ImportError|ModuleNotFoundError|(Base)?Exception)\b/;

/** Whether a `with` goes on when an import in it fails, or wants it to: `suppress(ImportError)`, `pytest.raises(ImportError)`. */
function suppressesImport(statement: Node): boolean {
  return named(statement).filter((part) => part.type === 'with_clause').flatMap(named).some((item) => {
    const value = item.childForFieldName('value');
    const call = value?.type === 'as_pattern' ? named(value)[0] : value;
    if (call?.type !== 'call' || !/^((contextlib\.)?suppress|(pytest\.)?raises|self\.assertRaises)$/.test(call.childForFieldName('function')?.text ?? '')) return false;
    const given = call.childForFieldName('arguments');
    return !!given && named(given).some((part) => !['keyword_argument', 'string', 'comment'].includes(part.type) && IMPORT_FAILS.test(part.text));
  });
}

/** Whether an import is in a `try` that goes on without it (`except ImportError:`), or in such a `with`. With `then`, also whether it is what is done instead. `known`: what each clause and `try` said, asked once for all the imports in it. */
function isHandled(node: Node, known: Map<number, boolean>, then = false): boolean {
  const once = (at: Node, ask: () => boolean): boolean => {
    if (!known.has(at.id)) known.set(at.id, ask());
    return known.get(at.id)!;
  };
  let child = node;
  for (let at = node.parent; at && at.type !== 'function_definition'; child = at, at = at.parent) {
    if (then && at.type === 'except_clause' && once(at, () => /^except[^:]*\b(ImportError|ModuleNotFoundError)\b/.test(at.text))) return true;
    if (at.type === 'with_statement' && once(at, () => suppressesImport(at))) return true;
    if (at.type !== 'try_statement' || at.childForFieldName('body')?.id !== child.id) continue;
    const goesOn = (clause: Node): boolean => {
      const caught = named(clause).filter((part) => part.type !== 'block' && part.type !== 'comment');
      return !caught.length || caught.some((part) => IMPORT_FAILS.test(part.text));
    };
    if (once(at, () => named(at).some((clause) => clause.type === 'except_clause' && goesOn(clause)))) return true;
  }
  return false;
}

/** What an import statement of Python binds, `*` aside. `import a.b` binds `a`; what is used through it is in `a/b`. */
function pythonImports(node: Node): ImportInfo[] {
  const module = node.childForFieldName('module_name');
  return node.childrenForFieldName('name').flatMap((item): ImportInfo[] => {
    if (!item) return [];
    const name = item.childForFieldName('name')?.text ?? item.text;
    const alias = item.childForFieldName('alias')?.text;
    return [module ? { local: alias ?? name, imported: name, from: pythonModule(module.text) } : { local: alias ?? (name.split('.', 1)[0] as string), imported: '*', from: pythonModule(name) }];
  });
}

/** Whether a node is inside a function or a class: what it binds is not the module's. */
function isInner(node: Node): boolean {
  let around = node.parent;
  while (around && !/^(function|class)_definition$/.test(around.type)) around = around.parent;
  return around !== null;
}

/**
 * A Python module: every top-level function, class and assignment is a declaration,
 * and every name bound at module level, imports included, can be imported from it.
 */
function extractPython(root: Node, check?: Check): FileInfo {
  const info: FileInfo = { symbols: [], imports: [], reexports: [], defaultExport: null, exportAliases: {} };
  if (check === 'exports') {
    info.namedExports = new Map();
    info.signatures = new Map();
    info.enums = new Map();
    info.classes = new Map();
  }
  const handled = new Set<ImportInfo>();
  const known = new Map<number, boolean>();
  /** What has its name from Python's `enum` or `pydantic` and from nowhere else: `enum.Enum`, `pydantic.BaseModel`, or `enum.*` for the module. */
  const standard = new Map<string, string>();
  // A name bound twice is one or the other: what is known of it no longer holds.
  const bind = (name: string, fields: Set<string> | null = null, signature: Signature | null = null, members: Set<string> | null = null, all: Set<string> | null = null): void => {
    // A module with `__getattr__` can supply any name.
    if (name === '__getattr__') bind('?'), (name = '*');
    const again = info.namedExports?.has(name);
    info.namedExports?.set(name, again ? null : fields);
    info.signatures?.delete(name);
    if (signature && !again) info.signatures?.set(name, signature);
    info.enums?.delete(name);
    if (members && !again) info.enums?.set(name, members);
    info.classes?.delete(name);
    if (all && !again) info.classes?.set(name, all);
    standard.delete(name);
  };
  /** Whether a class has no base but one of Python's own enums, with `str` or `int` beside it. */
  const isEnum = (definition: Node): boolean => {
    const bases = (definition.childForFieldName('superclasses')?.namedChildren ?? []).map((base) => base?.text ?? '');
    const own = bases.filter((base) => !/^(str|int)$/.test(base) || info.namedExports?.has(base));
    const [local = '', ...rest] = own[0]?.split('.') ?? [];
    return own.length === 1 && /^enum\.(\*\.)?(Enum|IntEnum|StrEnum|Flag|IntFlag)$/.test([standard.get(local), ...rest].join('.'));
  };
  /** Whether a class has no base but `BaseModel` from `pydantic`. */
  const isModel = (definition: Node): boolean => {
    const bases = (definition.childForFieldName('superclasses')?.namedChildren ?? []).map((base) => base?.text ?? '');
    const [local = '', ...rest] = bases[0]?.split('.') ?? [];
    return bases.length === 1 && /^pydantic\.(\*\.)?BaseModel$/.test([standard.get(local), ...rest].join('.'));
  };
  /** How many names are bound above the last `import *`. */
  let above = 0;
  const visit = (block: Node, owner: string | null, top: boolean): void => {
    for (const statement of named(block)) {
      const node = statement.type === 'decorated_definition' ? statement.childForFieldName('definition') : statement;
      if (!node) continue;
      if (node.type === 'import_statement' || node.type === 'import_from_statement') {
        if (owner) continue;
        for (const item of pythonImports(node)) {
          info.imports.push(item);
          // A name imported at module level can be imported from here in turn.
          if (item.imported !== '*') info.reexports.push({ exported: item.local, imported: item.imported, from: item.from });
          const qualified = `${item.from}.${item.imported}`;
          const isOnly = !info.namedExports?.has(item.local) || standard.get(item.local) === qualified;
          bind(item.local);
          if ((item.from === 'enum' || item.from === 'pydantic') && isOnly) standard.set(item.local, qualified);
          if (check === 'imports' && isHandled(node, known)) handled.add(item);
        }
        const from = pythonModule(node.childForFieldName('module_name')?.text ?? '');
        if (named(node).some((child) => child.type === 'wildcard_import')) {
          info.imports.push({ local: '*', imported: '*', from });
          info.reexports.push({ exported: '*', imported: '*', from });
          above = info.namedExports?.size ?? 0;
          info.namedExports?.set('*', null);
        }
      } else if (check === 'imports') {
        if (!owner && PYTHON_BLOCKS.has(node.type)) visit(node, null, false);
      } else if (node.type === 'function_definition' || node.type === 'class_definition') {
        const name = node.childForFieldName('name')?.text;
        if (!name) continue;
        const kind = node.type === 'class_definition' ? 'class' : owner ? 'method' : 'function';
        if (top) add(info, owner ? `${owner}.${name}` : name, kind, statement, true, statement, name);
        if (owner) continue;
        const decorators = named(statement).filter((child) => child.type === 'decorator');
        if (!top || !check) bind(name);
        else if (kind === 'class') bind(name, pythonFields(node, decorators, false, !decorators.length && isModel(node)), decorators.length ? null : pythonConstructor(node), !decorators.length && isEnum(node) ? pythonEnum(node) : null, info.classes && !decorators.length ? pythonMembers(node) : null);
        else bind(name, null, decorators.length ? null : pythonSignature(node));
        const body = node.childForFieldName('body');
        if (top && kind === 'class' && body) visit(body, name, true);
      } else if (node.type === 'type_alias_statement') {
        // `type Rows[T] = list[T]`
        const name = node.childForFieldName('left')?.descendantsOfType('identifier')[0]?.text;
        if (!name) continue;
        if (top) add(info, owner ? `${owner}.${name}` : name, owner ? 'field' : 'type', statement, true, node, name);
        if (!owner) bind(name);
      } else if (node.type === 'delete_statement') {
        if (!owner) for (const id of node.descendantsOfType('identifier')) if (id && info.namedExports?.has(id.text)) bind(id.text);
      } else if (node.type === 'expression_statement') {
        for (const assignment of named(node)) {
          const names = pythonTargets(assignment);
          // `A = B = f()`: read once for all of them.
          const used = top && names.length ? references(assignment, info) : undefined;
          for (const [i, name] of names.entries()) {
            if (top) add(info, owner ? `${owner}.${name}` : name, owner ? 'field' : 'variable', statement, true, assignment, name, used && i * used.refs.length > MAX_TOGETHER ? NOTHING : used);
            if (!owner) bind(name);
          }
          // `Loan.taken = property(...)`: the class has more than its body says.
          const target = assignment.childForFieldName('left');
          const object = target?.type === 'attribute' ? target.childForFieldName('object')?.text : undefined;
          if (object && info.namedExports?.has(object)) bind(object);
        }
      } else if (!owner && PYTHON_BLOCKS.has(node.type)) visit(node, null, false);
    }
  };
  visit(root, null, true);
  // Each class among them may be one that it brings.
  for (const name of [...(info.namedExports?.keys() ?? [])].slice(0, above)) {
    info.namedExports?.set(name, null);
    info.signatures?.delete(name);
    info.enums?.delete(name);
    info.classes?.delete(name);
  }
  // What a loop, a `with ... as` and a `:=` bind outside every function and class.
  for (const node of check === 'exports' ? root.descendantsOfType(['for_statement', 'as_pattern_target', 'named_expression']) : []) {
    if (node && !isInner(node)) targetNames(node.childForFieldName('left') ?? node.childForFieldName('name') ?? node).forEach((name) => bind(name));
  }
  // An enum can be given members after its class: `for name in names: setattr(Status, name, name)`.
  for (const name of info.enums?.keys() ?? []) if (new RegExp(`\\bsetattr\\(\\s*${name}\\b|\\b(extend_enum|_add_alias_)\\(`).test(root.text)) info.enums?.delete(name);
  if (check === 'imports') {
    info.modules = [];
    const inner: ImportInfo[] = [];
    for (const node of root.descendantsOfType(['import_statement', 'import_from_statement'])) {
      if (node && isInner(node) && !isHandled(node, known)) inner.push(...pythonImports(node));
      if (!node || isHandled(node, known, true)) continue;
      const module = node.childForFieldName('module_name');
      const names = node.childrenForFieldName('name').flatMap((item) => (item ? [item.childForFieldName('name')?.text ?? item.text] : []));
      if (module) info.modules.push({ from: pythonModule(module.text), names });
      else for (const name of names) info.modules.push({ from: pythonModule(name), names: [] });
    }
    importedPythonFields(root, info.imports);
    for (const item of handled) item.indirect = true;
    // shortcut: of an import in a function only whether the name is there, follow its calls and fields when they are missed.
    info.imports.push(...inner.map((item) => ({ ...item, local: `import ${item.local}` })));
  }
  if (check === 'names') Object.assign(info, freeNames(root));
  return info;
}

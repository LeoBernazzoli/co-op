// Bundles the two runnable artifacts:
//   plugin/dist/coop.mjs               the CLI + hook handlers + daemon (no runtime dependencies)
//   plugin/dist/graph.mjs              the code graph and its parser, loaded by the daemon only
//   plugin/dist/view.html              the live page served by `coop view`
//   plugin/dist/LICENSES.txt           the licences of what is in plugin/dist
//   packages/server/dist/coop-server.cjs   the relay server
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** Every source file, so the build id changes exactly when the code does. */
function sources(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (name === 'node_modules' || name === 'dist') continue;
    if (statSync(full).isDirectory()) sources(full, out);
    else if (name.endsWith('.ts') || name.endsWith('.html')) out.push(full);
  }
  return out;
}
const hash = createHash('sha1');
for (const file of sources(join(root, 'packages'))) hash.update(readFileSync(file));
const buildId = `${version}+${hash.digest('hex').slice(0, 10)}`;

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  absWorkingDir: root,
  logLevel: 'info',
  define: { __COOP_BUILD__: JSON.stringify(buildId) },
};

await build({
  ...common,
  format: 'esm',
  entryPoints: ['packages/daemon/src/cli.ts'],
  outfile: 'plugin/dist/coop.mjs',
});

// The parser is a separate file so that the hook client, started at every tool
// call, stays small. Its WebAssembly modules are looked up next to it.
await build({
  ...common,
  format: 'esm',
  entryPoints: ['packages/graph/src/index.ts'],
  outfile: 'plugin/dist/graph.mjs',
});
const parser = join(root, 'plugin', 'dist', 'web-tree-sitter.wasm');
copyFileSync(join(root, 'node_modules', 'web-tree-sitter', 'web-tree-sitter.wasm'), parser);
// Copied with its mode, which a package may ship as executable: it is data.
chmodSync(parser, 0o644);
const grammars = [
  ['tree-sitter-typescript', 'tree-sitter-typescript.wasm'],
  ['tree-sitter-typescript', 'tree-sitter-tsx.wasm'],
  ['tree-sitter-python', 'tree-sitter-python.wasm'],
  ['tree-sitter-go', 'tree-sitter-go.wasm'],
  ['tree-sitter-java', 'tree-sitter-java.wasm'],
  ['tree-sitter-c-sharp', 'tree-sitter-c_sharp.wasm'],
  ['tree-sitter-rust', 'tree-sitter-rust.wasm'],
];
// Packed: 10 MiB become 0.6, at every install and update.
for (const [pkg, file] of grammars) {
  const grammar = readFileSync(join(root, 'node_modules', pkg, file));
  const packed = join(root, 'plugin', 'dist', `${file}.br`);
  // Another Node.js may pack the same bytes in another way: a file that holds this grammar already stays as it is.
  if (!existsSync(packed) || !brotliDecompressSync(readFileSync(packed)).equals(grammar)) writeFileSync(packed, brotliCompressSync(grammar));
}

/** co-op's licence and those of the packages whose code is in an artifact: they ask that every copy carries them. */
const licenses = (packages) =>
  [['co-op', join(root, 'LICENSE')], ...packages.map((pkg) => [pkg, join(root, 'node_modules', pkg, 'LICENSE')])]
    .map(([name, file]) => `${name}\n${'='.repeat(name.length)}\n\n${readFileSync(file, 'utf8').trim()}\n`)
    .join('\n\n');
// TypeScript's grammar is built on JavaScript's.
writeFileSync(join(root, 'plugin', 'dist', 'LICENSES.txt'), licenses(['web-tree-sitter', ...new Set(grammars.map(([pkg]) => pkg)), 'tree-sitter-javascript']));

// The page `coop view` serves: one self-contained file, read by the daemon from next to its bundle.
copyFileSync(join(root, 'packages', 'daemon', 'src', 'view.html'), join(root, 'plugin', 'dist', 'view.html'));

await build({
  ...common,
  format: 'cjs',
  // An older Node.js has to be able to parse the file to say that it is too old (packages/server/src/node.ts).
  target: 'node12',
  supported: { 'node-colon-prefix-require': true },
  entryPoints: ['packages/server/src/main.ts'],
  banner: { js: `#!/usr/bin/env node\n/*\n${licenses(['ws'])}*/` },
  outfile: 'packages/server/dist/coop-server.cjs',
});

console.log(`built ${buildId}`);

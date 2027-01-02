// A playground for trying co-op alone, with two real Claude Code sessions: one origin
// repository, two clones (alice and bob) and a relay. Prints what to paste where, and
// keeps the relay running until interrupted.
//
//   node scripts/live-world.mjs
import './check-node.mjs';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COOP, makeWorld, removeTree, run, SERVER, startRelay } from '../test/helpers.mjs';

const TOKEN = 'live-token';

if (!existsSync(SERVER)) {
  console.error('The relay has not been built. Run npm run build first.');
  process.exit(1);
}

const makePlayground = () => makeWorld(
  {
    'README.md': '# Notes app\n\nA tiny notes app used to try co-op.\n',
    'src/Toolbar.tsx':
      "import { Button } from './Button';\n\n" +
      'export function Toolbar({ onNew }: { onNew: () => void }) {\n' +
      '  return (\n' +
      '    <div className="toolbar">\n' +
      '      <Button label="New" onClick={onNew} />\n' +
      '    </div>\n' +
      '  );\n' +
      '}\n',
    'src/Button.tsx':
      'export function Button({ label, onClick }: { label: string; onClick: () => void }) {\n' +
      '  return <button onClick={onClick}>{label}</button>;\n' +
      '}\n',
    'src/App.tsx':
      "import { Toolbar } from './Toolbar';\n\n" +
      'export function App() {\n' +
      '  return (\n' +
      '    <main>\n' +
      '      <Toolbar onNew={() => {}} />\n' +
      '    </main>\n' +
      '  );\n' +
      '}\n',
    'src/pages/Settings.tsx': 'export function Settings() {\n  return <h1>Settings</h1>;\n}\n',
  },
  ['alice', 'bob'],
);

// Wait for any git or relay that is starting before removing the folder it is working in.
const stopped = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stopped.abort());
process.stdout.on('error', () => stopped.abort()); // the terminal or pipe closed

// Even if makeWorld fails halfway through, we know where to clean up.
const temp = mkdtempSync(join(realpathSync(tmpdir()), 'coop-playground-'));
Object.assign(process.env, { TMPDIR: temp, TEMP: temp, TMP: temp });
let world;
let relay;
try {
  world = await makePlayground();
  if (!stopped.signal.aborted) relay = await startRelay(world.dir, TOKEN);
  if (!stopped.signal.aborted) {
    // startRelay checks for 'close'. The process may already have exited with its output still open.
    if (relay.child.exitCode !== null || relay.child.signalCode) throw new Error('the relay ended as it started');
    ready(world, relay);
    await Promise.race([once(stopped.signal, 'abort'), once(relay.child, 'close')]);
  }
} catch (error) {
  if (!stopped.signal.aborted) {
    console.error(`The playground could not start: ${error.message}`);
    process.exitCode = 1;
  }
} finally {
  try {
    if (relay) {
      for (const clone of Object.values(world.clones)) await run(process.execPath, [COOP, 'stop'], { cwd: clone });
    }
  } finally {
    await relay?.stop();
    removeTree(temp);
  }
}

function ready(world, relay) {
  // The rules are for both shells on Windows: Claude Code runs commands in PowerShell there, and a `Bash(...)` rule does not count for those (#679).
  const allowed = ['coop:*', 'git add:*', 'git commit:*', 'git fetch:*'];
  const plugin = join(import.meta.dirname, '..', 'plugin');
  const claude = (name) =>
    process.platform === 'win32'
      ? `cd "${world.clones[name]}"; $env:COOP_SERVER='${relay.url}'; $env:COOP_TOKEN='${TOKEN}'; $env:COOP_USER='${name}'; $env:COOP_SHARE_CODE='true'; ` +
        `claude --plugin-dir "${plugin}" --allowedTools ${allowed.flatMap((rule) => [`"Bash(${rule})"`, `"PowerShell(${rule})"`]).join(' ')}`
      : `cd "${world.clones[name]}" && COOP_SERVER=${relay.url} COOP_TOKEN=${TOKEN} COOP_USER=${name} COOP_SHARE_CODE=true ` +
        `claude --plugin-dir "${plugin}" --allowedTools ${allowed.map((rule) => `"Bash(${rule})"`).join(' ')}`;
  console.log(`
The playground is ready. Leave this running; Ctrl-C deletes it.

1. In a second terminal, be Alice:

${claude('alice')}

   and paste:  Add a dark mode button to the toolbar, right after New. App keeps the theme in state. Commit when done.

2. At the same time, in a third terminal, be Bob:

${claude('bob')}

   and paste:  Add a search box to the toolbar, right after New. App keeps the query in state. Commit when done.

   Both want the same line. Ask either of them for \`coop view\` to watch it on the board.

3. Merge. One agent built on the other's work, and both say whose branch goes first.

   If it is Alice's:

git -C "${world.clones.alice}" push origin feat/alice:main

   then tell Bob:  Alice's branch is on main now. Run git fetch and coop restack.

   If it is Bob's:

git -C "${world.clones.bob}" push origin feat/bob:main

   then tell Alice:  Bob's branch is on main now. Run git fetch and coop restack.

   The second branch now merges without a conflict, with both features in it.
`);
}

// A playground for trying co-op alone, with two real Claude Code sessions: one origin
// repository, two clones (alice and bob) and a relay. Prints what to paste where, and
// keeps the relay running until interrupted.
//
//   node scripts/live-world.mjs
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`co-op: Node.js 22.13 or newer is needed, and this is ${process.versions.node} (${process.execPath})`);
  process.exit(1);
}

const SERVER = join(import.meta.dirname, '..', 'packages', 'server', 'dist', 'coop-server.cjs');
// plugin/dist/ comes with the clone, the relay does not.
if (!existsSync(SERVER)) {
  console.error('The relay is not built. Run npm run build first, then this again.');
  process.exit(1);
}

const { COOP, makeWorld, removeTree, run, startRelay } = await import('../test/helpers.mjs');

const TOKEN = 'live-token';

let signalled = false;
let wake;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { signalled = true; wake?.(); });

let dir;
let world;
let relay;
let ready = false;
try {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'coop-test-'));
  world = await makeWorld(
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
    { dir },
  );
  if (signalled) throw new Error('interrupted');
  relay = await startRelay(world.dir, TOKEN);
  if (signalled) throw new Error('interrupted');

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
  ready = true;
  await new Promise((resolve) => {
    wake = resolve;
    if (signalled) resolve();
  });
} catch (error) {
  if (!signalled) {
    console.error(`The playground could not start: ${error.message}`);
    process.exitCode = 1;
  }
} finally {
  // The daemons of the clones, the relay, then the repository and its clones in the temporary folder.
  if (world) for (const clone of Object.values(world.clones)) await run(process.execPath, [COOP, 'stop'], { cwd: clone });
  if (relay) await relay.stop();
  if (dir) removeTree(dir);
}
process.exit(signalled && !ready ? 130 : (process.exitCode ?? 0));

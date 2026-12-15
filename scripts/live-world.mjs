// A playground for trying co-op with real Claude Code sessions: one origin
// repository, two clones (alice and bob) and a relay. Prints how to reach them
// and keeps the relay running until interrupted.
//
//   node scripts/live-world.mjs
//
// Then, in each clone, with the printed environment:
//   claude --plugin-dir <this repo>/plugin
import { COOP, makeWorld, run, startRelay } from '../test/helpers.mjs';

const TOKEN = 'live-token';

const world = await makeWorld(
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
const relay = await startRelay(world.dir, TOKEN);

console.log(JSON.stringify({ dir: world.dir, clones: world.clones, server: relay.url, token: TOKEN }));

const stop = async () => {
  // The daemons of the clones, the relay, then the repository and its clones in the temporary folder.
  for (const clone of Object.values(world.clones)) await run(process.execPath, [COOP, 'stop'], { cwd: clone });
  await relay.stop();
  world.cleanup();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 60_000);

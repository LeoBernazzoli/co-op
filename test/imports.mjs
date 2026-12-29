// What imports.test.mjs and imports-languages.test.mjs share: two files, so that no CI machine waits for all of it.
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { developer, makeWorld, startRelay, waitFor } from './helpers.mjs';

export const shed = {
  'go.mod': 'module example.com/shed\n\ngo 1.24\n',
  'stock/ledger.go': 'package stock\n\ntype Ledger struct {\n\tLevels map[string]*Level\n\tname   string\n}\n\nfunc New(name string) *Ledger { return &Ledger{name: name} }\n\nfunc clean(s string) string { return s }\n',
  'stock/level.go': 'package stock\n\ntype Level struct {\n\tOnHand   int\n\tReserved int\n}\n\nfunc (l *Level) Free() int { return l.OnHand - l.Reserved }\n',
  'stock/find.go': 'package stock\n\nfunc (l *Ledger) Find(sku string) *Level { return l.Levels[sku] }\n\nfunc (l *Ledger) Name() string { return clean(l.name) }\n',
  'stock/os_darwin.go': 'package stock\n\nfunc root() string { return "/" }\n',
  'stock/os_linux.go': 'package stock\n\nfunc root() string { return "/" }\n',
  'main.go': 'package main\n\nfunc main() {}\n',
};

export async function goSetup(t, options = {}, files = shed) {
  const world = await makeWorld(files, ['alice', 'bob']);
  const relay = await startRelay(world.dir, 'go');
  const [alice, bob] = ['alice', 'bob'].map((name) => developer(name, world.clones[name], relay, 'go', { COOP_SHARE_CODE: 'true', ...options }));
  t.after(async () => {
    await Promise.allSettled([alice.stop(), bob.stop()]);
    await relay.stop();
    world.cleanup();
  });
  await Promise.all([alice.hook('SessionStart'), bob.hook('SessionStart')]);
  // Before his graph is loaded a changed file is told without the names of its declarations.
  if (options.COOP_GRAPH !== 'false') await waitFor(async () => (await Promise.all([alice.who(), bob.who()])).every((board) => board.graph.indexed > 0));
  /** Null deletes. */
  const put = async (dev, files, ago = 0) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dev.clone, file)), { recursive: true });
      if (text === null) rmSync(join(dev.clone, file));
      else {
        writeFileSync(join(dev.clone, file), text);
        utimesSync(join(dev.clone, file), Date.now() / 1000 - ago, Date.now() / 1000 - ago);
      }
    }
    await dev.hook('PostToolUse', { tool: 'Bash' });
  };
  const sees = (dev, files, ago = 0) =>
    waitFor(async () => {
      const board = await dev.who();
      return Object.keys(files).every((file) => board.peers.some((p) => p.lights.some((l) => l.path === file && l.touchedAt <= Date.now() - ago * 1000)));
    });
  const propose = async (file, content) => (await alice.hook('PreToolUse', { tool: 'Write', file, toolInput: { content } })).json?.hookSpecificOutput?.additionalContext ?? '';
  return { world, alice, bob, put, sees, propose };
}

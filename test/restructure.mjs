// The world of the adopt-restructure*.test.mjs files: an app, and bob's restructure of it.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

export const helpers = "export const create = (title: string) => ({ title });\nexport const remove = (id: string) => id;\n";
export const row = "export const Row = ({ title }: { title: string }) => <tr>\n  <td>{title}</td>\n  <td><button>Delete</button></td>\n</tr>;\n";
export const list = "import { Row } from './Row';\nexport const List = ({ titles }: { titles: string[] }) => <table>\n  {titles.map((title) => <Row title={title} />)}\n</table>;\n";
export const page = "import { List } from './components/List';\nimport { create } from './lib/documents';\nexport const Page = () => <List titles={[create('a').title]} />;\n";
const world0 = { 'src/lib/documents.ts': helpers, 'src/components/Row.tsx': row, 'src/components/List.tsx': list, 'src/Page.tsx': page, 'AGENTS.md': 'Be kind.\n', 'README.md': 'app\n' };

// bob's restructure: the helpers go to a reducer, the list to a folder of its own.
export const restructured = {
  'src/lib/reducer.ts': helpers.replace('create', 'createDocument'),
  'src/components/list/Row.tsx': row.replace('<button>Delete</button>', '<Actions />').replace('export', "import { Actions } from './Actions';\nexport"),
  'src/components/list/Actions.tsx': "export const Actions = () => (\n  <button>Delete</button>\n);\n\nexport const label = 'Actions';\n",
  'src/components/list/List.tsx': list,
  'src/Page.tsx': page.replace('./components/List', './components/list/List').replace("{ create } from './lib/documents'", "{ createDocument as create } from './lib/reducer'"),
};
export const deleted = ['src/lib/documents.ts', 'src/components/Row.tsx', 'src/components/List.tsx', 'AGENTS.md'];

export const put = (clone, path, text) => {
  mkdirSync(dirname(join(clone, path)), { recursive: true });
  writeFileSync(join(clone, path), text);
};

export async function setup(t, more = {}, env = {}) {
  const world = await makeWorld({ ...world0, ...more }, ['alice', 'bob']);
  const token = 'restructure';
  const relay = await startRelay(world.dir, token);
  const alice = developer('alice', world.clones.alice, relay, token, { COOP_SHARE_CODE: 'true', ...env });
  const bob = developer('bob', world.clones.bob, relay, token, { COOP_SHARE_CODE: 'true', ...env });
  t.after(async () => {
    await Promise.allSettled([alice.stop(), bob.stop()]);
    await relay.stop();
    world.cleanup();
  });
  await Promise.all([alice.hook('SessionStart'), bob.hook('SessionStart')]);
  const sees = (who, other, paths) =>
    waitFor(async () => (await who.who()).peers.some((p) => p.user === other.name && paths.every((path) => p.lights.some((l) => l.kind === 'edit' && l.path === path))), { what: `${other.name}'s changes on the board` });
  /** Everything said to an agent at its next tool calls, until `pattern` shows up. */
  const heard = async (dev, pattern) => {
    let said = '';
    await waitFor(
      async () => {
        said += (await dev.hook('PostToolUse', { tool: 'Bash' })).json?.hookSpecificOutput?.additionalContext ?? '';
        return pattern.test(said);
      },
      { what: `${dev.name} to hear ${pattern}` },
    ).catch((error) => assert.fail(`${error.message}; heard instead: ${said || 'nothing'}`));
    return said;
  };
  const adopt = async (dev, ...args) => {
    const result = await dev.coop('adopt', ...args, '--json');
    return { code: result.code, ...JSON.parse(result.stdout) };
  };
  const states = (result) => Object.fromEntries(result.files.map((file) => [file.path, file.state]));
  /** What the last restack printed. */
  const said = { restack: '' };
  /** bob's branch lands on main; alice restacks; her branch then merges into main the plain way. */
  const land = async () => {
    await git(bob.clone, 'add', '-A');
    await git(bob.clone, 'commit', '-qm', 'restructure');
    await git(bob.clone, 'push', '-q', 'origin', 'HEAD:main');
    await git(alice.clone, 'add', '-A');
    await git(alice.clone, 'commit', '-qm', 'feature on top of the restructure');
    await git(alice.clone, 'fetch', '-q', 'origin');
    const restack = await alice.coop('restack');
    assert.match(restack.stdout, /^coop: merged origin\/main into your branch/, restack.stdout + restack.stderr);
    said.restack = restack.stdout;
    assert.equal(await git(alice.clone, 'status', '--porcelain'), '');
    // What a pull request of her branch would do: a plain merge into main, without a conflict.
    await git(alice.clone, 'checkout', '-q', '--detach', 'origin/main');
    await git(alice.clone, 'merge', '-q', '--no-ff', '-m', 'merge alice', 'feat/alice');
    return (await git(alice.clone, 'ls-files')).split('\n').filter(Boolean).sort();
  };
  return { alice, bob, sees, heard, adopt, states, land, said };
}

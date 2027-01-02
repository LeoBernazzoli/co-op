// On top of a teammate's branch, one side restructures what the other goes on using: the agent is held
// while it does not fit, and `coop restack` names what does not.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, waitFor } from './helpers.mjs';
import { deleted, helpers, list, page, put, restructured, row, setup } from './restructure.mjs';

test('built on part of a teammate\'s branch, she deleted files he changed: held until it fits, and following the text restacks cleanly (#75)', async (t) => {
  const { alice, bob, sees, adopt, states, land, said } = await setup(t);
  // bob adds a helper; alice, who is moving that code, builds on his version of the file.
  const his = helpers + 'export const rename = (title: string) => title.trim();\n';
  put(bob.clone, 'src/lib/documents.ts', his);
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/lib/documents.ts' });
  await sees(alice, bob, ['src/lib/documents.ts']);
  assert.equal((await adopt(alice, 'src/lib/documents.ts', '--from', 'bob')).code, 0);
  // Her restructure: his helpers move with the rest, and the old files go.
  for (const [path, text] of Object.entries(restructured)) put(alice.clone, path, text);
  put(alice.clone, 'src/lib/reducer.ts', his.replace('create', 'createDocument'));
  for (const path of deleted.filter((path) => path !== 'AGENTS.md')) rmSync(join(alice.clone, path));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop')).json, null, 'what she took is all he changed, and she moved it: everything fits');

  // He goes on in the files she deleted: one she had taken, one she had not.
  const button = (text) => text.replace('<button>Delete</button>', '<button>Rename</button><button>Delete</button>');
  const before = (await alice.who()).peers.find((p) => p.user === 'bob').lights.find((l) => l.path === 'src/lib/documents.ts').touchedAt;
  put(bob.clone, 'src/components/Row.tsx', button(row));
  put(bob.clone, 'src/lib/documents.ts', his + 'export const copy = (title: string) => title + " (copy)";\n');
  await bob.hook('PostToolUse', { tool: 'Bash' });
  // Stop reads his versions again only when his lights have moved.
  await waitFor(async () => {
    const lights = (await alice.who()).peers.find((p) => p.user === 'bob').lights;
    return lights.some((l) => l.path === 'src/components/Row.tsx') && lights.find((l) => l.path === 'src/lib/documents.ts').touchedAt !== before;
  });
  const held = (await alice.hook('Stop')).json;
  assert.equal(held?.decision, 'block');
  // Not documents.ts: git carries what he added there to her reducer.ts.
  assert.match(held.reason, /you deleted or moved src\/components\/Row\.tsx, which bob changed\./);
  assert.match(held.reason, /only you can still fix this.*do not leave it for after their merge.*belong in your version too, also where they change what users see.*`coop adopt --all --from bob`.*coop show <file> --from bob --diff/s);
  assert.doesNotMatch(held.reason, /Tell your user|arrived since/);
  assert.equal((await alice.hook('Stop')).json, null, 'held once');

  // She follows the text: the command, then his changes where that code lives now.
  const taken = await adopt(alice, '--all', '--from', 'bob');
  assert.equal(taken.code, 0, JSON.stringify(taken));
  assert.deepEqual(states(taken), { 'src/components/Row.tsx': 'gone', 'src/lib/documents.ts': 'gone' });
  assert.ok(!existsSync(join(alice.clone, 'src/components/Row.tsx')) && !existsSync(join(alice.clone, 'src/lib/documents.ts')), 'what she deleted stays deleted');
  assert.equal(readFileSync(join(alice.clone, 'src/components/list/Row.tsx'), 'utf8'), restructured['src/components/list/Row.tsx'], 'her own files are untouched');
  assert.match((await alice.coop('adopt', '--all', '--from', 'bob')).stdout, /changed on their side, deleted or moved on yours.*coop show src\/components\/Row\.tsx --from bob --diff.*Say in your final answer which files these are and where you put their changes/s);
  put(alice.clone, 'src/components/list/Actions.tsx', button(restructured['src/components/list/Actions.tsx']));
  put(alice.clone, 'src/lib/reducer.ts', readFileSync(join(alice.clone, 'src/lib/reducer.ts'), 'utf8') + 'export const copy = (title: string) => title + " (copy)";\n');
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop', { session: 'alice-later' })).json, null, 'it fits now');

  const files = await land();
  assert.deepEqual(files, ['AGENTS.md', 'README.md', 'src/Page.tsx', 'src/components/list/Actions.tsx', 'src/components/list/List.tsx', 'src/components/list/Row.tsx', 'src/lib/reducer.ts']);
  assert.match(readFileSync(join(alice.clone, 'src/components/list/Actions.tsx'), 'utf8'), /Rename/);
  assert.match(readFileSync(join(alice.clone, 'src/lib/reducer.ts'), 'utf8'), /rename.*copy/s);
  // A clean merge of a deletion says nothing about his changes: restack names the files, and how to see what he changed.
  const shown = /src\/components\/Row\.tsx, src\/lib\/documents\.ts: changed by bob, deleted or moved on your branch\..*only if they were carried over by hand.*What they changed: (git diff \w+ origin\/main -- src\/components\/Row\.tsx src\/lib\/documents\.ts)\..*tell your user/s.exec(said.restack);
  assert.ok(shown, said.restack);
  const theirs = await git(alice.clone, ...shown[1].split(' ').slice(1));
  assert.match(theirs, /\+.*<button>Rename<\/button>/);
  assert.match(theirs, /\+export const copy/);
});

test('built on a teammate\'s branch, she makes a prop required that his new file does not give: held, and following the text restacks cleanly (#85)', async (t) => {
  const { alice, bob, sees, adopt, land, said } = await setup(t);
  const his = row.replace('<td>{title}</td>', '<td className="title">{title}</td>');
  put(bob.clone, 'src/components/Row.tsx', his);
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  // A file he created, which she takes too: what she changes in it is measured from his version.
  const card = "export const Card = ({ title }: { title: string }) => <b>{title}</b>;\n";
  put(bob.clone, 'src/components/Card.tsx', card);
  await bob.hook('PostToolUse', { tool: 'Write', file: 'src/components/Card.tsx' });
  await sees(alice, bob, ['src/components/Row.tsx', 'src/components/Card.tsx']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  // On his version, a prop that is optional: his new file, written for his Row, still builds.
  const optional = his.replace('{ title }: { title: string }', '{ title, onDelete }: { title: string; onDelete?: () => void }').replace('<button>', '<button onClick={onDelete}>');
  put(alice.clone, 'src/components/Row.tsx', optional);
  await alice.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  const use = "import { Card } from './Card';\nimport { Row } from './Row';\nexport const sample = <Row title=\"a\" />;\nexport const card = <Card title=\"a\">text</Card>;\n";
  put(bob.clone, 'src/components/Row.sample.tsx', use);
  put(bob.clone, 'src/lib/more.ts', "import { create } from './documents';\nexport const more = create('b');\n");
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, ['src/components/Row.sample.tsx', 'src/lib/more.ts']);
  assert.equal((await alice.hook('Stop')).json, null, 'an optional prop, and a file of his that uses nothing she changed: no hold');

  // Required: git merges his new file as it is, and the merge does not build.
  put(alice.clone, 'src/components/Row.tsx', optional.replace('onDelete?:', 'onDelete:'));
  put(alice.clone, 'src/components/List.tsx', list.replace('<Row title={title} />', '<Row title={title} onDelete={() => {}} />'));
  put(alice.clone, 'src/components/Card.tsx', card.replace('{ title }: { title: string }', '{ title, tone, children }: { title: string; tone: string; children: string }'));
  // The same for a parameter of a function his other new file calls.
  put(alice.clone, 'src/lib/documents.ts', helpers.replace('(title: string) => ({ title })', '(title: string, owner: string) => ({ title, owner })'));
  put(alice.clone, 'src/Page.tsx', page.replace("create('a')", "create('a', 'me')"));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  const held = (await alice.hook('Stop')).json;
  assert.equal(held?.decision, 'block');
  assert.match(held.reason, /bob's unmerged src\/components\/Row\.sample\.tsx uses `Row` without `onDelete`, which your src\/components\/Row\.tsx now requires\./);
  assert.match(held.reason, /Row\.sample\.tsx uses `Card` without `tone`, which your src\/components\/Card\.tsx now requires\./, 'not `children`, which stands between the tags');
  assert.match(held.reason, /bob's unmerged src\/lib\/more\.ts uses `create` without `owner`, which your src\/lib\/documents\.ts now requires\./);
  assert.match(held.reason, /the result will not build.*only you can still fix this.*`coop adopt --all --from bob`.*change their files to fit yours, build and test/s);
  assert.doesNotMatch(held.reason, /no longer has|That is a conflict/);
  assert.equal((await alice.hook('Stop')).json, null, 'held once');

  // She follows the text: his files in her tree, his use given what her Row requires.
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  assert.equal(readFileSync(join(alice.clone, 'src/components/Row.sample.tsx'), 'utf8'), use);
  put(alice.clone, 'src/components/Row.sample.tsx', use.replace('/>', 'onDelete={() => {}} />').replace('<Card', '<Card tone="calm"'));
  put(alice.clone, 'src/lib/more.ts', readFileSync(join(alice.clone, 'src/lib/more.ts'), 'utf8').replace("create('b')", "create('b', 'me')"));
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop', { session: 'alice-later' })).json, null, 'it fits now');
  await land();
  assert.doesNotMatch(said.restack, /do not fit/, 'nothing to say about a merge that fits');
  assert.match(readFileSync(join(alice.clone, 'src/components/Row.sample.tsx'), 'utf8'), /onDelete/);
  assert.match(readFileSync(join(alice.clone, 'src/components/Row.tsx'), 'utf8'), /onDelete: \(\) => void.*className="title"/s);
});

test('after her last turn he uses her function and component the old way: restack merges and names what does not fit (#87)', async (t) => {
  const { alice, bob, sees, adopt, land, said } = await setup(t, { 'src/lib/text.ts': 'export const clean = (text: string) => text.trim();\n' });
  const his = row.replace('<td>{title}</td>', '<td className="title">{title}</td>');
  put(bob.clone, 'src/components/Row.tsx', his);
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  await sees(alice, bob, ['src/components/Row.tsx']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  put(alice.clone, 'src/components/Row.tsx', his.replace('{ title }: { title: string }', '{ title, onDelete }: { title: string; onDelete: () => void }'));
  put(alice.clone, 'src/components/List.tsx', list.replace('<Row title={title} />', '<Row title={title} onDelete={() => {}} />'));
  put(alice.clone, 'src/lib/documents.ts', helpers.replace('create', 'createDocument'));
  put(alice.clone, 'src/Page.tsx', page.replace('{ create }', '{ createDocument as create }'));
  // Her new file uses a helper that he removes from a file she did not change.
  put(alice.clone, 'src/lib/shout.ts', "import { clean } from './text';\nexport const shout = (text: string) => clean(text) + '!';\n");
  await alice.hook('PostToolUse', { tool: 'Bash' });
  assert.equal((await alice.hook('Stop')).json, null, 'everything he has fits');
  // Restack is often run later, by a daemon it has to start.
  await alice.stop();

  put(bob.clone, 'src/components/Row.sample.tsx', "import { Row } from './Row';\nexport const sample = <Row title=\"a\" />;\n");
  put(bob.clone, 'src/lib/more.ts', "import { create } from './documents';\nexport const more = create('b');\n");
  // Passed on, it is as broken (#363).
  put(bob.clone, 'src/lib/index.ts', "export { create } from './documents';\n");
  // This one fits: a name she kept.
  put(bob.clone, 'src/lib/fits.ts', "import { remove } from './documents';\nexport const gone = remove('b');\n");
  put(bob.clone, 'src/lib/text.ts', 'export const tidy = (text: string) => text.trim();\n');
  await land();
  assert.match(said.restack, /The merge is made, but these do not fit together/);
  assert.match(said.restack, /  src\/components\/Row\.sample\.tsx from origin\/main uses `Row` without `onDelete`, which your src\/components\/Row\.tsx now requires\n/);
  assert.match(said.restack, /  src\/lib\/more\.ts from origin\/main uses `create`, which your src\/lib\/documents\.ts no longer has\n/);
  assert.match(said.restack, /  src\/lib\/index\.ts from origin\/main uses `create`, which your src\/lib\/documents\.ts no longer has\n/);
  assert.match(said.restack, /  your src\/lib\/shout\.ts uses `clean`, which src\/lib\/text\.ts on origin\/main no longer has\n/);
  assert.doesNotMatch(said.restack, /fits\.ts|List\.tsx|Page\.tsx/);
});

test('after her last turn he imports files she moved, and she one he deleted: restack names each import that leads nowhere (#93)', async (t) => {
  const { alice, bob, sees, adopt, land, said } = await setup(t, {
    'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n',
    ...Object.fromEntries(['old', 'folder', 'jsx', 'his', 'kept'].map((name) => [`src/lib/${name}.ts`, `export const ${name} = 1;\nexport default ${name};\n`])),
    'app/__init__.py': 'SIZE = 1\n',
    ...Object.fromEntries(['old', 'pack', 'inlined', 'redis', 'his'].map((name) => [`app/${name}.py`, `def ${name}():\n    return 1\n`])),
  });
  const his = row.replace('<td>{title}</td>', '<td className="title">{title}</td>');
  put(bob.clone, 'src/components/Row.tsx', his);
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  await sees(alice, bob, ['src/components/Row.tsx']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  const move = (from, to) => {
    put(alice.clone, to, readFileSync(join(alice.clone, from), 'utf8'));
    rmSync(join(alice.clone, from));
  };
  move('src/lib/old.ts', 'src/moved/old.ts');
  move('app/old.py', 'app/core/old.py');
  // Another file answers the same import.
  move('src/lib/folder.ts', 'src/lib/folder/index.ts');
  move('src/lib/jsx.ts', 'src/lib/jsx.tsx');
  move('app/pack.py', 'app/pack/__init__.py');
  move('app/redis.py', 'app/cache.py');
  rmSync(join(alice.clone, 'app/inlined.py'));
  put(alice.clone, 'app/__init__.py', 'SIZE = 1\n\n\ndef inlined():\n    return 1\n');
  put(alice.clone, 'src/lib/hers.ts', "import { his } from './his';\nimport { kept } from './kept';\nexport const hers = his + kept;\n");
  put(alice.clone, 'app/hers.py', 'from .his import his\n');
  await alice.stop();

  const imports = {
    'named.ts': "import { old } from './old';\nexport const named = old;\n",
    'default.js': "import old from './old';\nexport const twice = [old, require('./old')];\n",
    'alias.ts': "export * from '@/lib/old';\n",
    'effect.ts': "import './old.js';\n",
    'lazy.ts': "export const lazy = () => import('./old');\n",
    'fits.ts': "// import { old } from './old';\nimport { folder } from './folder';\nimport { jsx } from './jsx';\nimport React from 'react';\nimport { never } from './never';\nexport const fits = [folder, jsx, React, never];\n",
  };
  for (const [name, text] of Object.entries(imports)) put(bob.clone, `src/lib/${name}`, text);
  put(bob.clone, 'app/named.py', 'from app.old import old\n');
  put(bob.clone, 'app/module.py', 'def late():\n    from . import old\n    return old\n');
  put(bob.clone, 'app/fits.py', 'import os\nimport redis\nfrom . import SIZE, inlined, pack\nfrom app.pack import pack as same\n');
  rmSync(join(bob.clone, 'src/lib/his.ts'));
  rmSync(join(bob.clone, 'app/his.py'));
  await land();
  const named = said.restack.split('\n').filter((line) => line.endsWith('which is not there any more')).sort();
  assert.deepEqual(named, [
    '  app/module.py from origin/main imports your app/old.py, which is not there any more',
    '  app/named.py from origin/main imports your app/old.py, which is not there any more',
    ...['alias.ts', 'default.js', 'effect.ts', 'lazy.ts', 'named.ts'].map((name) => `  src/lib/${name} from origin/main imports your src/lib/old.ts, which is not there any more`),
    '  your app/hers.py imports app/his.py on origin/main, which is not there any more',
    '  your src/lib/hers.ts imports src/lib/his.ts on origin/main, which is not there any more',
  ], said.restack);
  assert.doesNotMatch(said.restack, / uses |fits\./);
});

test('she moved, renamed and deleted files that his new ones import: adopt names each import that leads nowhere here, and corrected there it merges (#326)', async (t) => {
  const code = (name) => `export const ${name} = (title: string) => {\n  const text = title.trim();\n  return '${name} ' + text;\n};\n`;
  const py = (name) => `def ${name}(title):\n    text = title.strip()\n    return "${name} " + text\n`;
  const { alice, bob, sees, adopt, land } = await setup(t, {
    'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n',
    'src/widgets/Header.ts': code('Header'),
    ...Object.fromEntries(['old', 'dropped', 'docs', 'folder', 'client', 'jsx', 'made', 'his', 'both'].map((name) => [`src/lib/${name}.ts`, code(name)])),
    ...Object.fromEntries(['app/__init__.py', 'app/widgets/__init__.py', 'backend/shop/__init__.py', 'backend/orders/__init__.py'].map((path) => [path, ''])),
    'app/widgets/header.py': py('header'),
    'backend/shop/lib.py': py('price'),
    'utils/__init__.py': '',
    'utils/date_utils.py': py('today'),
  });
  const move = (from, to) => {
    put(alice.clone, to, readFileSync(join(alice.clone, from), 'utf8'));
    rmSync(join(alice.clone, from));
  };
  move('src/widgets/Header.ts', 'src/ui/widgets/Header.ts');
  move('src/lib/old.ts', 'src/lib/newer.ts');
  move('app/widgets/header.py', 'app/ui/widgets/header.py');
  for (const name of ['dropped', 'made', 'his', 'both']) rmSync(join(alice.clone, `src/lib/${name}.ts`));
  // Another file answers the same import, the build makes it, or the folder that holds the package is another one.
  move('src/lib/folder.ts', 'src/lib/folder/index.ts');
  move('src/lib/jsx.ts', 'src/lib/jsx.tsx');
  put(alice.clone, '.gitignore', 'src/lib/made.ts\nsrc/lib/client/\n');
  move('src/lib/client.ts', 'src/lib/client/index.ts');
  move('backend/shop/lib.py', 'libs/shop/lib.py');
  for (const name of ['__init__', 'date_utils']) move(`utils/${name}.py`, `libs/utils/${name}.py`);
  // A folder of its name without an index answers nothing.
  move('src/lib/docs.ts', 'src/lib/docs/create.ts');
  await alice.hook('PostToolUse', { tool: 'Bash' });

  const his = {
    'src/pages/report.ts': "import { Header } from '../widgets/Header';\nimport React from 'react';\nimport { never } from './never';\nexport const report = [Header('report'), React, never];\n",
    'src/pages/alias.ts': "import { Header } from '@/widgets/Header';\nexport const alias = Header('alias');\n",
    'src/pages/old.ts': "import { old } from '../lib/old';\nexport const page = old('page');\n",
    'src/pages/dropped.js': "const { dropped } = require('../lib/dropped');\nmodule.exports = dropped('page');\n",
    'src/pages/fits.ts': "import { extra } from './extra';\nimport { folder } from '../lib/folder';\nimport { jsx } from '../lib/jsx';\nimport { made } from '../lib/made';\nimport { his } from '../lib/his';\nimport { client } from '../lib/client';\nexport const fits = [extra, folder, jsx, made, his, client];\n",
    'src/pages/extra.ts': "import { both } from '../lib/both';\nexport const extra = both('extra');\n",
    'src/lib/both.tsx': code('both'),
    'app/report.py': 'from app.widgets.header import header\n\nprint(header("report"))\n',
    'backend/orders/a.py': 'from shop.lib import price\n\nprint(price("a"))\n',
    'jobs/report.py': 'from utils import date_utils\n\nprint(date_utils.today("a"))\n',
    'src/pages/docs.ts': "import { docs } from '../lib/docs';\nexport const page = docs('page');\n",
  };
  for (const [path, text] of Object.entries(his)) put(bob.clone, path, text);
  // Gone on his side too: that import is his to correct.
  rmSync(join(bob.clone, 'src/lib/his.ts'));
  await bob.hook('PostToolUse', { tool: 'Bash' });
  await sees(alice, bob, [...Object.keys(his), 'src/lib/his.ts']);

  // What --no-deps leaves out is not something she moved.
  const some = await adopt(alice, 'src/pages/report.ts', 'src/pages/fits.ts', '--no-deps', '--from', 'bob');
  assert.equal(some.code, 0, JSON.stringify(some));
  assert.deepEqual(some.lost, [{ path: 'src/pages/report.ts', source: 'src/widgets/Header.ts' }]);

  const said = (await alice.coop('adopt', '--all', '--from', 'bob')).stdout;
  assert.deepEqual(said.split('\n').filter((line) => / imports .*, which /.test(line)).sort(), [
    '  app/report.py imports app/widgets/header.py, which your branch no longer has',
    '  src/pages/alias.ts imports src/widgets/Header.ts, which your branch no longer has',
    '  src/pages/docs.ts imports src/lib/docs.ts, which your branch no longer has',
    '  src/pages/dropped.js imports src/lib/dropped.ts, which your branch no longer has',
    '  src/pages/old.ts imports src/lib/old.ts, which your branch no longer has',
    '  src/pages/report.ts imports src/widgets/Header.ts, which your branch no longer has',
  ], said);
  assert.match(said, /\nCorrect those imports here before you finish: bob's branch is merged first and cannot follow yours\.\n/);

  const corrected = { 'src/pages/report.ts': ['../widgets', '../ui/widgets'], 'src/pages/alias.ts': ['@/widgets', '@/ui/widgets'], 'src/pages/old.ts': ['lib/old', 'lib/newer'], 'src/pages/dropped.js': ["require('../lib/dropped')", '{ dropped: String }'], 'app/report.py': ['app.widgets', 'app.ui.widgets'], 'src/pages/docs.ts': ['lib/docs', 'lib/docs/create'] };
  for (const [path, [from, to]] of Object.entries(corrected)) put(alice.clone, path, his[path].replace(from, to));
  assert.deepEqual((await adopt(alice, '--all', '--from', 'bob')).lost, []);
  await land();
  for (const [path, [from, to]] of Object.entries(corrected)) assert.equal(readFileSync(join(alice.clone, path), 'utf8'), his[path].replace(from, to));
});

test('Go: restack names what no file of the package has any more, not what moved to the one next to it (#114)', async (t) => {
  const { alice, bob, sees, adopt, land, said } = await setup(t, {
    'go.mod': 'module example.com/shed\n',
    'stock/ledger.go': 'package stock\n\nfunc Total() int { return 1 }\n\nfunc Count() int { return 1 }\n\nfunc clean() {}\n',
    'stock/his.go': 'package stock\n\nfunc His() int { return 1 }\n',
    'stock/level.go': 'package stock\n\ntype Level struct{ OnHand int }\n',
  });
  put(bob.clone, 'src/components/Row.tsx', row.replace('<td>{title}</td>', '<td className="title">{title}</td>'));
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  await sees(alice, bob, ['src/components/Row.tsx']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  rmSync(join(alice.clone, 'stock/ledger.go'));
  put(alice.clone, 'stock/count.go', 'package stock\n\nfunc Count() int { return 1 }\n');
  put(alice.clone, 'stock/level.go', 'package stock\n\ntype Level struct{ Held int }\n');
  put(alice.clone, 'cmd/hers.go', 'package main\n\nimport "example.com/shed/stock"\n\nfunc main() { stock.His() }\n');
  await alice.stop();
  put(bob.clone, 'stock/more.go', 'package stock\n\nfunc more(l Level) int { clean(); return l.OnHand + Count() }\n');
  put(bob.clone, 'report/report.go', 'package report\n\nimport "example.com/shed/stock"\n\nvar Sum = stock.Total() + stock.Count()\n');
  put(bob.clone, 'stock/his.go', 'package stock\n\nfunc Theirs() int { return 1 }\n');
  await land();
  assert.deepEqual(said.restack.split('\n').filter((line) => line.includes('.go ')).sort(), [
    '  report/report.go from origin/main uses `Total`, which your stock/ledger.go no longer has',
    '  stock/more.go from origin/main uses `Level.OnHand`, which your stock/level.go no longer has',
    '  stock/more.go from origin/main uses `clean`, which your stock/ledger.go no longer has',
    '  your cmd/hers.go uses `His`, which stock/his.go on origin/main no longer has',
  ], said.restack);
});

test('Java: restack does not name a class either side wrote again in Kotlin, and names one that is only gone (#169)', async (t) => {
  const java = (name) => `package shed;\n\npublic class ${name} { }\n`;
  const { alice, bob, sees, adopt, land, said } = await setup(t, {
    'src/main/java/shed/Hers.java': java('Hers'),
    'src/main/java/shed/His.java': java('His'),
    'src/main/java/shed/Old.java': java('Old'),
  });
  put(bob.clone, 'src/components/Row.tsx', row.replace('<td>{title}</td>', '<td className="title">{title}</td>'));
  await bob.hook('PostToolUse', { tool: 'Edit', file: 'src/components/Row.tsx' });
  await sees(alice, bob, ['src/components/Row.tsx']);
  assert.equal((await adopt(alice, '--all', '--from', 'bob')).code, 0);
  for (const name of ['Hers', 'Old']) rmSync(join(alice.clone, `src/main/java/shed/${name}.java`));
  put(alice.clone, 'src/main/kotlin/shed/Hers.kt', 'package shed\n\nclass Hers\n');
  put(alice.clone, 'src/main/java/shed/Desk.java', 'package shed;\n\nclass Desk { His his; }\n');
  await alice.stop();
  rmSync(join(bob.clone, 'src/main/java/shed/His.java'));
  put(bob.clone, 'src/main/kotlin/shed/His.kt', 'package shed\n\nclass His\n');
  put(bob.clone, 'src/main/java/shed/Till.java', 'package shed;\n\nclass Till { Hers hers; Old old; }\n');
  await land();
  assert.deepEqual(said.restack.split('\n').filter((line) => line.includes('.java ')), [
    '  src/main/java/shed/Till.java from origin/main uses `Old`, which your src/main/java/shed/Old.java no longer has',
  ], said.restack);
});

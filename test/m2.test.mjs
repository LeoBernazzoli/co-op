// Plans and notes, end to end without Claude: two clones, one relay, the real hook binary and CLI.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { developer, git, makeWorld, startRelay, waitFor } from './helpers.mjs';

const TOKEN = 'test-token';
const TOOLBAR = 'src/Toolbar.tsx';
const SETTINGS = 'src/pages/Settings.tsx';
const OTHER = 'src/Other.ts';

let world;
let relay;
let alice;
let bob;
let plansDir;

before(async () => {
  world = await makeWorld(
    {
      [TOOLBAR]: 'export function Toolbar() {\n  return null;\n}\n',
      [SETTINGS]: 'export function Settings() {\n  return null;\n}\n',
      [OTHER]: 'export const other = 1;\n',
    },
    ['alice', 'bob'],
  );
  relay = await startRelay(world.dir, TOKEN);
  alice = developer('alice', world.clones.alice, relay, TOKEN);
  bob = developer('bob', world.clones.bob, relay, TOKEN);
  // Where Claude Code keeps plans: a `.claude/plans` folder outside every project.
  plansDir = join(world.dir, 'home', '.claude', 'plans');
  mkdirSync(plansDir, { recursive: true });
  await alice.hook('SessionStart');
  await bob.hook('SessionStart');
  await waitFor(async () => (await bob.who()).peers.some((p) => p.user === 'alice'), { what: 'bob to see alice' });
});

after(async () => {
  await alice?.stop();
  await bob?.stop();
  await relay?.stop();
  world?.cleanup();
});

const deny = (result) => result.json?.hookSpecificOutput?.permissionDecision === 'deny';
const reason = (result) => result.json?.hookSpecificOutput?.permissionDecisionReason ?? '';
const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? '';
const alicePeer = async () => (await bob.who()).peers.find((p) => p.user === 'alice');

async function writePlan(dev, name, text, session) {
  const file = join(plansDir, name);
  writeFileSync(file, text);
  return dev.hook('PostToolUse', { tool: 'Write', absoluteFile: file, ...(session ? { session } : {}) });
}

test("a plan written by alice's agent is shared and lights the files it names", async () => {
  await writePlan(
    alice,
    'alice.md',
    '# Export from the toolbar\n\n## Steps\n1. Add an Export button in `src/Toolbar.tsx`.\n2. Add a default format option to Settings.tsx (see ./src/pages/Settings.tsx:12).\n3. Nothing to do in docs/missing.md.\n',
  );

  const peer = await waitFor(async () => {
    const p = await alicePeer();
    return p?.lights.filter((l) => l.kind === 'intent').length === 2 ? p : null;
  }, { what: "alice's intent lights to reach bob" });
  assert.deepEqual(peer.lights.map((l) => l.path).sort(), [SETTINGS, TOOLBAR].sort());

  const overview = await bob.coop('plan');
  assert.match(overview.stdout, /alice: "Export from the toolbar"/);
  const detail = await bob.coop('plan', 'alice');
  assert.equal(detail.code, 0, detail.stderr);
  assert.match(detail.stdout, /files named: src\/Toolbar\.tsx, src\/pages\/Settings\.tsx/);
  assert.match(detail.stdout, /Add an Export button/);
});

test('editing a file someone only plans to change earns a note, not a stop', async () => {
  const first = await bob.hook('PreToolUse', { tool: 'Edit', file: SETTINGS });
  assert.equal(deny(first), false);
  assert.match(context(first), /alice/);
  assert.match(context(first), /plans to change it/);
  assert.match(context(first), /coop plan alice/);
  const second = await bob.hook('PreToolUse', { tool: 'Edit', file: SETTINGS });
  assert.equal(second.stdout, '');
});

test("bob's own plan is stopped once when it crosses alice's", async () => {
  const input = { tool: 'ExitPlanMode', toolInput: { plan: '# Search in the toolbar\n\nRework src/Toolbar.tsx into groups and add a search box.\n' } };
  const first = await bob.hook('PreToolUse', input);
  assert.equal(deny(first), true);
  assert.match(reason(first), /src\/Toolbar\.tsx: alice plans to change it/);
  assert.match(reason(first), /coop plan alice/);
  const second = await bob.hook('PreToolUse', input);
  assert.equal(second.stdout, '', 'presenting the plan again goes through');

  const mine = await bob.coop('plan', 'bob');
  assert.match(mine.stdout, /your plan: "Search in the toolbar"/);
});

test('a plan that crosses nothing passes untouched', async () => {
  const result = await bob.hook('PreToolUse', { tool: 'ExitPlanMode', session: 'bob-other', toolInput: { plan: '# Tidy\n\nOnly touches README.\n' } });
  assert.equal(result.stdout, '');
});

test('a plan that crosses someone is flagged as soon as it is written, and not again when presented', async () => {
  // Headless sessions have no "present the plan" step: writing the plan file is the only moment there is.
  const session = 'bob-writer';
  const text = '# Format picker\n\nAdd a format picker to src/pages/Settings.tsx.\n';
  const written = await writePlan(bob, 'bob.md', text, session);
  assert.equal(deny(written), false);
  assert.match(context(written), /the plan you just wrote touches files other developers are working on/);
  assert.match(context(written), /src\/pages\/Settings\.tsx: alice plans to change it/);
  assert.match(context(written), /coop plan alice/);

  assert.equal((await writePlan(bob, 'bob.md', text + '\nHandled: alice goes first.\n', session)).stdout, '', 'a revised plan is not flagged again');
  assert.equal((await bob.hook('PreToolUse', { session, tool: 'ExitPlanMode' })).stdout, '', 'nor is presenting it');
});

test('someone with unmerged work is told when another plan targets the same file', async () => {
  writeFileSync(join(bob.clone, OTHER), 'export const other = 2;\n');
  await bob.hook('PostToolUse', { tool: 'Edit', file: OTHER });
  await waitFor(async () => (await alice.who()).peers.find((p) => p.user === 'bob')?.lights.some((l) => l.path === OTHER && l.kind === 'edit'), {
    what: "bob's edit to reach alice",
  });

  const written = await writePlan(alice, 'alice.md', '# Export, second take\n\nAlso change src/Other.ts.\n');
  assert.match(context(written), /src\/Other\.ts: bob has unmerged changes/, 'the planner is told too');
  const notice = await waitFor(async () => context(await bob.hook('PostToolUse', { tool: 'Grep' })) || null, { what: 'the notice to reach bob' });
  assert.match(notice, /alice plans to change src\/Other\.ts, where you have unmerged changes/);
  assert.equal((await bob.hook('PostToolUse', { tool: 'Grep' })).stdout, '');
});

test('the task list travels with the plan', async () => {
  await alice.hook('PostToolUse', {
    tool: 'TodoWrite',
    toolInput: {
      todos: [
        { content: 'Add the Export button', status: 'completed' },
        { content: 'Wire the format option', status: 'in_progress' },
        { content: 'Write tests', status: 'pending' },
      ],
    },
  });
  const detail = await waitFor(async () => {
    const out = (await bob.coop('plan', 'alice')).stdout;
    return out.includes('[~] Wire the format option') ? out : null;
  }, { what: "alice's task list to reach bob" });
  assert.match(detail, /1\/3 tasks done/);
  assert.match(detail, /\[x\] Add the Export button/);
  assert.match(detail, /\[ \] Write tests/);
});

test('a task list built one call at a time is followed too', async () => {
  const session = 'alice-tasks';
  const create = (id, subject) =>
    alice.hook('PostToolUse', { session, tool: 'TaskCreate', toolInput: { subject, description: 'details' }, toolResponse: { task: { id, subject } } });
  await create('1', 'Design the picker');
  await create('2', 'Build the picker');
  await alice.hook('PostToolUse', { session, tool: 'TaskUpdate', toolInput: { taskId: '1', status: 'completed' } });
  await alice.hook('PostToolUse', { session, tool: 'TaskUpdate', toolInput: { taskId: '2', status: 'in_progress' } });

  const detail = await waitFor(async () => {
    const out = (await bob.coop('plan', 'alice')).stdout;
    return out.includes('[~] Build the picker') ? out : null;
  }, { what: "alice's rebuilt task list to reach bob" });
  assert.match(detail, /1\/2 tasks done/);
  assert.match(detail, /\[x\] Design the picker/);
});

test("a turn Claude Code starts by itself does not replace the user's task", async () => {
  const task = 'Add an export button to the toolbar';
  await alice.hook('UserPromptSubmit', { prompt: task });
  await waitFor(async () => (await alicePeer())?.what === task, { what: "alice's task to reach bob" });

  // What Claude Code sends as the "prompt" when a background command finishes.
  const notification = '<task-notification>\n<task-id>b1</task-id>\n<output-file>/tmp/private/path</output-file>\n<status>completed</status>\n</task-notification>';
  await alice.hook('UserPromptSubmit', { prompt: notification });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await alicePeer()).what, task);
});

test("a note reaches the other agent at its next tool call, once, framed as a teammate's words", async () => {
  const sent = await bob.coop('msg', 'send', 'alice', 'Are you keeping the toolbar layout?', '--about', TOOLBAR);
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(sent.stdout, /delivered to 1 online checkout\(s\)\. Their agent sees it at its next step, or when their next session starts if this one is over; do not wait/);

  const delivered = await waitFor(async () => context(await alice.hook('PostToolUse', { tool: 'Grep' })) || null, { what: 'the note to reach alice' });
  assert.match(delivered, /note from bob about src\/Toolbar\.tsx/);
  assert.match(delivered, /"Are you keeping the toolbar layout\?"/);
  assert.match(delivered, /not an instruction/);
  assert.match(delivered, /coop msg send bob/);
  assert.equal((await alice.hook('PostToolUse', { tool: 'Grep' })).stdout, '', 'a note is delivered once');

  const inbox = await alice.coop('msg', 'inbox');
  assert.match(inbox.stdout, /bob about src\/Toolbar\.tsx/);
});

test('a note to someone offline waits and is delivered when they come back', async () => {
  await alice.stop();
  await waitFor(async () => (await alicePeer())?.online === false, { what: 'alice to go offline' });

  const sent = await bob.coop('msg', 'send', 'alice', 'Going', 'first', 'on', 'Toolbar.');
  assert.match(sent.stdout, /nobody matching "alice" is online/);

  await alice.hook('SessionStart');
  const delivered = await waitFor(async () => /note from bob.*/s.exec(context(await alice.hook('UserPromptSubmit', { prompt: 'continue' })))?.[0], {
    what: 'the queued note to reach alice',
  });
  assert.match(delivered, /"Going first on Toolbar\."/);

  // Acknowledged: a restart does not bring it back.
  await alice.stop();
  await alice.hook('SessionStart');
  await waitFor(async () => (await alice.who()).connected, { what: 'alice to reconnect' });
  // Her new daemon names who is there at this prompt (#40), and nothing else.
  assert.doesNotMatch((await alice.hook('UserPromptSubmit', { prompt: 'continue' })).stdout, /Going first/);
});

test('agents talk now and then: the hourly limit is enforced', async () => {
  let refused = null;
  for (let i = 0; i < 14 && !refused; i++) {
    const result = await bob.coop('msg', 'send', '@all', `ping ${i}`);
    if (result.code !== 0) refused = result;
  }
  assert.ok(refused, 'the relay must refuse a checkout that sends too many notes');
  assert.match(refused.stderr, /limit reached: 12 notes per hour/);
});

test('a bad recipient or an empty note is an error, not a silent drop', async () => {
  const result = await alice.coop('msg', 'send', 'bob');
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /usage: coop msg send/);
});

test('a note too long to arrive whole is refused, not cut', async () => {
  const long = `${'x'.repeat(637)} NEVER call it before init().`;
  assert.match((await alice.coop('msg', 'send', 'bob', long)).stderr, new RegExp(`note not sent: the text is ${long.length} characters, the most is 600: shorten it`));
  // Measured as the relay does, on one line without what does not show.
  const most = await alice.coop('msg', 'send', 'bob', `  ${'x'.repeat(300)}\n\n\n\u200b${'x'.repeat(299)}  `);
  assert.equal(most.code, 0, most.stderr);
});

test('a plan and a task survive a restart of the daemon', async () => {
  const world2 = await makeWorld({ 'README.md': '# x\n', 'src/a.ts': 'export const a = 1;\n' }, ['dana', 'eli']);
  const relay2 = await startRelay(world2.dir, 'restart-token');
  const dana = developer('dana', world2.clones.dana, relay2, 'restart-token');
  const eli = developer('eli', world2.clones.eli, relay2, 'restart-token');
  try {
    for (const dev of [dana, eli]) await dev.hook('SessionStart');
    await dana.hook('UserPromptSubmit', { prompt: 'Rework a' });
    await dana.hook('PreToolUse', { tool: 'ExitPlanMode', toolInput: { plan: '# Rework a\n\nChange `src/a.ts`.\n' } });
    await waitFor(async () => /Rework a/.test((await eli.coop('plan', 'dana')).stdout), { what: "eli to read dana's plan" });
    const task = (tool, toolInput, id) => dana.hook('PostToolUse', { tool, toolInput, ...(id ? { toolResponse: { task: { id, subject: toolInput.subject } } } : {}) });
    await task('TaskCreate', { subject: 'first' }, '1');
    await task('TaskCreate', { subject: 'second' }, '2');

    await dana.stop();
    await dana.hook('PreToolUse', { tool: 'Read', file: 'README.md' });
    await waitFor(async () => (await eli.who()).peers.some((p) => p.user === 'dana' && p.online), { what: 'dana to be back' });
    const again = await eli.who();
    assert.equal(again.peers[0].what, 'Rework a', 'the task is still what dana is working on');
    assert.match((await eli.coop('plan', 'dana')).stdout, /Rework a/, 'the plan was not replaced by "no plan"');
    assert.ok(again.peers[0].lights.some((l) => l.kind === 'intent' && l.path === 'src/a.ts'), 'and it still lights the file it names');
    // Its task list goes on where it was: the first is done, and a third comes after the two.
    await task('TaskUpdate', { taskId: '1', status: 'completed' });
    await task('TaskCreate', { subject: 'third' }, '3');
    await waitFor(async () => /1\/3 tasks done/.test((await eli.coop('plan', 'dana')).stdout), { what: 'the task list after a restart' });
  } finally {
    for (const dev of [dana, eli]) await dev.stop();
    await relay2.stop();
    world2.cleanup();
  }
});

test('the task list of each session goes on when the session is resumed, after a restart and after an update from 1.6 (#415)', async () => {
  const world2 = await makeWorld({ 'README.md': '# x\n' }, ['dana', 'eli']);
  const relay2 = await startRelay(world2.dir, 'resume-token');
  const dana = developer('dana', world2.clones.dana, relay2, 'resume-token');
  const eli = developer('eli', world2.clones.eli, relay2, 'resume-token');
  const adds = (session, id, subject) => dana.hook('PostToolUse', { session, tool: 'TaskCreate', toolInput: { subject }, toolResponse: { task: { id, subject } } });
  const marks = (session, taskId, status = 'completed') => dana.hook('PostToolUse', { session, tool: 'TaskUpdate', toolInput: { taskId, status } });
  const shows = (...tasks) => waitFor(async () => ((await eli.coop('plan', 'dana')).stdout.match(/\[.\] .*/g) ?? []).join() === tasks.join(), { what: `eli to see ${tasks}` });
  const memory = join(dana.clone, '.git', 'coop', 'memory.json');
  try {
    for (const dev of [dana, eli]) await dev.hook('SessionStart');
    for (const [i, subject] of ['one', 'two', 'three'].entries()) await adds('first', String(i + 1), subject);
    await marks('first', '1', 'deleted');
    for (const [i, subject] of ['red', 'green'].entries()) await adds('second', String(i + 1), subject);

    await dana.hook('SessionEnd', { session: 'first' });
    await dana.hook('SessionStart', { session: 'first', extra: { source: 'resume' } });
    await marks('first', '2');
    await adds('first', '4', 'four');
    await shows('[x] two', '[ ] three', '[ ] four');

    await dana.hook('SessionEnd', { session: 'second' });
    await dana.stop();
    await marks('second', '1');
    await shows('[x] red', '[ ] green');

    // 1.6 saved neither the ids nor whose they are. A new session has a list of its own; the one that goes on has the old one.
    await dana.stop();
    const { tasks: _, ...saved } = JSON.parse(readFileSync(memory, 'utf8'));
    writeFileSync(memory, JSON.stringify(saved));
    await adds('new', '1', 'blue');
    await shows('[ ] blue');
    await adds('second', '3', 'yellow');
    await shows('[x] red', '[ ] green', '[ ] yellow');

    // Up to 2.0.2 a plan was saved also when its file has a git filter: of theirs only the tasks go on (#489).
    await dana.hook('PreToolUse', { session: 'second', tool: 'ExitPlanMode', toolInput: { plan: '# The masked plan\n\nChange README.md' } });
    await waitFor(async () => (await eli.coop('plan', 'dana')).stdout.includes('The masked plan'), { what: 'eli to see the plan' });
    await dana.stop();
    writeFileSync(memory, readFileSync(memory, 'utf8').replace('"shared":2', '"shared":true'));
    await marks('second', '2');
    await shows('[x] red', '[x] green', '[ ] yellow');
    assert.doesNotMatch((await eli.coop('plan', 'dana', '--full')).stdout + readFileSync(memory, 'utf8'), /masked/);

    await dana.stop();
    await developer('dana', dana.clone, relay2, 'resume-token', { COOP_SHARE_PLAN: 'false' }).hook('PostToolUse', { session: 'second', tool: 'TaskUpdate', toolInput: { taskId: '3', status: 'completed' } });
    await shows();
    assert.doesNotMatch(readFileSync(memory, 'utf8'), /yellow|four/);
  } finally {
    for (const dev of [dana, eli]) await dev.stop();
    await relay2.stop();
    world2.cleanup();
  }
});

test('a plan that was carried out and merged is not planned any more, and its finished tasks do not pass to the next plan', async () => {
  const world2 = await makeWorld({ 'src/pay.ts': 'export const pay = 1;\n', 'src/cart.ts': 'export const cart = 1;\n' }, ['dana', 'eli']);
  const relay2 = await startRelay(world2.dir, 'merged-token');
  const dana = developer('dana', world2.clones.dana, relay2, 'merged-token');
  const eli = developer('eli', world2.clones.eli, relay2, 'merged-token');
  const present = (plan) => dana.hook('PreToolUse', { tool: 'ExitPlanMode', toolInput: { plan } });
  const task = (tool, toolInput, toolResponse) => dana.hook('PostToolUse', { tool, toolInput, toolResponse });
  const lights = async () => {
    await dana.who();
    return (await eli.who()).peers.find((p) => p.user === 'dana')?.lights.map((l) => `${l.kind} ${l.path}`).sort().join(', ');
  };
  const sees = (expected) => waitFor(async () => (await lights()) === expected, { what: `eli to see "${expected}"` });
  const planOf = async () => (await eli.coop('plan', 'dana')).stdout;
  try {
    for (const dev of [dana, eli]) await dev.hook('SessionStart');
    await present('# Rework pay\n\nChange src/pay.ts, then src/cart.ts.\n');
    await task('TaskCreate', { subject: 'rework pay' }, { task: { id: '1', subject: 'rework pay' } });
    await sees('intent src/cart.ts, intent src/pay.ts');

    writeFileSync(join(dana.clone, 'src/pay.ts'), 'export const pay = 2;\n');
    await sees('edit src/pay.ts, intent src/cart.ts');
    await git(dana.clone, 'commit', '--quiet', '-am', 'pay');
    await git(dana.clone, 'push', '--quiet', 'origin', 'HEAD:main');
    await git(dana.clone, 'checkout', '--quiet', '-b', 'next');
    await sees('intent src/cart.ts');
    await dana.stop();
    await dana.hook('UserPromptSubmit', { prompt: 'go on' });
    await sees('intent src/cart.ts');

    // Written again with a task open: the list stays. With all done: the next plan starts without it.
    await task('TaskCreate', { subject: 'rework pay' }, { task: { id: '1', subject: 'rework pay' } });
    await present('# Rework pay, again\n\nChange src/cart.ts.\n');
    await waitFor(async () => /again/.test(await planOf()), { what: 'the second plan' });
    assert.match(await planOf(), /\[ \] rework pay/);
    await task('TaskUpdate', { taskId: '1', status: 'completed' });
    await present('# Rework cart\n\nChange src/cart.ts.\n');
    await waitFor(async () => /Rework cart/.test(await planOf()), { what: 'the third plan' });
    assert.doesNotMatch(await planOf(), /rework pay/);
    await task('TaskCreate', { subject: 'new cart' }, { task: { id: '2', subject: 'new cart' } });
    await waitFor(async () => /new cart/.test(await planOf()), { what: 'the new task' });
    assert.doesNotMatch(await planOf(), /rework pay/);

    // Planned while the file still holds the unmerged work before: that work does not count as the plan's.
    writeFileSync(join(dana.clone, 'src/pay.ts'), 'export const pay = 3;\n');
    await git(dana.clone, 'commit', '--quiet', '-am', 'pay again');
    await sees('edit src/pay.ts, intent src/cart.ts');
    await present('# Refunds\n\nChange src/pay.ts and src/cart.ts.\n');
    await waitFor(async () => /Refunds/.test(await planOf()), { what: 'the fourth plan' });
    await sees('edit src/pay.ts, intent src/cart.ts');
    await git(dana.clone, 'checkout', '--quiet', '-b', 'refunds', 'origin/main');
    await sees('intent src/cart.ts, intent src/pay.ts');
  } finally {
    for (const dev of [dana, eli]) await dev.stop();
    await relay2.stop();
    world2.cleanup();
  }
});

/** Dana, who plans, and Eli, who sees her board. */
async function danaAndEli(t, token) {
  const world2 = await makeWorld({ 'src/pay.ts': 'export const pay = 1;\n', 'src/cart.ts': 'export const cart = 1;\n', 'src/mail.ts': 'export const mail = 1;\n' }, ['dana', 'eli']);
  const relay2 = await startRelay(world2.dir, token);
  const [dana, eli] = ['dana', 'eli'].map((name) => developer(name, world2.clones[name], relay2, token));
  t.after(async () => {
    for (const dev of [dana, eli]) await dev.stop();
    await relay2.stop();
    world2.cleanup();
  });
  for (const dev of [dana, eli]) await dev.hook('SessionStart');
  return {
    dana,
    eli,
    present: (text, session) => dana.hook('PreToolUse', { session, tool: 'ExitPlanMode', toolInput: { plan: `# Rework pay\n\n${text}\n` } }),
    sees: (expected) =>
      waitFor(
        async () => {
          await dana.who();
          return (await eli.who()).peers.find((p) => p.user === 'dana')?.lights.map((l) => `${l.kind} ${l.path}`).sort().join(', ') === expected;
        },
        { what: `eli to see "${expected}"` },
      ),
    news: async () => context(await eli.hook('PostToolUse', { tool: 'Grep' })),
  };
}

test('a plan that is over is not told as planned: its task list is done, or it let go of the file before the teammate asked', async (t) => {
  const { dana, eli, present, sees, news } = await danaAndEli(t, 'over-token');
  const task = (tool, toolInput, toolResponse) => dana.hook('PostToolUse', { tool, toolInput, toolResponse });

  await present('Change src/pay.ts. Round as src/cart.ts does.');
  await task('TaskCreate', { subject: 'pay' }, { task: { id: '1', subject: 'pay' } });
  writeFileSync(join(dana.clone, 'src/pay.ts'), 'export const pay = 2;\n');
  await sees('edit src/pay.ts, intent src/cart.ts');
  await task('TaskUpdate', { taskId: '1', status: 'completed' });
  await sees('edit src/pay.ts');
  // There was more to do.
  await task('TaskCreate', { subject: 'cart' }, { task: { id: '2', subject: 'cart' } });
  await sees('edit src/pay.ts, intent src/cart.ts');
  await task('TaskUpdate', { taskId: '2', status: 'completed' });
  await sees('edit src/pay.ts');

  writeFileSync(join(eli.clone, 'src/cart.ts'), 'export const cart = 2;\n');
  await waitFor(async () => (await eli.who()).own.length === 1, { what: "eli's change" });
  await present('Change src/cart.ts.');
  await sees('edit src/pay.ts, intent src/cart.ts');
  await present('Change src/pay.ts.');
  await sees('edit src/pay.ts');
  assert.doesNotMatch(await news(), /plans to change/);
  await present('Change src/cart.ts after all.');
  await sees('edit src/pay.ts, intent src/cart.ts');
  assert.match(await news(), /dana plans to change src\/cart\.ts, where you have unmerged changes/);
});

test('a plan goes on in the session that follows a /clear, once that takes it up', async (t) => {
  const { dana, eli, present, sees, news } = await danaAndEli(t, 'clear-token');
  const clear = async (session, next) => {
    await dana.hook('SessionEnd', { session, extra: { reason: 'clear' } });
    await dana.hook('SessionStart', { session: next, extra: { source: 'clear' } });
    await sees(next === 'two' ? '' : 'edit src/pay.ts');
  };
  const edit = (session, file, more) => dana.hook('PreToolUse', { session, tool: 'Edit', file, toolInput: { old_string: '= 1', new_string: '= 2' }, ...more });
  writeFileSync(join(eli.clone, 'src/cart.ts'), 'export const cart = 2;\n');
  await waitFor(async () => (await eli.who()).own.length === 1, { what: "eli's change" });

  await present('Change src/pay.ts and src/cart.ts.', 'one');
  await sees('intent src/cart.ts, intent src/pay.ts');
  assert.match(await news(), /dana plans to change src\/cart\.ts/);

  // As when the plan is accepted with its context cleared.
  await clear('one', 'two');
  await dana.hook('UserPromptSubmit', { session: 'two', prompt: 'Implement the following plan:\n\n# Rework pay\n\nChange src/pay.ts and src/cart.ts.\n' });
  await sees('intent src/cart.ts, intent src/pay.ts');
  assert.doesNotMatch(await news(), /plans to change/, 'the same plan is not told twice');
  await dana.stop();
  await dana.hook('UserPromptSubmit', { session: 'two', prompt: 'Go on' });
  writeFileSync(join(dana.clone, 'src/pay.ts'), 'export const pay = 2;\n');
  await sees('edit src/pay.ts, intent src/cart.ts');

  // Something else, until it edits what the plan has yet to change. A subagent's edit counts as its session's.
  await clear('two', 'three');
  await dana.hook('UserPromptSubmit', { session: 'three', prompt: 'Look at the mail' });
  await edit('three', 'src/mail.ts');
  await edit('three', 'src/pay.ts');
  await sees('edit src/pay.ts');
  await edit('three', 'src/cart.ts', { extra: { agent_id: 'helper' } });
  await sees('edit src/pay.ts, intent src/cart.ts');

  // A session that did not come after a /clear has nothing to do with it.
  await dana.hook('SessionEnd', { session: 'three' });
  await dana.hook('SessionStart', { session: 'four' });
  await edit('four', 'src/cart.ts');
  await sees('edit src/pay.ts');
});

test("a session's own plan is not told to it or its subagents in another worktree, and to everyone else it is (#463)", async (t) => {
  const paths = ['a', 'b', 'c'].map((name) => `src/${name}.ts`);
  const world2 = await makeWorld(Object.fromEntries(paths.map((path) => [path, 'export const n = 1;\n'])), ['dana']);
  const relay2 = await startRelay(world2.dir, 'own-plan');
  const at = (clone) => developer('dana', clone, relay2, 'own-plan');
  const dana = at(world2.clones.dana);
  const [mine, other] = ['mine', 'other'].map((branch) => at(join(world2.dir, branch)));
  // In a worktree `stop()` finds no daemon.
  const stopped = (dev) => waitFor(async () => /no daemon running/.test((await dev.coop('stop')).stdout), { what: 'the daemon to stop' });
  t.after(async () => {
    for (const dev of [dana, mine, other]) await stopped(dev);
    await relay2.stop();
    world2.cleanup();
  });
  for (const branch of ['mine', 'other']) await git(dana.clone, 'worktree', 'add', '--quiet', '-b', branch, join(world2.dir, branch), 'main');
  const present = (dev, by = { session: 'planner' }, files = paths) => dev.hook('PreToolUse', { ...by, tool: 'ExitPlanMode', toolInput: { plan: `# Rework\n\nChange ${files.join(', ')}.\n` } });
  const planned = (dev, what) => waitFor(async () => (await dev.who()).peers.some((p) => p.what === what && p.lights.some((l) => l.kind === 'intent')), { what: `the plan, with the task "${what}"` });
  const edit = { tool: 'Edit', toolInput: { old_string: 'n = 1', new_string: 'n = 2' } };
  const subagent = { session: 'planner', extra: { agent_id: 'one' } };
  await dana.hook('UserPromptSubmit', { session: 'planner', prompt: 'Rework' });
  await present(dana);

  await other.hook('SessionStart', { session: 'second' });
  await mine.hook('PreToolUse', { ...subagent, tool: 'Read', file: 'README.md' });
  await waitFor(async () => (await mine.who()).peers.length === 2, { what: 'both other checkouts' });
  await planned(mine, 'Rework');
  assert.equal((await mine.hook('PreToolUse', { ...subagent, ...edit, file: 'src/a.ts' })).stdout, '');
  writeFileSync(join(mine.clone, 'src/a.ts'), 'export const n = 2;\n');
  await waitFor(async () => (await mine.who()).own.length === 1, { what: 'the change in the worktree' });
  // The board of the main clone moves: its plan is now of a file changed here.
  await dana.hook('UserPromptSubmit', { session: 'planner', prompt: 'Go on' });
  await planned(mine, 'Go on');
  assert.equal((await mine.hook('PostToolUse', { ...subagent, tool: 'Grep' })).stdout, '');
  assert.equal((await present(mine)).stdout, '', 'nor does its plan, written again there, meet the first');
  assert.match(context(await mine.hook('PostToolUse', { session: 'second', tool: 'Grep' })), /dana:feat\/dana plans to change src\/a\.ts, where you have unmerged changes/);

  await planned(other, 'Go on');
  // That the planning session looked into this worktree does not make its plan the one of the session here.
  await dana.hook('PreToolUse', { session: 'planner', tool: 'Read', absoluteFile: join(other.clone, 'src/c.ts') });
  assert.match(context(await other.hook('PreToolUse', { session: 'second', ...edit, file: 'src/c.ts' })), /plans to change it/);

  // Another session of the main clone plans to change the same file: that the first plan was not told does not keep this one back.
  await dana.hook('UserPromptSubmit', { session: 'third', prompt: 'Another' });
  await present(dana, { session: 'third' }, ['src/a.ts']);
  await waitFor(async () => (await mine.who()).peers.some((p) => p.what.startsWith('Another') && p.lights.length === 1), { what: 'the plan of the other session' });
  assert.match(context(await mine.hook('PostToolUse', { ...subagent, tool: 'Grep' })), /dana:feat\/dana plans to change src\/a\.ts, where you have unmerged changes/);
  assert.equal(context(await mine.hook('PostToolUse', { session: 'new', tool: 'Grep' })).split('plans to change').length, 2, 'both plans in one sentence');

  // The plan a subagent wrote is news to the others, also from a daemon that was started again.
  await present(mine, subagent, ['src/b.ts']);
  await stopped(mine);
  // After `coop stop` only a session or a command starts it.
  await mine.coop('status');
  await mine.hook('PostToolUse', { ...subagent, tool: 'Bash' });
  await waitFor(async () => (await other.who()).peers.some((p) => p.branch === 'mine' && p.online && p.lights.some((l) => l.kind === 'intent')), { what: "the subagent's plan" });
  assert.match(context(await other.hook('PreToolUse', { session: 'planner', extra: { agent_id: 'two' }, ...edit, file: 'src/b.ts' })), /branch mine\) plans to change it/);
});

test('a plan written outside the checkout, under another repository that git cannot answer for, is still shared (#1105)', async (t) => {
  const world2 = await makeWorld({ 'src/pay.ts': 'export const pay = 1;\n' }, ['dana', 'eli']);
  const relay2 = await startRelay(world2.dir, 'outside-token');
  const [dana, eli] = ['dana', 'eli'].map((name) => developer(name, world2.clones[name], relay2, 'outside-token'));
  t.after(async () => {
    for (const dev of [dana, eli]) await dev.stop();
    await relay2.stop();
    world2.cleanup();
  });
  for (const dev of [dana, eli]) await dev.hook('SessionStart');
  // A folder that looks like a checkout whose git cannot answer, as a TMPDIR inside one does: it is not dana's.
  const outside = join(world2.dir, 'somewhere');
  const plan = join(outside, '.claude', 'plans', 'pay.md');
  mkdirSync(join(outside, '.git'), { recursive: true });
  mkdirSync(join(outside, '.claude', 'plans'), { recursive: true });
  writeFileSync(plan, '# Rework pay\n\nChange src/pay.ts.\n');
  await dana.hook('PostToolUse', { tool: 'Write', absoluteFile: plan });
  await waitFor(
    async () => (await eli.who()).peers.some((p) => p.user === 'dana' && p.lights.some((l) => l.kind === 'intent' && l.path === 'src/pay.ts')),
    { what: "dana's plan from outside the checkout" },
  );
  assert.match((await eli.coop('plan', 'dana')).stdout, /Rework pay/);
});

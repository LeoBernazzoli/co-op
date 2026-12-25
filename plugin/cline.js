// The Cline plugin (written against its CLI 3.0.77): each call goes to the hook program that Claude Code runs,
// dist/coop.mjs, and its answer goes back the ways Cline has. Cline loads this file anew for each session.
import { here, hook } from './hook.js';

/** Cline gives a hook 3 seconds, and turns a plugin off after five that took longer. */
const LIMIT_MS = Number(process.env.COOP_CLINE_LIMIT_MS) || 2_500;
const EDITS = ['editor', 'apply_patch'];

let cwd = process.cwd();
let session = 'cline';
let emit = () => {};
let started;
let runs = 0;
/** What the agent is still to be told. */
const notes = [];

const send = (event, fields) => hook({ agent: 'cline', hook_event_name: event, session_id: session, cwd, ...fields });
const start = () => (started ??= send('SessionStart', { source: 'startup' }));

/** The answer, or `{}` when it takes too long: the notes of a late one are told at the next chance. */
const ask = (event, fields) =>
  Promise.race([
    start()
      .then(() => send(event, fields))
      .then(({ additionalContext, ...answer }) => {
        if (additionalContext) notes.push(additionalContext);
        return answer;
      }),
    new Promise((late) => setTimeout(late, LIMIT_MS, {}).unref()),
  ]);
const told = () => (notes.length ? { appendContext: notes.splice(0).join('\n') } : undefined);

/** What the user typed: Cline wraps it, and adds messages of its own. */
function promptOf(messages) {
  const last = messages.findLast((message) => message.role === 'user' && message.metadata?.displayRole !== 'system');
  const text = (last?.content ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('\n');
  return (/<user_input[^>]*>([^]*)<\/user_input>/.exec(text)?.[1] ?? text).replace(/<mode_notice>[^]*?<\/mode_notice>/g, '').trim();
}

/** The files a `read_files` call names, in any of the shapes Cline takes. */
const filesOf = (input) =>
  [input?.files ?? input?.file_paths ?? input?.paths ?? input]
    .flat()
    .map((file) => ({ path: typeof file === 'string' ? file : (file?.path ?? file?.file_path ?? file?.filePath) }))
    .filter(({ path }) => path);

export default {
  name: 'coop',
  manifest: { capabilities: ['hooks', 'rules'] },
  setup(api, ctx) {
    cwd = ctx.cwd ?? cwd;
    emit = ctx.emitEvent ?? emit;
    api.registerRule({
      id: 'coop-board',
      content:
        'The other developers on this repository work with agents too, and co-op shares a board with them. Before a change that may overlap their work, ' +
        `and when a tool result carries a "coop:" message, read ${here('skills/board/SKILL.md')}. If the shell does not find \`coop\`, it is ${here('bin/coop')}.`,
    });
    // Without a session Cline only lists what the plugin has.
    if (!ctx.session?.sessionId) return;
    session = ctx.session.sessionId;
    void start();
    ctx.onDispose?.(() => send('SessionEnd'));
  },
  hooks: {
    async beforeRun({ snapshot }) {
      // A subagent works for the session that started it: its prompt and its end are not the user's.
      if (snapshot.parentAgentId) return;
      runs++;
      await ask('UserPromptSubmit', { prompt: promptOf(snapshot.messages) });
      return told();
    },

    async beforeTool({ toolCall: { toolName: tool }, input }) {
      // shortcut: the first five files of a read, one hook each; send them in one call when the daemon takes several.
      const calls = tool === 'read_files' ? filesOf(input).slice(0, 5) : EDITS.includes(tool) ? [input] : [];
      const answers = await Promise.all(calls.map((call) => ask('PreToolUse', { tool_name: tool, tool_input: call })));
      const stop = answers.find((answer) => answer.permissionDecision === 'deny');
      if (stop) return { skip: true, reason: [stop.permissionDecisionReason, told()?.appendContext].filter(Boolean).join('\n') };
      return told();
    },

    async afterTool({ toolCall: { toolName: tool }, input, result }) {
      // Runs for a call that was stopped too.
      if (result?.isError) return;
      await ask('PostToolUse', { tool_name: tool, tool_input: input });
      return told();
    },

    afterRun({ snapshot, result }) {
      // Interrupted or failed: nothing should start it again.
      if (snapshot.parentAgentId || result.status !== 'completed') return;
      const run = runs;
      // Not awaited: it can take longer than a hook may, and a message sent later starts the session again.
      void start()
        .then(() => send('Stop'))
        .then(({ decision, reason }) => {
          if (decision !== 'block') return;
          if (run === runs) emit('steer_message', { prompt: reason });
          else notes.push(reason);
        })
        .catch(() => {});
    },
  },
};

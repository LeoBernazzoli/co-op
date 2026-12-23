// The OpenCode plugin (its plugin API 2, written against 2.6.7): each call goes to the hook program that
// Claude Code runs, dist/coop.mjs, and its answer goes back the ways OpenCode has. Only a stop may throw:
// a rejected session hook ends the user's turn, and without Node.js or an answer in time the call goes through.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const EDITS = ['edit', 'write', 'patch'];

const hook = (input) =>
  new Promise((done) => {
    // Not process.execPath: that is OpenCode.
    const child = execFile('node', [here('dist/coop.mjs'), 'hook'], { timeout: 10_000, windowsHide: true }, (error, stdout) => done(error ? '' : stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  })
    .then((said) => (said ? JSON.parse(said) : {}))
    .catch(() => ({}));

export default {
  id: 'coop',
  async setup(ctx) {
    const mains = new Map();
    const started = new Map();
    const notes = new Map();

    /** The session a person talks to: a subagent has one of its own, below it. */
    const mainOf = (id) => {
      if (!mains.has(id)) {
        const found = (async () => {
          const { parentID } = await ctx.session.get({ sessionID: id });
          return parentID ? mainOf(parentID) : id;
        })();
        mains.set(id, found.catch(() => id));
      }
      return mains.get(id);
    };
    const note = (id, text) => text && notes.set(id, [...(notes.get(id) ?? []), text]);

    const ask = async (event, id, fields) => {
      const session = await mainOf(id);
      const send = (name, rest) => hook({ agent: 'opencode', hook_event_name: name, session_id: session, cwd: ctx.location.directory, ...rest });
      if (!started.has(session)) started.set(session, send('SessionStart', { source: 'startup' }));
      await started.get(session);
      const answer = await send(event, fields);
      note(id, answer.additionalContext);
      return answer;
    };

    await ctx.session.hook('prompt', async ({ sessionID, prompt }) => {
      if ((await mainOf(sessionID)) === sessionID) await ask('UserPromptSubmit', sessionID, { prompt: prompt.text });
    });

    await ctx.tool.hook('execute.before', async ({ tool, input, sessionID, codemode }) => {
      if (tool !== 'read' && !EDITS.includes(tool)) return;
      const { permissionDecision, permissionDecisionReason: reason } = await ask('PreToolUse', sessionID, { tool_name: tool, tool_input: input });
      if (permissionDecision !== 'deny') return;
      // In Code Mode the error goes to the agent's script, which may swallow it.
      if (codemode) note(sessionID, reason);
      throw new Error(reason);
    });

    await ctx.tool.hook('execute.after', async ({ tool, input, sessionID, codemode, status }) => {
      // A Code Mode script is a call too: of those within it only the edits count.
      if (status === 'completed' && (!codemode || EDITS.includes(tool))) await ask('PostToolUse', sessionID, { tool_name: tool, tool_input: input });
    });

    // Runs before each request to the model: what the hooks above had to say is told here.
    await ctx.session.hook('experimental.step', ({ sessionID, messages }) => {
      const said = notes.get(sessionID);
      notes.delete(sessionID);
      if (said) messages.push({ text: said.join('\n'), description: 'A note from co-op' });
    });

    // A message added here keeps the session at work.
    await ctx.session.hook('experimental.idle', async ({ sessionID, background }) => {
      // A subagent still at work wakes the session when it is done, and this runs again.
      if ((await mainOf(sessionID)) !== sessionID || background.some((job) => job.kind === 'subagent' && job.sessionID === sessionID)) return;
      const { decision, reason } = await ask('Stop', sessionID);
      if (decision === 'block') await ctx.session.synthetic({ sessionID, text: reason, description: 'co-op: before you finish' }).catch(() => note(sessionID, reason));
    });

    // The `coop` command. Another machine's shell comes without a PATH: it has no use for this folder.
    await ctx.shell.hook('create.before', ({ env }) => {
      const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
      if (env[key]) env[key] += delimiter + here('bin');
    });

    const path = here('skills/board/SKILL.md');
    const [, description, content] = /^---\n[^]*?^description: (.+)\n---\n([^]*)$/m.exec(readFileSync(path, 'utf8'));
    await ctx.skill.transform((skills) => skills.add({ id: 'coop-board', name: 'coop board', description, path, content }));
  },
};

// The Amp plugin (@ampcode/plugin of 23 December 2026): each call goes to the hook program that Claude Code runs,
// dist/coop.mjs, and its answer goes back the ways Amp has. Nothing here may throw: an error in `tool.call` stops the thread.
import { hook } from './hook.js';

const EDITS = ['edit_file', 'create_file', 'apply_patch'];
/** Where the results of Amp's tools have text. Not an edit's `diff`: Amp draws it. */
const TEXTS = ['content', 'output', 'summary', 'message'];

/** A call's result with a note at its end; undefined when it has no place for one. */
function withNote(output, text) {
  if (typeof output === 'string') return `${output}\n\n${text}`;
  const field = output && !output.isImage && TEXTS.find((name) => typeof output[name] === 'string');
  return field ? { ...output, [field]: `${output[field]}\n\n${text}` } : undefined;
}

export default async function coop(amp) {
  const root = amp.system.workspaceRoot;
  const cwd = root ? amp.helpers.filePathFromURI(root) : process.cwd();
  const started = new Map();
  /** What each thread's agent is still to be told. */
  const notes = new Map();

  const ask = async (event, { id }, fields) => {
    const send = (name, rest) => hook({ agent: 'amp', hook_event_name: name, session_id: id, cwd, ...rest });
    if (!started.has(id)) started.set(id, send('SessionStart', { source: 'startup' }));
    await started.get(id);
    const { additionalContext, ...answer } = await send(event, fields);
    if (additionalContext) notes.set(id, [notes.get(id), additionalContext].filter(Boolean).join('\n'));
    return answer;
  };

  amp.on('agent.start', async ({ thread, message }) => {
    await ask('UserPromptSubmit', thread, { prompt: message });
    const content = notes.get(thread.id);
    notes.delete(thread.id);
    return content ? { message: { content } } : {};
  });

  amp.on('tool.call', async ({ thread, tool, input }) => {
    // Not an approval: it is what Amp does for a plugin without this handler.
    const go = { action: 'allow' };
    if (tool !== 'Read' && !EDITS.includes(tool)) return go;
    const { permissionDecision, permissionDecisionReason } = await ask('PreToolUse', thread, { tool_name: tool, tool_input: input });
    return permissionDecision === 'deny' ? { action: 'reject-and-continue', message: permissionDecisionReason } : go;
  });

  amp.on('tool.result', async ({ thread, tool, input, status, output }) => {
    if (status !== 'done') return;
    await ask('PostToolUse', thread, { tool_name: tool, tool_input: input });
    const said = notes.get(thread.id);
    const told = said && withNote(output, said);
    if (!told) return;
    notes.delete(thread.id);
    return { status, output: told };
  });

  amp.on('agent.end', async ({ thread, status }) => {
    // Interrupted or failed: nothing should start it again.
    if (status !== 'done') return;
    const { decision, reason } = await ask('Stop', thread);
    if (decision === 'block') return { action: 'continue', userMessage: reason };
  });

  await amp.registerSkill({ path: 'plugin/skills/board' }).catch(() => {});
}

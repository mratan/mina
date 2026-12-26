// A child stopped for repetition: the options given to the parent, and the brief of a fresh restart (salvage_from).
// The context that led into a loop led into it again on the guard's retry, so the options do not stop at a plain resume.
// The brief comes from Mina's records of the earlier child (its transcript): its task, its completed tool calls with short
// result excerpts, and its last report. Stopped replies and their tool calls are left out, and the loop never enters it.

import { stripBudget } from './budget.mjs';

// After this many repetition failures in one task, Mina refuses a resume of its children.
export const REPETITION_RESUME_LIMIT = 2;
const MAX_CALLS = 80, ARGS = 300, EXCERPT = 200, TASK = 4000, REPORT = 3000;

const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const textOf = (content) => (typeof content === 'string' ? content
  : (content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'));

// The error of a child stopped for repetition. `first` is the guard's message; `failures` counts the task's repetition failures.
export function repetitionError(first, { id, block, unit, failures }) {
  const what = `The child repeated "${unit}" in its ${block}. Its context led into the loop, so a plain resume tends to loop again.`;
  const fresh = `Start a fresh child of this task with salvage_from: "${id}" and your direction in the prompt. Mina gives it a brief `
    + 'of the completed tool calls and the last report, without this context.';
  const yourself = 'Do the remaining work yourself, or split the task.';
  if (failures >= REPETITION_RESUME_LIMIT) {
    return `${first} ${what} This task has ${failures} repetition failures, so Mina refuses a resume of its children. Options: `
      + `(1) ${fresh} (2) ${yourself}`;
  }
  return `${first} ${what} Options: (1) ${fresh} (2) Resume with a message that names the loop and asks for one concrete `
    + `different step, or for a write-up of the partial results now. (3) ${yourself}`;
}

// The brief of a fresh child from the messages of the earlier child's transcript and its record.
export function salvageBrief(messages, source, direction) {
  const user = messages.find((m) => m.role === 'user');
  const kept = messages.filter((m) => !(m.role === 'assistant' && (m.stopReason === 'error' || m.stopReason === 'aborted')));
  const results = new Map(kept.filter((m) => m.role === 'toolResult').map((m) => [m.toolCallId, m]));
  const calls = [];
  for (const m of kept) {
    if (m.role !== 'assistant') continue;
    for (const c of m.content ?? []) {
      if (c.type !== 'toolCall') continue;
      const res = results.get(c.id);
      if (!res) continue; // a call without a result did not complete
      let args;
      try { args = JSON.stringify(c.arguments ?? {}); } catch { args = '[arguments]'; }
      const excerpt = flat(textOf(stripBudget(res.content))); // without the status line that Mina appended
      calls.push(`${c.name} ${cut(args, ARGS)} -> ${res.isError ? 'error' : 'ok'}${excerpt ? `: ${cut(excerpt, EXCERPT)}` : ''}`);
    }
  }
  const report = kept.filter((m) => m.role === 'assistant').map((m) => textOf(m.content).trim()).filter(Boolean).at(-1);
  const rep = source.repetition;
  const ended = source.outcome?.termination === 'repetition' && rep
    ? `stopped for repetition: it repeated "${rep.unit}" in its ${rep.block}`
    : `ended: ${source.outcome?.termination ?? source.status}${source.error ? ` (${cut(flat(source.error).split('. ')[0], 200)})` : ''}`;
  const shown = calls.slice(-MAX_CALLS);
  return [
    `Mina's brief from an earlier attempt at this task (child ${source.id}). That attempt ${ended}. `
      + 'Its context is not carried over: you start fresh. What it completed, from Mina\'s records:',
    '',
    'Original task:',
    cut(textOf(user?.content).trim(), TASK) || '(none recorded)',
    '',
    `Tool calls it completed (oldest first; each result is cut to a short excerpt; repeat a call if you need its full result):`,
    ...(calls.length > shown.length ? [`(${calls.length - shown.length} earlier calls omitted)`] : []),
    ...(shown.length ? shown.map((c, i) => `${i + 1}. ${c}`) : ['(none)']),
    '',
    'Its last report (verbatim, may be partial):',
    report ? cut(report, REPORT) : '(none)',
    '',
    'Use what it found. Do not repeat its steps without a reason.',
    '',
    'Direction for this attempt:',
    direction,
  ].join('\n');
}

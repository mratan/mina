// Shared endpoint slots for the requests of the main session (lib/endpoint-slots.mjs, docs/usage.md "Shared endpoint slots").
// Pi awaits before_provider_request before it sends a request, so the request waits here for a slot of its endpoint. The
// subagents of extensions/delegates take their slots from the same manager. The wait shows in the status line.
import { sharedSlots, describeWait } from '../../lib/endpoint-slots.mjs';

const STATUS = 'mina-slots';

export default function minaSlots(pi, { env = process.env, slots = sharedSlots(env) } = {}) {
  const inFlight = []; // [model, conversation] of each admitted request, oldest first
  let conversation = null;
  const status = (ctx, text) => { try { ctx?.ui?.setStatus?.(STATUS, text); } catch { /* no UI */ } };
  const notify = (ctx, text, level) => { try { ctx?.ui?.notify?.(text, level); } catch { /* no UI */ } };
  const finish = () => { const req = inFlight.shift(); if (req) slots.done(...req); };

  pi.on('session_start', (_event, ctx) => {
    conversation = `session:${ctx?.sessionManager?.getSessionId?.() ?? process.pid}`;
    if (slots.error) notify(ctx, `mina: ${slots.error}. Shared endpoint slots are off.`, 'error');
  });
  pi.on('before_provider_request', async (_event, ctx) => {
    const model = ctx?.model;
    if (!slots.limited(model)) return undefined;
    conversation ??= `session:${ctx?.sessionManager?.getSessionId?.() ?? process.pid}`;
    const own = conversation;
    try {
      const admitted = await slots.acquire(model, own, { signal: ctx?.signal,
        onWait: (s) => status(ctx, s ? `mina: ${describeWait(model.provider, s)}` : undefined),
        onWarn: (text) => notify(ctx, `mina: ${text}`, 'warning') });
      if (admitted) inFlight.push([model, own]);
    } catch (error) {
      // An abort (Escape) ends the wait; Pi then ends the request as aborted.
      if (error?.name !== 'AbortError') notify(ctx, `mina: the slot of ${model.provider} is not held: ${error.message}`, 'warning');
    }
    return undefined;
  });
  // Each admitted request ends in one assistant message, also when it fails or is aborted.
  pi.on('message_end', (event) => { if (event?.message?.role === 'assistant') finish(); });
  pi.on('agent_end', () => { while (inFlight.length) finish(); });
  pi.on('session_shutdown', () => {
    while (inFlight.length) finish();
    if (conversation) slots.release(conversation);
    conversation = null;
  });
}

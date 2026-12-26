import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

const REPEATS = [24, 12, 12, 12, 12, 12];
const MAX_WORD = 80;
const ABORT_GRACE_MS = 2000;
// The session or child-transcript entry of each retry and stop for repetition.
export const REPETITION_ENTRY = 'mina-repetition';

// Track period matches between complete words. Keep only a short history and a bounded partial word.
function detector() {
  const words = [], matches = REPEATS.map(() => 0);
  let tail = '', long = false, highSurrogate = '';
  function wordEnd() {
    if (!tail && !long) return false;
    const word = !long && /\p{L}/u.test(tail) ? tail.normalize().toLowerCase() : null;
    tail = '';
    long = false;
    let found = 0;
    for (let i = 0; i < matches.length; i++) {
      const period = i + 1;
      matches[i] = word !== null && word === words.at(-period) ? matches[i] + 1 : 0;
      if (!found && matches[i] >= period * (REPEATS[i] - 1)) found = period;
    }
    if (words.length === REPEATS.length) words.shift();
    words.push(word);
    // The repeated unit: the last `period` words, a short phrase (at most six words of at most 80 characters).
    return found ? words.slice(-found).join(' ') : false;
  }
  return (delta, end = false) => {
    let text = highSurrogate + delta;
    highSurrogate = '';
    if (!end && /[\uD800-\uDBFF]$/.test(text)) {
      highSurrogate = text.at(-1);
      text = text.slice(0, -1);
    }
    for (const [part] of text.matchAll(/[\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+/gu)) {
      if (/^[\p{L}\p{M}\p{N}]/u.test(part)) {
        if (tail.length + part.length > MAX_WORD) long = true;
        if (!long) tail += part;
      } else {
        const unit = wordEnd();
        if (unit) return unit;
      }
    }
    return end && wordEnd();
  };
}

function repeatingBlock(content) {
  for (const block of content ?? []) {
    if (block.type !== 'text' && block.type !== 'thinking') continue;
    const unit = detector()(block[block.type] ?? '', true);
    if (unit) return { block: block.type, unit };
  }
  return undefined;
}

// The context size of the request: the usage of its last assistant message (Pi's measure), else 0.
function contextTokens(context) {
  const u = context?.messages?.findLast?.((m) => m.role === 'assistant' && m.usage)?.usage;
  return u ? (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : 0;
}

function settleCancellation(stream, signal) {
  return new Promise((resolve) => {
    const finish = (message) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve(message);
    };
    const stop = () => finish(undefined);
    const timer = setTimeout(stop, ABORT_GRACE_MS);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    else stream.result().then(finish, stop);
  });
}

const TOKENS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h'];
const COST = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'];
const sum = (keys, a, b) => Object.fromEntries(keys.filter(k => a?.[k] !== undefined || b?.[k] !== undefined)
  .map(k => [k, (a?.[k] ?? 0) + (b?.[k] ?? 0)]));
function addUsage(first, last) {
  if (!first) return last;
  if (!last) return first;
  // Pi reads totalTokens as the context size. Only metered totals sum over the two requests.
  return { ...last, ...sum(TOKENS, first, last), cost: sum(COST, first.cost, last.cost) };
}
const noUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

// Retry below the agent loop: requests use the same pre-reply transcript, and neither discarded tool calls
// nor discarded assistant content can enter the transcript or go to the next request.
// `onEvent(event)` gets each retry and each stop for repetition: { action: 'retried' | 'stopped', reason (a stop:
// 'after_retry' or 'unconfirmed'), block ('text' | 'thinking'), unit (the repeated phrase), model, thinking, contextTokens }.
// A user abort or a provider failure is not such an event.
export function guardRepetition(streamSimple, model, context, options, onEvent) {
  const output = createAssistantMessageEventStream();
  const outer = options?.signal;
  const timestamp = Date.now();
  let discardedUsage, started = false;
  const report = (event) => { try { onEvent?.({ ...event, model: `${model.provider}/${model.id}`, thinking: options?.reasoning ?? 'off',
    contextTokens: contextTokens(context) }); } catch { /* bookkeeping must not break the reply */ } };
  const stop = (errorMessage, stopReason = 'aborted') => {
    const error = { role: 'assistant', provider: model.provider, model: model.id, api: model.api,
      content: [], stopReason, errorMessage, timestamp, usage: discardedUsage ?? noUsage() };
    output.push({ type: 'error', reason: stopReason, error });
  };
  const forward = (event, retry) => {
    if (event.type === 'start') {
      if (!started) {
        output.push(event);
        started = true;
      } else if (retry) {
        // Emit a fresh partial, not a second message_start. Pi renders the full partial on each update.
        output.push({ type: 'text_start', contentIndex: 0, partial: { ...event.partial, content: [] } });
      }
    } else if (event.type === 'done' || event.type === 'error') {
      const key = event.type === 'done' ? 'message' : 'error';
      const message = event[key];
      output.push(discardedUsage ? { ...event, [key]: { ...message, usage: addUsage(discardedUsage, message.usage) } } : event);
    } else output.push(event);
  };
  void (async () => {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (outer?.aborted) return stop('Request was aborted');
        const controller = new AbortController();
        const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
        const stream = await streamSimple(model, context, { ...options, signal });
        const blocks = new Map();
        let repeated;
        for await (const event of stream) {
          if (outer?.aborted) return stop('Request was aborted');
          const field = event.type.startsWith('thinking_') ? 'thinking' : event.type.startsWith('text_') ? 'text' : null;
          if (field && event.type.endsWith('_delta')) {
            const key = `${field}:${event.contentIndex}`;
            if (!blocks.has(key)) blocks.set(key, detector());
            const unit = blocks.get(key)(event.delta);
            if (unit) repeated = { block: field, unit };
          } else if (field && event.type.endsWith('_end')) {
            const unit = detector()(event.content, true);
            if (unit) repeated = { block: field, unit };
            blocks.delete(`${field}:${event.contentIndex}`);
          } else if (event.type === 'done') repeated = repeatingBlock(event.message.content);
          if (repeated) {
            controller.abort();
            break;
          }
          forward(event, attempt > 0);
          if (event.type === 'done' || event.type === 'error') return;
        }
        if (!repeated) {
          const message = await stream.result();
          const reason = message.stopReason;
          if (reason !== 'error' && reason !== 'aborted') repeated = repeatingBlock(message.content);
          if (!repeated) {
            forward(reason === 'error' || reason === 'aborted' ? { type: 'error', reason, error: message }
              : { type: 'done', reason, message }, attempt > 0);
            return;
          }
          controller.abort();
        }
        // Claude and other stateful providers must finish canceling before the same request starts again.
        const discarded = await settleCancellation(stream, outer);
        discardedUsage = addUsage(discardedUsage, discarded?.usage);
        if (outer?.aborted) return stop('Request was aborted');
        if (attempt) {
          report({ action: 'stopped', reason: 'after_retry', ...repeated });
          return stop(`Mina stopped this reply: repetitive ${repeated.block} after one retry.`);
        }
        if (!discarded) {
          report({ action: 'stopped', reason: 'unconfirmed', ...repeated });
          return stop(`Mina stopped this reply: repetitive ${repeated.block}. The provider did not confirm cancellation, so Mina did not retry.`);
        }
        report({ action: 'retried', ...repeated });
      }
    } catch (error) {
      if (outer?.aborted) stop('Request was aborted');
      else stop(error instanceof Error ? error.message : 'Provider stream failed.', 'error');
    } finally {
      output.end();
    }
  })();
  return output;
}

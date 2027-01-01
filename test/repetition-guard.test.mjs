import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, fauxProvider } from '@earendil-works/pi-ai';
import repetitionGuard from '../extensions/repetition-guard/index.js';

// Each temporary folder of this file, deleted when the file ends, also after a failed test.
const scratchDirs = [];
function scratch(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
const removeScratch = () => { for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true }); };
after(removeScratch);
// Pi's ModelRuntime may write auth.json and models-store.json after the last test and so create the folder again.
process.on('exit', removeScratch);

const usage = { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function response(model, signal, { field = 'text', parts = [], tool, hang = false, doneOnly = false, ignoreAbort = false }, aborted) {
  const stream = createAssistantMessageEventStream();
  const message = { role: 'assistant', content: [], model: model.id, provider: model.provider,
    api: model.api, usage: structuredClone(usage), stopReason: 'pending', timestamp: Date.now() };
  const finish = (reason) => {
    message.stopReason = reason;
    stream.push(reason === 'aborted' ? { type: 'error', reason, error: message } : { type: 'done', reason, message });
    stream.end();
  };
  if (!doneOnly) stream.push({ type: 'start', partial: message });
  if (tool) {
    message.content.push({ type: 'toolCall', id: tool, name: 'fixture_tool', arguments: {} });
    if (!doneOnly) stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: message.content[0], partial: message });
  }
  if (parts.length) {
    const contentIndex = message.content.length;
    const block = { type: field, [field]: '' };
    message.content.push(block);
    if (!doneOnly) stream.push({ type: `${field}_start`, contentIndex, partial: message });
    for (const delta of parts) {
      block[field] += delta;
      if (!doneOnly) stream.push({ type: `${field}_delta`, contentIndex, delta, partial: message });
    }
    if (!hang && !doneOnly) stream.push({ type: `${field}_end`, contentIndex, content: block[field], partial: message });
  }
  if (!hang) finish(tool ? 'toolUse' : 'stop');
  else signal.addEventListener('abort', () => { aborted(); if (!ignoreAbort) finish('aborted'); }, { once: true });
  return stream;
}

async function fixture(replies, run) {
  const cwd = scratch('mina-repetition-');
  const calls = [], tools = [];
  const faux = fauxProvider();
  const events = [];
  const provider = { ...faux.provider, streamSimple(model, context, options) {
    const call = { messages: structuredClone(context.messages), aborted: false };
    calls.push(call);
    const reply = replies[calls.length - 1];
    assert.ok(reply, 'unexpected request');
    return response(model, options.signal, reply, () => { call.aborted = true; });
  } };
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
    noContextFiles: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [repetitionGuard, (pi) => {
      pi.registerProvider(provider);
      pi.registerTool({ name: 'fixture_tool', label: 'Fixture', description: 'A test side effect',
        parameters: { type: 'object', properties: {} }, async execute(id) {
          tools.push(id);
          return { content: [{ type: 'text', text: 'completed tool result' }] };
        } });
    } ] });
  let session;
  try {
    await resourceLoader.reload();
    ({ session } = await createAgentSession({ cwd, agentDir: cwd, resourceLoader, settingsManager,
      sessionManager: SessionManager.inMemory(cwd), model: faux.getModel(), allowModelNetwork: false }));
    await session.bindExtensions({});
    session.subscribe((event) => { if (event.type === 'message_end') events.push(event.message); });
    await run({ session, calls, tools, events });
  } finally { session?.dispose(); rmSync(cwd, { recursive: true, force: true }); }
}
const assistant = (events) => events.filter((m) => m.role === 'assistant');
const words = ['spin sp', ...Array(30).fill('in sp'), 'in '];

test('Pi retries looping thinking from the same tool boundary without executing discarded tool calls', { timeout: 5000 }, () =>
  fixture([{ tool: 'completed' }, { field: 'thinking', parts: words, tool: 'discarded', hang: true }, { parts: ['Recovered.'] }],
    async ({ session, calls, tools, events }) => {
      await session.prompt('Run the test.');
      assert.deepEqual(tools, ['completed']);
      assert.deepEqual(calls.map(c => c.aborted), [false, true, false]);
      assert.deepEqual(calls[2].messages, calls[1].messages);
      assert.match(JSON.stringify(calls[2].messages), /completed tool result/);
      assert.deepEqual(assistant(events).map(m => m.content), [
        [{ type: 'toolCall', id: 'completed', name: 'fixture_tool', arguments: {} }],
        [{ type: 'text', text: 'Recovered.' }],
      ]);
    }));

test('a reply that repeats a phrase again stops without running tools or requesting a third reply', { timeout: 5000 }, () => {
  const parts = [Array(16).fill('try again please').join('\n')];
  return fixture([{ parts, doneOnly: true, tool: 'discarded' }, { parts, hang: true }],
    async ({ session, calls, tools, events }) => {
      await session.prompt('Run the test.');
      assert.deepEqual(tools, []);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].aborted, true);
      assert.equal(assistant(events).length, 1);
      const [last] = assistant(events);
      assert.equal(last.stopReason, 'aborted');
      assert.match(last.errorMessage, /repetitive text after one retry/);
      assert.deepEqual(last.content, []);
    });
});

test('ordinary repeated words and intentional numeric data do not trigger cancellation', { timeout: 5000 }, () => {
  const text = `${'very '.repeat(10)}well\n${'0 '.repeat(36)}`;
  return fixture([{ parts: [text] }], async ({ session, calls, events }) => {
    await session.prompt('Run the test.');
    assert.equal(calls.length, 1);
    assert.deepEqual(assistant(events)[0].content, [{ type: 'text', text }]);
  });
});

test('an explicit opt-out preserves intentionally repetitive output', { timeout: 5000 }, async () => {
  const saved = process.env.MINA_REPETITION_GUARD;
  process.env.MINA_REPETITION_GUARD = '0';
  const text = 'again '.repeat(36);
  try {
    await fixture([{ parts: [text] }], async ({ session, calls, events }) => {
      await session.prompt('Repeat the word again 36 times.');
      assert.equal(calls.length, 1);
      assert.deepEqual(assistant(events)[0].content, [{ type: 'text', text }]);
    });
  } finally {
    if (saved === undefined) delete process.env.MINA_REPETITION_GUARD;
    else process.env.MINA_REPETITION_GUARD = saved;
  }
});

test('a provider that ignores cancellation does not get a concurrent retry', { timeout: 5000 }, () =>
  fixture([{ parts: words, hang: true, ignoreAbort: true }], async ({ session, calls, events }) => {
    await session.prompt('Run the test.');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].aborted, true);
    assert.match(assistant(events)[0].errorMessage, /did not confirm cancellation/);
  }));

test('a user interrupt stops the reply without starting a new request', { timeout: 5000 }, () =>
  fixture([{ parts: ['A normal reply'], hang: true }], async ({ session, calls, events }) => {
    session.subscribe(event => { if (event.type === 'message_update') void session.abort(); });
    await session.prompt('Run the test.');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].aborted, true);
    assert.equal(assistant(events)[0].stopReason, 'aborted');
  }));

test('the main session records each retry and stop as a mina-repetition entry', { timeout: 5000 }, () => {
  const parts = [Array(16).fill('try again please').join('\n')];
  return fixture([{ parts, hang: true }, { parts, hang: true }], async ({ session }) => {
    await session.prompt('Run the test.');
    const events = session.sessionManager.getEntries().filter((e) => e.type === 'custom' && e.customType === 'mina-repetition').map((e) => e.data);
    assert.deepEqual(events.map((e) => [e.action, e.block, e.unit]), [['retried', 'text', 'try again please'], ['stopped', 'text', 'try again please']]);
    assert.equal(events[1].reason, 'after_retry');
    assert.ok(events.every((e) => e.model && typeof e.contextTokens === 'number'));
  });
});

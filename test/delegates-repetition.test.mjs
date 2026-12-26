// A child stopped for repetition: the cause as data, options that do not just resume the context that looped, a fresh
// restart from Mina's records (salvage_from), and no third attempt from the same looping task context.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { needsSandbox } from './capabilities.mjs';
import { fixture, fakeTool, fauxAssistantMessage, fauxToolCall, settle } from './delegates-fixture.mjs';
import { fauxText } from '@earendil-works/pi-ai';

const LOOP = 'retry repeat '.repeat(32);
const loop = () => fauxAssistantMessage(LOOP);
const call = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' });
const lit = () => fakeTool('literature_search', ({ query }) => ({ content: [{ type: 'text', text: `paper ${query}` }], details: { status: 'ok' } }));
const entries = (transcript, type) => readFileSync(transcript, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.customType === type).map((e) => e.data);
const userText = (ctx) => ctx.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : m.content.map((c) => c.text ?? '').join(''))).join('\n');

test('a child stopped for repetition reports the cause as data and lists options beyond a plain resume', { skip: needsSandbox }, async () => {
  const f = await fixture([call('literature_search', { query: 'a' }), loop(), loop()], { tools: [lit()] });
  try {
    const d = (await f.call('Agent', { prompt: 'Survey.', description: 'lit', subagent_type: 'researcher', run_in_background: false })).details;
    assert.equal(d.status, 'failed');
    assert.equal(d.outcome.termination, 'repetition');
    assert.equal(d.repetition.block, 'text');
    assert.equal(d.repetition.unit, 'retry repeat');
    assert.equal(d.repetition.turn, 2);
    assert.equal(d.repetition.failuresInTask, 1);
    assert.equal(typeof d.repetition.contextTokens, 'number');
    assert.match(d.error, /^Mina stopped this reply: repetitive text after one retry\./);
    assert.match(d.error, /"retry repeat"/);
    assert.match(d.error, new RegExp(`salvage_from: "${d.id}"`));
    assert.match(d.error, /resume with a message/i);
    assert.doesNotMatch(d.error, /model|thinking/i, 'no advice to change the model or the thinking level');
    // Field data: each retry and stop in the child's transcript.
    const events = entries(d.transcript, 'mina-repetition');
    assert.deepEqual(events.map((e) => e.action), ['retried', 'stopped']);
    assert.ok(events.every((e) => e.block === 'text' && e.unit === 'retry repeat' && e.model && e.turn === 2));
  } finally { await f.shutdown(); }
});

test('a loop that the retry recovers is logged and the child completes normally', { skip: needsSandbox }, async () => {
  const f = await fixture([loop(), fauxAssistantMessage('Done.')]);
  try {
    const d = (await f.call('Agent', { prompt: 'x', description: 'x', run_in_background: false })).details;
    assert.equal(d.status, 'completed');
    assert.equal(d.outcome.termination, 'normal');
    assert.equal(d.repetition, undefined);
    assert.deepEqual(entries(d.transcript, 'mina-repetition').map((e) => e.action), ['retried']);
  } finally { await f.shutdown(); }
});

test('salvage_from starts a fresh child of the same task with a brief from Mina\'s records, not the looping context', { skip: needsSandbox }, async () => {
  let brief = '', sent = '';
  const f = await fixture([
    fauxAssistantMessage([fauxText('Interim: paper a looks relevant.'), fauxToolCall('literature_search', { query: 'a' })], { stopReason: 'toolUse' }),
    loop(), loop(),
    (ctx) => { brief = userText(ctx); sent = JSON.stringify(ctx.messages); return fauxAssistantMessage('Final survey.'); },
  ], { tools: [lit()] });
  try {
    const old = (await f.call('Agent', { prompt: 'Survey the field.', description: 'lit', subagent_type: 'researcher', task_id: 'survey', run_in_background: false })).details;
    assert.equal(old.outcome.termination, 'repetition');
    await f.reject('Agent', { prompt: 'x', description: 'x', salvage_from: 'nope' }, /salvage_from.*nope/);
    await f.reject('Agent', { prompt: 'x', description: 'x', salvage_from: old.id, task_id: 'other' }, /same task/);
    await f.reject('Agent', { prompt: 'x', description: 'x', salvage_from: old.id, resume: old.id }, /salvage_from or resume/);
    const d = (await f.call('Agent', { prompt: 'Finish the survey.', description: 'lit 2', subagent_type: 'researcher', salvage_from: old.id, run_in_background: false })).details;
    assert.equal(d.status, 'completed');
    assert.equal(d.taskId, 'survey');
    assert.equal(d.salvagedFrom, old.id);
    assert.notEqual(d.id, old.id);
    assert.match(brief, /Survey the field\./, 'the original task');
    assert.match(brief, /stopped for repetition/);
    assert.match(brief, /literature_search \{"query":"a"\} -> ok/);
    assert.match(brief, /paper a/, 'a short excerpt of each result');
    assert.doesNotMatch(brief, /\[turn \d+\/\d+/, 'the excerpts leave out the budget status line that Mina appended to a result');
    assert.match(brief, /Interim: paper a looks relevant\./, 'its last report');
    assert.match(brief, /Finish the survey\./, 'the parent\'s direction');
    assert.ok(!sent.includes('retry repeat retry'), 'the loop never reaches the fresh child');
    assert.deepEqual(JSON.parse(sent).map((m) => m.role), ['system', 'user'], 'a fresh context: the system prompt and the brief only');
  } finally { await f.shutdown(); }
});

test('after two repetition failures in one task, a resume is refused before any request; salvage_from still works', { skip: needsSandbox }, async () => {
  const f = await fixture([loop(), loop(), loop(), loop(), fauxAssistantMessage('Fresh result.')]);
  try {
    const a = (await f.call('Agent', { prompt: 'x', description: 'a', task_id: 't', run_in_background: false })).details;
    assert.match(a.error, /resume with a message/i);
    // The second failure comes from a fresh child of the same task: the count is per task, not per child.
    const b = (await f.call('Agent', { prompt: 'y', description: 'b', salvage_from: a.id, run_in_background: false })).details;
    assert.equal(b.outcome.termination, 'repetition');
    assert.equal(b.repetition.failuresInTask, 2);
    assert.doesNotMatch(b.error, /resume with a message/i);
    assert.match(b.error, /2 repetition failures/);
    const calls = f.faux.state.callCount;
    for (const id of [a.id, b.id]) {
      const r = await settle(f.call('Agent', { prompt: 'Try once more.', description: 'r', resume: id, run_in_background: false }));
      assert.equal(r.ok, false);
      assert.match(r.e, /2 repetition failures.*salvage_from/s);
    }
    assert.equal(f.faux.state.callCount, calls, 'no model request');
    const c = (await f.call('Agent', { prompt: 'z', description: 'c', salvage_from: b.id, run_in_background: false })).details;
    assert.equal(c.status, 'completed');
  } finally { await f.shutdown(); }
});

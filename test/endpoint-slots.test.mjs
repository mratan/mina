// Shared endpoint slots (lib/endpoint-slots.mjs, extensions/slots, docs/usage.md "Shared endpoint slots"): conversations of
// several processes share the sessions of one endpoint through files, wait in order, give an idle slot up only when another
// conversation waits, and take over the slot of a process that stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, utimesSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createSlotManager, readSlotsConfig, endpointId, discoverSlots, describeWait } from '../lib/endpoint-slots.mjs';
import minaSlots from '../extensions/slots/index.js';
import { fixture, body, until, fauxAssistantMessage } from './delegates-fixture.mjs';

const FAST = { heartbeatMs: 20, staleMs: 400, pollMs: 10 };
const model = { provider: 'local', baseUrl: 'http://127.0.0.1:8280/v1' };
const cloud = { provider: 'cloud', baseUrl: 'https://api.example.com/v1' };
const config = (entry) => ({ path: 'slots.json', providers: new Map([['local', { reserve: 0, idleSeconds: 60, ...entry }]]) });
const tick = () => new Promise((r) => setTimeout(r, 30));

function setup(entry = { slots: 2 }) {
  const root = mkdtempSync(join(tmpdir(), 'mina-slots-'));
  const made = [];
  // Each manager stands for one Mina process.
  const proc = (opts = {}) => { const m = createSlotManager({ root, config: config(entry), timing: FAST, ...opts }); made.push(m); return m; };
  return { root, proc, files: () => readdirSync(join(root, readdirSync(root)[0] ?? '')).sort(),
    close: () => { for (const m of made) m.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('the configuration: no file limits nothing; a wrong file names its error and limits nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mina-slots-config-'));
  const file = join(dir, 'slots.json');
  const read = (data) => { writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); return readSlotsConfig({ MINA_SLOTS_FILE: file }); };
  try {
    assert.deepEqual(readSlotsConfig({ MINA_SLOTS_FILE: join(dir, 'none.json') }).providers.size, 0);
    const ok = read({ providers: { boltzmann: { slots: 'auto', reserve: 1 }, other: { slots: 4, idleSeconds: 5 } } });
    assert.equal(ok.error, undefined);
    assert.deepEqual(ok.providers.get('boltzmann'), { slots: 'auto', reserve: 1, idleSeconds: 60 });
    assert.deepEqual(ok.providers.get('other'), { slots: 4, reserve: 0, idleSeconds: 5 });
    for (const [bad, why] of [['{', /not valid JSON/], [[], /JSON object/], [{ provider: {} }, /unknown key "provider"/],
      [{ providers: { x: { slots: 0 } } }, /positive integer or "auto"/], [{ providers: { x: { slots: 2, reserve: -1 } } }, /reserve/],
      [{ providers: { x: { slots: 2, idle: 3 } } }, /unknown key "idle"/], [{ providers: { x: { slots: 2, idleSeconds: 0 } } }, /idleSeconds/]]) {
      const c = read(bad);
      assert.match(c.error, why);
      assert.equal(c.providers.size, 0);
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test('an endpoint is its normalized base URL, so two provider names for one server share its slots', () => {
  assert.equal(endpointId({ baseUrl: 'http://127.0.0.1:8280/v1/' }), endpointId({ baseUrl: 'HTTP://127.0.0.1:8280/v1' }));
  assert.notEqual(endpointId({ baseUrl: 'http://127.0.0.1:8280/v1' }), endpointId({ baseUrl: 'http://127.0.0.1:8281/v1' }));
  assert.equal(endpointId({ provider: 'x' }), 'provider:x');
  assert.equal(describeWait('boltzmann', { used: 8, slots: 8, ahead: 2 }), 'waiting for a slot of boltzmann: 8 of 8 in use, 2 ahead');
});

test('"auto" reads the session count from /slots, else /props, and fails without either', async () => {
  let slots = true;
  const server = createServer((req, res) => {
    if (req.url === '/slots' && slots) return res.end(JSON.stringify([{ id: 0 }, { id: 1 }, { id: 2 }]));
    if (req.url === '/props') return res.end(JSON.stringify({ total_slots: 5 }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await discoverSlots(`${base}/v1`), 3);
    slots = false;
    assert.equal(await discoverSlots(`${base}/v1/`), 5);
    await assert.rejects(discoverSlots(`${base}/other/v1`.replace('/other', '/missing')), /no session count/);
  } finally { server.close(); }
});

test('conversations of two processes share the slots; the next one waits, in order, and is told why', async () => {
  const s = setup({ slots: 2 });
  try {
    const a = s.proc(), b = s.proc();
    assert.equal(await a.acquire(cloud, 'x'), false, 'a provider without an entry is not limited');
    assert.equal(await a.acquire(model, 'p1'), true);
    assert.equal(await b.acquire(model, 'p2'), true);
    const waits = [];
    let got3 = false, got4 = false;
    const third = b.acquire(model, 'p3', { onWait: (w) => waits.push(w) }).then((v) => { got3 = v; });
    await until(() => waits.length === 1);
    const fourth = a.acquire(model, 'p4', { onWait: (w) => waits.push(w) }).then((v) => { got4 = v; });
    await until(() => waits.length === 2);
    assert.deepEqual(waits, [{ used: 2, slots: 2, ahead: 0 }, { used: 2, slots: 2, ahead: 1 }]);
    // The conversation that holds a slot does not wait for its next request.
    assert.equal(await a.acquire(model, 'p1'), true);
    a.release('p1');
    await until(() => got3);
    await tick();
    assert.equal(got4, false, 'the first in the queue gets the free slot');
    b.release('p2');
    await until(() => got4);
    assert.deepEqual(waits.slice(-1), [null], 'the end of the wait is reported');
    await Promise.all([third, fourth]);
    assert.deepEqual(s.files().filter((f) => f.startsWith('wait-')), [], 'no wait file remains');
  } finally { s.close(); }
});

test('an idle conversation keeps its slot until another one waits; a request in flight keeps it always', async () => {
  const s = setup({ slots: 1, idleSeconds: 0.05 });
  try {
    const a = s.proc(), b = s.proc();
    assert.equal(await a.acquire(model, 'busy'), true);
    let admitted = false;
    const waiter = b.acquire(model, 'next').then((v) => { admitted = v; });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(admitted, false, 'the request is still in flight');
    a.done(model, 'busy');
    await until(() => admitted);
    assert.deepEqual(a.held('busy'), [], 'the idle conversation gave its slot up');
    await waiter;
    b.done(model, 'next');
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(b.held('next'), ['slot-0'], 'without a waiter, an idle conversation keeps its slot');
  } finally { s.close(); }
});

test('the slot of a process that stopped is taken over; the reserve leaves sessions for other clients', async () => {
  const s = setup({ slots: 3, reserve: 1 });
  try {
    const a = s.proc();
    assert.equal(await a.acquire(model, 'p1'), true);
    const dir = join(s.root, readdirSync(s.root)[0]);
    // A dead process left slot-1; its file is not touched any more.
    writeFileSync(join(dir, 'slot-1'), JSON.stringify({ token: 'gone' }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir, 'slot-1'), old, old);
    assert.equal(await a.acquire(model, 'p2'), true, 'the stale slot is free again');
    let third = false;
    const p = a.acquire(model, 'p3').then((v) => { third = v; });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(third, false, 'three sessions minus a reserve of one');
    a.release('p1');
    await p;
    assert.equal(third, true);
  } finally { s.close(); }
});

test('an abort ends the wait and removes the wait file', async () => {
  const s = setup({ slots: 1 });
  try {
    const a = s.proc();
    await a.acquire(model, 'p1');
    const ac = new AbortController();
    const p = a.acquire(model, 'p2', { signal: ac.signal });
    await tick();
    ac.abort();
    await assert.rejects(p, { name: 'AbortError' });
    assert.deepEqual(s.files().filter((f) => f.startsWith('wait-')), []);
  } finally { s.close(); }
});

test('"auto" without a session count does not limit the endpoint and warns once', async () => {
  const s = setup({ slots: 'auto' });
  try {
    const warnings = [];
    const a = s.proc({ fetch: async () => { throw new Error('refused'); } });
    assert.equal(await a.acquire(model, 'p1', { onWarn: (w) => warnings.push(w) }), false);
    assert.equal(await a.acquire(model, 'p2', { onWarn: (w) => warnings.push(w) }), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /cannot read the session count of http:\/\/127\.0\.0\.1:8280\/v1 .*Set "slots" to a number/);
  } finally { s.close(); }
});

test('the main session waits in before_provider_request, shows the wait, and frees its slot at the end', async () => {
  const s = setup({ slots: 1, idleSeconds: 0.05 });
  try {
    const other = s.proc(), mine = s.proc();
    await other.acquire(model, 'other-process');
    const handlers = {}, statuses = [];
    minaSlots({ on: (e, h) => { handlers[e] = h; } }, { slots: mine });
    const ctx = { model, signal: new AbortController().signal, sessionManager: { getSessionId: () => 'S1' },
      ui: { setStatus: (_k, v) => statuses.push(v), notify: () => {} } };
    handlers.session_start({}, ctx);
    let sent = false;
    const request = handlers.before_provider_request({ payload: {} }, ctx).then(() => { sent = true; });
    await until(() => statuses.length === 1);
    assert.equal(statuses[0], 'mina: waiting for a slot of local: 1 of 1 in use');
    assert.equal(sent, false);
    other.release('other-process');
    await request;
    assert.deepEqual(statuses.at(-1), undefined, 'the status is cleared');
    assert.deepEqual(mine.held('session:S1'), ['slot-0']);
    // A request to another provider passes through.
    await handlers.before_provider_request({ payload: {} }, { ...ctx, model: cloud });
    handlers.message_end({ message: { role: 'assistant' } });
    handlers.session_shutdown();
    assert.deepEqual(mine.held('session:S1'), []);
  } finally { s.close(); }
});

test('a child waits for a slot before its request, sends its own session id, and frees the slot when it finishes', async () => {
  const s = setup({ slots: 1 });
  const fauxConfig = { path: 'slots.json', providers: new Map([['faux', { slots: 1, reserve: 0, idleSeconds: 60 }]]) };
  const other = s.proc({ config: fauxConfig });
  const slots = createSlotManager({ root: s.root, config: fauxConfig, timing: FAST });
  const f = await fixture([fauxAssistantMessage('done')], { slots });
  try {
    const sent = [];
    const stream = f.ctx.modelRegistry.streamSimple.bind(f.ctx.modelRegistry);
    f.ctx.modelRegistry.streamSimple = (m, c, o) => { sent.push(o?.sessionId); return stream(m, c, o); };
    const fauxModel = f.ctx.model;
    // Another process holds the only session of the endpoint.
    assert.equal(await other.acquire(fauxModel, 'other-process'), true);
    const out = body(await f.call('Agent', { prompt: 'x', description: 'x' }));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(f.faux.state.callCount, 0, 'no request while the slot is taken');
    other.release('other-process');
    await until(() => f.ledger().records.get(out.id)?.status === 'completed');
    assert.equal(f.faux.state.callCount, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^[0-9a-f-]{36}$/);
    assert.ok(f.ledger().records.get(out.id).transcript.includes(sent[0]), 'the session id is the child transcript\'s');
    assert.deepEqual(slots.held(out.id), [], 'the finished child holds no slot');
  } finally { await f.shutdown(); slots.close(); s.close(); }
});

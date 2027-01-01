import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { thresholds, tuningForModel, poolBudget, poolCap, poolThresholds, spawnFits, handoffDue, hotCompactConfig, renderPacket, goalRestatement, NOTE_REQUEST } from '../extensions/handoff/policy.mjs';
import { lineage, search, readEntry } from '../extensions/handoff/recall.mjs';
import { installUsageResume } from '../extensions/goal/usage-resume.mjs';
import minaHost from '../extensions/host/index.js';
import minaHandoff, { MARKER, REMIND_EVERY, RESUME_REQUEST, fallbackSummary, IN_PLACE, PACKET_ENTRY, IN_PLACE_SUMMARY, RESUME_IN_PLACE, sinceLastReset } from '../extensions/handoff/index.js';

// Each temporary folder of this file, deleted when the file ends, also after a failed test.
const scratchDirs = [];
function scratch(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
after(() => { for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true }); });
process.env.MINA_METRICS_FILE = join(scratch('mina-metrics-'), 'metrics.jsonl'); // tests never write the real file

test('thresholds: tuning values, else 40% / 60% of the window, capped at 250K / 350K (usage economics, 2026-10-17)', () => {
  assert.deepEqual(thresholds({ compact_at_tokens: 60000, handoff_at_tokens: 90000 }, 131072), { compactAt: 60000, handoffAt: 90000, maxCompactions: 2 });
  assert.deepEqual(thresholds(null, 200000), { compactAt: 80000, handoffAt: 120000, maxCompactions: 2 });
  // Large windows: every request carries the whole context, so 40% of 1M (400K) would cost and slow each turn.
  assert.deepEqual(thresholds(null, 1000000), { compactAt: 250000, handoffAt: 350000, maxCompactions: 2 });
  assert.deepEqual(thresholds({ context_window: 500000 }), { compactAt: 200000, handoffAt: 300000, maxCompactions: 2 });
});

test('handoff due at handoff_at, or at compact_at after max compactions; unknown usage is never pressure', () => {
  const t = thresholds({ compact_at_tokens: 60000, handoff_at_tokens: 90000 });
  assert.equal(handoffDue({ tokens: 95000 }, t), 'handoff');
  assert.equal(handoffDue({ tokens: 70000, compactions: 1 }, t), null);
  assert.equal(handoffDue({ tokens: 70000, compactions: 2 }, t), 'handoff');
  assert.equal(handoffDue({ tokens: null, compactions: 5 }, t), null);
  // a successor that starts at 88K must grow by 18K (20% of 90K) first
  assert.equal(handoffDue({ tokens: 95000, baseline: 88000 }, t), null);
  assert.equal(handoffDue({ tokens: 106000, baseline: 88000 }, t), 'handoff');
});

test('hot-compact config keeps the user settings and starts compaction at compact_at', () => {
  assert.deepEqual(hotCompactConfig({ semantic: false }, { context_window: 272000, compact_at_tokens: 100000 }), { semantic: false, startPercent: 37, hardPercent: 48, debug: true });
  // a local model: the model-written checkpoint starts at 60K; a deterministic one is committed at 75K if it has not landed
  assert.deepEqual(hotCompactConfig({}, { context_window: 131072, compact_at_tokens: 60000, handoff_at_tokens: 90000 }), { startPercent: 46, hardPercent: 57, debug: true });
  assert.equal(hotCompactConfig({ hardPercent: 80 }, { context_window: 131072, compact_at_tokens: 60000, handoff_at_tokens: 90000 }).hardPercent, 80);
  assert.equal(hotCompactConfig({ startPercent: 50 }, { context_window: 272000, compact_at_tokens: 100000 }).startPercent, 50);
  assert.deepEqual(hotCompactConfig({}, { context_window: 131072, compact_at_tokens: 16000, hot_compact: { startPercent: 12, tailTokens: 6000, hardPercent: 30 } }), { startPercent: 12, tailTokens: 6000, hardPercent: 30, debug: true });
});

test('on large windows compaction starts at compact_at and must commit before handoff (IV-1a, 2026-10-17)', () => {
  // A 20% start floor and a +5 hard margin made Claude's 1M window start at 200K and commit by 250K, past the 220K
  // handoff: the first session handed off without compacting.
  const claude = hotCompactConfig({}, { context_window: 1000000, compact_at_tokens: 160000, handoff_at_tokens: 220000 });
  assert.deepEqual(claude, { startPercent: 16, hardPercent: 19, debug: true });
  assert.deepEqual(hotCompactConfig({}, { context_window: 1000000 }), { startPercent: 25, hardPercent: 30, debug: true });
  for (const w of [32768, 131072, 200000, 272000, 500000, 1000000, 2000000]) {
    const t = thresholds(null, w), c = hotCompactConfig({}, null, w);
    assert.ok(c.startPercent * w / 100 <= t.compactAt + w / 100, `${w}: start at compact_at`);
    assert.ok(c.hardPercent > c.startPercent && c.hardPercent * w / 100 < t.handoffAt, `${w}: hard point before handoff (${c.hardPercent}% of ${w})`);
  }
});

test('hot-compact writes its job log (failure reasons) unless the user turned it off', () => {
  assert.equal(hotCompactConfig({}, { context_window: 1000000 }).debug, true);
  assert.equal(hotCompactConfig({ debug: false }, { context_window: 1000000 }).debug, false);
});

test('packet: goal and next actions always stay; optional sections are dropped first when too large', () => {
  const note = { state: 'half done', next_actions: ['run tests'], facts: ['x'.repeat(5000)], decisions: ['use HLL'] };
  const goal = { objective: 'build it', status: 'active', checks: [{ id: 'R1', command: 'pytest -q' }] };
  const full = renderPacket({ note, goal, parentFile: '/s/a.jsonl' });
  assert.match(full, /## Goal\nbuild it/); assert.match(full, /goal_id .* is stale/); assert.match(full, /R1: pytest -q/); assert.match(full, /x{100}/); assert.match(full, /mina_recall/);
  const small = renderPacket({ note, goal, parentFile: '/s/a.jsonl' }, 2000);
  assert.match(small, /run tests/); assert.doesNotMatch(small, /x{100}/);
  assert.ok(Buffer.byteLength(small) <= 2000);
});

function sessionFile(dir, name, parent, entries) {
  const f = join(dir, name);
  writeFileSync(f, [{ type: 'session', id: name, ...(parent ? { parentSession: parent } : {}) }, ...entries].map((e) => JSON.stringify(e)).join('\n') + '\n');
  return f;
}

test('recall searches the current session and its parents, and reads an entry', () => {
  const dir = scratch('mina-recall-');
  const a = sessionFile(dir, 'a.jsonl', null, [{ type: 'message', id: 'e1', message: { role: 'assistant', content: [{ type: 'text', text: 'the magic number is 4242' }] } }]);
  const b = sessionFile(dir, 'b.jsonl', a, [{ type: 'message', id: 'e2', message: { role: 'user', content: 'continue' } }]);
  const s = lineage(b);
  assert.deepEqual(s.map((x) => x.file), [b, a]);
  const hits = search(s, { query: 'MAGIC number' });
  assert.equal(hits[0].session, 'earlier-1'); assert.equal(hits[0].entry_id, 'e1');
  assert.match(readEntry(s, 'e1').text, /4242/);
  assert.equal(search(s, { query: 'num\\w+ is \\d+', regex: true }).length, 1);
});

// A fake Pi runtime for the extension.
function fake({ tokens = 10_000, window = 131072, branch = [], file = null, tuning = { compact_at_tokens: 60000, handoff_at_tokens: 90000, context_window: window },
  model = { provider: 'p', id: 'm' }, readTuning = () => null, measure = undefined, exec = undefined, extra = {} } = {}) {
  const handlers = {}, tools = {}, commands = {}, sent = [], entries = [], switched = [], bus = {}, posted = [];
  const pi = {
    events: { on: (ch, fn) => { (bus[ch] ??= []).push(fn); return () => {}; }, emit: (ch, d) => (bus[ch] ?? []).forEach((fn) => fn(d)) },
    on: (ev, fn) => { (handlers[ev] ??= []).push(fn); },
    registerTool: (t) => { tools[t.name] = t; },
    registerCommand: (n, o) => { commands[n] = o; },
    sendUserMessage: (text, opts) => sent.push({ text, opts }),
    sendMessage: (message, opts) => posted.push({ message, opts }),
    appendEntry: (type, data) => entries.push({ type, data }),
    setModel: async (m) => { switched.push(m); return true; },
    setThinkingLevel: (l) => switched.push(l),
    ...(exec ? { exec } : {}),
  };
  minaHandoff(pi, { tuning, readTuning, ...(measure ? { measure } : {}), ...extra });
  const newSessions = [];
  const ctx = {
    aborted: 0, abort() { this.aborted++; },
    cwd: '/nowhere', hasUI: false, usage: { tokens, contextWindow: window }, model, thinkingLevel: 'high',
    modelRegistry: { find: (provider, id) => ({ provider, id }) },
    getContextUsage() { return this.usage; },
    sessionManager: { getBranch: () => branch, getSessionFile: () => file },
    waitForIdle: async () => {},
    newSession: async (opts) => {
      // Like Pi: once the session is replaced, the old ctx is stale and every access to it throws.
      stale = true;
      const made = { custom: [], messages: [] };
      await opts.setup({ appendCustomEntry: (t, d) => made.custom.push({ t, d }), appendMessage: (m) => made.messages.push(m) });
      const nextSent = [];
      await opts.withSession({ hasUI: false, sendUserMessage: async (text, o) => nextSent.push({ text, o }) });
      newSessions.push({ ...made, opts, nextSent });
      return { cancelled: false };
    },
  };
  let stale = false;
  const live = new Proxy(ctx, { get(target, key) {
    if (stale && key !== 'newSession') throw new Error('This extension ctx is stale after session replacement');
    return Reflect.get(target, key);
  } });
  const emit = async (ev, event) => { let out; for (const fn of handlers[ev] ?? []) out = (await fn(event, live)) ?? out; return out; };
  return { pi, tools, commands, sent, posted, entries, ctx: live, emit, newSessions, switched, unstale: () => { stale = false; } };
}

test('handoff carries native receipts and recorded check results without executing checks', async () => {
  const goal = { id: 'g', objective: 'build', status: 'active', completionPolicy: 'checks-only', checkPolicy: 'working',
    checks: [{ id: 'R1', command: 'true' }], lastStatus: { at: '2026-10-15 10:00Z', lines: ['R1: PASS (recorded)'] } };
  const decisions = { instanceId: 'native-instance', records: [{ id: 'operator-step', operatorStatus: 'awaiting_execution' }] };
  const commands = [];
  const f = fake({ file: '/s/old.jsonl', branch: [
    { type: 'custom', customType: 'mina-goal', data: goal },
    { type: 'custom', customType: 'mina-decisions', data: decisions },
  ], extra: { env: { MINA_SANDBOX: '1', MINA_SANDBOX_NET: 'offline', PROBE_API_KEY: 'secret-value' }, sandboxAvailable: true },
  exec: async (_cmd, args) => { commands.push(args[1]); return { code: 0, stdout: '', stderr: '' }; } });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  assert.deepEqual(commands, [], 'context replacement must not execute potentially effectful checks');
  const carried = f.newSessions[0].custom.find((e) => e.t === 'mina-goal').d;
  assert.equal(carried.completionPolicy, 'checks-only');
  assert.deepEqual(carried.lastStatus, goal.lastStatus);
  assert.deepEqual(f.newSessions[0].custom.find((e) => e.t === 'mina-decisions').d, decisions);
  assert.match(f.newSessions[0].messages[0].content, /Agent-selected working checks/);
  assert.match(f.newSessions[0].messages[0].content, /[Hh]andoff did not run/);
  assert.doesNotMatch(goalRestatement(goal), /is frozen|before writing files/);
});

test('handoff continues the edited file objective, not the old Mina mirror, with the same checks and operator ledger', async () => {
  const cwd = scratch('mina-handoff-edit-');
  writeFileSync(join(cwd, 'new.md'), 'Edited objective');
  const f = fake({ file: '/s/old.jsonl', branch: [
    { type: 'custom', customType: 'mina-goal', data: { id: 'g', status: 'active', objective: 'old.md', objective_file: join(cwd, 'old.md'),
      checks: [{ id: 'R1', command: 'true' }], lastStatus: { lines: ['R1: PASS under the old objective'] } } },
    { type: 'custom', customType: 'goal-state', data: { goal: { id: 'u2', status: 'active', text: 'new.md', tokenBudget: 8000 } } },
    { type: 'custom', customType: 'mina-operator-message', data: { id: 'm1', goal: 'g', text: 'Ship only after my review', at: '2026-11-21T12:00:00Z' } },
  ] });
  f.ctx.cwd = cwd;
  await f.emit('session_start', { reason: 'startup' });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const successor = f.newSessions[0];
  const carried = successor.custom.find((e) => e.t === 'mina-goal').d;
  assert.equal(carried.id, 'g');
  assert.equal(carried.objective, 'new.md');
  assert.equal(carried.objective_file, join(cwd, 'new.md'));
  assert.equal(carried.tokens, 8000);
  assert.deepEqual(carried.checks, [{ id: 'R1', command: 'true' }]);
  assert.equal(carried.lastStatus, null);
  assert.match(successor.messages[0].content, /new\.md/);
  assert.doesNotMatch(successor.messages[0].content, /old\.md/);
  assert.match(successor.messages[0].content, /Ship only after my review/);
  assert.equal(successor.nextSent[0].text, '/goal mina-continue');
});

test('handoff and reopen carry the edited goal through quota and surface a broker completion without replaying work', async () => {
  const model = { provider: 'p', id: 'm' };
  const goal = { id: 'u2', status: 'usage_limited', text: 'revised objective' };
  const deadline = { goalSignature: createHash('sha256').update(JSON.stringify(goal)).digest('hex'),
    model: '["p","m",null,false]', resumeAt: Date.now() + 120_000 };
  const f = fake({ file: '/s/old.jsonl', model, branch: [
    { type: 'custom', customType: 'mina-goal', data: { id: 'g', status: 'active', objective: 'old objective', checks: [] } },
    { type: 'custom', customType: 'goal-state', data: { goal } },
    { type: 'custom', customType: 'mina-goal-usage-resume', data: deadline },
    { type: 'custom', customType: 'mina-operator-message', data: { id: 'm1', goal: 'g', text: 'Verify job j42 before continuing', at: '2026-11-21T12:00:00Z' } },
  ] });
  await f.emit('session_start', { reason: 'startup' });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const { custom, messages, nextSent } = f.newSessions[0];
  assert.equal(custom.find((e) => e.t === 'mina-goal').d.objective, 'revised objective');
  assert.equal(custom.find((e) => e.t === 'mina-goal').d.status, 'active', 'Mina still enforces completion checks after native resume');
  assert.deepEqual(custom.find((e) => e.t === 'goal-state')?.d, { goal });
  assert.deepEqual(custom.find((e) => e.t === 'mina-goal-usage-resume')?.d, deadline);
  assert.match(messages[0].content, /Verify job j42 before continuing/);
  assert.match(messages[0].content, /automatically resumes.*reset/i);
  assert.deepEqual(nextSent, [], 'handoff must not restart a parked goal or replay work');

  // Reopen the successor's transcript and deliver the completion that the independent broker retained.
  const cwd = scratch('mina-quota-');
  const socket = join(cwd, 'sock'), grant = join(cwd, 'grant');
  writeFileSync(grant, 'test-grant\n');
  const alarm = { id: 'a42', label: 'job j42', at: Date.now() / 1000, message: 'Completed; inspect job j42' };
  const requests = [];
  let acknowledged = false;
  const broker = createServer((c) => {
    let input = '';
    c.on('data', (bytes) => {
      input += bytes;
      if (!input.endsWith('\n')) return;
      const req = JSON.parse(input);
      requests.push(req);
      if (req.ack?.includes(alarm.id)) acknowledged = true;
      const result = req.op === 'capabilities' ? { confirmation_protocol: 'mina-confirmation-v1', mutation_protocol: 'mutate_v2', capabilities: [] }
        : { pending: acknowledged ? [] : [alarm] };
      c.end(JSON.stringify({ ok: true, result }) + '\n');
    });
  });
  await new Promise((onListen, reject) => broker.once('error', reject).listen(socket, onListen));
  const file = join(cwd, 'successor.jsonl');
  writeFileSync(file, '');
  const branch = custom.map(({ t, d }) => ({ type: 'custom', customType: t, data: d }));
  const reopened = fake({ file, model, branch });
  reopened.ctx.cwd = cwd;
  const post = reopened.pi.sendMessage;
  reopened.pi.sendMessage = (message, opts) => {
    post(message, opts);
    branch.push({ ...message, type: 'custom_message' });
  };
  let now = deadline.resumeAt - 1000, timer;
  installUsageResume(reopened.pi, { now: () => now, setTimer: (fn) => (timer = fn, 1), clearTimer: () => { timer = null; } });
  minaHost(reopened.pi, { env: { MINA_HOST_SOCKET: socket, MINA_HOST_GRANT_FILE: grant } });
  try {
    await reopened.emit('session_start', { reason: 'startup' });
    assert.match(reopened.posted[0].message.content, /job j42/);
    assert.equal(reopened.posted[0].opts.triggerTurn, false);
    assert.equal(acknowledged, true);
    timer();
    assert.deepEqual(reopened.sent, []);
    now = deadline.resumeAt;
    timer();
    assert.equal(reopened.sent.length, 1);
    assert.match(reopened.sent[0].text, /^\/goal resume/);
    assert.deepEqual(requests.map((req) => req.op), ['capabilities', 'alarms', 'alarms'], 'recovery cannot replay the workload submission');
  } finally {
    await reopened.emit('session_shutdown', {});
    await new Promise((resolve) => broker.close(resolve));
  }
});

test('handoff does not attach the previous native run to a newer Mina contract', async () => {
  const f = fake({ file: '/s/old.jsonl', branch: [
    { type: 'custom', customType: 'goal-state', data: { goal: { id: 'u1', text: 'old objective', status: 'paused', startedAt: 1000 } } },
    { type: 'custom', customType: 'mina-goal', data: { id: 'g2', objective: 'new objective', status: 'active', started_at: '1970-01-01T00:00:02.000Z', checks: [] } },
  ] });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const carried = f.newSessions[0].custom.find((e) => e.t === 'mina-goal').d;
  assert.equal(carried.objective, 'new objective');
  assert.equal(carried.status, 'active');
});

test('handoff refuses to rerun changed protected scripts instead of carrying a misleading pass', async () => {
  const cwd = scratch('mina-handoff-check-');
  mkdirSync(join(cwd, '.mina', 'checks'), { recursive: true });
  writeFileSync(join(cwd, '.mina', 'checks', 'r.sh'), 'exit 0');
  const goal = { id: 'g', objective: 'build', status: 'active', checks: [{ id: 'R1', command: 'bash .mina/checks/r.sh' }], frozen: { '.mina/checks/r.sh': 'accepted-old-hash' } };
  let executions = 0;
  const f = fake({ file: '/s/old.jsonl', branch: [{ type: 'custom', customType: 'mina-goal', data: goal }],
    exec: async () => { executions++; return { code: 0, stdout: '', stderr: '' }; } });
  f.ctx.cwd = cwd;
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const carried = f.newSessions[0].custom.find((e) => e.t === 'mina-goal').d;
  assert.equal(executions, 0, 'changed protected script must not execute');
  assert.match(carried.lastStatus.lines[0], /NOT RUN.*protected check files changed/);
});

test('below the threshold, input passes through', async () => {
  const f = fake({ tokens: 50_000 });
  assert.equal(await f.emit('input', { source: 'interactive', text: 'hi' }), undefined);
});

test('a goal continuation past the threshold becomes the note request; the note hands off with the goal continued', async () => {
  const goal = { id: 'g1', objective: 'build it', status: 'active', checks: [{ id: 'R1', command: 'pytest -q' }] };
  const f = fake({ tokens: 95_000, branch: [{ type: 'custom', customType: 'mina-goal', data: goal }], file: '/s/old.jsonl' });
  const r = await f.emit('input', { source: 'extension', text: 'Continue the active /goal <!-- pi-goal-continuation:abc -->' });
  assert.deepEqual(r, { action: 'transform', text: NOTE_REQUEST });
  // a second continuation while the note is pending passes untouched; during the handoff, inputs are held
  const res = await f.tools.mina_handoff_note.execute('id', { state: 'tests written', next_actions: ['implement merge()'] }, null, null, f.ctx);
  assert.equal(res.terminate, true);
  assert.equal(f.sent.at(-1).text, '/mina-handoff now');
  assert.deepEqual(await f.emit('input', { source: 'interactive', text: 'also add docs' }), { action: 'handled' });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const s = f.newSessions[0];
  assert.equal(s.opts.parentSession, '/s/old.jsonl');
  assert.equal(s.custom[0].t, MARKER); assert.equal(s.custom[1].t, 'mina-goal');
  assert.match(s.messages[0].content, /tests written/); assert.match(s.messages[0].content, /implement merge\(\)/); assert.match(s.messages[0].content, /R1: pytest -q/);
  assert.deepEqual(s.nextSent.map((x) => x.text), ['/goal mina-continue', 'also add docs']);
});

test('no note: the fallback packet uses the last compaction summary; user input that triggered it is replayed', async () => {
  const f = fake({ tokens: 95_000, branch: [{ type: 'compaction', summary: 'SUMMARY-123' }], file: '/s/old.jsonl' });
  assert.equal((await f.emit('input', { source: 'interactive', text: 'what next?' })).action, 'transform');
  await f.emit('agent_settled', {});
  assert.equal(f.sent.at(-1).text, '/mina-handoff now');
  await f.commands['mina-handoff'].handler('now', f.ctx);
  assert.match(f.newSessions[0].messages[0].content, /SUMMARY-123/);
  assert.deepEqual(f.newSessions[0].nextSent.map((x) => x.text), ['what next?']);
});

test('a session without a file cannot hand off', async () => {
  const f = fake({ tokens: 95_000, file: null });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  assert.equal(f.newSessions.length, 0);
});

test('a session hands off only after growing past its first-turn size', async () => {
  const f = fake({ tokens: 92_000, file: '/s/old.jsonl' });
  await f.emit('turn_end', {});           // baseline 92K
  assert.equal(await f.emit('input', { source: 'interactive', text: 'go' }), undefined);
  f.ctx.usage = { tokens: 111_000, contextWindow: 131072 };
  assert.equal((await f.emit('input', { source: 'interactive', text: 'go' })).action, 'transform');
});

test('inside a long run, a turn past the threshold steers the note request in, once', async () => {
  const f = fake({ tokens: 9_000, file: '/s/old.jsonl' });
  await f.emit('turn_end', {});            // baseline 9K
  f.ctx.usage = { tokens: 60_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  assert.equal(f.sent.length, 0);
  f.ctx.usage = { tokens: 91_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  assert.deepEqual(f.sent.map((s) => [s.text, s.opts?.deliverAs]), [[NOTE_REQUEST, 'steer']]);
  await f.emit('turn_end', {});
  assert.equal(f.sent.length, 1);
  // the steered request itself passes the input hook untouched
  assert.equal(await f.emit('input', { source: 'extension', text: NOTE_REQUEST, streamingBehavior: 'steer' }), undefined);
});

test('after a compaction draft, the active goal is restated in the same boundary; nothing without one', async () => {
  const goal = { objective: 'build it', status: 'active', checks: [{ id: 'R1', command: 'pytest -q' }] };
  const f = fake({ tokens: 30_000, branch: [{ type: 'custom', customType: 'mina-goal', data: goal }], file: '/s/a.jsonl' });
  assert.equal(await f.emit('agent_before_settle', { entries: [] }), undefined);
  const compaction = { type: 'compaction', summary: 's', firstKeptEntryId: 'e9' };
  const r = await f.emit('agent_before_settle', { entries: [compaction] });
  assert.equal(r.entries[0], compaction);
  assert.equal(r.entries[1].type, 'custom_message'); assert.match(r.entries[1].content, /Objective: build it/); assert.match(r.entries[1].content, /R1: pytest -q/);
  const viaTurn = await f.emit('turn_end', { entries: [compaction] });
  assert.equal(viaTurn.entries.length, 2);
});

test('tuning follows the running model: another model\'s tuning file does not apply', () => {
  const sol = { model: 'openai-codex/gpt-6.1-sol', handoff_at_tokens: 160000 };
  const local = { model: 'local/test-model', handoff_at_tokens: 90000 };
  const read = (name) => (name === 'local__test-model.json' ? local : null);
  assert.equal(tuningForModel(sol, { provider: 'openai-codex', id: 'gpt-6.1-sol' }, read), sol);
  assert.equal(tuningForModel(sol, { provider: 'local', id: 'test-model' }, read), local);
  assert.equal(tuningForModel(sol, { provider: 'x', id: 'y' }, read), null);
  const experiment = { handoff_at_tokens: 5000 };
  assert.equal(tuningForModel(experiment, { provider: 'x', id: 'y' }, read), experiment);
});

test('launched on one model, switched to another: the running model\'s thresholds decide (seen in a test run)', async () => {
  // launched on sol (handoff at 160K of 272K), switched to a local model (131K window, handoff at 90K)
  const local = { model: 'local/test-model', compact_at_tokens: 60000, handoff_at_tokens: 90000, context_window: 131072 };
  const f = fake({ tokens: 10_000, file: '/s/old.jsonl', model: { provider: 'local', id: 'test-model' },
    tuning: { model: 'openai-codex/gpt-6.1-sol', compact_at_tokens: 100000, handoff_at_tokens: 160000, context_window: 272000 },
    readTuning: (n) => (n === 'local__test-model.json' ? local : null) });
  await f.emit('turn_end', {});
  f.ctx.usage = { tokens: 95_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  assert.deepEqual(f.sent.map((s) => s.text), [NOTE_REQUEST]);
});

test('a steered request the run ignores: reminded, and not handed off when the run ends (goal_complete); asked again at the next input', async () => {
  const done = { id: 'g1', objective: 'build it', status: 'complete' };
  const f = fake({ tokens: 9_000, branch: [{ type: 'custom', customType: 'mina-goal', data: done }], file: '/s/old.jsonl' });
  await f.emit('turn_end', {});
  f.ctx.usage = { tokens: 95_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  for (let i = 0; i < REMIND_EVERY; i++) await f.emit('turn_end', {});
  assert.equal(f.sent.filter((s) => s.text === NOTE_REQUEST && s.opts?.deliverAs === 'steer').length, 2);
  await f.emit('agent_settled', {});
  assert.ok(!f.sent.some((s) => s.text === '/mina-handoff now'));
  assert.equal(f.newSessions.length, 0);
  // the user writes again: that boundary asks for the note, and the message is carried to the successor
  assert.equal((await f.emit('input', { source: 'interactive', text: 'thanks, now summarize' })).action, 'transform');
  await f.emit('agent_settled', {});
  assert.equal(f.sent.at(-1).text, '/mina-handoff now');
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const p = f.newSessions[0].messages[0].content;
  assert.match(p, /## Goal \(not active\)/); assert.match(p, /Status: complete/); assert.doesNotMatch(p, /goal continues in this session/);
  assert.deepEqual(f.newSessions[0].nextSent.map((x) => x.text), ['thanks, now summarize']);
});

test('a steered request is withdrawn when a compaction frees the context', async () => {
  const f = fake({ tokens: 9_000, file: '/s/old.jsonl' });
  await f.emit('turn_end', {});
  f.ctx.usage = { tokens: 95_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  f.ctx.usage = { tokens: 40_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  f.ctx.usage = { tokens: 92_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  assert.equal(f.sent.filter((s) => s.text === NOTE_REQUEST).length, 2); // asked afresh, not left pending
});

test('the successor runs on the earlier session\'s model and thinking level', async () => {
  const f = fake({ tokens: 95_000, file: '/s/old.jsonl', model: { provider: 'local', id: 'test-model' } });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const marker = f.newSessions[0].custom[0];
  assert.deepEqual(marker.d.model, { provider: 'local', id: 'test-model', thinkingLevel: 'high' });
  // the successor's extension instance starts on Pi's default model and switches back
  const g = fake({ model: { provider: 'openai-codex', id: 'gpt-6.1-sol' }, branch: [{ type: 'custom', customType: MARKER, data: marker.d }] });
  await g.emit('session_start', { reason: 'new' });
  assert.deepEqual(g.switched, [{ provider: 'local', id: 'test-model' }, 'high']);
  const h = fake({ model: { provider: 'openai-codex', id: 'gpt-6.1-sol' }, branch: [{ type: 'custom', customType: MARKER, data: marker.d }] });
  await h.emit('session_start', { reason: 'startup' });
  assert.deepEqual(h.switched, []);
});

test('fallback summary: the compaction summary from a line start, plus what the assistant said after it', () => {
  const said = (t) => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
  const branch = [said('old'), { type: 'compaction', summary: `${'a line of an earlier section\n'.repeat(1000)}SECTION start` }, said('ran checks'), said('all pass')];
  const s = fallbackSummary(branch, 1000);
  assert.match(s, /^a line of an earlier section\n/); assert.match(s, /SECTION start\n\n### Since that summary/); assert.match(s, /ran checks\n\nall pass$/); assert.doesNotMatch(s, /old/);
  assert.ok(s.length <= 1100);
  assert.equal(fallbackSummary([said('x'), said('y')]), 'x\n\ny');
});

test('a user message sent while the note is pending is held and delivered in the successor, not to the full session', async () => {
  const f = fake({ tokens: 9_000, file: '/s/old.jsonl' });
  await f.emit('turn_end', {});
  f.ctx.usage = { tokens: 97_000, contextWindow: 131072 };
  await f.emit('turn_end', {});                    // the note request is steered in
  assert.equal(await f.emit('input', { source: 'extension', text: NOTE_REQUEST, streamingBehavior: 'steer' }), undefined);
  assert.deepEqual(await f.emit('input', { source: 'interactive', text: 'amend the checks' }), { action: 'handled' });
  await f.tools.mina_handoff_note.execute('id', { state: 's', next_actions: ['n'] }, null, null, f.ctx);
  await f.commands['mina-handoff'].handler('now', f.ctx);
  assert.deepEqual(f.newSessions[0].nextSent.map((x) => x.text), ['amend the checks']);
});

test('the run ends without a note but the user wrote meanwhile: hand off and deliver the message there', async () => {
  const f = fake({ tokens: 9_000, file: '/s/old.jsonl' });
  await f.emit('turn_end', {});
  f.ctx.usage = { tokens: 97_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  await f.emit('input', { source: 'interactive', text: 'and then this' });
  await f.emit('agent_settled', {});
  assert.equal(f.sent.at(-1).text, '/mina-handoff now');
});

// IV-1g, 2026-10-19: a goal-less run was handed off mid-loop and the successor sat idle with only the packet.
async function midRunHandoff({ stopReason, branch = [] }) {
  const f = fake({ tokens: 9_000, file: '/s/old.jsonl', branch });
  await f.emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse' } });
  f.ctx.usage = { tokens: 97_000, contextWindow: 131072 };
  await f.emit('turn_end', { message: { role: 'assistant', stopReason } });
  assert.equal(f.sent.at(-1).text, NOTE_REQUEST);
  await f.tools.mina_handoff_note.execute('id', { state: 's', next_actions: ['n'] }, null, null, f.ctx);
  await f.commands['mina-handoff'].handler('now', f.ctx);
  return f.newSessions[0].nextSent.map((x) => x.text);
}

test('without a goal, a run interrupted in its tool loop is resumed in the successor', async () => {
  assert.deepEqual(await midRunHandoff({ stopReason: 'toolUse' }), [RESUME_REQUEST]);
});

test('without a goal, a run that was finishing its turn is not resumed: the successor waits for the user', async () => {
  assert.deepEqual(await midRunHandoff({ stopReason: 'stop' }), []);
});

test('with an active goal, an interrupted run continues through the goal only, not twice', async () => {
  const goal = { id: 'g', objective: 'build', status: 'active', checks: [] };
  assert.deepEqual(await midRunHandoff({ stopReason: 'toolUse', branch: [{ type: 'custom', customType: 'mina-goal', data: goal }] }), ['/goal mina-continue']);
});

test('a handoff the user starts with /mina-handoff does not resume work by itself', async () => {
  const f = fake({ tokens: 9_000, file: '/s/old.jsonl' });
  await f.emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse' } });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  assert.deepEqual(f.newSessions[0].nextSent, []);
});

test('after a restart, /mina-handoff uses the note saved in the session instead of the fallback summary', async () => {
  const saved = { state: 'checks accepted, pipeline next', next_actions: ['build all_series.csv'] };
  const f = fake({ tokens: 95_000, file: '/s/old.jsonl', branch: [{ type: 'compaction', summary: 'OLD SUMMARY' }, { type: 'custom', customType: 'mina-handoff-note', data: saved }] });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const p = f.newSessions[0].messages[0].content;
  assert.match(p, /checks accepted, pipeline next/); assert.match(p, /build all_series\.csv/); assert.doesNotMatch(p, /OLD SUMMARY/);
  assert.equal(f.newSessions[0].custom[0].d.note, true);
});

const POOL = { compact_at_tokens: 60000, handoff_at_tokens: 90000, context_window: 131072,
  pool: { tokens: 131072, reply_reserve_tokens: 20000, compaction_reserve_tokens: 20000, subagent_reserve_tokens: 20000 } };

test('pool budget: room for replies, compaction and each subagent', () => {
  const p = poolBudget(POOL);
  assert.equal(poolBudget({}), null);
  assert.deepEqual([poolCap(p, 0), poolCap(p, 1), poolCap(p, 2)], [91072, 71072, 51072]);
  const t = thresholds(POOL, 131072);
  assert.equal(poolThresholds(t, p, 0).handoffAt, 90000);
  assert.deepEqual(poolThresholds(t, p, 2), { compactAt: 51072, handoffAt: 51072, maxCompactions: 2 });
  assert.deepEqual(spawnFits(p, 56000, 0), { ok: true, projected: 116000, pool: 131072 });
  assert.equal(spawnFits(p, 56000, 1).ok, false);   // the second subagent of this run's 19:35 spawn
  assert.equal(spawnFits(null, 1e9, 9).ok, true);
});

test('a subagent that would not fit in the shared pool is refused; one that fits is allowed', async () => {
  const f = fake({ tokens: 56_000, file: '/s/a.jsonl', tuning: POOL });
  assert.equal(await f.emit('tool_call', { toolName: 'Agent', input: {} }), undefined);
  const r = await f.emit('tool_call', { toolName: 'Agent', input: {} });
  assert.equal(r.block, true); assert.match(r.reason, /136000 tokens/);
  assert.equal(await f.emit('tool_call', { toolName: 'bash', input: {} }), undefined);
  const g = fake({ tokens: 56_000, file: '/s/a.jsonl' });   // no pool in the tuning: no guard
  await g.emit('tool_call', { toolName: 'Agent', input: {} });
  assert.equal(await g.emit('tool_call', { toolName: 'Agent', input: {} }), undefined);
});

test('running subagents lower the handoff threshold', async () => {
  const f = fake({ tokens: 9_000, file: '/s/a.jsonl', tuning: POOL });
  await f.emit('turn_end', {});
  f.ctx.usage = { tokens: 75_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  assert.equal(f.sent.length, 0);                    // 75K < 90K
  f.pi.events.emit('subagents:started', { id: 'a1' });
  await f.emit('turn_end', {});
  assert.deepEqual(f.sent.map((x) => x.text), [NOTE_REQUEST]);   // cap 71K with one subagent
});

test('a manual /mina-handoff waits for running subagents unless forced', async () => {
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', tuning: POOL });
  f.pi.events.emit('subagents:started', { id: 'a1' });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  assert.equal(f.newSessions.length, 0);
  f.unstale();
  await f.commands['mina-handoff'].handler('force', f.ctx);
  assert.equal(f.newSessions.length, 1);
});

// A fake pi-subagents registry with one child whose session reports `tokens` and `turns`.
function fakeChild({ id = 'a1', tokens = 5000, turns = 3, type = 'delegate', description = 'Carry strategy family delegate' } = {}) {
  const rec = { id, type, description, status: 'running', toolUses: 7, compactionCount: 0,
    session: { getContextUsage: () => ({ tokens }), messages: Array.from({ length: turns }, () => ({ role: 'assistant' })) } };
  globalThis[Symbol.for('pi-subagents:manager')] = { getRecord: (x) => (x === id ? rec : undefined) };
  return rec;
}

test('subagent status: limits from the agent file, warnings at 80%', async () => {
  const { maxTurnsFor, childStatus, nearLimits, describeChild, warningText, limitsText, reserveUnits } = await import('../extensions/handoff/subagents.mjs');
  const dir = scratch('mina-agents-');
  writeFileSync(join(dir, 'delegate.md'), '---\nname: delegate\nmax_turns: 40\n---\nbody\n');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(dir, 'agents'));
  writeFileSync(join(dir, 'agents', 'delegate.md'), '---\nname: delegate\nmax_turns: 40\n---\nbody\n');
  assert.equal(maxTurnsFor('delegate', { agentDir: dir }), 40);
  assert.equal(maxTurnsFor('other', { agentDir: dir }), null);
  const c = childStatus(fakeChild({ tokens: 17_000, turns: 33 }), { budget: 20_000, maxTurns: 40 });
  assert.deepEqual(nearLimits(c), ['tokens', 'turns']);
  assert.deepEqual(nearLimits({ ...c, tokens: 10_000, turns: 5 }), []);
  assert.match(describeChild(c), /context 17K of its 20K budget, turn 33 of 40, 7 tool calls/);
  assert.match(warningText(c, ['tokens']), /context is 17K, near its 20K share[^]*all fail[^]*let it finish/);
  assert.doesNotMatch(warningText(c, ['tokens']), /work in progress is lost/);
  assert.match(warningText(c, ['turns']), /turn 33 of 40: at the limit it stops; saved files and partial reports remain/);
  assert.match(limitsText({ budget: 20_000, maxTurns: 40 }), /without compaction, handoff[^]*20K tokens: past it the subagent keeps working[^]*after 40 turns; saved files and partial reports remain/);
  assert.equal(reserveUnits({ tokens: 45_000 }, 20_000), 3);
  assert.equal(reserveUnits({ tokens: null }, 20_000), 1);
});

test('the main agent is warned once when a subagent nears its budget, and can see every subagent', async () => {
  const f = fake({ tokens: 30_000, file: '/s/a.jsonl', tuning: POOL });
  const rec = fakeChild({ tokens: 12_000 });
  await f.emit('turn_end', {});                                  // baseline
  f.pi.events.emit('subagents:started', { id: 'a1' });
  await f.emit('turn_end', {});
  assert.equal(f.sent.length, 0);
  rec.session.getContextUsage = () => ({ tokens: 17_000 });
  await f.emit('turn_end', {});
  await f.emit('turn_end', {});
  const warnings = f.sent.filter((x) => /subagent "Carry strategy family delegate": its context is 17K, near its 20K share/.test(x.text));
  assert.equal(warnings.length, 1); assert.equal(warnings[0].opts.deliverAs, 'steer');
  const r = await f.tools.mina_subagents.execute('id', {}, null, null, f.ctx);
  assert.match(r.content[0].text, /"Carry strategy family delegate" \(delegate, running\): context 17K of its 20K budget[^]*near its limit/);
  assert.match(r.content[0].text, /Shared memory: about 47K of 131K/);
  delete globalThis[Symbol.for('pi-subagents:manager')];
});

test('an oversized subagent takes more of the pool; starting a subagent tells the main agent its limits', async () => {
  const f = fake({ tokens: 40_000, file: '/s/a.jsonl', tuning: POOL });
  fakeChild({ tokens: 45_000 });                                  // 3 reserves
  f.pi.events.emit('subagents:started', { id: 'a1' });
  const r = await f.emit('tool_call', { toolName: 'Agent', input: {} });   // 40K + 40K + 4 x 20K = 160K > 131K
  assert.equal(r?.block, true);
  const res = await f.emit('tool_result', { toolName: 'Agent', isError: false, input: { subagent_type: 'delegate' }, content: [{ type: 'text', text: 'Agent started in background.' }] });
  assert.equal(res.content.length, 2); assert.match(res.content[1].text, /without compaction, handoff or goal rules[^]*20K tokens: past it the subagent keeps working/);
  await f.emit('session_shutdown', {});
  delete globalThis[Symbol.for('pi-subagents:manager')];
});

test('measurements: a compaction with its size after, a failed job, a handoff; and the per-model summary', async () => {
  const seen = [];
  const f = fake({ tokens: 30_000, file: '/s/a.jsonl', model: { provider: 'local', id: 'test-model' }, measure: (e) => seen.push(e) });
  await f.emit('session_start', { reason: 'startup' });
  await f.emit('turn_end', {});
  f.pi.events.emit('pi-footer:update-widget', { widgetId: 'hot_compact_job', value: 'compacting…' });
  f.pi.events.emit('pi-footer:update-widget', { widgetId: 'hot_compact_job', value: 'failed' });
  f.ctx.usage = { tokens: 70_000, contextWindow: 131072 };
  await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 'x [Semantic Checkpoint] y', details: { source: 'hot' } }] });   // a draft: no tokensBefore
  assert.ok(!seen.some((e) => e.kind === 'compaction'));       // not yet: its effect shows at the next turn
  f.ctx.usage = { tokens: 43_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const kinds = seen.map((e) => e.kind);
  assert.deepEqual(kinds, ['session_start', 'compaction_failed', 'compaction', 'handoff']);
  const c = seen.find((e) => e.kind === 'compaction');
  assert.deepEqual([c.tokens_before, c.tokens_after, c.semantic, c.source, c.model], [70000, 43000, true, 'hot', 'local/test-model']);
  const { summarize } = await import('../extensions/handoff/metrics.mjs');
  const [row] = summarize(seen);
  assert.equal(row.model, 'local/test-model');
  assert.deepEqual([row.compactions, row.model_written, row.failed_jobs, row.handoffs, row.median_tokens_after], [1, 1, 1, 1, 43000]);
});

test('no handoff decision at the boundary that commits a compaction: the size is from before it', async () => {
  const f = fake({ tokens: 9_000, file: '/s/a.jsonl' });
  await f.emit('turn_end', {});
  f.ctx.usage = { tokens: 91_000, contextWindow: 131072 };
  await f.emit('turn_end', { entries: [{ type: 'compaction', tokensBefore: 91_000, summary: 's' }] });
  assert.equal(f.sent.length, 0);
  f.ctx.usage = { tokens: 48_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  assert.equal(f.sent.length, 0);                       // compacted to 48K: no handoff
  f.ctx.usage = { tokens: 91_000, contextWindow: 131072 };
  await f.emit('turn_end', {});
  assert.deepEqual(f.sent.map((x) => x.text), [NOTE_REQUEST]);
});

test('the packet lists the subagents that finished in the earlier session, also after a restart', async () => {
  const rec = { type: 'custom', customType: 'subagents:record', data: { id: 'x', description: 'B2 micro_futures candidate family', status: 'completed', result: 'Headline mf_vt0.08,\n pre-2016 ExSh 0.58' } };
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch: [rec, { type: 'custom', customType: 'mina-handoff-note', data: { state: 's', next_actions: ['n'] } }] });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const p = f.newSessions[0].messages[0].content;
  assert.match(p, /## Subagents that finished in the earlier session\n- "B2 micro_futures candidate family" \(completed\): Headline mf_vt0\.08, pre-2016 ExSh 0\.58/);
  assert.match(p, /mina_recall/);
});

test('the packet and post-compaction restatement preserve the plan and recorded check status', async () => {
  const { mkdirSync } = await import('node:fs');
  const cwd = scratch('mina-plan-');
  mkdirSync(join(cwd, '.mina'));
  writeFileSync(join(cwd, '.mina', 'plan.md'), '- [x] carry family\n- [ ] build results/series/all_series.csv (run_all.py --series)\n');
  const goal = { objective: 'build it', status: 'active', checks: [{ id: 'R1', command: 'python r1.py' }], lastStatus: { at: 'old', lines: ['R1: FAIL - old'] } };
  const exec = async () => { throw new Error('handoff must not rerun a check'); };
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', exec, branch: [{ type: 'custom', customType: 'mina-goal', data: goal }, { type: 'custom', customType: 'mina-handoff-note', data: { state: 's', next_actions: ['n'] } }] });
  f.ctx.cwd = cwd;
  const r = await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 's' }] });
  assert.match(r.entries[1].content, /Check status \(old\):\n- R1: FAIL - old/); assert.match(r.entries[1].content, /Your plan \(\.mina\/plan\.md\):\n- \[x\] carry family/);
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const p = f.newSessions[0].messages[0].content;
  assert.match(p, /Check status \(old\):\n- R1: FAIL - old/);
  assert.match(p, /Handoff did not run these checks/);
  assert.match(p, /## Plan \(\.mina\/plan\.md, kept by the agent\)\n- \[x\] carry family/);
  assert.deepEqual(f.newSessions[0].custom[1].d.lastStatus, goal.lastStatus);
  assert.equal(goal.lastStatus.at, 'old');                          // the session's own entry is not modified
});

test('a read-only subagent is described as such at launch: it returns its result, the main agent saves it', async () => {
  const { toolsFor, canWrite, limitsText } = await import('../extensions/handoff/subagents.mjs');
  const { mkdirSync } = await import('node:fs');
  const dir = scratch('mina-agents-');
  mkdirSync(join(dir, 'agents'));
  writeFileSync(join(dir, 'agents', 'independent.md'), '---\nname: independent\ntools: read, grep, find, ls\n---\nbody\n');
  writeFileSync(join(dir, 'agents', 'delegate.md'), '---\nname: delegate\ntools: read, bash, edit, write\nmax_turns: 40\n---\n');
  assert.deepEqual(toolsFor('independent', { agentDir: dir }), ['read', 'grep', 'find', 'ls']);
  assert.equal(canWrite(toolsFor('independent', { agentDir: dir })), false);
  assert.equal(canWrite(toolsFor('delegate', { agentDir: dir })), true);
  assert.equal(canWrite(null), true);
  const ro = limitsText({ budget: 20_000, maxTurns: null, tools: ['read', 'grep', 'find', 'ls'] });
  assert.match(ro, /can only read \(tools: read, grep, find, ls\): it cannot write files, so it returns its result to you/);
  assert.doesNotMatch(ro, /written to files it owns/);
  assert.match(limitsText({ budget: 20_000, maxTurns: 40, tools: ['read', 'write'] }), /one deliverable written to files it owns/);
});

test('context continuity carries open questions without reinstating retired doubt gates', async () => {
  const { mkdirSync } = await import('node:fs');
  const cwd = scratch('mina-doubts-');
  mkdirSync(join(cwd, '.mina'));
  writeFileSync(join(cwd, '.mina', 'doubts.md'), '# Doubts\n\n- [ ] D4 (t): "a latency of -11.29 ms is implausible"\n- [x] D5 (t): "retry rate 26%/min is too high"\n  not a result: backoff added in src/client.py\n');
  const goal = { objective: 'build it', status: 'active', checks: [{ id: 'R1', command: 'x' }] };
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch: [{ type: 'custom', customType: 'mina-goal', data: goal },
    { type: 'custom', customType: 'mina-handoff-note', data: { state: 's', next_actions: ['n'], open_questions: ['Why is the latency -11.29 ms?'] } }] });
  f.ctx.cwd = cwd;
  const r = await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 's' }] });
  assert.doesNotMatch(r.entries[1].content, /Open doubts|close each with a test|mina_close_doubt/);
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const packet = f.newSessions[0].messages[0].content;
  assert.doesNotMatch(packet, /Open doubts|close each with a test|mina_close_doubt/);
  assert.match(packet, /Open questions[^]*Why is the latency -11\.29 ms/);
});

test('a goal whose objective is a file: the packet and the restatement name the file; neither orders a re-read before continuing', async () => {
  const { goalRestatement } = await import('../extensions/handoff/policy.mjs');
  const goal = { status: 'active', objective: '~/g/pass3.md', objective_file: '/home/u/g/pass3.md', checks: [], settled: false };
  const r = goalRestatement(goal);
  assert.match(r, /Objective: the text of the file \/home\/u\/g\/pass3\.md \(read it when a step depends on its wording\)/);
  const p = renderPacket({ note: null, goal, fallback: 'x', parentFile: '/s/a.jsonl' });
  assert.match(p, /## Goal\nThe text of the file \/home\/u\/g\/pass3\.md is the objective\. Read it if its text is not in your context; reading it does not restart the work in progress\./);
  for (const t of [r, p]) assert.doesNotMatch(t, /before you continue|read it again now/);
});

const typed = (text) => ({ source: 'interactive', text });
const said = (text, extra = {}) => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }], ...extra } });
const asBranch = (custom) => custom.map(({ t, d }) => ({ type: 'custom', customType: t, data: d }));
// The user's words of 2026-11-19 02:26 and 2026-11-20 06:28.
const NO_GPT = 'Your task is to orchestrate your team of GLM subagents - you may do some work, but I would like you to prefer using them for implementation '
  + 'and even design with your guidance. Analysis and direction are your responsibility under the goal contract - do not spin up GPT or Claude subagents. ';
const LEDGER_ASK = 'Great - just make sure that this doesn\'t happen again; and perhaps it is worth checking up on earlier efforts to make sure we didn\'t consider '
  + 'or build something important and then not roll it out / measure / optimize it. Having a durable ledger (like we should have already) is important '
  + 'as Mina keeps our progress moving through compaction and handoffs.';

test('after a compaction the restatement ends with the work in progress: the user\'s open request verbatim, after the goal (2026-11-20 06:28)', async () => {
  const goal = { id: 'g1', status: 'active', objective: 'b.md', objective_file: '/w/01-GOAL.md', checks: [{ id: 'R1', command: 'bash r1.sh' }] };
  const branch = [{ type: 'custom', customType: 'mina-goal', data: goal }];
  const f = fake({ tokens: 30_000, branch, file: '/s/a.jsonl' });
  await f.emit('input', typed(LEDGER_ASK));
  branch.push(said('I will add docs/ledger.md and audit earlier efforts. First the inventory:'));
  const r = await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 'hot checkpoint' }], message: { role: 'assistant', stopReason: 'toolUse', content: [] } });
  const text = r.entries[1].content;
  assert.match(text, /Objective: the text of the file \/w\/01-GOAL\.md/); assert.match(text, /R1: bash r1\.sh/);
  assert.doesNotMatch(text, /before you continue|read it again now/);
  const work = text.indexOf('## Where the work stood at the compaction');
  assert.ok(work > text.indexOf('Objective:'), 'the work in progress is the last word, after the goal');
  assert.ok(text.slice(work).includes(LEDGER_ASK.replace(/^/gm, '> ')), 'the request is quoted word for word');
  assert.match(text.slice(work), /Your latest words before the compaction:\n> I will add docs\/ledger\.md/);
  assert.match(text.slice(work), /If the user's latest message is not fully handled yet, it comes first\.[^]*not a new start/);
  assert.equal(text.split(LEDGER_ASK.slice(0, 40)).length - 1, 1, 'shown once: not also in the unsorted list');
});

test('a goal-less session also gets the work in progress after a compaction; a session with nothing typed and no goal gets nothing', async () => {
  const f = fake({ tokens: 30_000, file: '/s/a.jsonl' });
  assert.equal(await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 's' }] }), undefined);
  await f.emit('input', typed('rename the column'));
  const r = await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 's' }] });
  assert.match(r.entries[1].content, /^mina: the context was just compacted\.[^]*## Where the work stood at the compaction\nThe user's latest message[^]*\n> rename the column/);
});

test('a note that the work moved past is not reused: after a later compaction or model reply, /mina-handoff uses the summary (2026-11-19 02:24)', async () => {
  const old = { type: 'custom', customType: 'mina-handoff-note', data: { state: 'NOTE OF 11-18 05:36', next_actions: ['n'] }, timestamp: '2026-11-18T05:36:00Z' };
  for (const after of [[{ type: 'compaction', summary: 'EMERGENCY SUMMARY' }], [said('more work after the note')]]) {
    const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch: [old, ...after] });
    await f.commands['mina-handoff'].handler('now', f.ctx);
    const p = f.newSessions[0].messages[0].content;
    assert.doesNotMatch(p, /NOTE OF 11-18/); assert.match(p, /automatic summary/);
    assert.equal(f.newSessions[0].custom[0].d.note, false);
  }
  // spent: a handoff to a new session used it, or the user discarded it
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch: [old, { type: 'custom', customType: 'mina-handoff-note-spent', data: {} }] });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  assert.equal(f.newSessions[0].custom[0].d.note, false);
});

test('a handoff to a new session marks its note spent in the earlier session', async () => {
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl' });
  await f.tools.mina_handoff_note.execute('id', { state: 's', next_actions: ['n'] }, null, null, f.ctx);
  await f.commands['mina-handoff'].handler('now', f.ctx);
  assert.deepEqual(f.entries.map((e) => e.type), ['mina-handoff-note', 'mina-handoff-note-spent']);
});

test('an interrupted note call is asked for once more; a second interruption hands off with the summary', async () => {
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch: [{ type: 'compaction', summary: 'SUMMARY-9' }] });
  await f.commands['mina-handoff'].handler('', f.ctx);
  assert.deepEqual(f.sent.map((x) => x.text), [NOTE_REQUEST]);
  await f.emit('agent_settled', { aborted: true });
  assert.deepEqual(f.sent.map((x) => [x.text, x.opts?.deliverAs]), [[NOTE_REQUEST, undefined], [NOTE_REQUEST, 'followUp']]);
  await f.emit('agent_settled', { aborted: true });
  assert.equal(f.sent.at(-1).text, '/mina-handoff now');
});

test('after a restart, a fresh note means a pending handoff: the user finishes it or discards it; a stale note asks nothing', async () => {
  const note = { type: 'custom', customType: 'mina-handoff-note', data: { state: 's', next_actions: ['n'] }, timestamp: '2026-11-18T05:36:00Z' };
  const ui = (answer, asked) => ({ notify: () => {}, confirm: async (title, body) => { asked.push([title, body]); return answer; } });
  for (const [answer, expectSent, expectEntries] of [[true, ['/mina-handoff now'], []], [false, [], ['mina-handoff-note-spent']]]) {
    const asked = [];
    const f = fake({ file: '/s/a.jsonl', branch: [note] });
    Object.assign(f.ctx, { hasUI: true, ui: ui(answer, asked) });
    await f.emit('session_start', { reason: 'startup' });
    await new Promise((r) => setImmediate(r));
    assert.equal(asked.length, 1); assert.match(asked[0][1], /handoff note \(2026-11-18 05:36\)/);
    assert.deepEqual(f.sent.map((x) => x.text), expectSent);
    assert.deepEqual(f.entries.filter((e) => e.type.startsWith('mina-handoff')).map((e) => e.type), expectEntries);
  }
  const asked = [];
  const g = fake({ file: '/s/a.jsonl', branch: [note, { type: 'compaction', summary: 'later' }] });
  Object.assign(g.ctx, { hasUI: true, ui: ui(true, asked) });
  await g.emit('session_start', { reason: 'startup' });
  await new Promise((r) => setImmediate(r));
  assert.equal(asked.length, 0);
});

async function focusFixture(f) {
  const call = (p) => f.tools.mina_ledger.execute('id', p, null, null, f.ctx);
  const record = async (text) => {
    await f.emit('input', typed(text));
    const m = f.entries.filter((e) => e.type === 'mina-operator-message').at(-1).data;
    const add = await call({ action: 'add', kind: 'task', message_id: m.id, quote: text, meaning: text });
    assert.equal(add.isError, undefined);
    await call({ action: 'sort', message_ids: [m.id] });
    return m;
  };
  await record('Run the old experiment');
  const open = await record('Instead, inspect the existing receipt for job j42');
  const former = await call({ action: 'focus', id: 'L1', next_step: 'Launch the old experiment' });
  assert.equal(former.isError, undefined, former.content[0].text);
  const retired = await call({ action: 'retire', id: 'L1', status: 'superseded', message_id: open.id, quote: open.text });
  assert.equal(retired.isError, undefined);
  await f.emit('input', typed('Thanks, that helps.'));
  return { call, open };
}

const CONTINUATION_GOAL = { type: 'custom', customType: 'mina-goal', data: { id: 'g1', objective: 'finish the work', status: 'active', checks: [] } };
const FOCUS_STEP = 'Look up job j42 with workload_status; do not submit another job.';

test('compaction keeps an older open request in focus despite newer chatter and a superseded task', async () => {
  const f = fake({ file: '/s/continuation.jsonl', branch: [CONTINUATION_GOAL] });
  const { call, open } = await focusFixture(f);
  const focus = await call({ action: 'focus', id: 'L2', next_step: FOCUS_STEP });
  assert.equal(focus.isError, undefined, focus.content[0].text);
  const after = await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 'The old experimental approach is mentioned in history.' }] });
  const restatement = after.entries.at(-1).content;
  assert.match(restatement, /Thanks, that helps/);
  const footer = restatement.split('## Continuation to check')[1];
  assert.ok(footer);
  assert.ok(footer.includes(open.id) && footer.includes(open.text) && footer.includes(FOCUS_STEP));
  assert.doesNotMatch(footer, /Launch the old experiment|Run the old experiment/);
});

test('retired or inactive work is not revived by the continuation record', async () => {
  const branch = [CONTINUATION_GOAL];
  const f = fake({ file: '/s/continuation.jsonl', branch });
  const { call } = await focusFixture(f);
  assert.match((await call({ action: 'focus', id: 'L1', next_step: 'Launch the old experiment' })).content[0].text, /requires an active task/);
  assert.equal((await call({ action: 'focus', id: 'L2', next_step: FOCUS_STEP })).isError, undefined);
  branch.push({ ...CONTINUATION_GOAL, data: { ...CONTINUATION_GOAL.data, status: 'complete' } });
  const event = { systemPromptOptions: {} };
  await f.emit('before_agent_start', event);
  assert.match(event.systemPromptOptions.sections?.['mina-continuation'] ?? '', /goal is not active/i);
  assert.doesNotMatch(event.systemPromptOptions.sections?.['mina-continuation'] ?? '', /Look up job j42/);
  branch.push(CONTINUATION_GOAL);
  await call({ action: 'retire', id: 'L2', status: 'done', evidence: 'Verified receipt from job j42' });
  await f.commands['mina-ledger'].handler('restore L2', f.ctx);
  const list = await call({ action: 'list' });
  assert.match(list.content[0].text, /No task is selected/, 'restoring a task did not restore its old next step');
});

test('focus survives an in-place reset, a successor handoff with a stale note, and a process restart', async () => {
  const branch = [CONTINUATION_GOAL];
  const f = fake({ tokens: 30_000, file: '/s/continuation.jsonl', branch });
  const { call, open } = await focusFixture(f);
  await call({ action: 'focus', id: 'L2', next_step: FOCUS_STEP, waiting: true });
  const reg = Symbol.for('pi-subagents:manager');
  const child = { id: 'c1', type: 'delegate', status: 'running' };
  globalThis[reg] = { getRecord: (id) => id === child.id ? child : null };
  const check = (text) => {
    const footer = text.split('## Continuation to check').at(-1);
    assert.ok(footer.includes(open.id) && footer.includes(FOCUS_STEP));
    assert.match(footer, /L2 \(waiting.*Check this blocker before continuing/s);
    assert.doesNotMatch(footer, /Launch the old experiment/);
  };
  try {
    f.pi.events.emit('subagents:started', { id: child.id });
    f.ctx.usage.tokens = 95_000;
    await f.emit('input', { source: 'extension', text: 'Continue the active /goal <!-- pi-goal-continuation:abc -->' });
    await f.tools.mina_handoff_note.execute('id', { state: 'old experimental route appears in the note', next_actions: ['Launch the old experiment'] }, null, null, f.ctx);
    const reset = await f.emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse' } });
    assert.equal(f.newSessions.length, 0);
    check(reset.entries.at(-1).content);
    // A noisy transcript can fill the optional packet budget without clipping the continuation.
    branch.push(...reset.entries, { type: 'compaction', summary: 'x'.repeat(30_000) });
    child.status = 'completed';
    f.pi.events.emit('subagents:completed', { id: child.id, status: 'completed', result: 'ok' });
    await f.commands['mina-handoff'].handler('now', f.ctx);
    const successor = f.newSessions.at(-1);
    check(successor.messages[0].content);
    const reopened = fake({ file: '/s/successor.jsonl', branch: asBranch(successor.custom) });
    await reopened.emit('session_start', { reason: 'startup' });
    const event = { systemPromptOptions: {} };
    await reopened.emit('before_agent_start', event);
    check(Object.values(event.systemPromptOptions.sections ?? {}).join('\n'));
    assert.deepEqual(reopened.sent, [], 'restoring the record does not trigger a model turn');
  } finally { delete globalThis[reg]; }
});

test('the user\'s instruction survives an in-place handoff and a new session word for word, sorted or not (2026-11-19 02:26 -> 11:10)', async () => {
  const goal = { id: 'g1', status: 'active', objective: 'orchestrate', checks: [] };
  const recs = {};
  const reg = Symbol.for('pi-subagents:manager');
  globalThis[reg] = { getRecord: (id) => recs[id] };
  try {
    for (const sort of [false, true]) {
      recs.c1 = { id: 'c1', description: 'GLM-WORKER', type: 'delegate', status: 'running', maxTurns: 80, toolUses: 0,
        session: { messages: [{ role: 'assistant' }], getContextUsage: () => ({ tokens: 5000 }) } };
      const branch = [{ type: 'custom', customType: 'mina-goal', data: goal }];
      const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch });
      await f.emit('input', typed(NO_GPT));
      await f.emit('input', { source: 'extension', text: 'Continue the active /goal <!-- pi-goal-continuation:abc -->' });
      await f.emit('input', { source: 'extension', text: 'mina: subagent "x" finished' });
      const [m] = f.entries.filter((e) => e.type === 'mina-operator-message').map((e) => e.data);
      assert.equal(f.entries.filter((e) => e.type === 'mina-operator-message').length, 1, 'only typed input is the user\'s');
      assert.equal(m.text, NO_GPT); assert.equal(m.goal, 'g1');
      if (sort) {
        const add = await f.tools.mina_ledger.execute('id', { action: 'add', kind: 'constraint', message_id: m.id, quote: 'do not spin up GPT or Claude subagents', meaning: 'GLM children only' }, null, null, f.ctx);
        assert.match(add.content[0].text, /Recorded L1/);
        const bad = await f.tools.mina_ledger.execute('id', { action: 'add', kind: 'constraint', message_id: m.id, quote: 'GLM-only implementation children', meaning: 'x' }, null, null, f.ctx);
        assert.equal(bad.isError, true);
        await f.tools.mina_ledger.execute('id', { action: 'sort', message_ids: [m.id] }, null, null, f.ctx);
      }
      // 11:10: the in-place handoff (subagents running)
      f.pi.events.emit('subagents:started', { id: 'c1' });
      await f.tools.mina_handoff_note.execute('id', { state: 'GLM-only implementation children running', next_actions: ['n'] }, null, null, f.ctx);
      const r = await f.emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse' } });
      const packet = r.entries.at(-1).content;
      assert.ok(packet.includes(sort ? '"do not spin up GPT or Claude subagents"' : 'do not spin up GPT or Claude subagents'), packet);
      if (sort) assert.match(packet, /- L1 \[constraint\] "do not spin up GPT or Claude subagents"/);
      else assert.match(packet, /## The user's messages not yet sorted[^]*do not spin up GPT or Claude subagents/);
      // later, a handoff to a new session: the ledger goes with it, and the successor restates it after its compactions
      branch.push(...r.entries);
      recs.c1.status = 'completed';
      f.pi.events.emit('subagents:completed', { id: 'c1', status: 'completed', result: 'ok' });
      await f.commands['mina-handoff'].handler('now', f.ctx);
      const s = f.newSessions.at(-1);
      assert.ok(s.messages[0].content.includes('do not spin up GPT or Claude subagents'));
      const g = fake({ tokens: 30_000, file: '/s/b.jsonl', branch: asBranch(s.custom) });
      await g.emit('session_start', { reason: 'new' });
      const again = await g.emit('turn_end', { entries: [{ type: 'compaction', summary: 's' }] });
      assert.ok(again.entries[1].content.includes('do not spin up GPT or Claude subagents'), 'restated in the successor');
    }
  } finally { delete globalThis[reg]; }
});

test('an answer to mina_ask_user is logged beside the typed messages and travels word for word; it settles a dispute the agent asked about', async () => {
  const { ANSWER_EVENT } = await import('../extensions/goal/ask.mjs');
  const goal = { id: 'g1', status: 'active', objective: 'a' };
  const f = fake({ tokens: 30_000, file: '/s/a.jsonl', branch: [{ type: 'custom', customType: 'mina-goal', data: goal }] });
  await f.emit('input', typed(NO_GPT));
  await f.emit('input', typed('use one Claude subagent for the audit'));
  const [a, b] = f.entries.filter((e) => e.type === 'mina-operator-message').map((e) => e.data);
  const call = (p) => f.tools.mina_ledger.execute('id', p, null, null, f.ctx);
  await call({ action: 'add', kind: 'constraint', message_id: a.id, quote: 'do not spin up GPT or Claude subagents', meaning: 'GLM only' });
  await call({ action: 'add', kind: 'directive', message_id: b.id, quote: 'use one Claude subagent for the audit', meaning: 'one exception', conflicts_with: ['L1', 'goal'], conflict: 'L1 forbids Claude subagents.' });
  // the agent asks with mina_ask_user; the user types the final word
  f.pi.events.emit(ANSWER_EVENT, { ctx: f.ctx, question: 'Does the audit override the GLM-only rule?', answer: 'Yes for the audit only. Everything else stays GLM.', typed: true, request_id: 'audit' });
  f.pi.events.emit(ANSWER_EVENT, { ctx: f.ctx, question: 'q', answer: '  ', typed: true });
  const answers = f.entries.filter((e) => e.type === 'mina-operator-message').map((e) => e.data).slice(2);
  assert.deepEqual(answers.map((m) => [m.text, m.question, m.typed, m.request_id, m.goal]), [['Yes for the audit only. Everything else stays GLM.', 'Does the audit override the GLM-only rule?', true, 'audit', 'g1']]);
  const r = await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 's' }] });
  assert.match(r.entries[1].content, /- L2 \[directive; DISPUTED/);
  assert.match(r.entries[1].content, /## Where the work stood[^]*The user's latest message[^]*\n> Yes for the audit only\. Everything else stays GLM\./);
  const settled = await call({ action: 'resolve', id: 'L2', outcome: 'new', message_id: answers[0].id, quote: 'Yes for the audit only.' });
  assert.match(settled.content[0].text, /L2 is active, by the user's words/);
  const list = (await call({ action: 'list' })).content[0].text;
  assert.doesNotMatch(list, /- L1 \[/); assert.match(list, /- L2 \[directive\][^]*The user's ruling on a conflict[^]*"Yes for the audit only\."/);
  await call({ action: 'add', kind: 'constraint', message_id: answers[0].id, quote: 'Everything else stays GLM.', meaning: 'GLM for all but the audit' });
  const p = renderPacket({ parentFile: '/s/a.jsonl', ledger: (await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 's' }] })).entries[1].content });
  assert.match(p, /- L3 \[constraint\] "Everything else stays GLM\." \(the user, [^)]*answering "Does the audit override the GLM-only rule\?"\)/);
});

test('a new goal starts an empty ledger; messages typed for the old goal do not travel with the new one', async () => {
  const branch = [{ type: 'custom', customType: 'mina-goal', data: { id: 'g1', status: 'active', objective: 'a' } }];
  const f = fake({ tokens: 30_000, file: '/s/a.jsonl', branch });
  await f.emit('input', typed('only for the first goal'));
  branch.push({ type: 'custom', customType: 'mina-goal', data: { id: 'g2', status: 'active', objective: 'b' } });
  const r = await f.emit('turn_end', { entries: [{ type: 'compaction', summary: 's' }] });
  assert.doesNotMatch(r.entries[1].content, /only for the first goal/);
});

test('a conflict goes to the user, whose answer is logged and decides; without a terminal it stays disputed', async () => {
  const goal = { id: 'g1', status: 'active', objective: 'a' };
  const f = fake({ tokens: 30_000, file: '/s/a.jsonl', branch: [{ type: 'custom', customType: 'mina-goal', data: goal }] });
  await f.emit('input', typed(NO_GPT));
  await f.emit('input', typed('use one Claude subagent for the audit'));
  const [a, b] = f.entries.filter((e) => e.type === 'mina-operator-message').map((e) => e.data);
  const call = (p) => f.tools.mina_ledger.execute('id', p, null, null, f.ctx);
  await call({ action: 'add', kind: 'constraint', message_id: a.id, quote: 'do not spin up GPT or Claude subagents', meaning: 'GLM only' });
  const headless = await call({ action: 'add', kind: 'directive', message_id: b.id, quote: 'use one Claude subagent for the audit', meaning: 'one exception', conflicts_with: ['L1'], conflict: 'L1 forbids Claude subagents.' });
  assert.match(headless.content[0].text, /DISPUTED: no one can answer here/);
  const asked = [];
  Object.assign(f.ctx, { hasUI: true, ui: { notify: () => {}, select: async (q, o) => { asked.push([q, o]); return o[0]; } } });
  const r = await call({ action: 'add', kind: 'directive', message_id: b.id, quote: 'use one Claude subagent for the audit', meaning: 'one exception', conflicts_with: ['L1'], conflict: 'L1 forbids Claude subagents.' });
  assert.match(asked[0][0], /Your instruction "use one Claude subagent for the audit" seems to conflict with L1 "do not spin up GPT or Claude subagents"/);
  assert.match(r.content[0].text, /The user answered: "Your newer instruction stands[^]*L3 is active; L1 gives way to it/);
  const answer = f.entries.filter((e) => e.type === 'mina-operator-message').at(-1).data;
  assert.match(answer.question, /Which stands\?/);
  const list = await call({ action: 'list' });
  assert.doesNotMatch(list.content[0].text, /- L1 \[/); assert.match(list.content[0].text, /- L2 \[directive; DISPUTED/); assert.match(list.content[0].text, /- L3 \[directive\]/);
});

test('the ledger mirror: written to .mina/operator-ledger.md for a goal; an outside edit is set aside and reported, never read back', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const cwd = scratch('mina-ledger-');
  const f = fake({ tokens: 30_000, file: '/s/a.jsonl', branch: [{ type: 'custom', customType: 'mina-goal', data: { id: 'g1', status: 'active', objective: 'a' } }] });
  const notes = [];
  Object.assign(f.ctx, { cwd, hasUI: true, ui: { notify: (t, l) => notes.push([t, l]) } });
  await f.emit('session_start', { reason: 'startup' });
  await f.emit('input', typed(NO_GPT));
  const path = join(cwd, '.mina', 'operator-ledger.md');
  assert.match(readFileSync(path, 'utf8'), /## Unsorted messages[^]*do not spin up GPT or Claude subagents/);
  writeFileSync(path, 'the user edited this');
  await f.emit('input', typed('second message'));
  assert.match(readFileSync(path, 'utf8'), /second message/);
  assert.equal(readdirSync(join(cwd, '.mina')).filter((n) => n.startsWith('operator-ledger.md.edited-')).length, 1);
  assert.match(notes.at(-1)[0], /was changed outside mina/);
});

test('a finished subagent result stays reachable: mina_subagents lists it and returns it by id; mina_recall finds it', async () => {
  // A test run: the cache_layer audit found a confirmed race condition. Its report was written
  // only as a `subagents:record` entry, which the model does not see; pi-subagents had removed the agent ("Agent not
  // found... cleaned up"), context_recall does not index custom entries, so the agent re-ran the audit, report unseen.
  const result = '## Audit Report: cache_layer\n**Race condition (MAJOR, confirmed empirically)**: read(t) sees write(t+2)\nVERDICT: CONCERNS';
  const branch = [{ type: 'custom', customType: 'subagents:record', id: 'r1', data: { id: 'a1b2c3d4-5e6f-4b1', type: 'delegate',
    description: 'Audit cache_layer for race conditions', status: 'completed', result } }];
  const f = fake({ branch, file: '/s/a.jsonl' });
  const list = await f.tools.mina_subagents.execute('id', {}, null, null, f.ctx);
  assert.match(list.content[0].text, /Finished in this session[^]*a1b2c3d4-5e6f-4b1[^]*Audit cache_layer for race conditions[^]*completed[^]*VERDICT: CONCERNS/);
  const one = await f.tools.mina_subagents.execute('id', { id: 'a1b2c3d4-5e6f-4b1' }, null, null, f.ctx);
  assert.match(one.content[0].text, /read\(t\) sees write\(t\+2\)\nVERDICT: CONCERNS/);
  const { entryText } = await import('../extensions/handoff/recall.mjs');
  assert.match(entryText(branch[0]), /subagent a1b2c3d4-5e6f-4b1 \(Audit cache_layer for race conditions, completed\): [^]*race condition/i);
});

test('when a subagent finishes, mina tells the agent where its result is (pi-subagents can hold a batch result forever)', async () => {
  // Two audits started as one batch; one result was taken with get_subagent_result, so the batch never completed and the
  // other report (a confirmed race condition) was never delivered.
  const f = fake({ file: '/s/a.jsonl' });
  await f.emit('turn_end', {});
  f.pi.events.emit('subagents:completed', { id: 'a1b2c3d4', description: 'Audit cache_layer for race conditions', status: 'completed',
    result: 'Race condition (MAJOR)...\nVERDICT: CONCERNS' });
  const note = f.sent.find((x) => /subagent "Audit cache_layer for race conditions" \(a1b2c3d4\) finished[^]*VERDICT: CONCERNS[^]*mina_subagents[^]*a1b2c3d4/.test(x.text));
  assert.ok(note, JSON.stringify(f.sent)); assert.equal(note.opts.deliverAs, 'steer');
  f.pi.events.emit('subagents:failed', { id: 'b2', description: 'x', status: 'failed',
    error: 'The model hit its output limit. Use Agent with resume: "b2" to continue this child.', result: 'Partial text…' });
  assert.ok(f.sent.some((x) => /subagent "x" \(b2\) failed: The model hit its output limit.*resume: "b2"/.test(x.text)));
});

test('with keep_reasoning_turns in the tuning, each request carries reasoning only from the last N assistant messages', async () => {
  const think = (n) => ({ role: 'assistant', content: [{ type: 'thinking', thinking: `t${n}` }, { type: 'toolCall', id: `c${n}`, name: 'bash', arguments: {} }] });
  const messages = [{ role: 'user', content: 'go' }, think(1), think(2), think(3)];
  const on = fake({ tuning: { keep_reasoning_turns: 1, context_window: 131072 } });
  const r = await on.emit('context', { messages });
  assert.deepEqual(r.messages.map((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'thinking').length : -1)), [-1, 0, 0, 1]);
  const off = fake({});
  assert.equal(await off.emit('context', { messages }), undefined);                     // no setting: requests unchanged
});

test('a goal pi-goal blocked is handed off as blocked, not continued (blocked, then active again seconds later)', async () => {
  const goal = { id: 'g1', objective: 'build it', status: 'active', checks: [{ id: 'R1', command: 'pytest -q' }] };
  const branch = [{ type: 'custom', customType: 'mina-goal', data: goal },
    { type: 'custom', customType: 'goal-state', data: { goal: { id: 'u1', status: 'active' } } },
    { type: 'custom', customType: 'goal-state', data: { goal: { id: 'u1', status: 'blocked' } } }];
  const f = fake({ tokens: 95_000, branch, file: '/s/old.jsonl' });
  await f.tools.mina_handoff_note.execute('id', { state: 'waiting on the operator', next_actions: ['ask'] }, null, null, f.ctx);
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const s = f.newSessions[0];
  assert.ok(!s.nextSent.some((x) => x.text === '/goal mina-continue'));
  assert.match(s.messages[0].content, /## Goal \(not active\)[^]*Status: blocked in the earlier session[^]*\/goal resume/);
  assert.equal(goal.status, 'active');                                                   // the earlier session's record is untouched
});

test('carriedGoal: pi-goal blocked or paused wins over a stale active record; complete and active do not change it', async () => {
  const { carriedGoal } = await import('../extensions/handoff/policy.mjs');
  const g = { id: 'g', status: 'active' };
  assert.deepEqual(carriedGoal(g, { status: 'paused' }), { id: 'g', status: 'paused', resume_on_request: true });
  assert.deepEqual(carriedGoal(g, { status: 'active' }), g);
  assert.deepEqual(carriedGoal(g, null), g);
  assert.deepEqual(carriedGoal({ id: 'g', status: 'cleared' }, { status: 'blocked' }), { id: 'g', status: 'cleared' });
  assert.equal(carriedGoal(null, { status: 'blocked' }), null);
});

// Seen in a long run: the note was written, the handoff never ran, and every message the user typed was
// held for 40 minutes. A held message must not wait past the stall limit, nor for subagents that already finished.
test('a handoff that does not start within the stall limit is abandoned, and the held messages are delivered here', async () => {
  let t = 1_000_000;
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', extra: { now: () => t, stallMs: 120_000 } });
  await f.tools.mina_handoff_note.execute('id', { state: 's', next_actions: ['n'] }, null, null, f.ctx);
  assert.equal(f.sent.at(-1).text, '/mina-handoff now');                                  // queued, but it never runs
  t += 30_000;
  assert.deepEqual(await f.emit('input', { source: 'interactive', text: 'Stop preparing. Run the first GPU arm.' }), { action: 'handled' });
  t += 100_000;
  assert.equal(await f.emit('input', { source: 'interactive', text: 'did that go through?' }), undefined); // delivered as typed
  assert.deepEqual(f.sent.slice(-1).map((x) => [x.text, x.opts.deliverAs]), [['Stop preparing. Run the first GPU arm.', 'steer']]);
  // back to normal: with the context still full, the next message starts a fresh handoff attempt (new stall timer)
  assert.equal((await f.emit('input', { source: 'interactive', text: 'and this' }))?.action, 'transform');
});

test('without a subagent registry, a waiting handoff still stalls out (a stale running count must not hold messages forever)', async () => {
  let t = 1_000_000;
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', tuning: POOL, extra: { now: () => t, stallMs: 120_000 } });
  f.pi.events.emit('subagents:started', { id: 'a1' });                                     // never finishes, no registry to ask
  await f.tools.mina_handoff_note.execute('id', { state: 's', next_actions: ['n'] }, null, null, f.ctx);
  t += 130_000;
  assert.equal(await f.emit('input', { source: 'interactive', text: 'hello?' }), undefined);
});

test('a goal blocked only because mina stopped its run during the handoff continues in the successor', async () => {
  const goal = { id: 'g1', objective: 'build it', status: 'active' };
  const branch = [{ type: 'custom', customType: 'mina-goal', data: goal },
    { type: 'custom', customType: 'goal-state', data: { goal: { id: 'u1', status: 'active' } } }];
  const f = fake({ tokens: 95_000, branch, file: '/s/old.jsonl' });
  await f.tools.mina_handoff_note.execute('id', { state: 's', next_actions: ['n'] }, null, null, f.ctx);
  assert.equal(globalThis[Symbol.for('mina:handoff')].pending(), true);
  await f.emit('agent_start', {});                                                         // a host alarm or /goal resume run
  assert.equal(f.ctx.aborted, 1);
  branch.push({ type: 'custom', customType: 'goal-state', data: { goal: { id: 'u1', status: 'blocked' } } }); // pi-goal: "error"
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const s = f.newSessions[0];
  assert.ok(s.nextSent.some((x) => x.text === '/goal mina-continue'));
  assert.doesNotMatch(s.messages[0].content, /not active/);
});

test('stoppedByMina: a later change of the goal after mina\'s stop is kept', async () => {
  const { stoppedByMina } = await import('../extensions/handoff/index.js');
  const st = (status, id = 'u1') => ({ goal: { id, status } });
  const stop = { id: 'u1', entries: 1 };
  assert.equal(stoppedByMina([st('active'), st('blocked')], stop).status, 'active');
  assert.equal(stoppedByMina([st('active'), st('blocked')], null).status, 'blocked');           // no stop by mina
  assert.equal(stoppedByMina([st('active'), st('blocked'), st('paused')], stop).status, 'paused'); // the user paused it after
  assert.equal(stoppedByMina([st('active'), st('blocked'), st('active'), st('blocked')], stop).status, 'blocked'); // resumed, then blocked again on its own
  assert.equal(stoppedByMina([st('active'), st('blocked', 'u2')], stop).status, 'blocked');     // another goal
});

test('a subagent the registry shows as finished does not hold the handoff (a missed finish event)', async () => {
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', tuning: POOL });
  f.pi.events.emit('subagents:started', { id: 'a1' });                                    // its finish event never arrives
  const reg = Symbol.for('pi-subagents:manager');
  globalThis[reg] = { getRecord: (id) => ({ id, status: 'completed', type: 'delegate' }) };
  try {
    await f.tools.mina_handoff_note.execute('id', { state: 's', next_actions: ['n'] }, null, null, f.ctx);
    assert.equal(f.sent.at(-1).text, '/mina-handoff now');
  } finally { delete globalThis[reg]; }
});


test('the handoff packet header keeps only the facts when goal_prompt is minimal', async () => {
  const { renderPacket } = await import('../extensions/handoff/policy.mjs');
  assert.match(renderPacket({ parentFile: '/s/a', minimal: true }), /^# mina handoff packet\nThis session continues an earlier one, handed off when its context was full\. mina_recall searches the earlier sessions\./);
  assert.match(renderPacket({ parentFile: '/s/a' }), /not proof/);
});

test('the handoff request pauses only the conversation: running jobs keep running and are recorded, not stopped or awaited', () => {
  // "Stop the current work" invited cancelling or idling on long broker jobs, which keep running
  // under their own supervision and report to the successor session.
  assert.doesNotMatch(NOTE_REQUEST, /Stop the current work/i);
  assert.match(NOTE_REQUEST, /do not stop, cancel or wait for/i);
  assert.match(NOTE_REQUEST, /running jobs?[^.]*IDs?/i);
  assert.match(NOTE_REQUEST, /mina_handoff_note once/);
  assert.match(NOTE_REQUEST, /500 words/);
});

test('the shipped tuning files: Claude compacts at 250K, Sol at 200K and hands off below its 272K price tier', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (f) => JSON.parse(readFileSync(new URL(`../models/${f}.json`, import.meta.url), 'utf8'));
  const claude = read('claude-sdk__claude-opus-5-5'), sol = read('openai-codex__gpt-6.1-sol');
  assert.deepEqual(thresholds(claude), { compactAt: 250000, handoffAt: 350000, maxCompactions: 2 });
  assert.deepEqual(thresholds(sol), { compactAt: 200000, handoffAt: 265000, maxCompactions: 2 });
  const c = hotCompactConfig({}, sol, sol.context_window);
  assert.ok(c.hardPercent * sol.context_window / 100 < 265000 && 265000 < 272000);
});

test('Claude Opus 5.6 has the tuning of Opus 5.5: the same window, thresholds, collapse rule and goal prompt', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (f) => JSON.parse(readFileSync(new URL(`../models/${f}.json`, import.meta.url), 'utf8'));
  const o55 = read('claude-sdk__claude-opus-5-5'), o56 = read('claude-sdk__claude-opus-5-6');
  assert.equal(o56.model, 'claude-sdk/claude-opus-5-6');
  for (const k of ['context_window', 'default_mode', 'collapse_tool_outputs', 'goal_prompt']) assert.deepEqual(o56[k], o55[k], k);
  assert.deepEqual(thresholds(o56), thresholds(o55));
});

// ---- In-place handoff: subagents run inside this Pi process, and a new session stops them (seen 2026-11-17: a note
// waited over 30 minutes for one GLM worker, with two finished results unread and the user's messages held).
function registry(records) {
  const reg = Symbol.for('pi-subagents:manager');
  globalThis[reg] = { getRecord: (id) => records[id] };
  return () => { delete globalThis[reg]; };
}
const liveRec = (id, description) => ({ id, description, type: 'delegate', status: 'running', maxTurns: 80, taskId: description, toolUses: 0,
  session: { messages: [{ role: 'assistant' }], getContextUsage: () => ({ tokens: 5000 }) } });

test('with subagents running, the note hands off in place: a compaction that keeps nothing, then the packet; no new session, nothing stopped', async () => {
  const goal = { id: 'g1', objective: 'build it', status: 'active', checks: [{ id: 'R1', command: 'pytest -q' }] };
  const done = registry({ c1: liveRec('c1', 'GLM-WORKER-45c') });
  const seen = [];
  try {
    const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch: [{ type: 'custom', customType: 'mina-goal', data: goal }], measure: (e) => seen.push(e) });
    f.pi.events.emit('subagents:started', { id: 'c1' });
    const res = await f.tools.mina_handoff_note.execute('id', { state: 'tests written', next_actions: ['implement merge()'] }, null, null, f.ctx);
    assert.equal(res.terminate, true); assert.equal(res.details.mode, 'in-place'); assert.match(res.content[0].text, /reset in place/);
    assert.ok(!f.sent.some((x) => x.text === '/mina-handoff now'));
    assert.equal(globalThis[Symbol.for('mina:handoff')].pending(), true);
    await f.emit('agent_start', {});
    assert.equal(f.ctx.aborted, 0, 'the commit waits for this run\'s next boundary; the run is not stopped');
    // pi-hot-compact drafted a checkpoint at the same boundary: the packet replaces it; its other drafts stay
    const hot = { type: 'compaction', summary: 'hot checkpoint', firstKeptEntryId: 'e5' }, edit = { type: 'context_edit', targetId: 'e3', replacement: {} };
    const r = await f.emit('turn_end', { entries: [hot, edit], message: { role: 'assistant', stopReason: 'toolUse' } });
    assert.deepEqual(r.entries.map((e) => e.type), ['context_edit', 'compaction', 'custom', 'custom_message']);
    const [, c, marker, packet] = r.entries;
    assert.equal(c.firstKeptEntryId, null); assert.equal(c.summary, IN_PLACE_SUMMARY);
    assert.equal(marker.customType, IN_PLACE); assert.deepEqual(marker.data.subagents_running, ['c1']);
    assert.equal(packet.customType, PACKET_ENTRY); assert.equal(packet.display, true);
    const p = packet.content;
    assert.match(p, /mina reset it in place/); assert.match(p, /Session: \/s\/a\.jsonl/); assert.doesNotMatch(p, /Earlier session/);
    assert.match(p, /## State\ntests written/); assert.match(p, /implement merge\(\)/); assert.match(p, /R1: pytest -q/);
    assert.match(p, /## Subagents still running\n[^]*Do not start them again\.\n- c1: "GLM-WORKER-45c" \(delegate, turn 1 of 80, task GLM-WORKER-45c\)/);
    assert.match(p, /The goal continues in this session\. Use the goal_id from the current Goal contract\./); assert.doesNotMatch(p, /new goal_id/);
    assert.equal(f.newSessions.length, 0);
    assert.equal(globalThis[Symbol.for('mina:handoff')].pending(), false);
    assert.deepEqual(f.sent, [], 'pi-goal continues the active goal after this run, as after any run');
    assert.deepEqual(seen.filter((e) => e.kind === 'handoff').map((e) => [e.mode, e.tokens, e.subagents_running, e.note]), [['in-place', 95_000, 1, true]]);
  } finally { done(); }
});

test('after an in-place handoff: no decision until the reset context has a size, compactions count from the marker, and the next handoff without subagents opens a new session', async () => {
  const branch = [{ type: 'compaction', summary: 'c1' }, { type: 'compaction', summary: 'c2' }, { type: 'compaction', summary: 'c3' }];
  const recs = { k1: liveRec('k1', 'GLM-WORKER-45c') };
  const done = registry(recs);
  try {
    const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch });
    f.pi.events.emit('subagents:started', { id: 'k1' });
    await f.tools.mina_handoff_note.execute('id', { state: 'OLD STATE', next_actions: ['n'] }, null, null, f.ctx);
    branch.push({ type: 'custom', customType: 'mina-handoff-note', data: { state: 'OLD STATE', next_actions: ['n'] } });
    branch.push(...(await f.emit('turn_end', {})).entries);                      // Pi commits the drafts
    assert.deepEqual(sinceLastReset(branch).map((e) => e.customType), [PACKET_ENTRY]);
    // Pi's usage still shows the size from before the reset: no decision on it
    assert.equal(await f.emit('input', { source: 'interactive', text: 'status?' }), undefined);
    f.ctx.usage = { tokens: 20_000, contextWindow: 131072 };
    await f.emit('turn_end', {});                                                  // the reset context's first size
    f.ctx.usage = { tokens: 70_000, contextWindow: 131072 };
    await f.emit('turn_end', {});
    assert.equal(f.sent.filter((x) => x.text === NOTE_REQUEST).length, 0, 'the compactions before the reset do not count');
    // the subagent finishes in this session: the agent is told, as always
    recs.k1.status = 'completed';
    f.pi.events.emit('subagents:completed', { id: 'k1', description: 'GLM-WORKER-45c', status: 'completed', result: 'scripts done' });
    assert.match(f.sent.at(-1).text, /subagent "GLM-WORKER-45c" \(k1\) finished: scripts done/);
    branch.push({ type: 'custom', customType: 'subagents:record', data: { id: 'k1', description: 'GLM-WORKER-45c', status: 'completed', result: 'scripts done' } });
    f.ctx.usage = { tokens: 95_000, contextWindow: 131072 };
    await f.emit('turn_end', {});
    assert.equal(f.sent.at(-1).text, NOTE_REQUEST);
    await f.tools.mina_handoff_note.execute('id', { state: 'NEW STATE', next_actions: ['m'] }, null, null, f.ctx);
    assert.equal(f.sent.at(-1).text, '/mina-handoff now');                         // nothing running: a new session
    await f.commands['mina-handoff'].handler('now', f.ctx);
    const p = f.newSessions[0].messages[0].content;
    assert.match(p, /NEW STATE/); assert.doesNotMatch(p, /OLD STATE/);
    assert.match(p, /Subagents that finished in the earlier session\n- "GLM-WORKER-45c" \(completed\): scripts done/);
  } finally { done(); }
});

test('/mina-handoff after an in-place handoff does not reuse the note that handoff used; its fallback starts from the packet', async () => {
  const branch = [{ type: 'custom', customType: 'mina-handoff-note', data: { state: 'OLD STATE', next_actions: ['n'] } },
    { type: 'compaction', summary: IN_PLACE_SUMMARY, firstKeptEntryId: null, details: { minaHandoff: 'in-place' } },
    { type: 'custom', customType: IN_PLACE, data: {} },
    { type: 'custom_message', customType: PACKET_ENTRY, content: '# mina handoff packet\nPACKET BODY' },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'merged the reader' }] } }];
  const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch });
  await f.commands['mina-handoff'].handler('now', f.ctx);
  const p = f.newSessions[0].messages[0].content;
  assert.match(p, /automatic summary/); assert.doesNotMatch(p, /## State\nOLD STATE/);
  assert.match(p, /PACKET BODY[^]*merged the reader/); assert.doesNotMatch(p, /The handoff packet follows/);
  assert.equal(f.newSessions[0].custom[0].d.note, false);
});

test('while an in-place handoff waits for its boundary: a typed message is held and delivered after the reset, a finished subagent\'s result goes into the packet', async () => {
  const recs = { b1: liveRec('b1', 'B1 overlay'), b2: liveRec('b2', 'B2 futures') };
  const done = registry(recs);
  try {
    const f = fake({ tokens: 95_000, file: '/s/a.jsonl' });
    f.pi.events.emit('subagents:started', { id: 'b1' }); f.pi.events.emit('subagents:started', { id: 'b2' });
    await f.tools.mina_handoff_note.execute('id', { state: 's', next_actions: ['n'] }, null, null, f.ctx);
    assert.deepEqual(await f.emit('input', { source: 'interactive', text: 'Contiue' }), { action: 'handled' });
    recs.b2.status = 'completed';
    f.pi.events.emit('subagents:completed', { id: 'b2', description: 'B2 futures', status: 'completed', result: 'futures sweep done' });
    const r = await f.emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse' } });
    const p = r.entries.at(-1).content;
    assert.match(p, /B2 futures" completed: futures sweep done/);
    assert.match(p, /- b1: "B1 overlay"/); assert.doesNotMatch(p, /- b2: "B2 futures"/);
    assert.deepEqual(f.sent.map((x) => [x.text, x.opts?.deliverAs]), [['Contiue', 'followUp']]);
    assert.equal(f.newSessions.length, 0);
  } finally { done(); }
});

test('in place, a goal-less run interrupted in its tool loop is resumed; with an active goal pi-goal continues it and mina sends nothing', async () => {
  const goal = { type: 'custom', customType: 'mina-goal', data: { id: 'g', objective: 'build', status: 'active' } };
  for (const [branch, expected] of [[[], [RESUME_IN_PLACE]], [[goal], []]]) {
    const done = registry({ c1: liveRec('c1', 'worker') });
    try {
      const f = fake({ tokens: 9_000, file: '/s/a.jsonl', branch });
      await f.emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse' } });
      f.pi.events.emit('subagents:started', { id: 'c1' });
      f.ctx.usage = { tokens: 97_000, contextWindow: 131072 };
      await f.emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse' } });
      assert.deepEqual(f.sent.map((x) => x.text), [NOTE_REQUEST]);
      await f.tools.mina_handoff_note.execute('id', { state: 's', next_actions: ['n'] }, null, null, f.ctx);
      await f.emit('turn_end', { message: { role: 'assistant', stopReason: 'toolUse' } });
      assert.deepEqual(f.sent.slice(1).map((x) => x.text), expected);
      assert.equal(f.newSessions.length, 0);
    } finally { done(); }
  }
});

test('a run asked for the note that ends without one hands off in place when subagents are running', async () => {
  const done = registry({ c1: liveRec('c1', 'worker') });
  try {
    const f = fake({ tokens: 95_000, file: '/s/a.jsonl', branch: [{ type: 'compaction', summary: 'SUMMARY-123' }] });
    f.pi.events.emit('subagents:started', { id: 'c1' });
    assert.equal((await f.emit('input', { source: 'interactive', text: 'what next?' })).action, 'transform');
    const r = await f.emit('agent_before_settle', { entries: [] });
    assert.match(r.entries.at(-1).content, /automatic summary[^]*SUMMARY-123/);
    await f.emit('agent_settled', {});
    assert.ok(!f.sent.some((x) => x.text === '/mina-handoff now'));
    assert.deepEqual(f.sent.map((x) => x.text), ['what next?']);
    assert.equal(f.newSessions.length, 0);
  } finally { done(); }
});

test('the in-place packet header, and in-place handoffs in the measurement summary', async () => {
  assert.match(renderPacket({ parentFile: '/s/a', inPlace: true, minimal: true }), /^# mina handoff packet\nThis session's context was full and was reset in place; running subagents carry on\./);
  assert.match(renderPacket({ parentFile: '/s/a', inPlace: true }), /not proof/);
  const { summarize } = await import('../extensions/handoff/metrics.mjs');
  const [row] = summarize([{ kind: 'handoff', model: 'm', mode: 'in-place', tokens: 1 }, { kind: 'handoff', model: 'm', mode: 'new', tokens: 2 }]);
  assert.deepEqual([row.handoffs, row.in_place_handoffs], [2, 1]);
});

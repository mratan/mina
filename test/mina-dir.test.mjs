// mina's working folder in a user project (<project>/.mina/) ignores itself for git: it holds the user's messages word
// for word (the operator ledger mirror) and other session state, which must not reach a commit by accident.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installLedger } from '../extensions/handoff/ledger.mjs';
import { archivePreviousGoal, createMinaGoal } from '../extensions/goal/mina-goal.mjs';
import { runFileOperation } from '../sandbox/worker-client.mjs';
import { needsSandbox } from './capabilities.mjs';

const WORKER = join(import.meta.dirname, '..', 'sandbox', 'worker.mjs');
const noModes = process.platform === 'win32' ? 'file modes do not apply on Windows' : false;
const noGit = spawnSync('git', ['--version']).status === 0 ? false : 'git is not installed';
const ignoresAll = (cwd) => readFileSync(join(cwd, '.mina', '.gitignore'), 'utf8').split('\n').includes('*');
const mode = (path) => statSync(path).mode & 0o777;
const tmp = (name) => mkdtempSync(join(tmpdir(), `mina-dir-${name}-`));

// The ledger with a minimal Pi and an active goal: each typed message rewrites the mirror.
function ledger(cwd) {
  const handlers = {};
  const pi = { on: (ev, fn) => { (handlers[ev] ??= []).push(fn); }, appendEntry: () => {}, registerTool: () => {}, registerCommand: () => {}, events: { on: () => {} } };
  installLedger(pi);
  const branch = [{ type: 'custom', customType: 'mina-goal', data: { id: 'g1', status: 'active', objective: 'a' } }];
  const ctx = { cwd, hasUI: false, sessionManager: { getBranch: () => branch, getSessionFile: () => null } };
  const emit = async (ev, event) => { for (const fn of handlers[ev] ?? []) await fn(event, ctx); };
  return { emit, type: (text) => emit('input', { source: 'interactive', text }) };
}

test('the helper: creates .mina/ with a .gitignore of "*"; a second call changes nothing; a .gitignore of the user stays', async () => {
  const { ensureMinaDir, MINA_GITIGNORE } = await import('../lib/mina-dir.mjs');
  const cwd = tmp('helper');
  try {
    assert.equal(ensureMinaDir(cwd), join(cwd, '.mina'));
    assert.equal(readFileSync(join(cwd, '.mina', '.gitignore'), 'utf8'), MINA_GITIGNORE);
    assert.ok(ignoresAll(cwd));
    ensureMinaDir(cwd);
    assert.equal(readFileSync(join(cwd, '.mina', '.gitignore'), 'utf8'), MINA_GITIGNORE);
    writeFileSync(join(cwd, '.mina', '.gitignore'), '!plan.md\n');
    ensureMinaDir(cwd);
    assert.equal(readFileSync(join(cwd, '.mina', '.gitignore'), 'utf8'), '!plan.md\n');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('the first ledger mirror write also writes .mina/.gitignore with "*"; a custom .mina/.gitignore is not replaced', async () => {
  const cwd = tmp('ledger');
  try {
    const l = ledger(cwd);
    await l.emit('session_start', { reason: 'startup' });
    await l.type('my token is sk-not-a-real-secret');
    assert.ok(existsSync(join(cwd, '.mina', 'operator-ledger.md')));
    assert.ok(ignoresAll(cwd));
    writeFileSync(join(cwd, '.mina', '.gitignore'), 'operator-ledger.md\n');
    await l.type('second message');
    assert.equal(readFileSync(join(cwd, '.mina', '.gitignore'), 'utf8'), 'operator-ledger.md\n');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('in a real git repository, git status does not list .mina/ after a ledger write', { skip: noGit }, async () => {
  const cwd = tmp('git');
  const git = (...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  try {
    assert.equal(git('init', '-q').status, 0);
    writeFileSync(join(cwd, 'README.md'), 'project\n');
    const l = ledger(cwd);
    await l.emit('session_start', { reason: 'startup' });
    await l.type('the password for the test server is hunter2');
    assert.ok(existsSync(join(cwd, '.mina', 'operator-ledger.md')));
    const status = git('status', '--porcelain', '--untracked-files=all');
    assert.equal(status.status, 0);
    assert.doesNotMatch(status.stdout, /\.mina/);
    assert.match(status.stdout, /README\.md/);
    assert.doesNotMatch(git('add', '-A', '--dry-run').stdout, /\.mina/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('the ledger mirror has mode 0600, also when an older mirror had 0644', { skip: noModes }, async () => {
  const cwd = tmp('mode');
  try {
    const l = ledger(cwd);
    await l.emit('session_start', { reason: 'startup' });
    await l.type('first');
    const path = join(cwd, '.mina', 'operator-ledger.md');
    assert.equal(mode(path), 0o600);
    chmodSync(path, 0o644);
    await l.type('second');
    assert.match(readFileSync(path, 'utf8'), /second/);
    assert.equal(mode(path), 0o600);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('goal writes that create .mina/ write its .gitignore: the archive of a new goal, proposed check scripts, an agent write', async () => {
  // A new goal: .gitignore stays in .mina/ (it is not a working file of the old goal); a custom one is kept.
  const a = tmp('archive');
  mkdirSync(join(a, '.mina')); writeFileSync(join(a, '.mina', 'plan.md'), 'old plan');
  assert.ok(archivePreviousGoal(a));
  assert.ok(ignoresAll(a));
  writeFileSync(join(a, '.mina', '.gitignore'), '# mine\n'); writeFileSync(join(a, '.mina', 'plan.md'), 'plan 2');
  const rel = archivePreviousGoal(a, { now: new Date(Date.now() + 2000) });
  assert.equal(readFileSync(join(a, '.mina', '.gitignore'), 'utf8'), '# mine\n');
  assert.ok(!existsSync(join(a, rel, '.gitignore')));
  // mina_propose_checks writes the scripts into a project without .mina/.
  const handlers = {}, tools = {};
  const pi = { events: { emit: () => {} }, on: (ev, fn) => { (handlers[ev] ??= []).push(fn); }, registerTool: (t) => { tools[t.name] = t; },
    registerCommand: (n, o) => { tools[`/${n}`] = o; }, appendEntry: () => {}, sendMessage: () => {}, sendUserMessage: () => {},
    exec: async () => ({ code: 0, killed: false, stdout: '', stderr: '' }) };
  createMinaGoal(pi, { goalExtension: (api) => api.registerCommand('goal', { handler: async () => {} }), env: {}, sandboxAvailable: true, tuning: null,
    measure: () => {}, readTuning: () => null, snapshot: async () => null });
  const b = tmp('checks'), ctx = { cwd: b, hasUI: false };
  await tools['/goal'].handler('build it --no-research', ctx);
  await tools.mina_propose_checks.execute('id', { checks: [{ command: 'bash .mina/checks/t.sh', proves: 'it works' }],
    files: [{ path: '.mina/checks/t.sh', content: 'exit 0\n' }] }, null, null, ctx).catch(() => {});
  assert.ok(existsSync(join(b, '.mina', 'checks', 't.sh')));
  assert.ok(ignoresAll(b));
  // The agent's write tool into .mina/ (a plan, a brief) of a project without .mina/.
  const c = tmp('agent');
  for (const fn of handlers.tool_call) await fn({ toolName: 'write', input: { path: '.mina/plan.md' } }, { cwd: c, hasUI: false });
  assert.ok(ignoresAll(c));
  const d = tmp('outside');
  for (const fn of handlers.tool_call) await fn({ toolName: 'write', input: { path: 'src/x.js' } }, { cwd: d, hasUI: false });
  assert.ok(!existsSync(join(d, '.mina')), 'a write outside .mina/ does not create it');
  for (const dir of [a, b, c, d]) rmSync(dir, { recursive: true, force: true });
});

// The file worker: an optional mode for a write. The mode applies to a new file and to an existing one.
const worker = (request) => {
  const r = spawnSync(process.execPath, [WORKER], { input: JSON.stringify(request), encoding: 'utf8' });
  return JSON.parse(r.stdout);
};

test('the file worker writes with a given mode, also over an existing 0644 file; an invalid mode is refused', { skip: noModes }, () => {
  const cwd = tmp('worker');
  try {
    const path = join(cwd, 'f');
    assert.equal(worker({ action: 'write', args: { path, data: Buffer.from('a').toString('base64'), mode: 0o600 } }).ok, true);
    assert.equal(mode(path), 0o600);
    chmodSync(path, 0o644);
    assert.equal(worker({ action: 'write', args: { path, data: Buffer.from('bb').toString('base64'), mode: 0o600 } }).ok, true);
    assert.deepEqual([readFileSync(path, 'utf8'), mode(path)], ['bb', 0o600]);
    for (const bad of [-1, 0o1777, 1.5, '600']) {
      const r = worker({ action: 'write', args: { path, data: Buffer.from('c').toString('base64'), mode: bad } });
      assert.equal(r.ok, false); assert.match(r.error.message, /invalid write mode/);
    }
    assert.equal(readFileSync(path, 'utf8'), 'bb');
    chmodSync(path, 0o644);
    assert.equal(worker({ action: 'write', args: { path, data: Buffer.from('d').toString('base64') } }).ok, true);
    assert.equal(mode(path), 0o644, 'without a mode, a write keeps the mode of the file');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('in the sandbox, the ledger mirror has mode 0600 and .mina/.gitignore is written through the worker', { skip: needsSandbox || noModes }, async () => {
  const cwd = tmp('contained');
  const values = { MINA_SANDBOX: '1', MINA_SANDBOX_PROJECT: cwd, MINA_SANDBOX_WRITE: JSON.stringify([cwd]), MINA_SANDBOX_READ: '[]', MINA_SANDBOX_NET: 'offline' };
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const originalCwd = process.cwd();
  try {
    Object.assign(process.env, values); process.chdir(cwd);
    const l = ledger(cwd);
    await l.emit('session_start', { reason: 'startup' });
    await l.type('contained message');
    assert.match(readFileSync(join(cwd, '.mina', 'operator-ledger.md'), 'utf8'), /contained message/);
    assert.equal(mode(join(cwd, '.mina', 'operator-ledger.md')), 0o600);
    assert.ok(ignoresAll(cwd));
    await runFileOperation('write', { path: join(cwd, 'g'), data: Buffer.from('x').toString('base64'), mode: 0o600 },
      { cwd, env: { MINA_SANDBOX_PROJECT: cwd, MINA_SANDBOX_WRITE: JSON.stringify([cwd]), MINA_SANDBOX_NET: 'offline' } });
    assert.equal(mode(join(cwd, 'g')), 0o600);
  } finally {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(cwd, { recursive: true, force: true });
  }
});

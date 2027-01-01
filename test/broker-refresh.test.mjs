import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { REPO } from '../bin/mina.mjs';
import { needsLauncher } from './capabilities.mjs';
import { BROKER_UNIT, brokerDecision, brokerManaged, busyText, checkBroker, codeDigest, refreshBroker, restartBroker } from '../lib/broker-refresh.mjs';

const python = spawnSync('python3', ['--version']).status === 0;
const IDLE = { reservations: 0, approvals: 0, requests: 0, budget_sessions: 0 };

// A real broker, started from a copy of host/ so that a test can change "the code on disk".
async function startBroker(t, { copy = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mina-broker-refresh-'));
  const hostDir = join(root, 'host');
  if (copy) cpSync(join(REPO, 'host'), hostDir, { recursive: true, filter: (p) => !p.includes('__pycache__') });
  for (const d of ['state', 'run', 'agent']) mkdirSync(join(root, d));
  const env = { ...process.env, MINA_HOST_CONFIG: join(root, 'host.json'), MINA_HOST_STATE: join(root, 'state'), MINA_HOST_RUNTIME: join(root, 'run'),
    MINA_SANDBOX_CONFIG: join(root, 'sandbox.json'), PI_CODING_AGENT_DIR: join(root, 'agent'), MINA_HOST_TICK_S: '0.3' };
  const proc = spawn('python3', [join(copy ? hostDir : join(REPO, 'host'), 'hostd.py'), 'serve'], { env, stdio: 'ignore' });
  const socket = join(root, 'run', 'sock');
  t.after(() => { proc.kill('SIGTERM'); rmSync(root, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !existsSync(socket); i++) await delay(50);
  assert.ok(existsSync(socket), 'the broker did not start');
  return { hostDir, socket, proc, root };
}

test('a broker that runs the code on disk is current; a changed or removed module makes it stale', { skip: !python && 'needs python3' }, async (t) => {
  const b = await startBroker(t);
  const fresh = await checkBroker(b.socket, { hostDir: b.hostDir });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.known, true);
  assert.deepEqual(fresh.busy, IDLE);
  assert.equal(fresh.pid, b.proc.pid);
  assert.match(fresh.startedAt, /^\d{4}-/);
  appendFileSync(join(b.hostDir, 'policy.py'), '\n# changed on disk\n');
  const changed = await checkBroker(b.socket, { hostDir: b.hostDir });
  assert.equal(changed.stale, true);
  assert.match(changed.reason, /policy\.py/);
  unlinkSync(join(b.hostDir, 'budgets.py'));
  assert.match((await checkBroker(b.socket, { hostDir: b.hostDir })).reason, /budgets\.py/);
  // A broker of another checkout: Mina cannot bring it to its own code by a restart.
  const foreign = await checkBroker(b.socket, { hostDir: join(REPO, 'host') });
  assert.equal(foreign.foreign, b.hostDir);
});

test('codeDigest: the formula of the broker; a name that is not a plain module file counts as missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mina-digest-'));
  try {
    const r = codeDigest(join(REPO, 'host'), ['policy.py', '../bin/mina.mjs', 'nope.py']);
    assert.deepEqual(r.missing, ['../bin/mina.mjs', 'nope.py']);
    const py = spawnSync('python3', ['-I', '-c', `import hashlib,sys
f=hashlib.sha256(open(sys.argv[1]+'/policy.py','rb').read()).hexdigest()
print(hashlib.sha256(f'policy.py {f}\\n'.encode()).hexdigest())`, join(REPO, 'host')], { encoding: 'utf8' });
    if (py.status === 0) assert.equal(codeDigest(join(REPO, 'host'), ['policy.py']).digest, py.stdout.trim());
    assert.equal(readdirSync(dir).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a broker from before the code check is stale, and what its memory holds is unknown', async () => {
  const request = async () => ({ ok: true, result: { broker: '1', pid: 42 } });
  const r = await checkBroker('/nowhere', { hostDir: join(REPO, 'host'), request });
  assert.deepEqual([r.stale, r.known, r.pid], [true, false, 42]);
  assert.equal(await checkBroker('/nowhere', { hostDir: join(REPO, 'host'), request: async () => ({ ok: false, error: { code: 'X' } }) }), null);
});

test('the decision: restart an idle managed broker; ask when its memory holds something; else warn', () => {
  const stale = { stale: true, known: true, busy: IDLE };
  const busy = { ...stale, busy: { ...IDLE, reservations: 1 } };
  assert.equal(brokerDecision(null, { interactive: true, managed: true }), 'none');
  assert.equal(brokerDecision({ stale: false, known: true, busy: IDLE }, { interactive: true, managed: true }), 'none');
  assert.equal(brokerDecision(stale, { interactive: false, managed: true }), 'restart');
  assert.equal(brokerDecision(busy, { interactive: true, managed: true }), 'ask');
  assert.equal(brokerDecision({ stale: true, known: false }, { interactive: true, managed: true }), 'ask');
  assert.equal(brokerDecision(busy, { interactive: false, managed: true }), 'warn');
  assert.equal(brokerDecision(stale, { interactive: true, managed: false }), 'warn');
  assert.equal(brokerDecision({ stale: false, foreign: '/elsewhere/host' }, { interactive: true, managed: true }), 'warn');
  assert.equal(busyText({ ...IDLE, reservations: 2, approvals: 1, budget_sessions: 1 }),
    '2 reservations (their locks are released), 1 open approval request, 1 session whose budgeted launches a new broker blocks');
  assert.equal(busyText(undefined), 'Mina cannot tell what depends on it: this broker predates the check');
});

test('the broker is managed when its process runs in the mina-hostd unit', () => {
  assert.equal(BROKER_UNIT, 'mina-hostd.service');
  assert.equal(brokerManaged(7, { read: () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/mina-hostd.service\n', platform: 'linux' }), true);
  assert.equal(brokerManaged(7, { read: () => '0::/user.slice/user-1000.slice/session-3.scope\n', platform: 'linux' }), false);
  assert.equal(brokerManaged(7, { read: () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/mina-hostd-test.service\n', platform: 'linux' }), false);
  assert.equal(brokerManaged(7, { read: () => { throw new Error('gone'); }, platform: 'linux' }), false);
  assert.equal(brokerManaged(7, { read: () => '', platform: 'darwin' }), false);
});

test('restartBroker: systemctl restarts the unit, then Mina waits for the broker on the new code', async () => {
  const calls = [];
  let pings = 0;
  const request = async () => ({ ok: true, result: pings++ < 2 ? { pid: 1, code: { digest: 'old', files: {} } } : { pid: 2, code: { digest: 'new', files: {} } } });
  const ok = await restartBroker('/s', { run: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stderr: '' }; },
    request, current: (r) => r.code.digest === 'new', waitMs: 2000, stepMs: 1 });
  assert.deepEqual(calls, [['systemctl', '--user', 'restart', 'mina-hostd.service']]);
  assert.deepEqual(ok, { ok: true, pid: 2 });
  const failed = await restartBroker('/s', { run: () => ({ status: 1, stderr: 'Access denied\n' }), request, current: () => true, waitMs: 10, stepMs: 1 });
  assert.deepEqual(failed, { ok: false, error: 'systemctl --user restart mina-hostd.service failed: Access denied' });
  const slow = await restartBroker('/s', { run: () => ({ status: 0 }), request: async () => ({ ok: false, error: {} }), current: () => true, waitMs: 20, stepMs: 1 });
  assert.equal(slow.ok, false);
  assert.match(slow.error, /did not answer with the new code/);
});

test('refreshBroker: restarts, asks, or gives a note that the session shows', async () => {
  const lines = [];
  const base = { interactive: true, write: (s) => lines.push(s), managed: () => true };
  const check = (busy, extra = {}) => async () => ({ stale: true, known: !!busy, busy, pid: 9, startedAt: '2026-12-20T00:58:09-0800', ...extra });
  let restarts = 0;
  const restart = async () => { restarts++; return { ok: true, pid: 10 }; };

  assert.equal(await refreshBroker({ ...base, check: check(IDLE), restart, question: async () => assert.fail('no question') }), null);
  assert.equal(restarts, 1);
  assert.match(lines.at(-1), /restarted the host broker/);

  assert.equal(await refreshBroker({ ...base, check: check({ ...IDLE, approvals: 1 }), restart, question: async (q) => { lines.push(q); return 'y'; } }), null);
  assert.equal(restarts, 2);
  assert.match(lines.join(''), /1 open approval request/);

  const declined = await refreshBroker({ ...base, check: check(undefined), restart, question: async () => '' });
  assert.equal(restarts, 2);
  assert.match(declined, /older code/);
  assert.match(declined, /systemctl --user restart mina-hostd/);

  const unattended = await refreshBroker({ ...base, interactive: false, check: check({ ...IDLE, reservations: 1 }), restart, question: async () => assert.fail('no question') });
  assert.match(unattended, /1 reservation/);
  assert.equal(restarts, 2);

  const other = await refreshBroker({ ...base, managed: () => false, check: check(IDLE), restart });
  assert.match(other, /only when it runs as the systemd user unit mina-hostd/);
  assert.equal(restarts, 2);

  const broken = await refreshBroker({ ...base, check: check(IDLE), restart: async () => ({ ok: false, error: 'systemctl failed' }) });
  assert.match(broken, /systemctl failed/);

  const foreign = await refreshBroker({ ...base, check: async () => ({ stale: false, foreign: '/elsewhere/host' }), restart });
  assert.match(foreign, /\/elsewhere\/host/);
  assert.equal(await refreshBroker({ ...base, check: async () => ({ stale: false, known: true, busy: IDLE }), restart }), null);
  assert.equal(await refreshBroker({ ...base, check: async () => null, restart }), null);
});

test('a real launch: a current broker gives no note; a broker of another checkout is named and not restarted', { skip: needsLauncher || (!python && 'needs python3') }, async (t) => {
  for (const copy of [false, true]) {
    const b = await startBroker(t, { copy });
    const cwd = join(b.root, 'project');
    mkdirSync(cwd);
    const env = { ...process.env, MINA_HOSTD_RUNTIME: join(b.root, 'run'), MINA_HOST_CONFIG: join(b.root, 'host.json'), PI_CODING_AGENT_DIR: join(b.root, 'agent'),
      XDG_STATE_HOME: join(b.root, 'xstate'), XDG_CACHE_HOME: join(b.root, 'xcache'), XDG_DATA_HOME: join(b.root, 'xdata') };
    const out = spawnSync(process.execPath, [join(REPO, 'bin/mina.mjs'), '--lean', '--version'], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(out.status, 0, out.stderr);
    if (copy) assert.match(out.stderr, new RegExp(`another checkout \\(${b.hostDir.replaceAll('/', '\\/')}\\)`));
    else assert.doesNotMatch(out.stderr, /host broker/);
    assert.equal(b.proc.exitCode, null, 'the broker still runs: Mina did not restart it');
  }
});

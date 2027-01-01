import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createInstance, scopeCommand, inspectInstance, stopInstance, instanceLimits, instanceDirectory, writeInstance, sweepWorkerHomes, releaseWorkerHome } from '../lib/instance-runtime.mjs';
import { REPO } from '../bin/mina.mjs';
import { needsSystemd } from './capabilities.mjs';
import { MACOS } from '../sandbox/sandbox.mjs';

// Each temporary folder of this file, deleted when the file ends, also after a failed test.
const scratchDirs = [];
function scratch(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
after(() => { for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true }); });

const run = (command, options = {}) => new Promise((resolve) => execFile(command[0], command.slice(1), options,
  (error, stdout, stderr) => resolve({ error, stdout, stderr })));

test('mina status discovers instance IDs without startup diagnostics', { skip: needsSystemd }, async () => {
  const dir = scratch('mina-status-');
  const env = { ...process.env, XDG_STATE_HOME: dir };
  const record = createInstance({ cwd: dir, stateDir: instanceDirectory(env) });
  const out = await run([process.execPath, join(REPO, 'bin/mina.mjs'), 'status'], { env });
  assert.equal(out.error, null, out.stderr);
  const result = JSON.parse(out.stdout);
  assert.equal(result.instances.length, 1);
  assert.equal(result.instances[0].instance, record.id);
  assert.equal(result.instances[0].alive, false);
  assert.match(result.broker_jobs, /separately supervised/);
});

test('an instance keeps a protected identity and validated limits, with no default wall-clock deadline', () => {
  const dir = scratch('mina-instance-');
  const instance = createInstance({ cwd: dir, stateDir: join(dir, 'state') });
  assert.match(instance.id, /^[a-f0-9-]{36}$/);
  assert.equal(instance.unit, MACOS ? `com.mina.instance.${instance.id}` : `mina-${instance.id}.scope`); // macOS: a launchd job label
  assert.equal(instance.limits.maxWallS, undefined);
  assert.ok(!scopeCommand(instance, ['/bin/true']).some((arg) => arg.startsWith('--property=RuntimeMaxSec=')));
  assert.ok(scopeCommand({ ...instance, limits: { maxWallS: 60 } }, ['/bin/true']).includes('--property=RuntimeMaxSec=60'));
  assert.ok(instance.limits.memoryBytes > 0);
  assert.ok(instance.limits.maxProcesses > 0);
  assert.equal(JSON.parse(readFileSync(instance.file)).id, instance.id);
  for (const limits of [{ maxWallS: 0 }, { memoryBytes: true }, { cpuPercent: 0.5 }, { unknown: 1 }]) {
    assert.throws(() => instanceLimits(limits), /limit/i);
  }
});

test('a real instance deadline stops only its owned scope', { skip: needsSystemd }, async () => {
  const dir = scratch('mina-instance-deadline-');
  const instance = createInstance({ cwd: dir, stateDir: join(dir, 'state'), limits: {
    maxWallS: 1, memoryBytes: 128 * 1024 ** 2, maxProcesses: 32, cpuPercent: 100,
  } });
  const started = Date.now();
  try {
    const result = await run(scopeCommand(instance, ['/bin/sleep', '30']), { timeout: 10_000 });
    assert.ok(result.error, 'the deadline must interrupt the command');
    assert.ok(Date.now() - started < 8000);
    const status = inspectInstance(instance);
    assert.equal(status.alive, false, JSON.stringify(status));
  } finally { await stopInstance(instance); }
});

test('an OOM kill inside the instance kills only the largest process, not the whole scope', { skip: needsSystemd }, async (t) => {
  const dir = scratch('mina-instance-oom-');
  const instance = createInstance({ cwd: dir, stateDir: join(dir, 'state'), limits: {
    maxWallS: 60, memoryBytes: 128 * 1024 ** 2, maxProcesses: 32, cpuPercent: 100,
  } });
  // The child touches 512 MiB in a 128 MiB scope; the parent (standing in for the agent) must outlive its OOM kill.
  const hog = `${process.execPath} -e 'const a = []; for (let i = 0; i < 32; i++) a.push(Buffer.alloc(16 << 20, 1))'`;
  try {
    const result = await run(scopeCommand(instance, ['/bin/bash', '-c', `${hog}; echo child=$?; sleep 3; echo survived`]),
      { timeout: 30_000 });
    if (result.stdout.includes('child=0')) return t.skip('swap absorbed the allocation; no OOM kill to test');
    assert.match(result.stdout, /survived/, `systemd stopped the whole scope after the OOM kill (${result.error?.signal ?? result.error})`);
    assert.match(result.stdout, /child=137/, result.stderr);
    assert.equal(result.error, null, result.stderr);
  } finally { await stopInstance(instance); }
});

test('explicit stop verifies its cgroup is empty, including detached descendants', { skip: needsSystemd }, async () => {
  const dir = scratch('mina-instance-stop-');
  const instance = createInstance({ cwd: dir, stateDir: join(dir, 'state'), limits: {
    maxWallS: 20, memoryBytes: 128 * 1024 ** 2, maxProcesses: 32, cpuPercent: 100,
  } });
  const command = scopeCommand(instance, ['/bin/bash', '-c', 'setsid sleep 30 & printf ready; wait']);
  const child = spawn(command[0], command.slice(1));
  const closed = new Promise((done) => child.on('close', done));
  try {
    await new Promise((done, fail) => { child.stdout.once('data', done); child.once('error', fail); });
    const before = inspectInstance(instance);
    assert.equal(before.alive, true);
    const group = join('/sys/fs/cgroup', before.cgroup);
    assert.equal(readFileSync(join(group, 'memory.max'), 'utf8').trim(), '134217728');
    assert.equal(readFileSync(join(group, 'pids.max'), 'utf8').trim(), '32');
    assert.equal((await stopInstance(instance)).alive, false);
    await closed;
    assert.equal(inspectInstance(instance).alive, false);
    assert.equal(JSON.parse(readFileSync(instance.file)).status, 'stopped');
  } finally { await stopInstance(instance); }
});

test('a worker home goes when its instance is gone; a live, new, or unverified instance keeps it', () => {
  const stateDir = join(scratch('mina-homes-'), 'state');
  const make = (extra = {}) => writeInstance(createInstance({ cwd: stateDir, stateDir }), extra);
  const hour = 3600_000, now = Date.now();
  const exited = make({ status: 'launcher_exited' });
  const stopped = make({ status: 'stopped' });
  const live = make({ status: 'launcher_exited' });
  const fresh = make();                                                         // launching, opened now
  const crashed = make({ openedAt: new Date(now - 2 * hour).toISOString() });   // launching, two hours ago, not alive
  const unverified = make({ status: 'exit_unverified' });
  const unknown = make({ status: 'launcher_exited' });                          // the check gives no answer
  const corrupt = make({ status: 'launcher_exited' });
  writeFileSync(corrupt.file, '{');                                            // an unreadable receipt is not an orphan
  utimesSync(corrupt.workerHome, new Date(now - 48 * hour), new Date(now - 48 * hour));
  const orphanOld = join(stateDir, '00000000-0000-4000-8000-000000000001.home');
  const orphanNew = join(stateDir, '00000000-0000-4000-8000-000000000002.home');
  for (const p of [orphanOld, orphanNew]) mkdirSync(p);
  utimesSync(orphanOld, new Date(now - 48 * hour), new Date(now - 48 * hour));
  const inspect = (i) => {
    if (i.id === unverified.id) throw new Error('systemctl failed');
    if (i.id === unknown.id) return {};
    return { alive: i.id === live.id };   // fresh: not alive yet, its scope has not started
  };
  const removed = sweepWorkerHomes(stateDir, { inspect, now });
  const gone = [exited, stopped, crashed].map((i) => i.id);
  assert.deepEqual([...removed].sort(), [...gone, '00000000-0000-4000-8000-000000000001'].sort());
  for (const i of [exited, stopped, crashed]) assert.equal(existsSync(i.workerHome), false, i.status);
  for (const i of [live, fresh, unverified, unknown, corrupt]) assert.equal(existsSync(i.workerHome), true, i.status);
  assert.equal(existsSync(orphanOld), false);
  assert.equal(existsSync(orphanNew), true);
  for (const i of [exited, live]) assert.equal(existsSync(i.file), true);   // the receipts stay
});

test('the launcher removes the worker home at exit only when the instance is not alive', () => {
  const stateDir = join(scratch('mina-home-exit-'), 'state');
  const a = createInstance({ cwd: stateDir, stateDir }), b = createInstance({ cwd: stateDir, stateDir });
  assert.equal(releaseWorkerHome(a, { alive: false }), true);
  assert.equal(existsSync(a.workerHome), false);
  assert.equal(releaseWorkerHome(b, { alive: true }), false);
  assert.equal(releaseWorkerHome(b, undefined), false);
  assert.equal(existsSync(b.workerHome), true);
});

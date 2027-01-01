// The only local execution transport for model-authored file operations and commands.
import { spawn, spawnSync } from 'node:child_process';
import { constants } from 'node:os';
import { innerArgs, BWRAP_PATH, EGRESS_BRIDGE, BRIDGE_NODE_FLAGS, sandboxSettingsFromEnv, MACOS, WORKER_NODE, WORKER_FILE, macWorkerRequest,
  CODEMODE_RUNNER, codemodeWorkerSettings, codeSearchArgs, ASGREP_MOUNT } from './sandbox.mjs';
import { relaySpawn } from './macos/client.mjs';

// The process that runs one worker: bwrap on Linux; on macOS the relay to the instance's supervisor, which runs the
// call in a launchd job of its own (sandbox/macos). Both are a child process with stdio pipes, and killing it stops the
// worker and every process the worker started.
function workerCommand(argv, s) {
  if (MACOS) {
    const { command, args, env } = relaySpawn(macWorkerRequest(argv, s), s.env);
    return { command, args, env };
  }
  const args = [...innerArgs(s), '--', ...(s.network === 'offline' ? argv : [WORKER_NODE, ...BRIDGE_NODE_FLAGS, EGRESS_BRIDGE, '--', ...argv])];
  return { command: BWRAP_PATH, args, env: { PATH: '/usr/bin:/bin' } };
}

// A worker that cannot create a thread or a process fails with EAGAIN, and Node prints a native stack. In an instance the
// usual cause is the instance task limit (every process and thread counts), so the error names that setting instead.
const TASK_LIMIT = /uv_thread_create|pthread_create|Resource temporarily unavailable|\bEAGAIN\b/;
const taskLimitError = (cause) => new Error('A sandbox worker could not create a thread or a process. The usual cause is the '
  + 'instance task limit, where every process and thread counts. To raise it, set `limits.maxProcesses` in the sandbox settings '
  + `(docs/usage.md, "Limits and instances"). Cause: ${cause.slice(0, 200)}`);

export function workerRefusal(stderr, status) {
  const text = String(stderr ?? '');
  const cause = text.split('\n').map((line) => line.replace(/^\s*#?\s*/, '').trim()).find((line) => TASK_LIMIT.test(line));
  return cause ? taskLimitError(cause) : new Error(`File worker refused: ${text.slice(0, 2000) || status}`);
}

const spawnError = (error) => (error?.code === 'EAGAIN' ? taskLimitError(error.message) : error);

export function runWorker(argv, { cwd = process.cwd(), env = process.env, signal, input, timeout = 120,
  onData, egressSocket, network = 'offline' } = {}) {
  const s = { ...sandboxSettingsFromEnv(env, { cwd }), env, network, egressSocket };
  return collect(() => workerCommand(argv, s), { signal, input, timeout, onData });
}

// asgrep in a code_search worker (codeSearchArgs): `mounts` is { binary, staging, index, threads }. Linux only.
export function runCodeSearchWorker(argv, { mounts, signal, timeout = 60 } = {}) {
  if (MACOS) return Promise.reject(new Error('mina code_search: code_search workers are not available on macOS yet.'));
  return collect(() => ({ command: BWRAP_PATH, args: [...codeSearchArgs(mounts), '--', ASGREP_MOUNT, ...argv], env: { PATH: '/usr/bin:/bin' } }),
    { signal, timeout });
}

// Run one worker process and collect its output (at most 92 MiB), with a deadline and an abort signal.
function collect(command, { signal, input, timeout, onData }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const w = command();
    const child = spawn(w.command, w.args, { env: w.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = [], err = [], size = 0, timedOut = false;
    const kill = () => child.kill('SIGKILL'); // Linux: bwrap's PID namespace; macOS: the call's coalition. Descendants stop too.
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout * 1000);
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', kill); };
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    child.on('error', (error) => { cleanup(); reject(spawnError(error)); });
    const capture = (chunks, data) => {
      onData?.(data);
      if (!onData) {
        size += data.length;
        if (size > 92 * 1024 ** 2) { kill(); return; }
        chunks.push(data);
      }
    };
    child.stdout.on('data', (data) => capture(out, data));
    child.stderr.on('data', (data) => capture(err, data));
    child.stdin.on('error', () => {}); // EPIPE is reported through the worker's exit/result.
    child.stdin.end(input);
    child.on('close', (code, sig) => {
      cleanup();
      if (signal?.aborted) return reject(signal.reason ?? new Error('Worker aborted.'));
      if (timedOut) return reject(new Error(`Worker deadline exceeded (${timeout}s); its local descendants stopped.`));
      if (size > 92 * 1024 ** 2) return reject(new Error('Worker output exceeded its byte limit.'));
      resolve({ exitCode: code ?? 128 + (constants.signals[sig] ?? 0), stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
    });
  });
}

// The codemode runner (sandbox/codemode-runner.mjs) in a worker of its own, with a two-way channel: newline-delimited JSON
// both ways, and stdin stays open, so the script can ask for a tool call, wait for the answer, and decide what to call next.
// `start` is the first line. `onMessage(message, send)` gets each stdout line in order; a line that is not a JSON object or
// is longer than `maxLineBytes`, or an error thrown by onMessage, stops the worker and rejects. Resolves with
// { exitCode, stderr } when the worker exits. `timeout` (seconds) and `signal` stop the worker and its descendants.
export function runCodemodeWorker(start, { signal, timeout = 300, onMessage = () => {}, maxLineBytes = 64 * 1024 ** 2,
  settings = codemodeWorkerSettings() } = {}) {
  if (MACOS) return Promise.reject(new Error('mina codemode: codemode workers are not available on macOS yet.'));
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const w = workerCommand([WORKER_NODE, CODEMODE_RUNNER], { ...settings, network: 'offline' });
    const child = spawn(w.command, w.args, { env: w.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let timedOut = false, failure = null, stderr = Buffer.alloc(0), line = [], lineBytes = 0;
    const kill = () => child.kill('SIGKILL');
    const fail = (error) => { failure ??= error; kill(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout * 1000);
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', kill); };
    signal?.addEventListener('abort', kill, { once: true });
    const send = (message) => { if (!failure && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`); };
    const deliver = (text) => {
      let message;
      try { message = JSON.parse(text); } catch { return fail(new Error('mina codemode: the worker sent a line that is not JSON.')); }
      if (!message || typeof message !== 'object' || Array.isArray(message)) return fail(new Error('mina codemode: the worker sent a line that is not a JSON object.'));
      Promise.resolve().then(() => onMessage(message, send)).catch(fail);
    };
    child.on('error', (error) => { cleanup(); reject(spawnError(error)); });
    child.stdout.on('data', (data) => {
      if (failure) return;
      for (let at = 0; at < data.length;) {
        const nl = data.indexOf(10, at);
        const part = data.subarray(at, nl === -1 ? data.length : nl);
        lineBytes += part.length;
        if (lineBytes > maxLineBytes) return fail(new Error(`mina codemode: a message of the worker exceeded ${maxLineBytes} bytes.`));
        line.push(part);
        if (nl === -1) break;
        const text = Buffer.concat(line).toString('utf8');
        line = []; lineBytes = 0; at = nl + 1;
        if (text.trim()) deliver(text);
      }
    });
    child.stderr.on('data', (data) => { if (stderr.length < 65536) stderr = Buffer.concat([stderr, data]).subarray(0, 65536); });
    child.stdin.on('error', () => {}); // EPIPE is reported through the worker's exit.
    send(start);
    child.on('close', (code, sig) => {
      cleanup();
      if (signal?.aborted) return reject(signal.reason ?? new Error('Worker aborted.'));
      if (timedOut) return reject(new Error(`Worker deadline exceeded (${timeout}s); its local descendants stopped.`));
      if (failure) return reject(failure);
      resolve({ exitCode: code ?? 128 + (constants.signals[sig] ?? 0), stderr });
    });
  });
}

export function runFileOperationSync(action, args, { cwd = process.cwd(), env = process.env } = {}) {
  const config = { ...sandboxSettingsFromEnv(env, { cwd }), env, network: 'offline' };
  const w = workerCommand([WORKER_NODE, WORKER_FILE], config);
  const child = spawnSync(w.command, w.args, {
    env: w.env, input: JSON.stringify({ action, args }), encoding: 'utf8', timeout: 15_000, maxBuffer: 92 * 1024 ** 2,
  });
  if (child.error) throw spawnError(child.error);
  let out;
  try { out = JSON.parse(child.stdout); } catch { throw workerRefusal(child.stderr, child.status); }
  if (!out.ok) throw Object.assign(new Error(out.error.message), { code: out.error.code });
  return action === 'read' ? Buffer.from(out.result.data, 'base64') : out.result;
}

export async function runFileOperation(action, args, options = {}) {
  const out = await runWorker([WORKER_NODE, WORKER_FILE], {
    ...options, network: 'offline', input: JSON.stringify({ action, args }),
  });
  let reply;
  try { reply = JSON.parse(out.stdout.toString()); }
  catch { throw workerRefusal(out.stderr, `exit ${out.exitCode}`); }
  if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
  if (action === 'read') return Buffer.from(reply.result.data, 'base64');
  return reply.result;
}

// The limit of a command for which the agent gives no timeout. MINA_COMMAND_TIMEOUT_S (or "commandTimeoutS" in
// sandbox.json, which the launcher passes as that variable) changes it. Read at each call: an invalid value refuses the call.
export const DEFAULT_COMMAND_TIMEOUT_S = 120;
export function commandTimeout(env = process.env) {
  const raw = env.MINA_COMMAND_TIMEOUT_S?.trim();
  if (!raw) return DEFAULT_COMMAND_TIMEOUT_S;
  const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  if (!(n > 0) || n * 1000 > 2_147_483_647) throw new Error(`MINA_COMMAND_TIMEOUT_S must be a positive number of seconds, not "${raw}".`);
  return n;
}

export function workerBashOperations({ env = process.env, getEgressSocket = () => null } = {}) {
  return { exec: async (command, cwd, options = {}) => runWorker(['/bin/bash', '--noprofile', '--norc', '-c', command], {
    ...options, timeout: options.timeout ?? commandTimeout(env), cwd, env, network: env.MINA_SANDBOX_NET ?? 'open', egressSocket: getEgressSocket(),
  }) };
}

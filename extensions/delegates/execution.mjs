// Where the tools of a child run: the only part of native delegation that depends on confinement (docs/delegation.md,
// "Where children run"). Records, limits, receipts, model selection, sessions and cancellation do not depend on it.
//   sandbox  Every file operation and command of a child runs in a sandbox worker (sandbox/worker-client.mjs). The worker
//            settings are those of the sandboxed Pi (MINA_SANDBOX=1). Under --nosandbox the launcher passes the settings for
//            the workers alone in MINA_SUBAGENT_SANDBOX, so nothing else in Pi acts as if Pi itself were sandboxed.
//   host     Pi's native tools in this process, with the operator's permissions. Only when the launcher was asked for it
//            (MINA_SUBAGENTS=host) and Pi itself is not sandboxed. Never chosen because a sandbox failed.
// A transport that cannot start refuses the launch. It never switches to the other mode.
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import { runFileOperation } from '../../sandbox/worker-client.mjs';
import { createSandboxTools, createSearchTools } from '../sandbox/tools.mjs';
import { validateTrustedResources, sandboxSettingsFromEnv, MACOS } from '../../sandbox/sandbox.mjs';
import { createEgressProxy } from '../../lib/egress-proxy.mjs';

const EGRESS = Symbol.for('mina:worker-egress');
export const MODES = Object.freeze(['sandbox', 'host']);
// The variables a worker overlay may set: the worker settings of sandboxSettingsFromEnv, and the worker home and output store.
export const OVERLAY_KEYS = Object.freeze(['MINA_SANDBOX_PROJECT', 'MINA_SANDBOX_NET', 'MINA_SANDBOX_READ', 'MINA_SANDBOX_WRITE',
  'MINA_SANDBOX_HIDE', 'MINA_SANDBOX_EXPOSE', 'MINA_SANDBOX_READONLY', 'MINA_SANDBOX_EXCLUDED', 'MINA_WORKER_HOME', 'MINA_WORKER_OUTPUTS']);

// The environment of the workers for an unsandboxed Pi: its own, with the overlay. Throws on a malformed overlay.
function overlayEnv(env) {
  let overlay;
  try { overlay = JSON.parse(env.MINA_SUBAGENT_SANDBOX); } catch { throw new Error('invalid MINA_SUBAGENT_SANDBOX'); }
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)
    || Object.entries(overlay).some(([k, v]) => !OVERLAY_KEYS.includes(k) || typeof v !== 'string')) throw new Error('invalid MINA_SUBAGENT_SANDBOX');
  const out = { ...env, ...overlay };
  sandboxSettingsFromEnv(out); // the lists must parse now, not at the first tool call
  return out;
}

// The transport of this runtime. `refusal` is set when no child may start; the reason is shown to the parent.
export function createTransport(env = process.env, { makeProxy = createEgressProxy, startSupervisor } = {}) {
  const supervisor = env.MINA_SANDBOX === '1' ? 'sandboxed' : 'not_sandboxed';
  const mode = env.MINA_SUBAGENTS || 'sandbox';
  const refused = (refusal) => ({ mode, supervisor, refusal, receipt: { mode, confinement: 'none', supervisor },
    ready: async () => { throw new Error(refusal); }, tools: () => [], close: async () => {} });
  if (!MODES.includes(mode)) return refused(`MINA_SUBAGENTS must be "sandbox" or "host", not "${mode}".`);
  if (mode === 'host') {
    // A sandboxed Pi would give its children its own outer layer, which sees more than a worker (Pi's credentials).
    if (supervisor === 'sandboxed') return refused('This Mina runs in the sandbox, and its subagents run only in sandbox workers. Host subagents need mina --nosandbox --subagents host.');
    return hostTransport(supervisor);
  }
  let workerEnv = env;
  if (supervisor === 'not_sandboxed' && env.MINA_SUBAGENT_SANDBOX !== undefined) {
    try { workerEnv = overlayEnv(env); } catch (error) { return refused(`The worker sandbox of the subagents is not usable: ${error.message.replace(/^mina sandbox: /, '')}.`); }
  }
  return sandboxTransport(env, workerEnv, supervisor, { makeProxy, startSupervisor });
}

function sandboxTransport(env, workerEnv, supervisor, { makeProxy, startSupervisor }) {
  // A sandboxed Pi has the egress proxy of extensions/sandbox. An unsandboxed one starts its own for the workers, at the
  // first launch; a failure refuses that launch.
  const own = supervisor === 'not_sandboxed';
  let proxy = null, starting = null;
  const network = () => sandboxSettingsFromEnv(workerEnv).network;
  const getEgressSocket = () => (own ? proxy?.endpoint ?? proxy?.socketPath ?? null : globalThis[EGRESS]?.() ?? null);
  async function ready() {
    if (!own) return;
    // macOS: the workers of a process outside an instance run through a private supervisor (sandbox/macos/client.mjs).
    if (MACOS) {
      const s = sandboxSettingsFromEnv(workerEnv);
      const start = startSupervisor ?? (await import('../../sandbox/macos/client.mjs')).ensureSupervisor;
      await start({ allowedWrites: [...s.writable, ...(workerEnv.MINA_WORKER_HOME ? [workerEnv.MINA_WORKER_HOME] : [])] });
    }
    if (network() === 'offline' || proxy) return;
    starting ??= (async () => {
      const next = makeProxy({ level: network(), socketDir: join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'mina', 'egress'), listen: MACOS ? 'tcp' : 'unix' });
      await next.start();
      proxy = next;
    })().finally(() => { starting = null; });
    await starting;
  }
  return { mode: 'sandbox', supervisor, workerEnv,
    receipt: { mode: 'sandbox', confinement: MACOS ? 'seatbelt' : 'bubblewrap', supervisor },
    ready,
    tools: (cwd) => createSandboxTools({ cwd, env: workerEnv, getEgressSocket }),
    // A project symlink must not read a controller credential as an agent definition: the worker reads it.
    readProjectFile: async (path, cwd) => (await runFileOperation('read', { path }, { cwd, env: workerEnv })).toString(),
    // A user role file that a worker could have written is not trusted.
    readUserFile: (path, cwd) => { validateTrustedResources([path], sandboxSettingsFromEnv(workerEnv, { cwd }).writable); return readFileSync(path, 'utf8'); },
    close: async () => { const p = proxy; proxy = null; if (p) await p.close().catch(() => {}); } };
}

function hostTransport(supervisor) {
  const tools = (cwd) => {
    const own = [createReadToolDefinition(cwd), createWriteToolDefinition(cwd), createEditToolDefinition(cwd),
      createBashToolDefinition(cwd, { exposeSessionEnvironment: false })];
    return [...own, ...createSearchTools(own[3], cwd, (name) => `Read-only ${name} on this machine, without a sandbox.`)];
  };
  return { mode: 'host', supervisor, receipt: { mode: 'host', confinement: 'none', supervisor },
    ready: async () => {}, tools,
    readProjectFile: (path) => readFile(path, 'utf8'),
    readUserFile: (path) => readFileSync(path, 'utf8'),
    close: async () => {} };
}

// What the parent and the child are told about the tools of a child.
export function describeExecution(t) {
  if (t.refusal) return { tool: `No child can start in this session: ${t.refusal}`, child: '' };
  if (t.mode === 'host') return {
    tool: 'Children have an explicit tool subset that runs on this machine with the operator\'s permissions, without a sandbox: '
      + 'the tool subset and the limits below are bookkeeping, not confinement. No child mina_host grants or executable resource discovery.',
    child: 'Your tools run directly on this machine with the operator\'s permissions, without a sandbox. Stay within the task and its folders.' };
  return {
    tool: `Children use explicit safe tools that run in Mina's sandbox workers${t.supervisor === 'not_sandboxed' ? ' (this Pi itself is not sandboxed)' : ''}. `
      + 'No child host access or executable resource discovery.',
    child: 'Your file tools and commands run in Mina\'s sandbox: paths outside the folders you were given do not exist for them.' };
}

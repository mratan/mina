// Shared slots of a model endpoint with a fixed number of sessions (docs/usage.md "Shared endpoint slots").
// A local server such as llama.cpp or gufo keeps the state of one conversation in each of its sessions. When more
// conversations than sessions take turns, each turn can land in a session that holds another conversation, and the server
// prefills the full context again. Thus every Mina process on this computer takes a slot for a conversation before it
// sends that conversation's request, and keeps the slot while the conversation is active. The slots are files in one folder
// for each endpoint, so all Mina processes of the user share them:
//   slot-<k>                        a held slot. Created with O_EXCL, so one holder only. The holder touches it.
//   wait-<ms>-<token>               a conversation that waits. The name orders the queue (first come, first served).
// A file that is not touched for `staleMs` belongs to a process that stopped: any process removes it.
// A held slot stays with its conversation while the conversation has a request in flight, and while it is idle and no other
// conversation waits. An idle holder gives its slot up after `idleSeconds` only when another conversation waits.
// This is scheduling, not a security boundary: a process that does not use it (another computer, another client) is not
// counted. The `reserve` of the configuration leaves sessions for those clients.
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

const KEY = Symbol.for('mina:endpoint-slots');
export const DEFAULT_IDLE_SECONDS = 60;
const TIMING = { heartbeatMs: 5_000, staleMs: 30_000, pollMs: 500, discoveryTtlMs: 300_000, discoveryRetryMs: 30_000, discoveryTimeoutMs: 3_000 };
const ENTRY_KEYS = new Set(['slots', 'reserve', 'idleSeconds']);

export const slotsConfigPath = (env = process.env, home = homedir()) => env.MINA_SLOTS_FILE?.trim() || join(home, '.config', 'mina', 'slots.json');

// The configuration: { "providers": { "<provider>": { "slots": N | "auto", "reserve": N, "idleSeconds": N } } }.
// No file: no provider is limited. A file that does not parse or validate gives `error`, and no provider is limited.
export function readSlotsConfig(env = process.env, home = homedir()) {
  const path = slotsConfigPath(env, home);
  const fail = (why) => ({ path, providers: new Map(), error: `${path}: ${why}` });
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (error) { return error.code === 'ENOENT' ? { path, providers: new Map() } : fail(error.message); }
  let data;
  try { data = JSON.parse(raw); } catch (error) { return fail(`not valid JSON (${error.message})`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return fail('must be a JSON object');
  const extra = Object.keys(data).filter((k) => k !== 'providers');
  if (extra.length) return fail(`unknown key ${extra.map((k) => `"${k}"`).join(', ')}; only "providers" is allowed`);
  const list = data.providers ?? {};
  if (!list || typeof list !== 'object' || Array.isArray(list)) return fail('"providers" must be an object of provider names');
  const providers = new Map();
  for (const [name, e] of Object.entries(list)) {
    const where = `provider "${name}"`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) return fail(`${where} must be an object`);
    const unknown = Object.keys(e).filter((k) => !ENTRY_KEYS.has(k));
    if (unknown.length) return fail(`${where} has unknown key ${unknown.map((k) => `"${k}"`).join(', ')}`);
    if (e.slots !== 'auto' && !(Number.isSafeInteger(e.slots) && e.slots >= 1)) return fail(`${where}: "slots" must be a positive integer or "auto"`);
    if (e.reserve !== undefined && !(Number.isSafeInteger(e.reserve) && e.reserve >= 0)) return fail(`${where}: "reserve" must be a non-negative integer`);
    if (e.idleSeconds !== undefined && !(typeof e.idleSeconds === 'number' && Number.isFinite(e.idleSeconds) && e.idleSeconds > 0))
      return fail(`${where}: "idleSeconds" must be a positive number`);
    providers.set(name, { slots: e.slots, reserve: e.reserve ?? 0, idleSeconds: e.idleSeconds ?? DEFAULT_IDLE_SECONDS });
  }
  return { path, providers };
}

// The same server under two provider names shares one folder: the key is the normalized base URL.
export function endpointId(model) {
  const raw = typeof model?.baseUrl === 'string' && model.baseUrl.trim() ? model.baseUrl.trim() : `provider:${model?.provider}`;
  if (!/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, '');
  try { const u = new URL(raw); return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`; } catch { return raw.replace(/\/+$/, ''); }
}

// The number of sessions that a llama.cpp-compatible server reports: the length of GET /slots, else /props total_slots.
export async function discoverSlots(baseUrl, { fetch: fetchImpl = globalThis.fetch, timeoutMs = TIMING.discoveryTimeoutMs } = {}) {
  const base = String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/, '');
  const probes = [['/slots', (j) => (Array.isArray(j) ? j.length : null)], ['/props', (j) => j?.total_slots]];
  for (const [path, count] of probes) {
    try {
      const res = await fetchImpl(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) continue;
      const n = count(await res.json());
      if (Number.isSafeInteger(n) && n >= 1) return n;
    } catch { /* the next probe */ }
  }
  throw new Error(`no session count at ${base}/slots or ${base}/props`);
}

const abortError = () => Object.assign(new Error('The wait for an endpoint slot was aborted.'), { name: 'AbortError' });
const sleep = (ms, signal) => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

export function createSlotManager({ root, config, fetch: fetchImpl = globalThis.fetch, timing = {} } = {}) {
  const t = { ...TIMING, ...timing };
  const providers = config?.providers ?? new Map();
  const leases = new Map(); // `${dir}\0${conversation}` -> { dir, file, token, conversation, inFlight, lastUsed, idleMs }
  const waiting = new Set(); // wait files of this process
  const counts = new Map(); // endpoint id -> { slots, at } or { error, at }
  const warned = new Set();
  let timer = null;

  const endpoint = (model) => {
    const entry = model && providers.get(model.provider);
    if (!entry) return null;
    const id = endpointId(model);
    return { id, entry, dir: join(root, createHash('sha256').update(id).digest('hex').slice(0, 16)), baseUrl: model.baseUrl };
  };
  const fresh = (path) => { try { return Date.now() - statSync(path).mtimeMs < t.staleMs; } catch { return false; } };
  const touch = (path) => { try { const now = new Date(); utimesSync(path, now, now); return true; } catch { return false; } };
  const owns = (lease) => { try { return JSON.parse(readFileSync(lease.file, 'utf8')).token === lease.token; } catch { return false; } };
  // A stale file is renamed first, so two processes never both remove it and one of them a new holder's file. A file that
  // became fresh in between (its holder came back) is put back.
  function reclaim(path) {
    const tomb = `${path}.stale-${randomUUID()}`;
    try { renameSync(path, tomb); } catch { return; }
    try { if (fresh(tomb)) linkSync(tomb, path); } catch { /* a new holder took the name: the old one lost it */ }
    try { unlinkSync(tomb); } catch { /* gone */ }
  }
  function scan(dir) {
    const held = new Set(), queue = [];
    let names = [];
    try { names = readdirSync(dir); } catch { return { held, queue }; }
    for (const name of names) {
      const path = join(dir, name);
      const slot = /^slot-(\d+)$/.exec(name);
      if (!slot && !name.startsWith('wait-')) continue;
      if (!fresh(path)) { reclaim(path); continue; }
      if (slot) held.add(Number(slot[1])); else queue.push(name);
    }
    queue.sort();
    return { held, queue };
  }
  async function capacity(ep, onWarn) {
    const { entry } = ep;
    const usable = (n) => Math.max(1, n - entry.reserve);
    if (entry.slots !== 'auto') return usable(entry.slots);
    const known = counts.get(ep.id);
    if (known && Date.now() - known.at < (known.slots ? t.discoveryTtlMs : t.discoveryRetryMs)) return known.slots ? usable(known.slots) : null;
    try {
      const slots = await discoverSlots(ep.baseUrl, { fetch: fetchImpl, timeoutMs: t.discoveryTimeoutMs });
      counts.set(ep.id, { slots, at: Date.now() });
      warned.delete(ep.id);
      return usable(slots);
    } catch (error) {
      // A server that does not report its sessions keeps the last count it reported. Without any, requests go unlimited.
      if (known?.slots) return usable(known.slots);
      counts.set(ep.id, { error: error.message, at: Date.now() });
      if (!warned.has(ep.id)) { warned.add(ep.id); onWarn?.(`Mina cannot read the session count of ${ep.id} (${error.message}), so its requests are not limited. Set "slots" to a number in ${config?.path ?? 'slots.json'}.`); }
      return null;
    }
  }
  function drop(key, lease) {
    leases.delete(key);
    if (owns(lease)) { try { unlinkSync(lease.file); } catch { /* gone */ } }
  }
  function tick() {
    const idle = new Map();
    for (const [key, lease] of leases) {
      if (!owns(lease)) { leases.delete(key); continue; }
      touch(lease.file);
      if (lease.inFlight === 0 && Date.now() - lease.lastUsed >= lease.idleMs) idle.set(key, lease);
    }
    for (const path of waiting) touch(path);
    // An idle holder gives its slot up only when another conversation waits for one.
    const waits = new Map();
    for (const [key, lease] of idle) {
      if (!waits.has(lease.dir)) waits.set(lease.dir, scan(lease.dir).queue.length > 0);
      if (waits.get(lease.dir)) drop(key, lease);
    }
    if (!leases.size && !waiting.size) stop();
  }
  const start = () => { if (!timer) { timer = setInterval(tick, t.heartbeatMs); timer.unref?.(); } };
  const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
  const exitHandler = () => { for (const [key, lease] of leases) drop(key, lease); for (const path of waiting) { try { unlinkSync(path); } catch { /* gone */ } } };
  process.on('exit', exitHandler);

  return {
    path: config?.path,
    error: config?.error,
    providers: [...providers.keys()],
    limited: (model) => !!endpoint(model),
    // Resolves true when `conversation` holds a slot of the model's endpoint, false when the endpoint is not limited (or its
    // session count is unknown). `onWait({ used, slots, ahead })` reports the queue while it waits, and `onWait(null)` at the end.
    // A conversation that already holds the slot does not wait. Each true result needs a later done().
    async acquire(model, conversation, { signal, onWait, onWarn } = {}) {
      const ep = endpoint(model);
      if (!ep) return false;
      const key = `${ep.dir}\0${conversation}`;
      const held = leases.get(key);
      if (held && owns(held)) { held.inFlight++; held.lastUsed = Date.now(); return true; }
      if (held) leases.delete(key);
      if (signal?.aborted) throw abortError();
      const slots = await capacity(ep, onWarn);
      if (!slots) return false;
      mkdirSync(ep.dir, { recursive: true, mode: 0o700 });
      const token = randomUUID();
      const body = JSON.stringify({ token, conversation: String(conversation), pid: process.pid, endpoint: ep.id });
      const wait = join(ep.dir, `wait-${String(Date.now()).padStart(15, '0')}-${token}`);
      writeFileSync(wait, body, { flag: 'wx', mode: 0o600 });
      waiting.add(wait);
      start();
      let shown = '';
      try {
        for (;;) {
          if (signal?.aborted) throw abortError();
          const s = scan(ep.dir);
          let ahead = s.queue.indexOf(basename(wait));
          // Another process removed this wait file as stale (this one was suspended): enter the queue again.
          if (ahead < 0) { writeFileSync(wait, body, { mode: 0o600 }); continue; }
          if (ahead < slots - s.held.size) {
            for (let k = 0; k < slots; k++) {
              if (s.held.has(k)) continue;
              const file = join(ep.dir, `slot-${k}`);
              try { writeFileSync(file, body, { flag: 'wx', mode: 0o600 }); }
              catch (error) { if (error.code === 'EEXIST') continue; throw error; }
              leases.set(key, { dir: ep.dir, file, token, conversation, inFlight: 1, lastUsed: Date.now(), idleMs: ep.entry.idleSeconds * 1000 });
              return true;
            }
          }
          const status = { used: Math.min(s.held.size, slots), slots, ahead };
          const text = JSON.stringify(status);
          if (text !== shown) { shown = text; onWait?.(status); }
          await sleep(t.pollMs, signal);
        }
      } finally {
        waiting.delete(wait);
        try { unlinkSync(wait); } catch { /* gone */ }
        if (shown) onWait?.(null);
      }
    },
    // The request that acquire() admitted has ended. The slot stays with the conversation until it is idle and someone waits.
    done(model, conversation) {
      const ep = endpoint(model);
      const lease = ep && leases.get(`${ep.dir}\0${conversation}`);
      if (lease) { lease.inFlight = Math.max(0, lease.inFlight - 1); lease.lastUsed = Date.now(); }
    },
    // The conversation has ended (a child finished, a session closed): its slots are free now.
    release(conversation) {
      for (const [key, lease] of leases) if (lease.conversation === conversation) drop(key, lease);
      if (!leases.size && !waiting.size) stop();
    },
    held: (conversation) => [...leases.values()].filter((l) => l.conversation === conversation && owns(l)).map((l) => basename(l.file)),
    tick,
    close() { exitHandler(); stop(); process.off('exit', exitHandler); },
  };
}

// The one manager of this process, for the parent session (extensions/slots) and its children (extensions/delegates).
export function sharedSlots(env = process.env, home = homedir()) {
  const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(home, '.pi', 'agent');
  const root = join(agentDir, 'mina-slots');
  const path = slotsConfigPath(env, home);
  const current = globalThis[KEY];
  if (current && current.root === root && current.path === path) return current.manager;
  current?.manager.close();
  const manager = createSlotManager({ root, config: readSlotsConfig(env, home) });
  globalThis[KEY] = { root, path, manager };
  return manager;
}

// One line for the user: "waiting for a slot of boltzmann: 8 of 8 in use, 2 ahead".
export const describeWait = (provider, s) => `waiting for a slot of ${provider}: ${s.used} of ${s.slots} in use${s.ahead ? `, ${s.ahead} ahead` : ''}`;

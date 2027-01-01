// A source update does not reload the running host broker (mina-hostd). At each start, the launcher compares the code
// that the broker loaded (ping: code) with the files in this Mina's host/ folder. An old broker that holds nothing in
// memory (ping: busy) is restarted through its systemd unit. Otherwise Mina asks in a terminal, or gives a note that
// the session shows. docs/host-profile.md, "Updates of the broker and the client".
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { request as hostRequest } from '../extensions/host/index.js';

export const BROKER_UNIT = 'mina-hostd.service';
const RESTART = `systemctl --user restart ${BROKER_UNIT.replace(/\.service$/, '')}`;
const MODULE = /^[A-Za-z0-9_]+\.py$/;
const real = (p) => { try { return realpathSync(p); } catch { return p; } };

// The digest of the broker (host/hostd.py code_identity): SHA-256 over the lines "<name> <sha256>" in name order.
const fileSha = (hostDir, name) => {
  if (!MODULE.test(name)) return null;
  try { return createHash('sha256').update(readFileSync(join(hostDir, name))).digest('hex'); } catch { return null; }
};
export function codeDigest(hostDir, names) {
  const files = {}, missing = [];
  for (const name of [...names].sort()) {
    const sha = fileSha(hostDir, name);
    if (sha) files[name] = sha; else missing.push(name);
  }
  return { digest: createHash('sha256').update(Object.entries(files).map(([n, h]) => `${n} ${h}\n`).join('')).digest('hex'), missing, files };
}

// null: no answer (openHostSession reports it). Else { stale, known, busy, pid, startedAt, reason } or { foreign }.
export async function checkBroker(socket, { hostDir, request = hostRequest } = {}) {
  const out = await request(socket, { op: 'ping' }, { timeoutMs: 3000 }).catch(() => null);
  if (!out?.ok) return null;
  const r = out.result ?? {};
  if (!r.code?.files || typeof r.code.digest !== 'string') {
    return { stale: true, known: false, pid: r.pid, startedAt: r.started_at ?? null, reason: 'it predates the code check' };
  }
  if (r.dir && real(r.dir) !== real(hostDir)) return { stale: false, foreign: r.dir, pid: r.pid };
  const names = Object.keys(r.code.files);
  const { digest, missing, files } = codeDigest(hostDir, names);
  const changed = names.filter((n) => files[n] && files[n] !== r.code.files[n]);
  const stale = digest !== r.code.digest;
  return { stale, known: true, busy: r.busy, pid: r.pid, startedAt: r.started_at ?? null,
    ...(stale ? { reason: [...changed.map((n) => `${n} changed`), ...missing.map((n) => `${n} is missing`)].join(', ') || 'its code differs' } : {}) };
}

export function brokerDecision(check, { interactive, managed }) {
  if (!check) return 'none';
  if (check.foreign) return 'warn';
  if (!check.stale) return 'none';
  if (!managed) return 'warn';
  if (check.known && check.busy && Object.values(check.busy).every((n) => n === 0)) return 'restart';
  return interactive ? 'ask' : 'warn';
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export function busyText(busy) {
  if (!busy) return 'Mina cannot tell what depends on it: this broker predates the check';
  return [busy.reservations && `${plural(busy.reservations, 'reservation')} (their locks are released)`,
    busy.approvals && plural(busy.approvals, 'open approval request'),
    busy.requests && plural(busy.requests, 'change in progress', 'changes in progress'),
    busy.budget_sessions && `${plural(busy.budget_sessions, 'session')} whose budgeted launches a new broker blocks`].filter(Boolean).join(', ');
}

// Linux: the broker process runs in the user unit mina-hostd.service. macOS: Mina does not restart it (not tested there).
export function brokerManaged(pid, { read = (p) => readFileSync(p, 'utf8'), platform = process.platform } = {}) {
  if (platform !== 'linux' || !Number.isInteger(pid)) return false;
  try { return read(`/proc/${pid}/cgroup`).split('\n').some((l) => l.endsWith(`/${BROKER_UNIT}`)); } catch { return false; }
}

export async function restartBroker(socket, { run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000 }),
  request = hostRequest, current, waitMs = 15_000, stepMs = 200 } = {}) {
  const r = run('systemctl', ['--user', 'restart', BROKER_UNIT]);
  if (r.status !== 0) return { ok: false, error: `systemctl --user restart ${BROKER_UNIT} failed: ${String(r.stderr ?? r.error?.message ?? '').trim()}` };
  for (const end = Date.now() + waitMs; Date.now() < end; await delay(stepMs)) {
    const out = await request(socket, { op: 'ping' }, { timeoutMs: 2000 }).catch(() => null);
    if (out?.ok && current(out.result)) return { ok: true, pid: out.result.pid };
  }
  return { ok: false, error: `the broker did not answer with the new code within ${Math.round(waitMs / 1000)} seconds` };
}

// Returns null, or a note for the session (MINA_HOST_STALE). Writes its messages to the terminal (stderr).
export async function refreshBroker({ socket, hostDir, interactive, question, write = (s) => process.stderr.write(s),
  check = () => checkBroker(socket, { hostDir }), managed = brokerManaged,
  restart = () => restartBroker(socket, { current: (r) => typeof r?.code?.digest === 'string' && r.code.digest === codeDigest(hostDir, Object.keys(r.code.files ?? {})).digest }) } = {}) {
  const c = await check();
  const isManaged = !!c?.stale && managed(c.pid);
  const decision = brokerDecision(c, { interactive, managed: isManaged });
  if (decision === 'none') return null;
  if (c.foreign) return `The host broker runs the code of another checkout (${c.foreign}), not of this Mina. Restart it from this checkout to use this code.`;
  const since = c.startedAt ? ` (running since ${c.startedAt})` : '';
  const old = `The host broker runs older code than this Mina${since}: ${c.reason}.`;
  if (decision === 'warn' && !isManaged) return `${old} Mina restarts it only when it runs as the systemd user unit mina-hostd (Linux). Restart it yourself at a safe point.`;
  if (decision === 'ask') {
    write(`mina: ${old}\n  A restart now drops: ${busyText(c.busy)}.\n`);
    if (!/^y/i.test(String(await question(`  Restart it now (${RESTART})? [y/N]: `)).trim())) {
      return `${old} You chose not to restart it. Restart it at a safe point: ${RESTART}`;
    }
  }
  if (decision === 'warn') return `${old} A restart now drops: ${busyText(c.busy)}. Restart it at a safe point: ${RESTART}`;
  const r = await restart();
  if (!r.ok) return `${old} Mina could not restart it: ${r.error}. Restart it yourself: ${RESTART}`;
  write(`mina: restarted the host broker: it ran older code${decision === 'restart' ? ', and nothing depended on it' : ''}.\n`);
  return null;
}

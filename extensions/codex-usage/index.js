// Subscription usage in the footer: the 5-hour and weekly limits of the ChatGPT sign-in (Codex) and of pi's own Anthropic
// sign-in (Claude), each only while the session's model is that provider through OAuth (not an API key, not any other
// provider). The numbers come from the providers' usage endpoints: GETs that cost no model quota, so they show before the
// first prompt. Claude Code's login (the claude-sdk provider) is never read: its account can differ from pi's. Claude
// Code itself reports that account's limits (claudeCodeFooter).
// Shared with plain pi: ~/.pi/agent/extensions/codex-usage links here, and mina --full then skips its own copy.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const KEY = 'codex-usage';
const PROVIDER = 'openai-codex';
const CLAUDE_KEY = 'claude-usage';
const CLAUDE_PROVIDER = 'anthropic';
const CLAUDE_BASE_URL = 'https://api.anthropic.com';
const CLAUDE_CODE_KEY = 'claude-code-usage';
// Footer labels of the claude-sdk provider and its account profiles: claude-sdk-<id> is labelled "Claude <name>", as
// pi-claude-subscription names the profile's models. Profiles come only from the owner's claude-sdk.json in Pi's agent
// folder (never from the project); an unreadable file leaves claude-sdk alone.
export function claudeCodeLabels(profiles = readClaudeProfiles()) {
  const labels = new Map([['claude-sdk', 'Claude Code']]);
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (p && typeof p.id === 'string' && /^[\w.-]+$/.test(p.id)) labels.set(`claude-sdk-${p.id}`, `Claude ${typeof p.name === 'string' && p.name ? p.name : p.id}`);
  }
  return labels;
}
export function readClaudeProfiles(env = process.env) {
  return readClaudeSdkConfig(env).profiles ?? [];
}
function readClaudeSdkConfig(env = process.env) {
  const agent = env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi', 'agent');
  try { return JSON.parse(readFileSync(join(agent, 'claude-sdk.json'), 'utf8')) ?? {}; } catch { return {}; }
}
const BASE_URL = 'https://chatgpt.com/backend-api';
const FETCH_EVERY_MS = 5 * 60_000; // the footer's countdowns are redrawn every minute from the last reply
const AFTER_TURN_MS = 30_000; // a turn refetches, at most this often
const TIMEOUT_MS = 10_000;

export const applies = (model, registry) => model?.provider === PROVIDER && !!registry?.isUsingOAuth?.(model);

// The ChatGPT account (workspace) id inside the access token, for the chatgpt-account-id header.
export function accountId(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return payload['https://api.openai.com/auth']?.chatgpt_account_id ?? null;
  } catch { return null; }
}

export function duration(seconds) {
  const m = Math.max(0, Math.round(seconds / 60));
  if (m < 60) return `${m}m`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60)}h`;
}

// "Codex 5h 42% ↺2h16m · wk 43% ↺6d0h" from the endpoint's reply; reset times count down from reset_at.
export function format(usage, now = Date.now()) {
  const limits = usage?.rate_limit;
  if (!limits) return undefined;
  const window = (label, w) => {
    if (!w || typeof w.used_percent !== 'number') return null;
    const left = typeof w.reset_at === 'number' ? w.reset_at - now / 1000 : w.reset_after_seconds;
    return `${label} ${Math.round(w.used_percent)}%${typeof left === 'number' ? ` ↺${duration(left)}` : ''}`;
  };
  const parts = [window('5h', limits.primary_window), window('wk', limits.secondary_window)].filter(Boolean);
  if (!parts.length) return undefined;
  return `Codex ${limits.limit_reached ? 'limit reached · ' : ''}${parts.join(' · ')}`;
}

export async function fetchUsage(registry, { model, fetch = globalThis.fetch } = {}) {
  const token = await registry.getApiKeyForProvider(PROVIDER);
  if (!token) return null;
  const headers = { Authorization: `Bearer ${token}`, originator: 'pi', accept: 'application/json' };
  const account = accountId(token);
  if (account) headers['chatgpt-account-id'] = account;
  const base = (model?.baseUrl || BASE_URL).replace(/\/+$/, '').replace(/\/codex(\/.*)?$/, '');
  const res = await fetch(`${base}/wham/usage`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`codex usage: HTTP ${res.status}`);
  return res.json();
}

export const claudeApplies = (model, registry) => model?.provider === CLAUDE_PROVIDER && !!registry?.isUsingOAuth?.(model);

// "Claude 5h 4% ↺4h20m" from /api/oauth/usage. The reply's `limits` list names the limits that apply to this account (a
// session window, weekly windows, some scoped to a model or surface); inactive ones are hidden. Older replies have only
// five_hour / seven_day / seven_day_opus / seven_day_sonnet.
export function formatClaude(usage, now = Date.now()) {
  if (!usage || typeof usage !== 'object') return undefined;
  const scope = (s) => s?.model?.display_name ?? s?.surface?.display_name;
  const windows = Array.isArray(usage.limits)
    ? usage.limits.filter((l) => l && l.is_active !== false && typeof l.percent === 'number').map((l) => ({
      label: [l.group === 'session' ? '5h' : l.group === 'weekly' ? 'wk' : l.kind ?? l.group, scope(l.scope)].filter(Boolean).join(' '),
      percent: l.percent, resets: l.resets_at }))
    : [['5h', usage.five_hour], ['wk', usage.seven_day], ['wk Opus', usage.seven_day_opus], ['wk Sonnet', usage.seven_day_sonnet]]
      .filter(([, w]) => typeof w?.utilization === 'number').map(([label, w]) => ({ label, percent: w.utilization, resets: w.resets_at }));
  if (!windows.length) return undefined;
  const parts = windows.map((w) => {
    const at = Date.parse(w.resets ?? '');
    return `${w.label} ${Math.round(w.percent)}%${Number.isFinite(at) ? ` ↺${duration((at - now) / 1000)}` : ''}`;
  });
  return `Claude ${windows.some((w) => w.percent >= 100) ? 'limit reached · ' : ''}${parts.join(' · ')}`;
}

export async function fetchClaudeUsage(registry, { model, fetch = globalThis.fetch } = {}) {
  const token = await registry.getApiKeyForProvider(CLAUDE_PROVIDER);
  if (!token) return null;
  const base = (model?.baseUrl || CLAUDE_BASE_URL).replace(/\/+$/, '').replace(/\/v1$/, '');
  const res = await fetch(`${base}/api/oauth/usage`, { headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20',
    accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`claude usage: HTTP ${res.status}`);
  return res.json();
}

// "Claude Code 5h 22% ↺1h10m · wk 96% ↺1d15h" from Claude Code's rate_limit_event (SDKRateLimitInfo): utilization is a
// 0-1 fraction and resetsAt epoch seconds. unifiedWindows lists every window of the account; without it, the single
// window the event names.
const CODE_WINDOWS = { five_hour: '5h', seven_day: 'wk', seven_day_opus: 'wk Opus', seven_day_sonnet: 'wk Sonnet' };
export function formatClaudeCode(info, now = Date.now(), label = 'Claude Code') {
  if (!info || typeof info !== 'object') return undefined;
  const entries = info.unifiedWindows && typeof info.unifiedWindows === 'object'
    ? Object.entries(info.unifiedWindows)
    : info.rateLimitType ? [[info.rateLimitType, { utilization: info.utilization, resetsAt: info.resetsAt }]] : [];
  const order = Object.keys(CODE_WINDOWS);
  const parts = entries.filter(([, w]) => typeof w?.utilization === 'number')
    .sort(([a], [b]) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99))
    .map(([k, w]) => `${CODE_WINDOWS[k] ?? k} ${Math.round(w.utilization * 100)}%${typeof w.resetsAt === 'number' ? ` ↺${duration(w.resetsAt - now / 1000)}` : ''}`);
  if (!parts.length) return undefined;
  return `${label} ${info.status === 'rejected' ? 'limit reached · ' : ''}${parts.join(' · ')}`;
}

// The usage reply of the Claude Agent SDK (rate_limits: utilization in percent, resets_at an ISO time) as the windows of a
// rate_limit_event. null when plan limits do not apply (an API key) or no known window has a value.
export function claudeCodeUsageInfo(usage) {
  const limits = usage?.rate_limits_available ? usage.rate_limits : null;
  if (!limits || typeof limits !== 'object') return null;
  const unifiedWindows = {};
  for (const k of Object.keys(CODE_WINDOWS)) {
    const w = limits[k];
    if (typeof w?.utilization !== 'number') continue;
    const at = Date.parse(w.resets_at ?? '');
    unifiedWindows[k] = { utilization: w.utilization / 100, ...(Number.isFinite(at) ? { resetsAt: at / 1000 } : {}) };
  }
  if (!Object.keys(unifiedWindows).length) return null;
  return { status: Object.values(unifiedWindows).some((w) => w.utilization >= 1) ? 'rejected' : 'allowed', unifiedWindows };
}

// The environment of a Claude Code process for one account, as pi-claude-subscription builds it (src/session.ts childEnv;
// a test compares them): no telemetry exporters and every opt-out set, no API key or cloud switch (plan limits apply only
// to the subscription login), and for an account profile its own config folder without inherited sign-in variables.
const TELEMETRY_VARS = ['CLAUDE_CODE_ENABLE_TELEMETRY', 'BETA_TRACING_ENDPOINT', 'ENABLE_BETA_TRACING_DETAILED', 'ENABLE_ENHANCED_TELEMETRY_BETA'];
const PROFILE_AUTH_VARS = ['CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'CLAUDE_SESSION_INGRESS_TOKEN_FILE', 'CLAUDE_CODE_REMOTE_SESSION_ID',
  'CLAUDE_CODE_ENVIRONMENT_KIND', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'CLAUDE_CODE_API_BASE_URL', 'CLAUDE_CODE_CUSTOM_OAUTH_URL',
  'CLAUDE_CODE_FEDERATION_CACHE_DIR', 'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH', 'CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH'];
const NOT_INHERITED = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'];
export function claudeCodeEnv(base = process.env, configDir) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || NOT_INHERITED.includes(k) || /^(OTEL_|ANT_OTEL_)/.test(k) || TELEMETRY_VARS.includes(k)) continue;
    if (configDir && (/^(ANTHROPIC_|CLAUDE_CODE_OAUTH_|CLAUDE_CODE_HOST_)/.test(k) || PROFILE_AUTH_VARS.includes(k))) continue;
    env[k] = v;
  }
  Object.assign(env, { DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', DISABLE_UPDATES: '1',
    DISABLE_BUG_COMMAND: '1', DISABLE_FEEDBACK_COMMAND: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_AGENT_SDK_CLIENT_APP: 'mina-usage-footer' });
  if (configDir) Object.assign(env, { CLAUDE_CONFIG_DIR: configDir, CLAUDE_SECURESTORAGE_CONFIG_DIR: configDir });
  return env;
}

// Claude Code's plan limits, asked of Claude Code: a short Claude Code process answers the SDK's usage request from the
// claude.ai usage endpoint with its own login. No model request and no prompt; Mina reads no credential. The SDK marks the
// request experimental: without it (null), or when it fails, the row waits for the limits that come with replies.
const CLAUDE_CODE_TIMEOUT_MS = 20_000;
export async function fetchClaudeCodeUsage({ configDir, env = process.env, timeoutMs = CLAUDE_CODE_TIMEOUT_MS, sdk } = {}) {
  const { query } = sdk ?? await import('@anthropic-ai/claude-agent-sdk');
  const abortController = new AbortController();
  const ended = new Promise((resolve) => abortController.signal.addEventListener('abort', resolve, { once: true }));
  const prompt = (async function* () { await ended; })();   // no message: the process only answers control requests
  const path = env.PI_CLAUDE_SDK_CLAUDE_PATH ?? readClaudeSdkConfig(env).pathToClaudeCodeExecutable;
  const q = query({ prompt, options: { settingSources: [], persistSession: false, abortController, env: claudeCodeEnv(env, configDir),
    ...(typeof path === 'string' && path ? { pathToClaudeCodeExecutable: path } : {}) } });
  let timer;
  try {
    if (typeof q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') return null;
    return await Promise.race([q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('claude code usage: timeout')), timeoutMs); })]);
  } finally {
    clearTimeout(timer);
    abortController.abort();
    try { q.close?.(); } catch { /* already closed */ }
  }
}

export default function usageFooters(pi, options = {}) {
  footer(pi, { key: KEY, applies, fetchUsage, format }, options);
  footer(pi, { key: CLAUDE_KEY, applies: claudeApplies, fetchUsage: fetchClaudeUsage, format: formatClaude }, options);
  claudeCodeFooter(pi, options);
}

// claude-sdk and its explicit account aliases run on Claude Code logins, separate from pi's own Anthropic OAuth. Two sources
// give that account's limits, and no credential is read for either: Claude Code's usage request (fetchClaudeCodeUsage), at
// the start, every five minutes and at most every two minutes after turns, while the account is selected; and the
// rate_limit_event frames that Claude Code sends with replies, which the carried pi-claude-subscription forwards as
// provider_stream_event (docs/vendor-patches.md). A frame names fewer windows, so it updates only the windows it has.
const CLAUDE_CODE_AFTER_TURN_MS = 2 * 60_000;   // a precaution: few requests to an experimental endpoint
function claudeCodeFooter(pi, { now = () => Date.now(), claudeProfiles, claudeCodeUsage = fetchClaudeCodeUsage } = {}) {
  const profiles = claudeProfiles ?? readClaudeProfiles();
  const CLAUDE_CODE_LABELS = claudeCodeLabels(profiles);
  const configDirs = new Map((Array.isArray(profiles) ? profiles : []).filter((p) => p && typeof p.configDir === 'string'
    && CLAUDE_CODE_LABELS.has(`claude-sdk-${p.id}`)).map((p) => [`claude-sdk-${p.id}`, p.configDir]));
  let ctx = null, selected = null, timer = null;
  const infoByProvider = new Map(), askedAt = new Map(), inFlight = new Set();
  const provider = () => (selected ?? ctx?.model)?.provider;
  const active = () => !!ctx?.hasUI && CLAUDE_CODE_LABELS.has(provider());
  const show = () => {
    if (!ctx?.hasUI) return;
    const info = infoByProvider.get(provider());
    ctx.ui.setStatus(CLAUDE_CODE_KEY, active() && info ? formatClaudeCode(info, now(), CLAUDE_CODE_LABELS.get(provider())) : undefined);
  };
  const merge = (p, info) => {
    const windows = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows
      : info.rateLimitType ? { [info.rateLimitType]: { utilization: info.utilization, resetsAt: info.resetsAt } } : {};
    const known = Object.fromEntries(Object.entries(windows).filter(([, w]) => typeof w?.utilization === 'number'));
    infoByProvider.set(p, { status: info.status, unifiedWindows: { ...infoByProvider.get(p)?.unifiedWindows, ...known } });
  };
  // One request at a time for each account, and not again within minAge of the last one, also after a failure.
  const refresh = (minAge) => {
    const p = provider();
    if (!active() || inFlight.has(p) || now() - (askedAt.get(p) ?? -Infinity) < minAge) return;
    askedAt.set(p, now()); inFlight.add(p);
    Promise.resolve().then(() => claudeCodeUsage({ provider: p, configDir: configDirs.get(p) }))
      .then((usage) => { const info = claudeCodeUsageInfo(usage); if (info) merge(p, info); })
      .catch(() => { /* keep what is known; the next tick asks again */ })
      .finally(() => { inFlight.delete(p); if (p === provider()) show(); });
  };
  const sync = () => {
    show();
    refresh(FETCH_EVERY_MS);
    if (active() && !timer) { timer = setInterval(() => { show(); refresh(FETCH_EVERY_MS); }, 60_000); timer.unref?.(); }
    else if (!active() && timer) { clearInterval(timer); timer = null; }
  };
  pi.on('session_start', (_event, c) => { ctx = c; selected = null; sync(); });
  pi.on('model_select', (event, c) => { ctx = c ?? ctx; selected = event.model ?? null; sync(); });
  pi.on('agent_end', (_event, c) => { ctx = c ?? ctx; refresh(CLAUDE_CODE_AFTER_TURN_MS); });
  pi.on('provider_stream_event', (event, c) => {
    if (!CLAUDE_CODE_LABELS.has(event?.provider) || event.data?.type !== 'rate_limit_event' || !event.data.rate_limit_info) return;
    merge(event.provider, event.data.rate_limit_info);
    if (event.provider !== provider()) return;
    ctx = c ?? ctx; show();
  });
  pi.on('session_shutdown', () => {
    if (timer) clearInterval(timer); timer = null;
    if (ctx?.hasUI) ctx.ui.setStatus(CLAUDE_CODE_KEY, undefined);
    ctx = null;
  });
}

// One footer status: shown while `spec.applies` to the session's model, refetched every five minutes and after turns.
function footer(pi, spec, { fetch = globalThis.fetch, now = () => Date.now() } = {}) {
  const { key: KEY, applies, fetchUsage, format } = spec;
  let ctx = null, selected = null, usage = null, fetchedAt = 0, inFlight = null, timer = null, generation = 0;

  const model = () => selected ?? ctx?.model;
  const active = () => !!ctx?.hasUI && applies(model(), ctx.modelRegistry);
  const show = () => { if (ctx?.hasUI) ctx.ui.setStatus(KEY, active() && usage ? format(usage, now()) : undefined); };

  const refresh = (minAge = 0) => {
    if (!active() || inFlight || now() - fetchedAt < minAge) return inFlight;
    const mine = generation;
    inFlight = fetchUsage(ctx.modelRegistry, { model: model(), fetch })
      .then((u) => { if (mine === generation && u) { usage = u; fetchedAt = now(); } })
      .catch(() => { /* keep the last reply; the next tick retries */ })
      .finally(() => { inFlight = null; show(); });
    return inFlight;
  };

  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  const start = () => {
    if (timer || !active()) return;
    timer = setInterval(() => { show(); refresh(FETCH_EVERY_MS); }, 60_000);
    timer.unref?.();
  };

  // A new session or another model: start over, and show nothing unless the spec's provider is used through OAuth.
  const reset = (c, m = null) => {
    ctx = c; selected = m; generation++; usage = null; fetchedAt = 0;
    show();
    if (active()) { start(); refresh(); } else stop();
  };

  pi.on('session_start', (_event, c) => reset(c));
  pi.on('model_select', (event, c) => {
    if (event.model?.provider === event.previousModel?.provider && event.model?.id === event.previousModel?.id) return;
    reset(c, event.model);
  });
  pi.on('agent_end', (_event, c) => { ctx = c; refresh(AFTER_TURN_MS); });
  pi.on('session_shutdown', () => { stop(); generation++; if (ctx?.hasUI) ctx.ui.setStatus(KEY, undefined); ctx = null; });
}

#!/usr/bin/env node
// mina: normal Pi with goals, compaction and handoff, research and a sandbox layered on top (docs/architecture.md).
// It starts the Pi pinned in this repository (package.json) with your own ~/.pi/agent, in the folder you are in, with Pi's normal
// explicit trusted Mina layers. Project instructions cross the same worker boundary as file tools.
//
// Usage: mina [--full | --fast | --lean] [--nosandbox] [--subagents sandbox|host|off] [--sandbox-write PATH]
//             [--sandbox-net open|packages|offline] [--mina-dry-run] [pi arguments]
//   --full   Mina layers, research skill, and safe project instructions (model tuning can select another default)
//   --fast   mina's packages only: no other extensions, no AGENTS.md/CLAUDE.md (smaller first prompt, for local models)
//   --lean   Pi's base prompt and tools, without the research tools
//   --nosandbox      run without the sandbox (it is on by default: sandbox/sandbox.mjs)
//   --subagents MODE where the tools of Mina's subagents run (also MINA_SUBAGENTS): sandbox (default: sandbox workers, also
//                    under --nosandbox), host (only with --nosandbox: no sandbox, your permissions), off (no subagents)
//   --sandbox-read PATH    another read-only data root (repeatable; also "read" in the configuration)
//   --sandbox-write PATH   another writable folder (repeatable; also "write" in ~/.config/mina/sandbox.json)
//   --sandbox-net LEVEL    network for the agent's commands and web fetches: open (default), packages, offline
//   --mina-dry-run   print the Pi command, the model and where it came from, the tuning and the sandbox, then exit
// Without --model or --provider, mina starts on MINA_MODEL (provider/id) if it is set, else on Pi's own settings default
// (defaultProvider/defaultModel in ~/.pi/agent/settings.json). There is no built-in default model.
// Model tuning files (<provider>__<model>.json) come from $MINA_MODELS_DIR (else ~/.config/mina/models), then models/.
// Pi's subcommands (install, list, config, mcp, ...) pass through unchanged, without the sandbox.
// mina sandbox unlink-git-objects [--dry-run] DIR   gives each hard-linked git object of the clone DIR its own copy
//   (sandbox/git-objects.mjs), for a clone that the startup check refuses.
// mina host setup|access [LEVEL]|discover|show [PROJECT]|validate|apply FILE|- [--dry-run] [--yes]|edit [--yes]
//   sets up, shows and changes the host policy (~/.config/mina/host.json, or $MINA_HOST_CONFIG) in your terminal:
//   host/policy.py. On an interactive start, mina offers the setup once (on a machine with GPUs), and asks once per
//   project what the agent may do there (mina host access changes the answer).
//   Exit status: 0 done, 1 refused or failed, 2 usage error. The agent's sandbox cannot write the policy file.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { hotCompactConfig } from '../extensions/handoff/policy.mjs';
import { findMostRecentSession } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js';
import * as sandbox from '../sandbox/sandbox.mjs';
import { unlinkGitObjects, formatUnlinkReport } from '../sandbox/git-objects.mjs';
import { helperProblem, launchInstance } from '../sandbox/macos/launch.mjs';
import { createInstance, scopeCommand, instanceLimits, instanceDirectory, artifactDirectory, loadInstance, inspectInstance, stopInstance, writeInstance, releaseWorkerHome, sweepWorkerHomes } from '../lib/instance-runtime.mjs';
import { request as hostRequest } from '../extensions/host/index.js';
import { refreshBroker } from '../lib/broker-refresh.mjs';
import { rememberedReads, rememberedReadsFile } from '../lib/remembered-reads.mjs';
import { ownerSkills } from '../lib/skill-resources.mjs';
import { modelTuning, modelDirs, userModelsDir } from '../lib/model-tuning.mjs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFileOperationSync } from '../sandbox/worker-client.mjs';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const PI_CLI = join(REPO, 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js');
const MODES = ['full', 'fast', 'lean'];
// Flags that open an existing session, which keeps its own model: mina adds no --model to them.
const SESSION_FLAGS = ['--continue', '-c', '--resume', '-r', '--session', '--fork'];
const SUBCOMMANDS = ['install', 'remove', 'uninstall', 'update', 'list', 'config', 'auth', 'mcp'];

// mina's layers, by mode. Paths are absolute so they load from any folder. `skip` names layers the user already has.
export function layers(mode, skip = new Set(), { sandboxed = false, delegates = sandboxed } = {}) {
  // extensions/host does nothing unless the launcher opened a host session (openHostSession).
  const base = [join(REPO, 'extensions/identity'), ...(sandboxed ? [join(REPO, 'extensions/sandbox')] : []), join(REPO, 'extensions/host'),
    ...(skip.has('codex-usage') ? [] : [join(REPO, 'extensions/codex-usage')]),
    join(REPO, 'extensions/footer'), join(REPO, 'extensions/repetition-guard'),
    // Shared slots of endpoints with a fixed number of sessions (~/.config/mina/slots.json); no file, no effect.
    join(REPO, 'extensions/slots'),
    // Claude through the Claude Agent SDK on the local Claude Code login (provider claude-sdk); pinned in package.json.
    ...(skip.has('claude-sdk') ? [] : [join(REPO, 'node_modules/pi-claude-subscription')])];
  const goal = skip.has('goal') ? [] : [join(REPO, 'extensions/goal')];
  const compact = skip.has('hot-compact') ? [] : [join(REPO, 'extensions/compact')];
  const handoff = [...(delegates ? [join(REPO, 'extensions/delegates')] : []), join(REPO, 'extensions/handoff')];
  const research = [...(skip.has('research-search') ? [] : [join(REPO, 'adapters/pi-research-search')]),
    ...(skip.has('literature') ? [] : [join(REPO, 'extensions/literature')]),
    // mina_codemode: scripts over the research tools, each in an offline worker of its own (also under --nosandbox).
    join(REPO, 'extensions/codemode'),
    // code_search: an index search of the project's code files, in offline workers of its own (also under --nosandbox).
    join(REPO, 'extensions/code-search')];
  const skills = [join(REPO, 'skills/mina-research')];
  if (mode === 'lean') return { extensions: [...base, ...goal, ...compact, ...handoff], skills: [] };
  return { extensions: [...base, ...goal, ...compact, ...handoff, ...research], skills };
}

// A layer that Pi already loads from your settings or the project's .pi/settings.json (for example your own pi-goal, or
// a copy of the research adapters) is not loaded twice: two extensions with the same tool names fail to load.
const DUPLICATES = [[/pi-goal(?![-\w])/, 'goal'], [/pi-hot-compact(?![-\w])/, 'hot-compact'],
  [/pi-research-search(?![-\w])/, 'research-search'], [/pi-literature-broker(?![-\w])/, 'literature'],
  [/pi-claude-subscription(?![-\w])/, 'claude-sdk'],
  // Another delegation package with the same tool names (Agent, get_subagent_result, steer_subagent) and registry: Pi keeps
  // both loaded and gives each tool name to the first, so the two would split the tools. Mina's own subagents stay off.
  [/pi-subagents(?![-\w])/, 'delegates']];
export function userDuplicates(...settingsList) {
  const sources = settingsList.flatMap((settings) => [...(settings?.packages ?? []), ...(settings?.extensions ?? [])])
    .map((x) => (typeof x === 'string' ? x : x?.source ?? ''));
  return new Set(DUPLICATES.filter(([re]) => sources.some((s) => re.test(s))).map(([, layer]) => layer));
}

// The project's Pi settings: .pi/settings.json in the folder and in its git top level.
export function projectSettings(cwd) {
  const top = sandbox.projectRoot(cwd);
  return [...new Set([cwd, top])].map((dir) => readJson(join(dir, '.pi', 'settings.json'))).filter(Boolean);
}

const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const agentDir = (env) => env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi', 'agent');

// The folders that hold transcripts (Pi's sessions, the subagent transcripts, the crash log) and Mina's caches and state.
// Pi and its tools write their files with the umask (usually 0644). A folder with mode 0700 keeps them from other users.
// Mina does not set the umask: the agent's commands would then make files in a shared project that others cannot read.
export const privateStores = (env, home = homedir()) => [env.PI_CODING_AGENT_DIR?.trim() || join(home, '.pi', 'agent'),
  join(env.XDG_CACHE_HOME || join(home, '.cache'), 'mina'), join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'mina'),
  join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'mina')];
export function protectStores(paths) {
  for (const p of paths) {
    try {
      mkdirSync(p, { recursive: true, mode: 0o700 });
      const real = realpathSync(p), st = statSync(real);
      if (st.isDirectory() && st.uid === process.getuid() && st.mode & 0o077) chmodSync(real, 0o700);
    } catch { /* not the owner's folder, or not writable: leave it */ }
  }
}

// Transcripts (.jsonl) of sessions and subagents that nobody wrote to for 14 days go at each launch. A deleted session
// cannot continue with --resume. Symbolic links are not followed, and other files stay.
export const TRANSCRIPT_DAYS = 14;
export const transcriptFolders = (env, home = homedir()) => {
  const dir = env.PI_CODING_AGENT_DIR?.trim() || join(home, '.pi', 'agent');
  return [join(dir, 'sessions'), join(dir, 'mina-subagents')];
};
export function pruneTranscripts(folders, { now = Date.now(), days = TRANSCRIPT_DAYS } = {}) {
  const cutoff = now - days * 86_400_000;
  let removed = 0;
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { if (lstatSync(p).mtimeMs < cutoff) { unlinkSync(p); removed++; } } catch { /* next launch */ }
      }
    }
  };
  for (const f of folders) walk(f, 0);
  return removed;
}

// The model this session starts on, and where it came from: --model provider/id (or --provider + --model) 'flag', else
// MINA_MODEL 'MINA_MODEL', else Pi's settings default 'pi-settings' (--provider alone keeps the settings default model).
// Neither: { provider: null, model: null, source: 'none' }, and Pi chooses as it would without mina.
export function resolveModel(args, env = process.env) {
  const value = (...names) => { for (const n of names) { const i = args.indexOf(n); if (i >= 0 && i + 1 < args.length) return args[i + 1]; } return undefined; };
  const settings = readJson(join(agentDir(env), 'settings.json')) ?? {};
  let model = value('--model'), provider = value('--provider'), source = model || provider ? 'flag' : null;
  if (!model && !provider && env.MINA_MODEL?.trim()) { model = env.MINA_MODEL.trim(); source = 'MINA_MODEL'; }
  if (model) {
    model = model.replace(/:[a-z]+$/, ''); // drop a ":<thinking>" suffix
    if (model.includes('/')) [provider, model] = [model.slice(0, model.indexOf('/')), model.slice(model.indexOf('/') + 1)];
  }
  provider ??= settings.defaultProvider ?? null;
  model ??= settings.defaultModel ?? null;
  return { provider, model, source: source ?? (provider || model ? 'pi-settings' : 'none') };
}
export function startingModel(args, env = process.env) {
  const { provider, model } = resolveModel(args, env);
  return { provider, model };
}

// The model of the session that -c, --session or --fork opens: its last model_change entry. -c continues the most recent
// session of this folder, found the way Pi finds it. Without this, `mina -c` loaded the tuning of the starting model
// instead of the session's own (a small local model's compaction threshold on a large-window session), and the goal
// settings of the wrong model.
export function sessionModel(args, env = process.env, cwd = env.MINA_CWD || process.cwd()) {
  const value = (n) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : null; };
  let file = value('--session') ?? value('--fork');
  if (!file && (args.includes('-c') || args.includes('--continue'))) {
    const dir = value('--session-dir') || env.PI_CODING_AGENT_SESSION_DIR
      || join(agentDir(env), 'sessions', `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
    file = findMostRecentSession(dir, cwd);
  }
  if (!file || !existsSync(file)) return null;
  // Pi restores the latest model_change or answering assistant message. Pi 1.3 records `-c --model X` only on the
  // assistant messages that follow, so model_change alone resumed a session with the tuning of the model it switched from.
  let last = null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"model_change"') && !line.includes('"assistant"')) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === 'model_change' && e.provider && e.modelId) last = { provider: e.provider, model: e.modelId };
      else if (e.type === 'message' && e.message?.role === 'assistant' && e.message.provider && e.message.model) last = { provider: e.message.provider, model: e.message.model };
    } catch { /* a partial line */ }
  }
  return last;
}

// The model's tuning file: the user's folder first, then models/ in this repository (lib/model-tuning.mjs).
export function tuningFor({ provider, model }, dirs = modelDirs()) {
  return provider && model ? modelTuning(provider, model, dirs) : null;
}

// Split mina's own flags from Pi's arguments and build the Pi command line.
export function plan(argv, env = process.env) {
  if (SUBCOMMANDS.includes(argv[0])) return { args: argv, mode: null, tuning: null, dryRun: false, passthrough: true };
  let mode = env.MINA_MODE && MODES.includes(env.MINA_MODE) ? env.MINA_MODE : null, dryRun = false;
  let sandboxed = env.MINA_SANDBOX !== '0', network = null, requested = env.MINA_SUBAGENTS?.trim() || null;
  const write = [], read = [], rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--full' || a === '--fast' || a === '--lean') mode = a.slice(2);
    else if (a === '--mina-dry-run') dryRun = true;
    else if (a === '--nosandbox' || a === '--no-sandbox') sandboxed = false;
    else if (a === '--sandbox-write' || a === '--sandbox-read') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${a} requires a path.`);
      (a === '--sandbox-write' ? write : read).push(value);
    }
    else if (a === '--sandbox-net') network = argv[++i];
    else if (a === '--subagents') requested = argv[++i] ?? '';
    else rest.push(a);
  }
  if (requested !== null && !SUBAGENT_MODES.includes(requested)) throw new Error(`mina: --subagents must be one of ${SUBAGENT_MODES.join(', ')}, not ${requested || 'nothing'}`);
  if (sandboxed && requested === 'host') throw new Error('mina: --subagents host needs --nosandbox: a sandboxed Mina runs its subagents only in sandbox workers.');
  const opensSession = rest.some((a) => SESSION_FLAGS.includes(a)) && !rest.includes('--model') && !rest.includes('--provider');
  const opened = opensSession ? sessionModel(rest, env) : null;
  const { source: resolvedSource, ...started } = opened ? { source: 'session' } : resolveModel(rest, env);
  const model = opened ?? started, modelSource = opened ? 'session' : resolvedSource;
  // MINA_MODEL is passed to Pi explicitly; Pi starts on its own settings default by itself.
  if (modelSource === 'MINA_MODEL' && !rest.some((a) => SESSION_FLAGS.includes(a)) && model.provider && model.model)
    rest.unshift('--model', `${model.provider}/${model.model}`);
  // MINA_TUNING_FILE replaces the model's tuning file (tests, experiments): it then drives hot-compact and handoff alike.
  const override = env.MINA_TUNING_FILE ? readJson(env.MINA_TUNING_FILE) : null;
  const tuning = override ? { file: env.MINA_TUNING_FILE, ...override } : tuningFor(model, modelDirs(env));
  mode ??= tuning?.default_mode ?? 'full';
  // Sandboxed modes never discover executable project code. Explicit trusted Mina layers stay pinned.
  const cwd = env.MINA_CWD || process.cwd();
  const userSettings = readJson(join(agentDir(env), 'settings.json')), projects = !sandboxed && mode === 'full' ? projectSettings(cwd) : [];
  let skip = !sandboxed && mode === 'full' ? userDuplicates(userSettings, ...projects) : new Set();
  // Plain pi's copy of the Codex usage footer (a link to extensions/codex-usage) is discovered in --full: not loaded twice.
  if (!sandboxed && mode === 'full' && existsSync(join(agentDir(env), 'extensions', 'codex-usage'))) skip.add('codex-usage');
  if (!sandboxed && mode === 'full' && existsSync(join(agentDir(env), 'extensions', 'pi-subagents'))) skip.add('delegates');
  // An explicit request for Mina's subagents beside pi-subagents (the same tool names): this launch loads no extension of
  // the Pi or project settings, as the sandbox does, so Mina loads its own copies; Pi's built-ins stay as the settings say.
  let exclusive = null;
  if (skip.has('delegates') && requested && requested !== 'off') {
    exclusive = { replaces: 'pi-subagents', builtins: enabledBuiltins(userSettings, projects), notLoaded: otherExtensions(env, cwd, userSettings, projects) };
    skip = new Set();
  }
  // The read folders that the user allowed "for this project" in an earlier session (lib/remembered-reads.mjs).
  const remembered = rememberedReads(sandbox.projectRoot(cwd), { file: rememberedReadsFile(env) });
  const reads = [...new Set([...read, ...remembered.paths])];
  // A folder also named by a flag or sandbox.json counts as named by the user: its refusal stops the launch.
  const named = new Set([...read, ...(sandbox.loadConfig(homedir(), env).read ?? [])].map((x) => sandbox.expand(x, homedir())));
  const withRemembered = (b) => Object.assign(b, { remembered: remembered.paths.filter((x) => !named.has(x)) });
  const box = sandboxed ? withRemembered(sandbox.settings({ cwd, env, write, read: reads, network })) : null;
  if (box) box.limits = instanceLimits(sandbox.loadConfig(homedir(), env).limits ?? {});
  const subagents = subagentPlan({ requested, sandboxed, skip, workers: () => withRemembered(sandbox.settings({ cwd, env, write, read: reads, network })) });
  if (exclusive) subagents.exclusive = exclusive;
  const { extensions, skills } = layers(mode, skip, { sandboxed, delegates: subagents.mode !== 'off' });
  const pre = [];
  if (sandboxed) {
    // Project instructions load through the worker, not native filesystem discovery.
    pre.push('--no-extensions', '--no-approve', '--no-context-files', '--no-skills', '--no-prompt-templates');
    if (rest.some((a) => ['--approve', '-a'].includes(a))) throw new Error('Project executable configuration is disabled. Use explicit trusted extensions outside writable roots.');
  } else {
    if (mode === 'fast' || mode === 'lean') pre.push('--no-extensions', '--no-context-files');
    if (mode === 'lean') pre.push('--no-skills');
    if (exclusive) pre.push('--no-extensions');
  }
  for (const e of extensions) pre.push('-e', e);
  for (const b of exclusive?.builtins ?? []) pre.push('-e', `builtin:${b}`);
  for (const s of skills) pre.push('--skill', s);
  return { args: [...pre, ...rest], mode, model, modelSource, tuning, dryRun, passthrough: false, skipped: [...skip], sandbox: box, subagents,
    readNote: remembered.problem };
}

// Where the tools of Mina's subagents run (extensions/delegates/execution.mjs). `requested` is --subagents or MINA_SUBAGENTS.
// A sandboxed Mina: sandbox workers (host is refused above). Under --nosandbox: sandbox workers by default, with the worker
// settings of the sandbox (`workers`); host only on request. An unmet requirement of the workers never selects host: it
// stops the launch when the mode was requested, else it turns Mina's subagents off with the reason.
export const SUBAGENT_MODES = Object.freeze(['sandbox', 'host', 'off']);
export function subagentPlan({ requested, sandboxed, skip, workers }) {
  const mode = requested ?? 'sandbox';
  if (mode === 'off') return { mode, requested, reason: '--subagents off' };
  if (skip.has('delegates')) {   // only without a request: a request loads no other extension (plan)
    const why = 'your Pi or project settings load pi-subagents, which registers the same tools (Agent, get_subagent_result, steer_subagent)';
    return { mode: 'off', requested, reason: why, external: 'pi-subagents' };
  }
  if (mode === 'host' || sandboxed) return { mode, requested };
  try { return { mode, requested, workers: workers() }; } catch (error) {
    const problem = error.message.replace(/^mina( sandbox)?: /, '').replace(/, or run mina --nosandbox$/, '');
    if (requested) throw new Error(`mina: --subagents sandbox: ${problem}. Mina did not start.`);
    return { mode: 'off', requested, reason: `the worker sandbox is not available (${problem})` };
  }
}

// Pi's built-in extensions (dist/extensions/index.js of the pinned Pi), and those that the settings leave on: as Pi applies
// the user's `extensions` patterns (!glob off, +name on, -name off). A project pattern can only turn one off here.
export const PI_BUILTINS = Object.freeze(['llama.cpp', 'codemode', 'tool-search', 'mcp']);
export function enabledBuiltins(user, projects = []) {
  const glob = (p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  const rules = (s) => (s?.extensions ?? []).filter((x) => typeof x === 'string');
  return PI_BUILTINS.filter((name) => {
    const path = `builtin:${name}`, own = rules(user);
    let on = !own.some((r) => r.startsWith('!') && glob(r.slice(1)).test(path));
    if (own.includes(`+${path}`)) on = true;
    if (own.includes(`-${path}`)) on = false;
    const off = projects.flatMap(rules).some((r) => (r.startsWith('!') && glob(r.slice(1)).test(path)) || r === `-${path}`);
    return on && !off;
  });
}

// The extensions that the Pi and project settings would load and Mina has no copy of: what a launch without them leaves out.
export function otherExtensions(env, cwd, user, projects = []) {
  const sources = [user, ...projects].flatMap((s) => [...(s?.packages ?? []), ...(s?.extensions ?? [])])
    .map((x) => (typeof x === 'string' ? x : x?.source ?? '')).filter((s) => s && !/^[!+-]/.test(s));
  const list = (dir) => { try { return readdirSync(dir).map((n) => join(dir, n)); } catch { return []; } };
  const found = [...sources, ...list(join(agentDir(env), 'extensions')),
    ...[...new Set([cwd, sandbox.projectRoot(cwd)])].flatMap((d) => list(join(d, '.pi', 'extensions')))];
  const ours = (s) => /pi-subagents(?![-\w])/.test(s) || DUPLICATES.some(([re]) => re.test(s)) || s === join(agentDir(env), 'extensions', 'codex-usage');
  return [...new Set(found.filter((s) => !ours(s)))];
}

// The checks of the folders that sandbox workers may write and read: no writable folder over trusted runtime or state, no
// trusted configuration inside a writable folder, no private state readable. For the sandbox, and for the workers of the
// subagents under --nosandbox (Pi then reads that configuration without a sandbox). Returns the private roots.
export function checkWorkerRoots(box, p, env = process.env) {
  const config = dirname(box.config || join(homedir(), '.config', 'mina', 'sandbox.json'));
  const hostState = env.MINA_HOST_STATE || join(homedir(), '.local', 'state', 'mina', 'hostd');
  // Hidden folders that no worker can reach are left out of the scans; each worker call checks them again.
  box.excluded = sandbox.hiddenExclusions(box);
  const excluded = box.excluded.map((e) => e.path);
  sandbox.validateWritableRoots(box.writable, { trustedRoots: [REPO, ...sandbox.defaultWritable(homedir(), env), instanceDirectory(env), artifactDirectory(env),
    config, hostState], readable: box.readable, readOnly: box.readOnly, exposed: box.exposed, hidden: box.hidden, excluded });
  sandbox.validateTrustedResources([
    ...['settings.json', 'models.json', 'auth.json', 'hot-compact.json'].map((name) => join(agentDir(env), name)),
    box.config, env.MINA_TUNING_FILE, env.PI_HOT_COMPACT_CONFIG, p.tuning?.file, userModelsDir(env),
    env.MINA_HOST_CONFIG || join(homedir(), '.config', 'mina', 'host.json'),
    ...p.args.filter((v, i) => ['-e', '--extension', '--skill'].includes(p.args[i - 1]) && !v.startsWith('builtin:')),   // Pi's own code, not a file
  ], box.writable);
  const privateRoots = [agentDir(env), instanceDirectory(env), ...sandbox.claudeState(homedir(), env), config, hostState];
  sandbox.validateReadableRoots(box.readable, { trustedRoots: privateRoots, excluded });
  return privateRoots;
}

// The launch checks (check: checkWorkerRoots). A remembered read folder that they refuse (a socket appeared in it, it now
// overlaps private state, a permission error) is left out of this session with a note, so it cannot stop every launch.
// A refused folder of a flag or of sandbox.json still stops the launch: the user named it for this launch.
const offending = (message) => message.match(/'(\/[^']+)'/)?.[1] ?? message.match(/: (\/\S*)\s*$/)?.[1] ?? null;
export function checkRootsLeavingOutRemembered(box, write, check) {
  for (;;) {
    try { return check(box); } catch (e) {
      const path = offending(String(e?.message ?? ''));
      const culprit = path && (box.remembered ?? []).find((r) => box.readable.includes(r) && (path === r || path.startsWith(`${r}/`)));
      if (!culprit) throw e;
      write(`mina: the remembered read folder ${culprit} is left out of this session: ${String(e.message).replace(/^mina sandbox: /, '')}\n`);
      box.readable = box.readable.filter((x) => x !== culprit);
    }
  }
}

// The worker settings as the variables that sandboxSettingsFromEnv reads. Paths are the real paths of the launch, which the
// launch checks saw: a symlink that a worker changes later does not move a root or a hidden path.
export function workerVars(box) {
  const real = (list) => JSON.stringify([...new Set((list ?? []).map(sandbox.realPath))]);
  return { MINA_SANDBOX_PROJECT: sandbox.realPath(box.project), MINA_SANDBOX_NET: box.network, MINA_SANDBOX_READ: real(box.readable),
    MINA_SANDBOX_WRITE: real(box.writable), MINA_SANDBOX_HIDE: real(box.hidden), MINA_SANDBOX_EXPOSE: real(box.exposed),
    MINA_SANDBOX_READONLY: real(box.readOnly), MINA_SANDBOX_EXCLUDED: JSON.stringify(box.excluded ?? []) };
}

// Whether a sandbox worker starts with these settings: a real file operation (Linux), or the native helper (macOS, whose
// workers start through a supervisor of the Pi process). Returns the problem, or null.
export function workerProblem(box, env = process.env) {
  if (sandbox.MACOS) return helperProblem();
  if (!sandbox.bwrapAvailable()) return 'bubblewrap (bwrap) is not installed';
  try { runFileOperationSync('access', { path: box.project }, { cwd: box.project, env: { ...env, ...workerVars(box) } }); return null; }
  catch (error) { return `a sandbox worker does not start: ${error.message.split('\n')[0].slice(0, 300)}`; }
}

// What the launcher says about the subagents of an unsandboxed session.
export function subagentNote(s, { macos = sandbox.MACOS } = {}) {
  const x = s.exclusive;
  const alone = x ? `mina: --subagents ${s.requested}: your Pi or project settings load ${x.replaces}, which registers the same tools. This launch loads `
    + `Mina's layers, Pi's built-in extensions (${x.builtins.join(', ') || 'none'}), and no extension from the Pi or project settings`
    + `${x.notLoaded.length ? `; not loaded: ${x.notLoaded.join(', ')}` : ''}.\n` : '';
  if (s.mode === 'host') return `${alone}mina: subagents (--subagents host): their tools run on this machine with your permissions, without a sandbox.\n`;
  if (s.mode === 'sandbox') return `${alone}mina: subagents: their tools run in sandbox workers (${macos ? 'Seatbelt' : 'bubblewrap'}); `
    + 'files that they write are then used outside the sandbox.\n';
  if (s.external) return `mina: Mina's subagents are off: ${s.reason}. Its subagents are not Mina's: Mina does not sandbox them or record their receipts.\n`;
  return `mina: Mina's subagents are off: ${s.reason}.${s.requested === 'off' ? '' : ' To run them without a sandbox: --subagents host.'}\n`;
}

// No telemetry leaves under mina (docs/usage.md#privacy-and-network). Pi: no install ping or attribution headers
// (PI_TELEMETRY=0); in sessions also no pi.dev model-catalog fetch, version check, package checks or downloads
// (PI_OFFLINE=1). Pi's own subcommands (install, update...) keep their network. onnxruntime, which the literature PDF
// converter loads, reports to Microsoft unless ORT_DISABLE_TELEMETRY is set. Model and research traffic are unaffected.
export function privacyEnv(p) {
  return { PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1', ORT_DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', ...(p.passthrough ? {} : { PI_OFFLINE: '1' }) };
}

// Research settings of the user's that reach Pi (and through it the research adapters and the literature MCP servers,
// scripts/mcp-sandbox.mjs) when they are set: MINA_EXA_KEYLESS opts in to Exa's keyless endpoint. Not secrets.
export const RESEARCH_ENV = Object.freeze(['MINA_EXA_KEYLESS']);
export const researchEnv = (env = process.env) => Object.fromEntries(RESEARCH_ENV.filter((n) => env[n]).map((n) => [n, env[n]]));

// Environment for the layers: the tuning file for the handoff extension, and pi-hot-compact settings for this model
// (the user's ~/.pi/agent/hot-compact.json with compaction starting at the model's compact_at), in mina's cache.
export function layerEnv(p, env = process.env, { home = homedir(), repoKeys = join(REPO, 'keys') } = {}) {
  const out = {};
  if (p.tuning?.file && !env.MINA_TUNING_FILE) out.MINA_TUNING_FILE = p.tuning.file;
  // The research key folder (exa, brave, ...): PI_RESEARCH_KEYS_DIR, else this repository's keys/ if it exists, else
  // ~/.config/mina/keys if it exists, the same order the literature MCP sandbox reads (scripts/mcp-sandbox.mjs). The
  // search adapter alone looks only in keys/, so keys kept in the user folder would otherwise go unused (Brave "not
  // configured", Exa keyless). Only the folder is passed, never a key.
  if (!env.PI_RESEARCH_KEYS_DIR) {
    const dir = [repoKeys, join(home, '.config', 'mina', 'keys')].find((d) => existsSync(d));
    if (dir) out.PI_RESEARCH_KEYS_DIR = dir;
  }
  if (p.sandbox) Object.assign(out, { MINA_SANDBOX: '1', ...workerVars(p.sandbox) });
  // The default limit of a worker command (sandbox/worker-client.mjs commandTimeout); the variable wins over the file.
  if ((p.sandbox || p.subagents?.mode === 'sandbox') && !env.MINA_COMMAND_TIMEOUT_S?.trim()) {
    const t = sandbox.loadConfig(home, env).commandTimeoutS;
    if (t !== undefined) {
      if (typeof t !== 'number' || !(t > 0) || t * 1000 > 2_147_483_647) throw new Error(`mina: invalid commandTimeoutS in the sandbox configuration: ${JSON.stringify(t)} (positive seconds)`);
      out.MINA_COMMAND_TIMEOUT_S = String(t);
    }
  }
  if (p.subagents && p.subagents.mode !== 'off') out.MINA_SUBAGENTS = p.subagents.mode;
  if (!p.skipped?.includes('hot-compact') && !env.PI_HOT_COMPACT_CONFIG) {
    const user = readJson(join(agentDir(env), 'hot-compact.json')) ?? {};
    const config = hotCompactConfig(user, p.tuning, p.tuning?.context_window);
    const dir = join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'mina');
    const file = join(dir, `hot-compact-${p.model?.provider ?? 'default'}__${String(p.model?.model ?? 'default').replaceAll('/', '_')}.json`);
    try { mkdirSync(dir, { recursive: true }); writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`); out.PI_HOT_COMPACT_CONFIG = file; out.MINA_HOT_COMPACT_MANAGED = '1'; } catch { /* keep the user's own file */ }
  }
  return out;
}

// The engineering-host profile (docs/host-profile.md): when mina-hostd runs and the project is registered in
// ~/.config/mina/host.json, the launcher (outside the sandbox) opens a host session and gets a grant that only its own Pi
// process can use. Off when the broker is not installed; MINA_HOST=0 turns it off. For a project that is not registered,
// a broker that speaks the policy protocol still gets a session: the agent can see the machine (inventory) and propose a
// registration that the user approves (policy_propose); everything else stays refused. An older broker: off, as before.
export const POLICY_PROTOCOL = 'mina-policy-v1';
export async function openHostSession(project, env = process.env, { uid = process.getuid(), instance = null } = {}) {
  if (env.MINA_HOST === '0') return null;
  const hp = sandbox.hostPaths({ uid, env });
  const socket = join(hp.brokerDir, 'sock');
  const configured = existsSync(env.MINA_HOST_CONFIG || join(homedir(), '.config', 'mina', 'host.json'));
  if (!existsSync(socket)) return configured ? { unavailable: `mina-hostd is not running (no ${socket})` } : null;
  // macOS: the broker accepts the session only from the Pi of this instance (its launchd job), so the request names it.
  const out = await hostRequest(socket, { op: 'session_open', project, label: `mina ${process.pid}`, ...(sandbox.MACOS && instance ? { instance } : {}) }, { timeoutMs: 5000 });
  if (!out.ok) return { unavailable: `${out.error.code}: ${out.error.message}` };
  if (out.result.declined) return null;   // the owner said no for this project (mina host access none)
  if (!out.result.registered && env.MINA_HOST !== '1' && out.result.policy_protocol !== POLICY_PROTOCOL) return null;
  if (sandbox.MACOS) mkdirSync(hp.inside, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(sandbox.MACOS ? join(hp.inside, 'grant-') : join(env.XDG_RUNTIME_DIR || `/run/user/${uid}`, 'mina-grant-'));
  chmodSync(dir, 0o700);
  const grantFile = join(dir, 'grant');
  writeFileSync(grantFile, `${out.result.grant}\n`, { mode: 0o600 });
  return { brokerDir: hp.brokerDir, grantFile, dir, session: out.result.session, project: out.result.project,
    registered: out.result.registered === true, access: out.result.access ?? null, presets: out.result.presets === true };
}

// The owner's questions at the start: only in a terminal, and never for a run that a program reads (print, JSON or RPC
// mode) or that only shows something. MINA_HOST_ASK=0 turns them off.
const NOT_INTERACTIVE = ['-p', '--print', '--mode', '--export', '--list-models', '--help', '-h', '--version', '-v'];
export function interactiveStart(argv, env = process.env, tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }) {
  return !!(tty.stdin && tty.stdout) && env.MINA_HOST !== '0' && env.MINA_HOST_ASK !== '0' && !argv.some((a) => NOT_INTERACTIVE.includes(a));
}

// Ask what the agent may do in this project: when the broker knows presets (host.presets) and the project has no host
// policy and no answer yet. A registered project or one under defaults.roots is not asked.
export function shouldAskAccess(host, interactive) {
  return !!(interactive && host?.grantFile && host.presets && !host.registered && !host.access);
}

export const ACCESS_KEYS = { l: 'look', a: 'ask', t: 'trusted', n: 'none' };
export const ACCESS_QUESTION = (project) => `mina: this project has no host access yet: ${project}\n`
  + '  What may the agent do on this machine outside its sandbox? (GPU jobs, jobs that outlive the session, service restarts)\n'
  + '    [l] look only: it sees the GPUs and services, and changes nothing\n'
  + '    [a] ask me: it runs jobs and restarts services after you approve each one\n'
  + '    [t] trusted: the same, without asking\n'
  + '    [n] no host access (Mina does not ask again)\n'
  + '  Change it later in the project folder with: mina host access LEVEL\n';

// The answer to the access question: a level, or null (Enter: not now; Mina asks again at the next start).
export function parseAccess(answer) {
  const a = String(answer ?? '').trim().toLowerCase();
  return ACCESS_KEYS[a[0]] && (a.length === 1 || Object.values(ACCESS_KEYS).includes(a)) ? ACCESS_KEYS[a[0]] : null;
}

async function question(text) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return await rl.question(text); } catch { return ''; } finally { rl.close(); }
}

async function askAccess(host, env) {
  process.stderr.write(ACCESS_QUESTION(host.project));
  const level = parseAccess(await question('  Choice [l/a/t/n, Enter: not now]: '));
  if (!level) { process.stderr.write('mina: not now; Mina asks again at the next start.\n'); return null; }
  const r = spawnSync('python3', ['-I', POLICY_PY, 'access', level, '--project', host.project, '--yes', '--quiet'], { stdio: 'inherit', env });
  if (r.status !== 0) { process.stderr.write('mina: the answer was not saved; Mina asks again at the next start.\n'); return null; }
  process.stderr.write(`mina: host access for this project: ${level}.\n`);
  return level;
}

// Offer the setup of the host profile once, when there is no host policy yet: on a machine with an NVIDIA or AMD GPU,
// and on macOS (jobs that outlive a session, and launchd services). A Linux machine without a GPU is not asked.
const gpuDevices = () => ['/dev/nvidiactl', '/dev/kfd'].some((d) => existsSync(d));
export function hostConfigPath(env = process.env) { return env.MINA_HOST_CONFIG || join(homedir(), '.config', 'mina', 'host.json'); }
export function setupMarker(env = process.env) { return join(dirname(hostConfigPath(env)), 'host-setup-offered'); }
export function shouldOfferSetup(interactive, env = process.env, { gpu = gpuDevices(), macos = sandbox.MACOS } = {}) {
  return !!(interactive && (gpu || macos) && !existsSync(hostConfigPath(env)) && !existsSync(setupMarker(env)));
}

async function offerSetup(env) {
  process.stderr.write(gpuDevices()
    ? 'mina: this machine has GPUs. With your approval, the agent can run GPU jobs and long jobs outside its sandbox.\n'
    : 'mina: with your approval, the agent can run long jobs outside its sandbox and restart your services.\n');
  const yes = /^y/i.test((await question('  Set this up now? (about a minute; later: mina host setup) [y/N]: ')).trim());
  try { mkdirSync(dirname(setupMarker(env)), { recursive: true, mode: 0o700 }); writeFileSync(setupMarker(env), `${new Date().toISOString()}\n`, { mode: 0o600 }); } catch { /* asked again next time */ }
  if (yes) hostCommand(['setup'], env);
}

// What the Pi process is told about the host session.
export function hostEnv(host, { sandboxed, uid = process.getuid(), env = process.env, brokerNote = null } = {}) {
  if (!host) return {};
  if (host.unavailable) return { MINA_HOST_UNAVAILABLE: host.unavailable };
  const hp = sandbox.hostPaths({ uid, env });
  // macOS has no bind mounts: Pi uses the real paths, also in the sandbox.
  // brokerNote: the broker runs older code, and Mina did not restart it (lib/broker-refresh.mjs). The session shows it.
  return { ...(sandboxed && !sandbox.MACOS ? { MINA_HOST_SOCKET: hp.socket, MINA_HOST_GRANT_FILE: hp.grant }
    : { MINA_HOST_SOCKET: join(host.brokerDir, 'sock'), MINA_HOST_GRANT_FILE: host.grantFile }), ...(brokerNote ? { MINA_HOST_STALE: brokerNote } : {}) };
}

// `mina host ...`: the owner's terminal commands for the host policy. One implementation (host/policy.py) with the
// broker's policy_propose: the same validation, change kinds, diff, risk flags and atomic write with a backup.
export const POLICY_PY = join(REPO, 'host', 'policy.py');
export const HOST_USAGE = 'usage: mina host setup | access [look|ask|trusted|none|reset] | discover [--json] | show [PROJECT] [--json] | validate\n'
  + '                 | apply FILE|- [--project DIR] [--dry-run] [--yes] | edit [--yes]\n'
  + '  setup: find the GPUs, ask a few questions, write the host policy, start the broker.\n'
  + '  access: what the agent may do in the project of this folder.\n'
  + '  Shows and changes the host policy (MINA_HOST_CONFIG, else ~/.config/mina/host.json). See docs/host-profile.md.\n';

export function hostCommand(args, env = process.env, { cwd = env.MINA_CWD || process.cwd(), python = 'python3' } = {}) {
  if (!args.length || ['-h', '--help', 'help'].includes(args[0]) && args.length === 1) {
    (args.length ? process.stdout : process.stderr).write(HOST_USAGE);
    return args.length ? 0 : 2;
  }
  // -I: no user site packages, no PYTHON* variables, no script folder from the environment. The environment itself
  // (MINA_HOST_CONFIG, MINA_HOST_STATE, VISUAL/EDITOR, the fixture variables of the tests) passes through.
  const r = spawnSync(python, ['-I', POLICY_PY, ...args], { stdio: 'inherit', env, cwd });
  if (r.error) { process.stderr.write(`mina: cannot run ${python}: ${r.error.message}\n`); return 1; }
  if (r.signal) return 1;
  return r.status === 0 || r.status === 2 ? r.status : 1;
}

function sandboxCommand(args) {
  const dryRun = args.includes('--dry-run'), rest = args.filter((a) => a !== '--dry-run');
  if (rest[0] !== 'unlink-git-objects' || rest.length !== 2) {
    process.stderr.write('usage: mina sandbox unlink-git-objects [--dry-run] DIR\n'
      + '  Gives each hard-linked file in DIR/.git/objects its own copy (for a clone made by a git clone from a local path).\n');
    return 2;
  }
  let report;
  try { report = unlinkGitObjects(rest[1], { dryRun }); } catch (e) { process.stderr.write(`mina: ${e.message}\n`); return 1; }
  process.stdout.write(`${formatUnlinkReport(report)}\n`);
  return report.ok ? 0 : 1;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv[0] === 'sandbox') return sandboxCommand(argv.slice(1));
  if (argv[0] === 'host') return hostCommand(argv.slice(1), env);
  if (argv[0] === 'status' && !argv[1]) {
    const dir = instanceDirectory(env);
    const instances = (existsSync(dir) ? readdirSync(dir) : []).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).sort().map(name => {
      const instance = loadInstance(name.slice(0, -5), dir);
      return { instance: instance.id, cwd: instance.cwd, limits: instance.limits, ...inspectInstance(instance) };
    });
    process.stdout.write(`${JSON.stringify({ instances, broker_jobs: 'separately supervised; not stopped by this command' }, null, 2)}\n`);
    return 0;
  }
  if (['status', 'stop'].includes(argv[0])) {
    const instance = loadInstance(argv[1], instanceDirectory(env));
    const observation = argv[0] === 'stop' ? await stopInstance(instance) : inspectInstance(instance);
    process.stdout.write(`${JSON.stringify({ instance: instance.id, ...observation, broker_jobs: 'separately supervised; not stopped by this command', artifacts: { state: 'preserved', outputRoot: instance.workerOutputs } }, null, 2)}\n`);
    return 0;
  }
  if (!existsSync(PI_CLI)) { process.stderr.write(`mina: the pinned Pi is missing: ${PI_CLI}\n`); return 1; }
  let p;
  try { p = plan(argv, env); } catch (e) {   // a refused flag: the message says what to do; a stack trace would only hide it
    if (!/^mina[: ]/.test(e.message ?? '')) throw e;
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  if (p.readNote && !p.passthrough) process.stderr.write(`mina: ${p.readNote}\n`);
  if (p.sandbox) {   // a deleted folder in sandbox.json, a flag or the remembered folders must not stop every launch: it is left out, with a note
    const missing = sandbox.missingRoots(p.sandbox);
    for (const m of missing) process.stderr.write(`mina: the ${m.kind} folder ${m.path} (sandbox.json, --sandbox-${m.kind}${m.kind === 'read' ? ', or remembered for this project' : ''}) does not exist; this session does not mount it\n`);
    const gone = new Set(missing.map((m) => m.path));
    p.sandbox.writable = p.sandbox.writable.filter((x) => !gone.has(x));
    p.sandbox.readable = p.sandbox.readable.filter((x) => !gone.has(x));
  }
  // Sandbox workers for the subagents of an unsandboxed Pi: the same folder rules and a worker that really starts. A
  // requirement that is not met stops a requested launch, else it turns the subagents off. It never selects host.
  const workers = !p.passthrough && !p.sandbox && p.subagents.mode === 'sandbox' ? p.subagents.workers : null;
  if (workers) {
    const gone = new Set(sandbox.missingRoots(workers).map((m) => m.path));
    workers.writable = workers.writable.filter((x) => !gone.has(x));
    workers.readable = workers.readable.filter((x) => !gone.has(x));
    let problem = null;
    try { checkRootsLeavingOutRemembered(workers, (m) => process.stderr.write(m), (b) => checkWorkerRoots(b, p, env)); } catch (e) { if (!e.message?.startsWith('mina sandbox:')) throw e; problem = e.message.replace(/^mina sandbox: /, ''); }
    problem ??= workerProblem(workers, env);
    if (problem && p.subagents.requested) { process.stderr.write(`mina: --subagents sandbox: ${problem}. Mina did not start.\n`); return 2; }
    if (problem) {
      const at = p.args.indexOf(join(REPO, 'extensions/delegates'));
      if (at > 0) p.args.splice(at - 1, 2);
      p.subagents = { mode: 'off', requested: null, reason: `the worker sandbox is not available (${problem})` };
    }
  }
  for (const s of (p.skipped ?? []).filter((x) => x !== 'delegates')) process.stderr.write(`mina: your Pi or project settings already load ${({ goal: 'pi-goal', literature: 'pi-literature-broker', 'research-search': 'pi-research-search' })[s] ?? s}; mina uses that copy instead of its own\n`);
  if (p.sandbox && p.mode === 'full' && !argv.some(a => ['--no-skills', '-ns'].includes(a))) {
    const skills = await ownerSkills({ agentDir: agentDir(env), home: homedir(), writable: p.sandbox.writable,
      privateRoots: [instanceDirectory(env), artifactDirectory(env), dirname(p.sandbox.config || join(homedir(), '.config/mina/sandbox.json')),
        env.MINA_HOST_STATE || join(homedir(), '.local/state/mina/hostd')] });
    const end = p.args.indexOf('--');
    p.args.splice(end < 0 ? p.args.length : end, 0, ...skills.files.flatMap(file => ['--skill', file]));
    p.sandbox.exposed.push(...skills.directories);
  }
  const runEnv = { ...env, MINA: '1', MINA_MODE: p.mode ?? '', ...privacyEnv(p) };
  delete runEnv.MINA_SUBAGENTS; delete runEnv.MINA_SUBAGENT_SANDBOX;   // only as the launcher sets them below
  if (!p.passthrough) Object.assign(runEnv, layerEnv(p, env), { MINA_INSTANCE_ID: randomUUID() });
  if (!p.dryRun) { protectStores(privateStores(env)); pruneTranscripts(transcriptFolders(env)); }
  let command = [process.execPath, PI_CLI, ...p.args];
  let instance = null, workerDir = null;
  if (!p.passthrough && !p.sandbox && !p.dryRun) {
    process.stderr.write('mina: --nosandbox: Pi and its own tools run without the sandbox and without instance OS limits. This is not an unattended boundary.\n');
    process.stderr.write(subagentNote(p.subagents));
  }
  if (p.subagents?.mode === 'sandbox' && workers && !p.dryRun) {
    // The workers' home (kept until mina exits, as in the sandbox) and the store of long command output that they can read.
    mkdirSync(instanceDirectory(env), { recursive: true, mode: 0o700 });
    workerDir = mkdtempSync(join(instanceDirectory(env), 'subagents-'));
    for (const d of ['home', 'outputs']) mkdirSync(join(workerDir, d), { mode: 0o700 });
    runEnv.MINA_SUBAGENT_SANDBOX = JSON.stringify({ ...workerVars(workers), MINA_WORKER_HOME: join(workerDir, 'home'), MINA_WORKER_OUTPUTS: join(workerDir, 'outputs') });
  }
  if (p.sandbox && !p.dryRun) {
    // Pi's agent folder must exist before the launch: the sandbox makes only existing folders writable for Pi, and a
    // fresh installation has none yet (Pi would fail to create it).
    mkdirSync(agentDir(env), { recursive: true, mode: 0o700 });
    let privateRoots;
    try { privateRoots = checkRootsLeavingOutRemembered(p.sandbox, (m) => process.stderr.write(m), (b) => checkWorkerRoots(b, p, env)); } catch (e) {   // a refused folder: the message says what to do
      if (!e.message?.startsWith('mina sandbox:')) throw e;
      process.stderr.write(`${e.message}\n`);
      return 1;
    }
    runEnv.MINA_SANDBOX_PRIVATE = JSON.stringify(privateRoots); // read grants during the session use the same rule
    runEnv.MINA_SANDBOX_EXCLUDED = JSON.stringify(p.sandbox.excluded);   // the hidden folders that the scan left out
    for (let i = 0; i < p.args.length; i++) {
      if (['-e', '--extension', '--skill'].includes(p.args[i])) {
        const path = p.args[++i];
        if (!path || sandbox.insideAny(path, p.sandbox.writable, p.sandbox.cwd)) throw new Error('Executable extensions and native skill paths must be outside writable roots.');
      }
    }
    p.sandbox.trustedPaths = [REPO, ...p.args.filter((_v, i) => ['-e', '--extension', '--skill'].includes(p.args[i - 1])).map((path) => dirname(resolve(path)))];
    try { sweepWorkerHomes(instanceDirectory(env)); } catch { /* the next launch tries again */ }
    instance = createInstance({ cwd: p.sandbox.cwd, stateDir: instanceDirectory(env), artifactBase: artifactDirectory(env), limits: p.sandbox.limits });
    runEnv.MINA_INSTANCE_ID = instance.id;
    runEnv.MINA_WORKER_HOME = instance.workerHome;
    runEnv.MINA_WORKER_OUTPUTS = instance.workerOutputs;
    runEnv.TMPDIR = '/tmp';
    // Host shell hooks and editable PATH executables must not execute in the controller.
    runEnv.MINA_WORKER_PATH = env.PATH || '/usr/local/bin:/usr/bin:/bin';
    runEnv.PATH = (env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':').filter((entry) =>
      entry.startsWith('/') && !sandbox.insideAny(entry, p.sandbox.writable, p.sandbox.cwd)).join(':');
    for (const name of Object.keys(runEnv)) if (/^(BASH_FUNC_|LD_|DYLD_)/.test(name) || ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_V8_COVERAGE', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PI_SHELL_PATH'].includes(name)) delete runEnv[name];
    // The private runtime folder and /tmp hide the Wayland and X11 sockets, so Pi copies through the terminal (OSC 52).
    delete runEnv.WAYLAND_DISPLAY; delete runEnv.DISPLAY;
    runEnv.PI_CLIPBOARD_OSC52 = '1';
    // Workers have a private home without a git identity: commits use the owner's (name and email are not secrets).
    for (const [key, vars] of [['user.name', ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']], ['user.email', ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']]]) {
      let value = '';
      try { value = execFileSync('/usr/bin/git', ['config', '--global', '--get', key], { encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin', HOME: homedir() } }).trim(); } catch { /* unset */ }
      for (const v of vars) if (value && !runEnv[v]) runEnv[v] = value;
    }
    runEnv.GIT_CONFIG_COUNT = '3';
    Object.assign(runEnv, { GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null',
      GIT_CONFIG_KEY_2: 'credential.helper', GIT_CONFIG_VALUE_2: '' });
    if (p.args.includes('--verbose')) process.stderr.write(`mina: instance ${instance.id}; local limit ${instance.limits.maxWallS ? `${instance.limits.maxWallS}s` : 'no wall-clock deadline'}, ${instance.limits.memoryBytes} bytes, ${instance.limits.maxProcesses} processes.\nmina: explicit local stop: mina stop ${instance.id}; broker jobs remain separate.\n`);
  }
  const interactive = !p.passthrough && !p.dryRun && interactiveStart(argv, env);
  if (shouldOfferSetup(interactive, env)) await offerSetup(env);
  // A broker on older code than this Mina: restarted when idle, else a question or a note for the session.
  let brokerNote = null;
  const brokerSocket = join(sandbox.hostPaths({ uid: process.getuid(), env }).brokerDir, 'sock');
  if (!p.passthrough && !p.dryRun && env.MINA_HOST !== '0' && existsSync(brokerSocket)) {
    brokerNote = await refreshBroker({ socket: brokerSocket, hostDir: join(REPO, 'host'), interactive, question }).catch(() => null);
    if (brokerNote) process.stderr.write(`mina: ${brokerNote}\n`);
  }
  let host = p.passthrough || p.dryRun ? null : await openHostSession(p.sandbox?.project ?? sandbox.projectRoot(env.MINA_CWD || process.cwd()), env, { instance: instance?.id ?? null });
  if (shouldAskAccess(host, interactive) && await askAccess(host, env) === 'none') {
    rmSync(host.dir, { recursive: true, force: true });
    host = null;
  }
  Object.assign(runEnv, hostEnv(host, { sandboxed: !!p.sandbox, env, brokerNote }));
  let outer = null, nesting = null;
  if (p.sandbox) {
    const problem = sandbox.projectProblem(p.sandbox.project);
    if (problem) { process.stderr.write(`mina: sandbox: ${problem}\n`); return 2; }
    if (sandbox.MACOS) {
      const problem = helperProblem();
      if (problem) { process.stderr.write(`mina: sandbox: ${problem}\n`); return 2; }
    } else {
      if (!sandbox.bwrapAvailable()) { process.stderr.write('mina: sandbox: bubblewrap (bwrap) is required; install it, or run mina --nosandbox\n'); return 2; }
      outer = sandbox.outerBwrapPath();
      // Every tool call runs in an inner worker: a session whose workers cannot start would fail each call. Refuse it.
      nesting = sandbox.nestingProblem(outer);
      if (nesting && !p.dryRun) {
        process.stderr.write(`mina: sandbox: a worker cannot start inside the sandbox (${nesting}).\n`
          + (outer === sandbox.BWRAP_PATH
            ? `mina: on Ubuntu, AppArmor (bwrap-userns-restrict) refuses bubblewrap inside bubblewrap. Install the outer-layer profile: sudo bash ${join(REPO, 'contrib/apparmor/install-mina-bwrap.sh')} install (docs/sandbox.md#ubuntu-apparmor), or run mina --nosandbox.\n`
            : `mina: ${outer} is installed but nesting still fails; check its AppArmor profile (sudo aa-status, journalctl -k | grep apparmor), or run mina --nosandbox.\n`)
          + 'Mina did not start.\n');
        return 2;
      }
      if (outer !== sandbox.BWRAP_PATH && sandbox.bwrapVersion(outer) !== sandbox.bwrapVersion(sandbox.BWRAP_PATH)) {
        process.stderr.write(`mina: sandbox: ${outer} (${sandbox.bwrapVersion(outer)}) differs from ${sandbox.BWRAP_PATH} (${sandbox.bwrapVersion(sandbox.BWRAP_PATH)}); after a bubblewrap update run: sudo bash ${join(REPO, 'contrib/apparmor/install-mina-bwrap.sh')} install\n`);
      }
      command = [outer, ...sandbox.outerArgs(p.sandbox, { env: runEnv, host: host?.grantFile ? host : null }), '--', ...command];
    }
  }
  Object.assign(runEnv, researchEnv(env));
  if (instance && !sandbox.MACOS) command = scopeCommand(instance, command);
  if (p.dryRun) {
    process.stdout.write(`${JSON.stringify({ mode: p.mode, model: p.model, model_source: p.modelSource, tuning: p.tuning?.file ?? null,
      sandbox: p.sandbox ? { project: p.sandbox.project, network: p.sandbox.network, writable: p.sandbox.writable, hidden: p.sandbox.hidden.length, config: p.sandbox.config,
        ...(outer ? { outer, workers: nesting ? `cannot start: ${nesting}` : 'ok' } : {}) } : 'off',
      subagents: p.subagents.mode === 'off' ? { mode: 'off', reason: p.subagents.reason }
        : { mode: p.subagents.mode, confinement: p.subagents.mode === 'host' ? 'none' : sandbox.MACOS ? 'seatbelt' : 'bubblewrap',
          ...(workers ? { project: workers.project, network: workers.network, writable: workers.writable } : {}),
          ...(p.subagents.exclusive ? { replaces: p.subagents.exclusive.replaces, builtins: p.subagents.exclusive.builtins, not_loaded: p.subagents.exclusive.notLoaded } : {}) },
      privacy: Object.fromEntries(Object.keys(privacyEnv(p)).map((k) => [k, runEnv[k]])),
      research: Object.fromEntries(RESEARCH_ENV.filter((k) => runEnv[k]).map((k) => [k, runEnv[k]])), command }, null, 2)}\n`);
    return 0;
  }
  const finish = (code) => {
    if (host?.dir) rmSync(host.dir, { recursive: true, force: true }); // the broker ends the session when this process exits
    if (workerDir) rmSync(workerDir, { recursive: true, force: true });
    if (instance) {
      let observation;
      try { observation = inspectInstance(instance); writeInstance(instance, { status: 'launcher_exited', observedAt: new Date().toISOString(), observation }); }
      catch { writeInstance(instance, { status: 'exit_unverified', observedAt: new Date().toISOString() }); }
      try { releaseWorkerHome(instance, observation); } catch { /* a later launch removes it (sweepWorkerHomes) */ }
    }
    return code;
  };
  if (sandbox.MACOS && instance) {
    // macOS: the instance is a launchd job with the outer Seatbelt profile (sandbox/macos/launch.mjs).
    const writable = [...p.sandbox.writable, ...sandbox.defaultWritable(homedir(), env)];
    return finish(await launchInstance({ instance, command, runEnv, cwd: p.sandbox.cwd, writable, readable: p.sandbox.trustedPaths ?? [], env,
      sockets: host?.grantFile ? [join(host.brokerDir, 'sock')] : [] }));
  }
  const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env: runEnv });
  // Pi handles its own signals. A terminal sends Ctrl+C to the whole process group, so Pi already has it; any other
  // signal (kill, a closed terminal, a supervisor stopping mina) is passed on so Pi never outlives the launcher.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { if (sig !== 'SIGINT' || !process.stdin.isTTY) child.kill(sig); });
  return new Promise((done) => child.on('exit', (code, signal) => done(finish(code ?? (signal ? 128 : 1)))));
}

// The real path: the install links ~/.local/bin/mina to this file, and Node gives the link as argv[1].
const invoked = (() => { try { return realpathSync(process.argv[1] ?? ''); } catch { return null; } })();
if (invoked && invoked === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { process.stderr.write(`mina: ${e.stack ?? e.message}\n`); process.exit(1); });
}

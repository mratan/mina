// Turn budget for children: a status line the child cannot otherwise observe (its turn number and limit, and under "full"
// its last commit and writes), plus at most two one-shot nudges. Everything is appended to a tool result in afterToolCall,
// so it is persisted with that result: earlier message bytes and the system prompt never change after launch, and a
// provider's prefix cache (llama.cpp slot KV, Anthropic/OpenAI prompt caching) stays valid. Nothing is request-local.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const STATUS_LINES = Object.freeze(['off', 'turns', 'full']);
export const NUDGES = Object.freeze(['off', 'final', 'commit+final']);
export const DEFAULTS = Object.freeze({ status_line: 'turns', nudges: 'final', commit_nudge_turn: 12 });
// Settings key (Pi settings.json, global or project): { "*": {...}, "<provider>/<modelId>": {...} } with the frontmatter keys.
export const SETTINGS_KEY = 'minaChildBudget';
const KEYS = Object.keys(DEFAULTS);

// ---- Exact strings ----
const SEP = ' · ';
export const NOTE = Object.freeze({
  status: 'The last tool result of each turn ends with a status line showing your turn number and limit.',
  commit: 'Work not committed or saved is lost at the limit. Committing what works, with a note on what remains, is a good outcome.',
  save: 'Work not saved to files is lost at the limit. Saving what works, with a note on what remains, is a good outcome.',
});
export const NUDGE_TEXT = Object.freeze({
  commit: 'No commit yet in this run.',
  final: 'Your next reply is your final turn: report what is done, what is not, and commit shas; no further tool calls.',
  finalNoGit: 'Your next reply is your final turn: report what is done and what is not; no further tool calls.',
});
// A block this module appended: an optional status line, then optional nudge lines. Used to keep receipts and run outputs
// free of it (the model-visible transcript keeps it).
const BLOCK = /^(?:\[turn \d+\/\d+(?: · [^\]\n]*)?\])?(?:\n?(?:No commit yet in this run\.|Your next reply is your final turn: [^\n]*))*$/;
export const isBudgetBlock = (c) => c?.type === 'text' && typeof c.text === 'string' && c.text.length > 0 && BLOCK.test(c.text);
export function stripBudget(content) {
  if (!Array.isArray(content) || !content.length || !isBudgetBlock(content.at(-1))) return content;
  return content.slice(0, -1);
}

// ---- Configuration: built-in defaults < settings "*" < role frontmatter < settings "<provider>/<modelId>" ----
function check(key, value, where) {
  if (key === 'status_line' && !STATUS_LINES.includes(value)) throw new Error(`${where}: status_line must be ${STATUS_LINES.join(', ')}; not "${value}".`);
  if (key === 'nudges' && !NUDGES.includes(value)) throw new Error(`${where}: nudges must be ${NUDGES.join(', ')}; not "${value}".`);
  if (key === 'commit_nudge_turn' && !(Number.isSafeInteger(value) && value >= 1)) throw new Error(`${where}: commit_nudge_turn must be a positive integer; not "${value}".`);
  return value;
}
// The role file's keys, from its frontmatter text. A value that is not allowed refuses the launch (definition()).
export function parseFrontmatter(front, where = 'role file') {
  const out = {};
  for (const key of KEYS) {
    const raw = front.match(new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm'))?.[1];
    if (raw === undefined) continue;
    out[key] = check(key, key === 'commit_nudge_turn' ? (/^\d+$/.test(raw) ? Number(raw) : raw) : raw, where);
  }
  return out;
}
function fromSettings(entry, where) {
  const out = {};
  if (entry === undefined) return out;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${where} must be an object.`);
  for (const [k, v] of Object.entries(entry)) {
    if (!KEYS.includes(k)) throw new Error(`${where}: unknown key "${k}" (allowed: ${KEYS.join(', ')}).`);
    out[k] = check(k, v, where);
  }
  return out;
}
export function resolveBudget({ role = {}, settings = {}, model } = {}) {
  const table = settings?.[SETTINGS_KEY];
  if (table !== undefined && (!table || typeof table !== 'object' || Array.isArray(table))) throw new Error(`settings ${SETTINGS_KEY} must be an object.`);
  const modelKey = model ? `${model.provider}/${model.id}` : undefined;
  const layers = [['default', DEFAULTS], ['settings:*', fromSettings(table?.['*'], `settings ${SETTINGS_KEY}["*"]`)], ['role', role],
    ['settings:model', modelKey && Object.hasOwn(table ?? {}, modelKey) ? fromSettings(table[modelKey], `settings ${SETTINGS_KEY}["${modelKey}"]`) : {}]];
  const cfg = {}, source = {};
  for (const [name, layer] of layers) for (const k of KEYS) if (layer[k] !== undefined) { cfg[k] = layer[k]; source[k] = name; }
  return { ...cfg, source, model: modelKey };
}

// The folder or a parent has .git (a directory, or a file for a linked worktree). Checked once at launch; only existence.
export function inGitWorkTree(cwd) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return true;
    if (dirname(dir) === dir) return false;
  }
}

// ---- Commit detection ----
// A bash run counts as a commit when it exited 0 and its command runs `git [global options] commit` without --dry-run,
// in a position where exit 0 means the commit succeeded (alone, or in an && chain to the end, not piped), or when the
// output has git's summary line "[branch sha] subject". Quoted text, comments and here-documents are not commands, so
// `echo "git commit"`, `grep 'git commit'` or a script written with a heredoc do not count. `sh -c '...'` and `bash -c`
// are read recursively. Aliases, scripts and `git -c alias...` are not followed: those commits are not counted.
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
const PREFIX_WORDS = new Set(['{', 'then', 'do', 'else', 'command', 'exec', 'nohup', 'time', 'env', 'sudo']);
const NEGATING = new Set(['!', 'if', 'while', 'until', 'elif']);
const SHELLS = /^(?:.*\/)?(?:ba|z|da|k)?sh$/;
const SUMMARY = /^\[[^\]\n]+ [0-9a-f]{7,64}\] /m;

// Shell words and the operator after each simple command. Quotes and escapes are honoured; `(` `)` are grouping only.
function tokenize(src) {
  const commands = [];
  let words = [], word = null, i = 0, heredocs = [];
  const endWord = () => { if (word !== null) { words.push(word); word = null; } };
  const endCommand = (op) => { endWord(); if (words.length) commands.push({ words, op }); else if (commands.length && op !== ';') commands.at(-1).op = op; words = []; };
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') {
      endCommand(';'); i++;
      // Here-documents start on the next line: skip their bodies.
      for (const { tag, strip } of heredocs) {
        while (i < src.length) {
          const eol = src.indexOf('\n', i), line = src.slice(i, eol < 0 ? src.length : eol);
          i = eol < 0 ? src.length : eol + 1;
          if ((strip ? line.replace(/^\t+/, '') : line) === tag) break;
        }
      }
      heredocs = [];
      continue;
    }
    if (ch === ' ' || ch === '\t') { endWord(); i++; continue; }
    if (ch === '#' && word === null) { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (ch === '\\') { if (src[i + 1] === '\n') { i += 2; continue; } word = (word ?? '') + (src[i + 1] ?? ''); i += 2; continue; }
    if (ch === "'") { const end = src.indexOf("'", i + 1); word = (word ?? '') + src.slice(i + 1, end < 0 ? src.length : end); i = end < 0 ? src.length : end + 1; continue; }
    if (ch === '"') {
      let j = i + 1, out = '';
      while (j < src.length && src[j] !== '"') { if (src[j] === '\\' && j + 1 < src.length) { out += src[j + 1]; j += 2; } else out += src[j++]; }
      word = (word ?? '') + out; i = j + 1; continue;
    }
    if (ch === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      endWord();
      let j = i + 2; const strip = src[j] === '-'; if (strip) j++;
      while (src[j] === ' ' || src[j] === '\t') j++;
      let tag = '';
      while (j < src.length && !/[\s;&|<>()]/.test(src[j])) { if (src[j] !== "'" && src[j] !== '"' && src[j] !== '\\') tag += src[j]; j++; }
      if (tag) heredocs.push({ tag, strip });
      i = j; continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '&&' || two === '||') { endCommand(two); i += 2; continue; }
    if (ch === ';' || ch === '&') { endCommand(ch === '&' ? '&' : ';'); i++; continue; }
    if (ch === '|') { endCommand('|'); i++; continue; }
    if (ch === '(' || ch === ')') { endWord(); i++; continue; }
    word = (word ?? '') + ch; i++;
  }
  endCommand(null);
  return commands;
}

// Each `git commit` invocation in a command: { propagates } says whether exit 0 of the whole command implies its success.
export function gitCommits(command, depth = 0) {
  if (typeof command !== 'string' || depth > 3 || !/git/.test(command) || !/commit/.test(command)) return [];
  const commands = tokenize(command), found = [];
  commands.forEach(({ words }, index) => {
    let w = 0, negated = false;
    const piped = commands[index - 1]?.op === '|' || commands[index].op === '|';
    for (;;) {
      const x = words[w];
      if (x === undefined) return;
      if (NEGATING.has(x)) { negated = true; w++; continue; }
      if (PREFIX_WORDS.has(x) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(x)) { w++; continue; }
      break;
    }
    // Exit 0 of the whole command implies this one succeeded only through an && chain to the end, not piped or negated.
    const ops = commands.slice(index).map((c) => c.op);
    const propagates = !negated && !piped && ops.slice(0, -1).every((op) => op === '&&') && (ops.at(-1) === null || ops.at(-1) === ';');
    if (SHELLS.test(words[w])) {
      const c = words.findIndex((x, k) => k > w && /^-[A-Za-z]*c[A-Za-z]*$/.test(x));
      if (c > 0 && words[c + 1] !== undefined)
        for (const inner of gitCommits(words[c + 1], depth + 1)) found.push({ propagates: inner.propagates && propagates });
      return;
    }
    if (!/^(?:.*\/)?git$/.test(words[w])) return;
    w++;
    while (words[w]?.startsWith('-')) {
      const opt = words[w];
      w += GIT_VALUE_OPTS.has(opt) ? 2 : 1;
    }
    if (words[w] !== 'commit') return;
    const args = words.slice(w + 1);
    const end = args.indexOf('--');
    if ((end < 0 ? args : args.slice(0, end)).includes('--dry-run')) return;
    found.push({ propagates });
  });
  return found;
}
// Exit status 0 and a commit whose success that status (or git's own summary line) shows.
export function isCommitRun(command, result) {
  const s = result?.structuredContent;
  if (!Number.isInteger(s?.exit_code) || s.exit_code !== 0) return false;
  const found = gitCommits(command);
  if (!found.length) return false;
  if (found.some((f) => f.propagates)) return true;
  const output = typeof s.output === 'string' ? s.output
    : (Array.isArray(result?.content) ? result.content : []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
  return SUMMARY.test(output);
}

// ---- The per-child budget ----
// `record` supplies turns (requests so far; a retried request gives its turn back) and maxTurns. `canWrite`: the child
// has write or edit; `canCommit`: it has bash and its folder is in a git work tree.
export function createBudget(record, cfg, { canWrite, canCommit }) {
  const state = { status_line: cfg.status_line, nudges: cfg.nudges, commit_nudge_turn: cfg.commit_nudge_turn, source: cfg.source,
    model: cfg.model, git: canCommit, writes: 0, writesSinceCommit: 0, firstWriteTurn: null, commitTurns: [], statusLines: 0, fired: [] };
  const active = cfg.status_line !== 'off' || cfg.nudges !== 'off';
  const note = cfg.status_line === 'off' ? '' : [NOTE.status, canCommit ? NOTE.commit : canWrite ? NOTE.save : ''].filter(Boolean).join(' ');
  // Per assistant message: the calls that passed preparation (validation, beforeToolCall), in order, and the finished ones.
  const batches = new WeakMap();
  const batch = (m) => { let b = batches.get(m); if (!b) batches.set(m, b = { prepared: new Set(), finished: new Set(), waiters: [] }); return b; };

  const lastCommitTurn = () => state.commitTurns.at(-1) ?? null;
  function count(name, args, result, isError) {
    if ((name === 'write' || name === 'edit') && !isError) { state.writes++; state.writesSinceCommit++; state.firstWriteTurn ??= record.turns; }
    if (name === 'bash' && canCommit && isCommitRun(args?.command, result)) { state.commitTurns.push(record.turns); state.writesSinceCommit = 0; }
  }
  function statusLine(turn) {
    const parts = [`turn ${turn}/${record.maxTurns}`];
    if (cfg.status_line === 'full') {
      if (canCommit) parts.push(`last commit: ${lastCommitTurn() === null ? 'none' : `turn ${lastCommitTurn()}`}`, `writes since last commit: ${state.writesSinceCommit}`);
      else if (canWrite) parts.push(`writes: ${state.writes}`);
    }
    return `[${parts.join(SEP)}]`;
  }
  // The appended text for this turn, or '' when there is none. Each nudge fires at most once per child.
  function text(turn) {
    const lines = [];
    if (cfg.status_line !== 'off') { lines.push(statusLine(turn)); state.statusLines++; }
    const finalTurn = record.maxTurns > 1 && turn === record.maxTurns - 1;
    if (cfg.nudges === 'commit+final' && canCommit && !state.fired.some((f) => f.nudge === 'commit') && !finalTurn
      && turn >= cfg.commit_nudge_turn && !state.commitTurns.length) {
      lines.push(NUDGE_TEXT.commit); state.fired.push({ nudge: 'commit', turn });
    }
    if (cfg.nudges !== 'off' && finalTurn && !state.fired.some((f) => f.nudge === 'final')) {
      lines.push(canCommit ? NUDGE_TEXT.final : NUDGE_TEXT.finalNoGit); state.fired.push({ nudge: 'final', turn });
    }
    return lines.join('\n');
  }

  // Parallel execution (the default; no child tool sets executionMode) prepares every call of a message before any runs,
  // so when the first afterToolCall fires, `prepared` is complete. The carrier is the last prepared call in message order;
  // it waits for the other calls of the batch so the line counts their writes and commits. A call that fails validation,
  // names an unknown tool or is blocked never reaches afterToolCall, so it is never the carrier.
  // Sequential execution (a tool with executionMode "sequential") prepares each call just before it runs: the carrier is
  // then the last call whose tool exists, and a turn whose last call fails validation gets no line.
  const beforeToolCall = async ({ assistantMessage, toolCall }) => { batch(assistantMessage).prepared.add(toolCall.id); return undefined; };
  const afterToolCall = async ({ assistantMessage, toolCall, args, result, isError, context }, signal) => {
    const b = batch(assistantMessage);
    count(toolCall.name, args, result, isError);
    b.finished.add(toolCall.id);
    for (const w of b.waiters.splice(0)) w();
    const calls = assistantMessage.content.filter((c) => c.type === 'toolCall');
    const tools = context?.tools ?? [];
    const sequential = calls.some((c) => tools.find((t) => t.name === c.name)?.executionMode === 'sequential');
    const carrier = sequential ? calls.filter((c) => tools.some((t) => t.name === c.name)).at(-1)?.id
      : calls.filter((c) => b.prepared.has(c.id)).at(-1)?.id;
    if (toolCall.id !== carrier || b.stamped) return undefined;
    b.stamped = true;
    const others = () => [...b.prepared].every((id) => b.finished.has(id));
    while (!others() && !signal?.aborted) {
      await new Promise((done) => { b.waiters.push(done); signal?.addEventListener?.('abort', done, { once: true }); });
    }
    if (signal?.aborted) return undefined;
    const add = text(record.turns);
    if (!add) return undefined;
    return { content: [...(result.content ?? []), { type: 'text', text: add }],
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}) };
  };
  // With status line and nudges off there are no hooks (the child is exactly as before); the receipt still counts writes
  // and commits, from the child's tool events, so both arms of a comparison report the same measures.
  const pending = new Map();
  const observe = (event) => {
    if (active) return;
    if (event.type === 'tool_execution_start') pending.set(event.toolCallId, event.args);
    if (event.type === 'tool_execution_end') { count(event.toolName, pending.get(event.toolCallId), event.result, event.isError); pending.delete(event.toolCallId); }
  };
  const receipt = () => ({ status_line: state.status_line, nudges: state.nudges, commit_nudge_turn: state.commit_nudge_turn,
    source: { ...state.source }, model: state.model, git: state.git, status_lines: state.statusLines,
    writes: state.writes, first_write_turn: state.firstWriteTurn, commits: state.commitTurns.length, commit_turns: [...state.commitTurns],
    fired: state.fired.map((f) => ({ ...f })) });
  // pi-agent-core turns an exception in afterToolCall into an error result for that tool: never let the budget do that.
  const safeAfter = async (ctx, signal) => { try { return await afterToolCall(ctx, signal); } catch { return undefined; } };
  return { active, note, hooks: active ? { beforeToolCall, afterToolCall: safeAfter } : {}, observe, receipt };
}

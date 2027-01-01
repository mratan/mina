# Delegation bookkeeping

`extensions/delegates/index.js` runs bounded children through the `Agent` tool. This note describes what a parent can rely on
in the records of a child, and what those records do not establish.

These rules prevent three problems that occur in practice:

- A delegate without research tools gets a literature task, and it cannot do the task.
- The final narrative of a child understates or overstates what the child did, for example "work completed: none" after two successful searches.
- A parent reads the full result of a child again and again only to know its status.

## Where children run

The tools of a child run in one of two modes. The launcher selects the mode (`--subagents`, or `MINA_SUBAGENTS`).
The delegation itself does not change with the mode: records, receipts, turn limits, the limit of running children (8 by default, `MINA_MAX_SUBAGENTS`),
model selection, transcripts, steering, stops, and retries are the same in both modes.
Only the tools of the child and the read of a project role file change (`extensions/delegates/execution.mjs`).

| Mina | `--subagents` | Child tools | What confines them |
|---|---|---|---|
| Sandboxed (default) | `sandbox` (default) | Sandbox workers with the settings of the session | bubblewrap (macOS: Seatbelt) |
| Sandboxed | `host` | Refused: Mina does not start | — |
| `--nosandbox` | `sandbox` (default) | Sandbox workers with the `--sandbox-*` settings and `sandbox.json` | bubblewrap (macOS: Seatbelt) |
| `--nosandbox` | `host` | Pi's native tools in the Pi process, with your permissions | Nothing |
| Either | `off` | No `Agent` tool | — |

Each child record has `execution`: `mode` (`sandbox` or `host`), `confinement` (`bubblewrap`, `seatbelt`, or `none`), and
`supervisor` (`sandboxed` or `not_sandboxed`, for the parent Pi). The `Agent` tool description and the system prompt of the
child also state the mode.

### What each mode guarantees

- **Sandbox workers, sandboxed Mina.** The guarantees of [the sandbox](sandbox.md) apply to the child. Read grants of the
  session apply to the child from its next call.
- **Sandbox workers, `--nosandbox`.** Each file operation and command of the child runs in a worker with the same rules:
  writable folders, read-only folders, hidden credential paths, and the network level of `--sandbox-net`. The child does not
  see other host paths. The launcher checks the folders as for the sandbox. On Linux, it also starts a test worker before Pi
  starts. On macOS, it checks the native helper, and the Pi process starts a private sandbox supervisor at the first launch.
  The parent Pi, its own tools, `!` commands, and goal checks are not sandboxed. Protected checks do not get their
  snapshot. The parent can read, run or commit the files that a child writes, without a sandbox. Thus this mode confines
  the tool calls of each child. It is not a boundary for the session.
- **Host.** The child has your permissions: it can read, write, and run all that you can, with your environment variables.
  The tool list of a role (for example the read-only `independent` role), the turn limit, the limit of running children, and
  the receipts are bookkeeping. They are not confinement.

In all modes, a child has no `mina_host` grants, no compaction, no handoff, and no discovery of extensions or skills.

In sandbox workers, a `bash` call of a child without its own `timeout` stops after 120 s. To change this default, set
`MINA_COMMAND_TIMEOUT_S` or `commandTimeoutS` in `sandbox.json` ([usage](usage.md#limits-and-instances)). The `timeout` of a
call wins. A host child has Pi's bash tool, which has no default limit.

### No fallback

Mina never selects host mode because the sandbox failed:

- If the workers of `--nosandbox --subagents sandbox` cannot start, Mina does not start.
- If you do not give `--subagents` and the workers cannot start under `--nosandbox`, Mina starts without its subagents.
  The startup message gives the reason.
- A sandboxed Mina refuses `--subagents host`. A sandboxed Pi has only its outer layer to give a host child, and that layer
  sees more than a worker, for example Pi's credentials.
- If the egress proxy or the macOS sandbox supervisor of the workers does not start, that launch fails before a model request.

### Other delegation extensions

`pi-subagents` registers the same tool names (`Agent`, `get_subagent_result`, `steer_subagent`). Pi keeps both extensions
loaded and gives each tool name to the first extension that registers it. To prevent split tools, Mina handles the two cases:

- A sandboxed Mina, `--fast` and `--lean` do not load other extensions. Mina's subagents are on.
- `--full --nosandbox` loads your Pi packages and the project's packages. If your settings or the project's
  `.pi/settings.json` load `pi-subagents`, or `~/.pi/agent/extensions/pi-subagents` exists, Mina's subagents are off. The
  startup message says so.
- With an explicit `--subagents sandbox` or `host` in that case, Mina's subagents are on and `pi-subagents` does not load.
  Pi cannot leave out one package for one launch, so this launch loads no extension from your Pi or project settings,
  as a sandboxed Mina does (`--no-extensions`). Mina loads its own copies of the packages that it has, and it loads Pi's
  built-in extensions (`codemode`, `mcp`, `tool-search`, `llama.cpp`) that your settings do not turn off. The startup
  message and `--mina-dry-run` name each extension that is not loaded. Skills and prompt templates of the settings still load.

The subagents of `pi-subagents` are not Mina's. Mina does not sandbox them and does not record their receipts.
For other extensions that register an `Agent` tool, Pi shows a conflict diagnostic at startup, and Mina's tool is used.

## Required tools

`Agent` accepts `required_tools`, a list of tool names. Mina compares the list with the child's selected tools: the role's
declared tools, filtered by what the execution mode and the parent session provide. The child's selected tools never grow to meet it.
A missing tool refuses the launch before the transcript, the `Agent`, or any provider request exists. The refusal is not a
child start. The error names the missing tools and the child's actual tools. It distinguishes a tool the role does not declare
from a declared tool this session lacks. For research tools, it points to `subagent_type: "researcher"`.

Mina does not infer requirements from the prompt. A literature task needs a `researcher` child or an explicit `required_tools`.
Launch and finished receipts carry `tools` (actual) and `requiredTools`.

`supplement_get` joins the research tools a child may inherit. Only the parent's registered tool of that name is passed on, and
only when the role declares it.

### Code search in a child

A `delegate` or `general-purpose` child also gets `code_search` ([code search](usage.md#code-search)).
A project or user role gets it when its `tools:` line lists `code_search` and `read`.
The child's tools must run in sandbox workers. A host child never gets it.
The child's own file worker reads the code files. Thus the child finds only what it can read.

### Scripts in a child

A `delegate`, `general-purpose`, or `researcher` child also gets `mina_codemode` ([scripts over the read-only tools](research-literature.md#scripts-over-the-read-only-tools-mina_codemode)).
A project or user role gets it when its `tools:` line lists `mina_codemode`. The child gets the tool only in these conditions:

- The child's tools run in sandbox workers. A host child never gets it.
- The child has at least one tool that a script can call: a file tool (`read`, `grep`, `find`, `ls`, `code_search`) or a research tool. The script can call only the child's own tools of this type.
- bubblewrap is available (Linux). On macOS, a child does not get it.

Each call of a script goes through the steps of a direct call of the child: argument preparation, schema validation, and the
tool. A file call runs in the child's sandbox workers, as a direct call does. The child's receipts count each call under the name of its tool, for example `read` or `literature_search`, and the script itself
as one `mina_codemode` call. The child's transcript records each call as a `mina-codemode-call` entry.

A script of a child can make at most 50 tool calls, not 200. Thus one turn cannot do the work of many turns.
The scripts of all children and of the parent share one limit of 8 tool calls at the same time.

## Turn limits

A role's `max_turns` (in its `.md` file) is a ceiling. The default is 100 when the file sets none, and no role goes above 200.
The `max_turns` of an `Agent` call can lower the ceiling but never raise it. A larger request runs at the ceiling. The receipt then
carries `requestedMaxTurns` and a `maxTurnsNote` that names the ceiling and where it comes from. A resumed child keeps the
limit of its first launch. A `max_turns` on a resume is reported in the same two fields. A resume does not reset the turn count.
If no turns remain, start a new child with the same `task_id` and brief it on the partial work. The refused resume leaves
its previous result unchanged. To raise the ceiling, edit `max_turns` in the role file. The model cannot edit role files.

## Turn status and nudges

A child cannot see its turn count or its limit. Models misjudge their own turn number by a wide margin. So, after each turn's
tool calls, Mina appends a status line to the last tool result that ran:

```
[turn 23/60]                                                        status_line: turns (default)
[turn 23/60 · last commit: turn 14 · writes since last commit: 3]   status_line: full, git work tree, child has bash
[turn 23/60 · writes: 3]                                            status_line: full, no git or no bash, child has write or edit
```

A read-only child with `status_line: full` gets only `[turn 23/60]`.

`turn` is the number of model requests so far. A transport failure that is retried does not use a turn. Writes are
successful `write` and `edit` calls. A commit is a `bash` run that exited 0 and ran `git [options] commit` without `--dry-run`,
where exit 0 shows that the commit succeeded (alone, or in an `&&` chain to the end), or whose output has git's
`[branch sha] subject` line. Quoted text, comments and here-documents do not count, and neither do commits made by scripts
or aliases. A call that fails validation or names an unknown tool does not run, so it never carries the line. A turn whose
calls all fail in this way has no line.

At launch, the child's system prompt gets one note, and Mina never changes the note after that. With `status_line: off`, the
child gets no note:

- "The last tool result of each turn ends with a status line showing your turn number and limit."
- Then one of these, by the child's tools: "Work not committed or saved is lost at the limit. Committing what works, with
  a note on what remains, is a good outcome." (bash in a git work tree), or "Work not saved to files is lost at the limit.
  Saving what works, with a note on what remains, is a good outcome." (write or edit). A read-only child gets only the first sentence.

Nudges are one-shot lines, added after the status line:

- `final` (default): at turn `max_turns - 1`, "Your next reply is your final turn: report what is done, what is not, and
  commit shas; no further tool calls." Without git or bash, the line omits "commit shas". Mina does not remove the tools for the last request.
- `commit+final`: also, at the first turn from `commit_nudge_turn` (default 12) on, if there is no commit yet: "No commit
  yet in this run." This needs a git work tree and bash, and it is skipped on the final-nudge turn.

Settings, from weakest to strongest: the defaults (`status_line: turns`, `nudges: final`, `commit_nudge_turn: 12`), then
`minaChildBudget["*"]` in Pi's settings, then the role file's frontmatter, then `minaChildBudget["<provider>/<modelId>"]`:

```yaml
---
name: worker
tools: read, write, edit, bash
status_line: full        # off | turns | full
nudges: commit+final     # off | final | commit+final
commit_nudge_turn: 10
---
```

```json
{ "minaChildBudget": { "*": { "status_line": "turns" },
                       "anthropic/claude-sonnet-4-5": { "status_line": "off", "nudges": "off" } } }
```

A model that already gets a budget signal from its provider (Claude Sonnet 4.5 and Haiku 4.5 get token warnings) can be
turned off with its own entry. The status line never shows tokens. An invalid value refuses the launch before any model request.

`status_line: off` with `nudges: off` gives the child of before: no hooks, the same system prompt and unchanged tool results.
The receipt's `budget` field holds the settings in effect and the source of each one. It also holds `status_lines`, `writes`,
`first_write_turn`, `commits`, `commit_turns` and `fired` (each nudge and its turn). These are counted in every mode,
including off. The child's transcript records the same fields as `mina:child-budget` entries, at launch and at the end of each run.
The text is appended to the persisted tool result. Earlier messages and the system prompt never change, so a provider's
prefix cache (llama.cpp slot KV included) stays valid. Command receipts and `get_subagent_result` with `run_id` show a
tool's output without the line.

## Request timeouts

Children use Pi's `httpIdleTimeoutMs` and `websocketConnectTimeoutMs` settings. `retry.provider.timeoutMs` takes precedence over `httpIdleTimeoutMs` for provider requests.
Mina reads the settings when it starts a child. Project settings apply only if the parent session trusts the project.
These settings do not change server or proxy deadlines.

## Session ids and shared endpoint slots

Each child sends its own session id (the id of its transcript) with its model requests. Pi passes it to the provider.
An OpenAI-compatible provider sends it as a header only when the model sets `compat.sendSessionAffinityHeaders` in
`models.json`. With `"sessionAffinityFormat": "openrouter"`, the header is `x-session-id`. A server can use the id to keep each
conversation in one session of its cache. A server that does not use it ignores it.

A local server with a fixed number of sessions (llama.cpp `--parallel`, gufo `--sessions`) keeps the cached state of one
conversation in each session. When more conversations than sessions take turns, a turn can land in a session that holds
another conversation. The server then prefills the full context again, and each turn can take minutes.
`~/.config/mina/slots.json` names such providers (see [usage](usage.md#shared-endpoint-slots)). Then each request of a
child, and of the main session, takes a slot of its endpoint first (`lib/endpoint-slots.mjs`):

- All Mina processes of the user share the slots of one endpoint (files in `~/.pi/agent/mina-slots/`), sandboxed or not.
  Requests wait in order of arrival. The activity of a waiting child says `waiting for a slot of <provider>: 8 of 8 in use, 2 ahead`.
  A waiting main session shows the same text in the status line.
- A conversation keeps its slot between its turns. It gives the slot up only when it is idle for `idleSeconds` and another
  conversation waits. A finished or stopped child gives its slot up at once. A resumed child takes a slot again.
- A stop or an abort ends the wait. The time in the queue is not a turn and is not a request timeout. It has no limit.
- The slot of a process that stopped is free again after 30 s.

The slots do not limit the number of running children (`MINA_MAX_SUBAGENTS`). Children over the slot count start and wait.
Other clients and other computers are not counted. `reserve` leaves sessions for them.

A tuning file can give the server's shared memory pool (`pool`, see [models](models.md#a-local-model-on-a-shared-server)).
Then Mina refuses an `Agent` call when the child does not fit in the pool beside the session and the running children.
The refused call starts no child.

## Retries of failed model requests

A child is a bare agent, so Pi's own retry does not apply to it. Mina retries a failed model request of a child when all of these conditions are true:

- Pi classifies the error as transient (`isRetryableAssistantError`), for example a connection error or a timeout.
- The error is not a context overflow and not the child's turn limit. A usage limit or a quota error is not transient.
- The child was not stopped, and the runtime is not shutting down.

Mina makes at most two retries. If `retry.maxRetries` is lower, Mina uses that value. If `retry.enabled` is `false`, Mina makes no retries.
The wait before each retry is Pi's backoff (`retry.baseDelayMs`, doubled for each attempt).

A reply that fails with an error runs none of its tool calls. Mina removes only that reply from the child's context and
continues. The tool results that the child has already received stay in its context, and no tool call runs again. The
transcript keeps the failed reply. A retried request does not use a turn. A stop or a shutdown during the wait cancels
the retry, and the child fails with the error. `retries` lists each retry with its attempt number and error (at most 200 characters).

Mina does not retry an output-limit cutoff, a refused or aborted request, or a failed tool call.

## Repetition stops

Mina stops a reply that repeats a word or a short phrase many times, and it retries the reply once
([usage](usage.md#when-a-reply-repeats-itself)). If the retry also repeats, the child fails with `termination: "repetition"`.
If the provider does not confirm that it cancelled the reply, Mina stops the reply at once, without a retry. The child
then also fails with `termination: "repetition"`.

The child does not wait for anything. Its run ends. Its receipts, its completed tool results, and its transcript stay. The
stopped reply and its tool calls do not enter its context. The parent sees the failure in the `Agent` result, or in the
completion message of a background child.

The record of the child has `repetition`:

| Field | Meaning |
|---|---|
| `block` | `text` or `thinking`: the part of the reply that repeated. |
| `unit` | The repeated word or phrase (at most six words). |
| `turn` | The turn of the child in which the loop occurred. |
| `contextTokens` | The size of the context before that reply. |
| `failuresInTask` | The repetition failures of all children of this task on this branch. |

The same context led into the loop twice: in the reply and in its retry. Thus a plain "continue" tends to loop again.
The error of the child gives the parent these options:

1. Start a fresh child with `salvage_from: "<child id>"`, and give the direction in the prompt. See below.
2. Resume the child with a message that names the loop and asks for one concrete different step, or for a write-up of
   the partial results now.
3. Do the remaining work in the parent, or split the task.

After two repetition failures in one task, Mina refuses a resume of the task's children before any model request. The
parent can still use `salvage_from` or do the work itself. The count includes all children of the task on the branch,
for example a fresh child that also looped.

### A fresh start (`salvage_from`)

`salvage_from` names a finished child on the current branch. Mina starts a new child for the same task, with the role
of the call. The earlier context is not carried over. The first message of the new child is a brief that Mina writes from
the transcript of the earlier child:

- how the earlier child ended, for example the repeated phrase;
- its original task;
- each tool call that completed: the tool, the arguments (at most 300 characters), `ok` or `error`, and the first 200
  characters of the result, without Mina's status line (the last 80 calls);
- its last report;
- the prompt of the call, as the direction for this attempt.

Stopped replies and their tool calls are not in the brief. The new child gets a new id. Its record has `salvagedFrom`.
`salvage_from` works after any failure, not only after a repetition stop. It cannot be used with `resume` or with a
different `task_id`. A child that still runs cannot be the source.

Each retry and each stop for repetition is also an entry of the child's transcript (`mina-repetition`): the action, the
reason of a stop (`after_retry` or `unconfirmed`), the block, the repeated unit, the model, the thinking level, the context
size and the turn. These entries are data for later changes of the guard. They do not go to the model.

## Instructions to every child

Each child's system prompt ends with the same instruction, whatever its role file says (only the turn-status note of
"Turn status and nudges" can follow it). It tells the child to use its own
technical judgment, to treat a method in the brief as a suggestion, to say when an assumption in the brief is wrong, and to
report uncertainty and any verification that it did not complete. It also tells the child not to override a constraint
that the brief gives as the operator's, and to report the conflict instead.

A child does not see the operator ledger. The `Agent` tool description tells the parent to put the operator's standing
constraints that apply into the brief, together with the objective and the evidence it wants.

## Receipts and outcome

Each child record carries `receipts`, which are counted from the structured result of every finished tool call:

- `calls` and `errors` in total, and per tool `calls` plus a count per outcome.
- Outcomes come from `details.status` (`ok`, `partial` for `ok_partial_text`, `unavailable` for `FULLTEXT_UNAVAILABLE`,
  `unsupported`, `not_found`, `empty`, `invalid`, `ambiguous`, `expired`, otherwise `other`). They also come from a numeric HTTP status
  with `truncated` (`web_fetch`), and from `research_search`'s per-backend calls. A result without a status falls back to
  `details.outcome`, as `literature_db` reports it (`ok`, `empty`, `not_found`). `empty` and `not_found` are counted as such; neither
  says anything about the task. A thrown or flagged tool failure is `error`. Only own fields count: a status such as
  `"constructor"` or `"__proto__"` is `other`.
- Tool names are whatever the child's model called, including tools it was never given (those calls are errors). Each name
  gets its own entry, `__proto__` and `constructor` included. A name in the receipts is not a grant: `tools` lists only the
  granted tools. The published `receipts.tools` table has no prototype, so no name in it reaches an inherited property.
- Per tool: `items` (returned results, passages or sections), and `zero_items` for a successful call that returned nothing. This is not a failure.
  `backend_failures` counts backends that failed inside an otherwise successful search, and `temporary` counts temporary unavailability.
  For paper tools, `missing_paper` and `missing_section` separate the two kinds of `not_found`.
- `error_samples`: the last five error messages, at most 200 characters each, with terminal controls removed.
- `unfinished`: tool calls that started but did not report an end, for example after an abort.

Receipts never read result text, output files or controller paths. Tools without a structured status (`read`, `write`, …) count
only calls and errors.

`execution` records where the child's tools ran ([where children run](#where-children-run)). Records written before this field existed do not have it.

## Command receipts

Each child record with at least one `bash` run carries `commands`:

- `cwd`: the working folder of the child's commands. A command can change folder itself.
- `total`, `exited_0`, `exited_nonzero`, and `no_exit`: counts for all runs. Runs that did not finish are in `total` only.
- `runs`: the last eight runs. Each run has `run_id`, `command` (at most 200 characters), and `status`. It can also have
  `exit_code`, `seconds`, and `log` (the file with the full output, when the output was too large for the result).

`status` comes from the structured result of the bash tool, not from the child's report:

| Status | Meaning |
|---|---|
| `running` | The run started and has not ended. |
| `exited` | The shell reported `exit_code`. |
| `interrupted` | The child's run was aborted during the command. |
| `timed_out` | The command reached its timeout. |
| `killed` | The command ended without an exit code, for example by a signal. |
| `error` | The tool failed without an exit status, for example a sandbox refusal. |
| `no_exit_status` | The tool succeeded but reported no exit code. |

An exit code of 0 is not a verified test pass. It only shows that the shell exited with 0. The assertions are in the output.
`get_subagent_result({ agent_id, run_id })` returns the command, its status and its output text, paged with `offset` and
`max_chars`. It reads a live child's context, or else the child's transcript in the controller's `mina-subagents` folder.
It never reads a transcript path outside that folder. The output is the text that the child received: Pi's bash tool keeps
the end of a large output, and `log` names the file with the rest.

`outcome` is `{ lifecycle, termination, task: "unknown", evidence: "unknown" }`. `lifecycle` repeats `status`. `completed` means
that the child process stopped without an error, not that the assignment was done.

`termination` is set when a run ends. It tells how the run ended, not whether the task is done:

| Termination | Cause |
|---|---|
| `normal` | The model ended its last reply without an error. |
| `output_limit` | The last reply reached the output limit (`stopReason: length`). |
| `transport` | A transient provider error, after the retries. |
| `provider_error` | A provider error that is not transient, for example a usage limit. |
| `context_overflow` | The context did not fit the model's window. |
| `turn_limit` | The child used all its turns. |
| `stopped` | A person stopped the child. |
| `repetition` | Mina stopped a reply that repeated a word or phrase, after one retry ([repetition stops](#repetition-stops)). |
| `aborted` | The model request was aborted for another reason. |
| `shutdown` | The runtime shut down during the run. |
| `exception` | The run failed with an internal error. |
| `other` | The child failed for a reason that is not in this list. |

A count of `normal` terminations is not a count of correct or verified results. Mina has no structured completion report
from children. It does not derive task or evidence completion from the final narrative or from successful calls. The
parent judges completion from the receipts, the report and its own checks. The narrative stays verbatim in `result`.

`stopReason` records how the last model reply ended. If the provider reports `length` on the final reply, the child is `failed`,
not `completed`. `result` contains the partial text from that reply, or no text if the reply contained only reasoning.
The failure notification gives the reason. If the child has turns left, use `Agent` with `resume` set to its id and a prompt
to continue. This keeps the conversation, tools, and remaining turn budget. Mina does not retry cutoffs automatically.

## Tasks and supersession

`task_id` names a task (1–64 of `A-Z a-z 0-9 . _ : -`, default: the child id). A new child with the same `task_id` is a further
attempt of that task. It is refused while an earlier attempt still runs, and while another launch of the task is still starting.
The task id is reserved synchronously, before the role definition loads, so two simultaneous launches cannot both start. A resume
is refused on the same terms. `supersedes` lists task or child ids on the current branch that this child replaces. Refused before
any reservation or request: unknown ids, a task superseding itself, and a direct or indirect cycle (B supersedes A, then A
supersedes B; or A→C→B→A). A plain retry of A without `supersedes` stays valid. A resumed child keeps its task and cannot
supersede.

A launch refused before its child record exists is not a child start, and it does not hold one of the places for running children.
This covers an unknown role, an unreadable definition, an unknown model, an invalid `max_turns` and a missing required tool,
and in each case no provider request is made. It also frees its task id.

`get_subagent_result({ task_id })` returns the task's `attempts`, which are the last 20, with status and error. It also returns `supersedes`, `supersededBy`
and a summary of the latest attempt without result text. Superseding does not change an earlier record: a failed attempt stays failed, and
a completed one is not marked done.

The task state is rebuilt from the current branch on every read, from `Agent` tool-result details (launch receipts) and
`subagents:record` entries. An abandoned branch contributes nothing. A child launched in the current turn, whose result is
not on the branch yet, counts when the entry it was launched from is on the branch. A child of an earlier runtime is
readable from its branch record (`historical: true`). It cannot be resumed, steered or waited on. This includes a reload in the
same process with the same instance id: the earlier runtime's children stay in memory but are historical.

Branch authority: `supersedes`, `resume` and the `steer_subagent` tool accept only children launched on the current branch.
A child of this runtime launched on another branch (before a `/tree` switch) can still be read by `agent_id` for diagnostics,
marked `historical: true, off_branch: true`. It cannot be waited on, resumed, steered by the model or superseded from here.
Another runtime's in-memory child is shown only when the current branch launched it. The child viewer is a person acting, not
the model: it may still steer or stop any running child of this runtime.

Compatibility: an embedding whose `ctx.sessionManager` lacks `getBranch` or `getLeafId` has no branch to consult. There,
every child of this runtime counts as on the branch, and children of earlier runtimes never do.

## Reading results

`get_subagent_result({ agent_id })` still returns the full record with `result`, now with `resultChars` and `revision`.
`revision` increases when a run starts, when each tool call starts and ends (`toolUses`, `receipts` and `unfinished` change), and when the run
finishes. `resultRevision` is the revision at which the result text last changed.

- `summary_only: true`: everything except the result text: status, error, receipts, outcome, revision and `resultChars`.
  Use it for status checks. Completion still arrives as a notification; do not poll.
- `since_revision: N`: if the record is still at revision N, a short reply `{ id, status, revision, resultChars, unchanged: true }`.
- `offset` / `max_chars`: one page of the result with `resultOffset`, `resultChars` and `nextOffset` (`null` at the end).
  Offsets count UTF-16 code units. A page never starts or ends inside a surrogate pair, so a one-character page at an astral
  character returns two code units. An offset between the two halves of a pair fails, and the error names the offset before it.
  Pass `revision` from the first page. The read fails instead of mixing pages if the result text changed since that revision,
  for example when a resumed run finishes. Tool progress alone does not invalidate pages. An offset past the end fails.
  Nothing is cut silently.
- `wait: true` waits for a live child in every mode. It has no effect on a historical record.
- `run_id`: the output of one bash run. See [command receipts](#command-receipts). It cannot be used with `summary_only`,
  `since_revision` or `revision`.

## Limits

- The task view sees only this branch's launch results and records. A launch whose result lands on another branch after `/tree`
  is not merged.
- Old records, written before these fields existed, have no `revision`, `receipts` or `taskId`. They read as before, and
  `since_revision` never reports them unchanged.
- Receipts depend on each tool's structured `details`. A wrapper that drops `details` leaves only call and error counts.
  An unfamiliar status counts as `other`.
- Mina does not detect when a parent's own artifact has stale tasks or duplicate numbering.
  Supersession records the parent's explicit decision only.

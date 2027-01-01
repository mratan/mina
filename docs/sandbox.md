# The sandbox boundary

This document tells what the sandbox of Mina protects, what it does not protect, which limits apply, and how to stop an instance.
For the options and daily use, read [the sandbox](usage.md#the-sandbox) in the usage guide.
The mechanisms below are those of Linux (bubblewrap, systemd, cgroups). On macOS, Seatbelt and launchd give the same boundary; [macOS](macos.md) tells how, and where the behavior differs.

The harness controls authority and continuity. The agent selects its workflow.
A passed project check proves what the check examines. It is not an independent acceptance or a scientific qualification.

- [Goal completion](#goal-completion)
- [One local execution boundary](#one-local-execution-boundary)
- [Trusted resources and modes](#trusted-resources-and-modes)
- [Limits and local stop](#limits-and-local-stop)
- [Broker recovery](#broker-recovery)
- [What the sandbox does not protect](#what-the-sandbox-does-not-protect)
- [Not in scope](#not-in-scope)

## Goal completion

New goals use the completion policy `checks-only`.
Mina does not require doubt logs, number tables, file-time provenance, or extra critic or reviewer calls.
If you require scientific validators, they are part of the checks of the project.

- Working checks stay editable. Your explicit requirements stay binding.
- A failed check or a timeout prevents completion. Work without checks gets the label UNVERIFIED.
- Goals in an older format cannot complete under the `checks-only` policy. Mina does not silently give an existing goal a weaker contract.

### Protected checks

Protected checks run the exact bytes that you accepted, from a private snapshot:

- The check runner pins the source files before the run. A rename in the project during the run cannot change what the checker sees.
- The checker gets a private folder structure. Open file descriptors for the folder walk never go into the worker.
- The tool display never reads project files in the controller.

Existing project files and folders stay bound to their objects in the project.
New files at the top level of the project stay in the retained staging folder of the check. They do not go into the project automatically.
Thus, create output folders before protected checks if later checks read their outputs.
The staging folder contains placeholders for the mount points, not a full copy of the project.

Goal and handoff code reads and writes project files through the worker, also for amendment drafts.
A symlink in the project cannot send this code to the credentials or the configuration of the controller.

### Handoff

A handoff carries the times and recorded results of the checks. It does not run the checks.
If a protected file changed, a recorded PASS becomes NOT RUN.
An active goal continues in the successor session. A handoff outside goal mode does not make a new autonomous objective.

## One local execution boundary

Pi is the trusted controller. Commands that the model writes, and the file tools, run in workers that the kernel isolates.
The main tools, the subagents, the goal checks, and interactive `!` commands all use this boundary.

Each worker has only these items:

- The project and the data folders that you declare.
- Read-only system software, selected system files, Mina's skills, and Pi's documentation.
- A private home and a package cache for the instance, separate from the caches of the controller.
- Private PID, IPC, UTS, network, temporary, and runtime namespaces.
- A minimal device tree, without host GPU devices and without the user service bus.
- A fixed list of environment variables, without credentials or execution hooks.

On Linux, a worker for a `mina_codemode` script has less: no project, no declared data folders, no home, no output folder, and no network. It sees read-only system software, Node, and the script runner with its `pi-codemode` package. The script asks the controller for each tool call through the worker's standard input and output ([scripts over the read-only tools](research-literature.md#scripts-over-the-read-only-tools-mina_codemode)).

On Linux, a worker for `code_search` also has no project, no declared data folders, no home, no output folder, and no network. It sees read-only system software, a copy of the pinned asgrep program, and a private copy of the project's code files (read-only). It can write only the index. The session's file worker makes the copy, with the read rules of the session ([code search](usage.md#code-search)).

At startup, the launcher refuses unsafe writable folders, writable files with more than one hard link, sockets, and special files.
A hard-linked file is refused only when one of its links is not a writable path of the workers: outside the writable folders, hidden, or read-only. A file with all of its links at writable paths is accepted (cargo links `build-script-build` and `build_script_build-HASH` in one folder), because a worker can make such links itself. Each folder entry counts once, so nested roots or a folder mounted twice cannot complete the count.
The refusal lists the count and a few examples. For hard-linked git objects of a local clone, it gives the repair command `mina sandbox unlink-git-objects DIR`. Mina does not repair at startup: the scan changes no file.
The scan also refuses a repository that uses git data from a folder that the sandbox does not show (the `objects/info/alternates` of a shared clone, the `.git` file of a git worktree). Git would fail in the sandbox with errors that do not give the cause.
This scan runs once at startup, not before each tool call. Changes that trusted host processes make later are outside this scan.
A read-only data mount cannot give an outside inode to a separate writable mount through `link(2)`.

### Hidden folders

The paths in the `hide` list of `sandbox.json` (and the built-in credential paths) are masked in each worker.
On Linux, a hidden folder is an empty read-only tmpfs, and a hidden file is `/dev/null`. On macOS, the profile denies them.

The startup scan checks what a worker can reach. It leaves out a hidden folder only when all of these are true:

- The folder exists, and it is strictly inside a folder of the launch (the project, or a read or write folder).
- No folder of the launch and no exposed path (Mina's skills, Pi's docs) is inside it.

Thus a folder of the project that holds the sockets of a host service (for example `deploy/run`) does not stop the launch when you hide it.
The scan still refuses each socket, special file, and hard link at each path that a worker can reach.
For example, another name of a hidden socket outside the hidden folder stops the launch.
A hard link between two files in the hidden folder is accepted: no worker can change those files.
A hard link from the hidden folder to a visible path in a writable folder is refused at the visible path. In a read-only folder, it is accepted, because the worker cannot change the file there.
A hidden file, a hidden folder of the launch, or a hidden folder that shows something inside it is scanned as before.
Read grants during a session scan all of the granted folder, also its hidden folders.
On macOS, the scan does not leave out hidden folders yet, so their sockets stop the launch as before. Mina has not yet tested on a Mac whether a worker can use `link(2)` or `clonefile(2)` to copy a file out of a folder that the profile denies.

These rules keep a hidden folder hidden when files change:

- The launch records the real path, the device, and the inode of each folder that the scan left out.
  Before each worker call, the folder must be the same folder at the same path, still hidden, with nothing shown inside it.
  If not, for example after a move or a replacement, no worker starts until you restart Mina.
- A worker cannot rename the parent folders of a hidden path in a writable folder, or the hidden path itself.
  On Linux, each one is a separate mount point in the worker (`EBUSY`). On macOS, the profile denies their unlink.
  Without this rule, a rename of a parent folder would move the hidden contents to a path that the next call does not mask.
  This applies to all hidden paths, also to the built-in credential paths.
- The roots and the hidden paths of the workers are the real paths at the launch. If a worker changes a symlink later, the change does not move a root or a hidden path.
- A trusted host process that moves a hidden folder during a worker call is outside this guarantee, as for the scan.
  Host workloads (`mina_host`) count as such processes: they do not get these pins. After such a move, the next worker call refuses.
  A workload without the command sandbox can read the whole host. A `{command}` workload in the command sandbox sees an empty home folder on Linux, but it can read the host outside the home folder.

A pinned parent folder is a mount point in the worker. This changes some file operations in that folder:

- A rename or a hard link between the pinned folder and another folder fails with `EXDEV`. `mv` copies the file instead. `git mv`, Python's `os.rename`, and tools that move a file atomically fail.
- The pinned folder itself cannot be removed or renamed (`EBUSY`), for example by a `git checkout` that deletes it.

### Network

- `open` (the default) permits public HTTP and HTTPS through the egress proxy. Raw access to the host or the LAN is not available.
- `packages` limits the proxy to package hosts.
- `offline` gives the worker no network.

The research tools and the model provider are trusted. They keep their own network connections, also to local research services that you configure.
An offline worker does not make these tools offline.
One exception: the web fetches of the research tools follow the level. These are `web_fetch`, `supplement_get`, and a paper reference that is a URL.
Under `packages` and `offline`, these web fetches are off.

## Trusted resources and modes

All sandboxed modes load explicit Mina extensions, not executable project code that Pi finds.
Executable project configuration and project prompt templates stay off.

- `--full` resolves your global, configured, and package skills with Pi's own rules, without their extensions.
  Mina validates their paths and gives workers read-only access to each skill folder. It reads the project's `AGENTS.md` and `CLAUDE.md` through the worker.
- `--fast` and `--lean` load smaller sets of resources.
- The research skill always loads explicitly.

Mina refuses a skill alias that the agent can write, and a helper folder that contains private controller state.
It also refuses symlink chains that go through writable folders.
Sign-ins, model definitions, and your configuration stay outside the paths that the agent can write.
Extra extensions that you load explicitly are trusted host code. The sandbox does not contain them.

These rules apply to the installation:

- The Mina installation and its packages must be outside the writable folders.
- Data, virtual environments, and linked worktree metadata outside the project need their own folder options.
- The terminal UI and RPC mode are the supported interfaces for long sessions. Print and JSON mode are Pi's one-shot interfaces.
- To develop Mina with Mina, run an installed copy and edit a separate checkout.

If bubblewrap or the systemd user session is missing (on macOS: the native helpers), Mina refuses to start. There is no fallback without the sandbox.
On Linux, Mina also starts a test worker inside the outer layer at launch. If it cannot start, Mina refuses to start rather than open a session in which every tool call fails.
`mina --mina-dry-run` shows the result of this test (`sandbox.workers`) and the bubblewrap of the outer layer (`sandbox.outer`).

`--nosandbox` leaves this boundary on purpose, and it also turns off the local limits.
The tools of subagents then still run in sandbox workers, unless you give `--subagents host` ([delegation](delegation.md#where-children-run)).
Those workers confine the tool calls of subagents. They are not a boundary for the session.

### Ubuntu AppArmor

On Ubuntu, a sandboxed Mina needs a one-time setup with `sudo`. The other tested distributions (Arch, CachyOS, Debian 13) need no setup.

Ubuntu's `apparmor` package installs the profile `bwrap-userns-restrict`. When `kernel.apparmor_restrict_unprivileged_userns` is 1, this profile gives each process that `/usr/bin/bwrap` starts the `unpriv_bwrap` profile, which denies every capability.
Mina's sandbox nests: Pi runs in the outer layer and each tool call in an inner worker. Thus the inner bubblewrap fails with `No permissions to create a new namespace`.
The kernel log shows `apparmor="DENIED" profile="unpriv_bwrap" capname="sys_admin"`.

To see if your machine has this restriction:

```sh
cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns   # 1: restricted
ls /etc/apparmor.d/bwrap-userns-restrict                    # present: the bwrap profile is installed
```

You do not have to check by hand. Without the setup, Mina refuses to start and prints the install command.

The fix is a root-owned copy of bubblewrap for the outer layer, with its own profile (`contrib/apparmor/mina-bwrap`).
Run the install script from the Mina checkout, as the user who runs Mina:

```sh
sudo bash contrib/apparmor/install-mina-bwrap.sh install   # also: status, remove
```

- The script copies `/usr/bin/bwrap` to `/usr/local/bin/mina-bwrap` (owner root, mode 0750, group: your primary group), loads the profile, and tests nesting as you.
  Members of that group can also run the copy. On Ubuntu, your primary group is normally your own.
- Mina uses `/usr/local/bin/mina-bwrap` for the outer layer only when it and each folder above it are owned by root and writable by no one else. Otherwise it uses `/usr/bin/bwrap`.
- The inner workers always use `/usr/bin/bwrap`, with `--disable-userns` and `--cap-drop ALL`: the model's commands cannot create namespaces or hold capabilities.
- The profile lets Pi (the trusted controller) create user namespaces. It does not change the machine-wide setting or any other program.
- `status` shows the installed files, if the profile is loaded, if nesting works, and the AppArmor label of an inner worker.
- After a bubblewrap package update, run `install` again. Mina warns at each launch while the two versions differ.
- The script installs one copy, for the user who runs `sudo`. If you run it for a second user, the copy goes to the group of that user, and the first user loses access.
- The host broker accepts a session whose outer layer is this copy. It checks the running file (root-owned, the same file), not the name. The broker still refuses a worker command.
- `remove` deletes the copy and the profile. A sandboxed Mina then refuses to start on that machine; `mina --nosandbox` still starts.

## Limits and local stop

One systemd scope with a UUID name contains the controller, its workers, and its local child processes.
These are the default limits:

| Limit | Default |
|---|---|
| Total time | No limit |
| CPU | The number of cores, maximum 8 |
| Processes | 1024 |
| Memory | Half of the host memory, maximum 32 GiB |

At the memory limit, the kernel stops the largest process in the instance. The rest of the instance, the agent too, continues.

You can set positive integer limits in `~/.config/mina/sandbox.json`. Set `maxWallS` only if you want a deadline:

```json
{
  "read": ["/data/reference-panel"],
  "write": ["/data/analysis-output"],
  "network": "open",
  "limits": {
    "maxWallS": 86400,
    "memoryBytes": 34359738368,
    "cpuPercent": 800,
    "maxProcesses": 1024
  }
}
```

A command of the agent without a `timeout` stops after 120 seconds.
To change this limit, set `"commandTimeoutS"` at the top level of `sandbox.json` (not in `limits`), or set `MINA_COMMAND_TIMEOUT_S`. The variable has priority.
An invalid value in the file stops the launch. An invalid variable refuses each command without a timeout.

### Stop an instance

A normal start shows no instance information. `--verbose` shows the instance ID, the limits, and the stop command.

1. List the instances:

   ```sh
   mina status
   ```

2. Show one instance:

   ```sh
   mina status INSTANCE_ID
   ```

3. Stop the instance:

   ```sh
   mina stop INSTANCE_ID
   ```

`mina stop` stops only the scope of that UUID, and it makes sure that the cgroup has no processes left.
Artifacts and records stay. The stop does not restore hardware settings or delete evidence.

CAUTION: `mina stop` does not stop broker jobs, and it does not cancel a broker request that was already sent.
Use `mina_host` `workload_status` and `workload_stop` for these jobs. Their locks, deadlines, and restoration duties stay in force.

### Subagents and outputs

- The `Agent` tool permits eight children at the same time by default (`MINA_MAX_SUBAGENTS` changes this). The total number of child starts has no limit.
- Each child has a fixed tool set, no host tool, and no resource discovery.
- Each child has a limited number of turns, at most 200. A resume or a handoff does not reset this allowance.
- Saved files, transcripts, partial reports, and errors stay separate.

Large outputs of the model's commands stay readable at `/run/mina-outputs`. They are kept on the host in `~/.local/share/mina/artifacts/INSTANCE_ID`.
A later instance can read retained data if you add that folder with `--sandbox-read`.
These limits are coarse. They are not provider billing, disk quotas, or a count of scientific attempts.

## Broker recovery

The optional host broker keeps its own protections: registered profiles, one-use confirmations, admission budgets, locks, deadlines, and verified stops.
A registered workload can go past the local worker boundary on purpose. Its configuration needs a separate review.
Workload code that is not contained acts with your host permissions. Use only reviewed profiles for unattended work.
A narrow operation name does not make a narrow workload profile.

The client attaches a stable request identity to each workload request:

- A repeated, identical request in one session returns the existing observation. It does not start or charge a second job.
- A changed request with the same identity is refused.
- The broker writes a durable intent before the launch. After a restart, an incomplete intent stays blocked. It does not permit another launch.

A status by request ID is a stored observation. Follow the returned job ID for the current state.
Records do not restore grants, reset counters, or prove execution.
After a broker restart, the budget coverage is unknown, and configured budgets block new admissions.
A timeout does not prove a cancellation. Errors keep the request ID for reconciliation.
An older broker refuses the new request format. The client does not fall back to an older protocol.

## What the sandbox does not protect

- **Changes in the project.** The agent can change or delete each file in the project, also in `.git`. Commit frequently, or keep a backup. See [why git is not sufficient recovery](architecture.md#why-git-is-not-sufficient-recovery).
- **Data that leaves the computer.** Declared project data can leave through the model provider, the research tools, and public web requests.
- **Secrets in your data.** The sandbox does not find secrets inside the folders that you declare.
- **Exploits.** The sandbox does not protect against kernel, decoder, or trusted-extension exploits.
- **A hostile host.** It does not protect against hostile host processes or a host that is already compromised.

The tests of the sandbox use disposable files, processes, scopes, scripted providers, and isolated brokers.
They are not a formal security audit.

## Not in scope

The sandbox does not give these functions:

- General capability grants for an instance.
- Graphs of decisions or evidence, and ledgers of scientific attempts.
- Full accounting of billing or storage.
- Automatic recovery of authority after a restart.

# The host profile

The sandbox stops the agent from doing harm on the host. It also stops some legitimate engineering work:

- The agent cannot see the lock files that host runners use, because its `/tmp` is private.
- The agent cannot reach your systemd user manager, because its runtime folder is private.
- The agent has no monitor that continues after its session ends.
- A sandboxed command without a timeout stops after 120 seconds by default (`commandTimeoutS`). A longer job needs a workload of the broker.

Without help, the agent must give this work to you. Or it makes a private lock that no host runner can see, which gives no protection.
The host profile adds one narrow, audited route out of the sandbox. The sandbox stays on and does not change for the agent's own commands.

- [The parts](#the-parts)
- [Set up](#set-up)
- [Write the policy yourself](#write-the-policy-yourself)
- [Defaults for unregistered projects](#defaults-for-unregistered-projects)
- [Share the GPUs of a machine](#share-the-gpus-of-a-machine)
- [Change the host policy](#change-the-host-policy)
- [Operations and approval](#operations-and-approval)
- [Admission budgets](#admission-budgets)
- [Capability preflight](#capability-preflight)
- [Retained workload output](#retained-workload-output)
- [Pushing](#pushing)
- [Resource coordination](#resource-coordination)
- [Containment](#containment)
- [Parameterized workloads](#parameterized-workloads)
- [Deployment verification](#deployment-verification)
- [Monitoring and alarms](#monitoring-and-alarms)
- [Who can call the broker](#who-can-call-the-broker)
- [macOS](#macos)
- [Tests](#tests)
- [Limits](#limits)

## The parts

| Part | Where | What it does |
|---|---|---|
| Host broker | `host/hostd.py`, user service `mina-hostd` | Runs outside every sandbox. It does a fixed list of operations on what you registered, and it logs each one. No model takes part. |
| Registry | `~/.config/mina/host.json` | The resources and services of the machine, and for each project its access level or its own entry: services, resources, workloads, monitor paths, and the approval level of each operation class. Optional defaults apply to unregistered projects in folders that you name. The agent cannot write it. |
| Workload holder | `host/lockrun.py` | The main process of each workload unit. It takes the locks (it can wait for them), examines the resources again, runs the command, and records the result. |
| Launcher session | `bin/mina.mjs` | Opens a host session when the broker runs. On the first interactive start in a project, it asks you for the access level of the project. It binds the broker socket folder and a grant file for this launch into the outer sandbox layer. |
| Mina client | `extensions/host/` | The `mina_host` tool, the capability list in the system prompt and in `.mina/host-capabilities.json`, and alarm delivery. |

## Set up

When there is no `host.json`, the first interactive start of `mina` offers the setup once: on Linux on a machine with an NVIDIA or AMD GPU, and on macOS.
You can also start it at any time:

```bash
mina host setup
```

The setup does these steps:

1. It finds the GPUs. For each NVIDIA GPU that no resource covers, it makes a machine resource `GPU_<index>`. All AMD GPUs share one resource, `GPU_AMD`.
   If the policy has no machine resources yet, it uses the layout of [share the GPUs of a machine](#share-the-gpus-of-a-machine):
   each GPU resource also holds the host-quiet lock shared, `QUIET` holds it exclusive for a timed measurement, and `BUILD` holds it shared.
   If the policy has machine resources, their scheme stays: a new GPU gets only its own lock file.
   On macOS, the setup makes no resource for the Apple GPU, because apps and the window server use it too. Jobs can still use Metal.
   To make GPU jobs wait for each other, add a resource with `"device": {"apple_gpu": true}` (see [differences from Linux](#differences-from-linux)).
2. It shows the lock files that programs hold now, and asks for the folder of the GPU lock files.
   The default is the folder of the lock files that the policy has already, or `/tmp/mina-locks`.
   If your own scripts lock the GPUs, give their folder and use the same file names (`NAME.lock`). Then your scripts and Mina's jobs wait for each other.
3. It asks for the longest job (default: 1 hour).
   For trusted projects, it also asks if their jobs can use the network, and if the agent can restart services without a question (both default: no).
4. It shows the diff and the risk flags, and writes `host.json` after you confirm.
5. It installs and starts the broker as a user service, if it does not run: `mina-hostd` (systemd) on Linux, the LaunchAgent `com.mina.hostd` on macOS.
   On macOS, it first builds Mina's helpers (`npm run macos:helpers`) if they are missing or out of date, after it asks you.
   The helpers need the Command Line Tools.

The setup keeps the resources and settings that the policy has already. If you run it again, it writes nothing that did not change.
Without a terminal, give the answers as options and add `--yes`:

```bash
mina host setup --yes --lock-dir /tmp/mina-locks --max-hours 2 --network offline --restart ask
```

`--no-install` does not start the broker. The setup also does not install the user service when `MINA_HOST_CONFIG`, `MINA_HOST_STATE`, or `MINA_HOST_RUNTIME` is set, because the service uses the default paths.

### The access level of a project

On the first interactive start in a project that has no host policy, `mina` asks you one question before the sandbox starts:

```text
mina: this project has no host access yet: /home/you/work/myproject
  What may the agent do on this machine outside its sandbox? (GPU jobs, jobs that outlive the session, service restarts)
    [l] look only: it sees the GPUs and services, and changes nothing
    [a] ask me: it runs jobs and restarts services after you approve each one
    [t] trusted: the same, without asking
    [n] no host access (Mina does not ask again)
  Change it later in the project folder with: mina host access LEVEL
  Choice [l/a/t/n, Enter: not now]:
```

| Level | What the agent can do |
|---|---|
| `look` | `inventory`, `capabilities`, service status and logs (class `observe`). Nothing that changes the host. |
| `ask` | Also jobs (`run` without a resource, and `run-NAME` for each machine resource), reservations, monitors, and service restarts. You approve each one. |
| `trusted` | The same as `ask`, without approval. Restarts and the network follow the answers of `mina host setup` (`presets.trusted`). |
| `none` | No host session. Mina does not ask again. |

Mina saves your answer in `host.json` as `"projects": {"<path>": {"preset": "<level>"}}`. Enter saves nothing: Mina asks again at the next start.
These rules apply:

- Mina asks only when standard input and standard output are a terminal. It does not ask in print, JSON, or RPC mode (`-p`, `--print`, `--mode`), or for a run that only shows something (`--help`, `--version`, `--list-models`, `--export`).
  It also does not ask when `MINA_HOST=0` or `MINA_HOST_ASK=0` is set.
  Without the question, the project gets the limited session (see [projects that are not registered](#projects-that-are-not-registered)).
- Mina does not ask for a project that has its own entry, or that gets the defaults.
- The answer is for the real path of the project. A clone in another folder, or a moved project, is a new project: Mina asks again.
  Mina does not use the git remote to find a project, because the agent can write `.git/config`.
- The agent cannot set a level. The broker refuses `access_set`, and a `project_register` with `preset`, from `policy_propose`.

To show or change the level, use `mina host access` in the project folder. A change applies at once, also to a session that is open:

```bash
mina host access            # shows the level
mina host access trusted    # sets it (diff, risk flags, confirmation)
mina host access reset      # removes it: Mina asks again at the next start
```

The jobs of a preset project run in the broker's command sandbox. They can write only in the project, and they are offline unless the project is trusted and `presets.trusted.network` is `open`.
On Linux, they see an empty home folder. Only the project comes back (see [parameterized workloads](#parameterized-workloads)).
Each job runs at most `presets.max_s` seconds (default 3600). A job that waits for a resource waits at most 900 seconds.

A preset project can also have its own keys, for example a pinned workload or a service.
The broker merges `classes`, `workloads`, `resources`, and `services` with the preset by name: an own item replaces the preset's item of the same name. Other own keys replace the preset's value.
The agent can propose own keys with `policy_propose`, as for a registered project. `preset` stays.

### Services of the machine

A service that all projects use, for example a safety watchdog, goes into the top-level `services`, with an absolute `source_root`:

```json
"services": {
 "my-safety-watchdog": {"unit": "my-safety-watchdog.service", "restart": "ask",
                        "source_root": "/home/you/work/tools", "sources": ["watchdog.py"]}
}
```

Every project with a host policy (own entry, preset, or defaults) gets the machine services. A service of the project with the same name replaces the machine service for that project.
The level of the `restart` class of the project still applies.

## Write the policy yourself

Use this procedure for a policy that the setup does not make, for example resources that share lock files with your own runners, or a project with pinned workloads.

1. Install and start the broker:

   ```bash
   python3 <mina>/host/hostd.py install
   ```

   This command writes `~/.config/systemd/user/mina-hostd.service` and starts the service.

2. Find the GPUs and the lock files of the machine:

   ```bash
   mina host discover
   ```

   The command shows each GPU with its bus ID and the resource that covers it.
   It also shows the lock files of the policy with their holders, and the lockouts.
   For each GPU that no resource covers, it prints a suggested change list. It does not change a file.

3. Write the resources of the machine at the top level of `~/.config/mina/host.json`.
   A resource is a set of lock files that your host runners use, plus the conditions for its use.
   All projects on this machine use these resources.
   The normal procedure is a change list that you apply with `mina host apply` (see [change the host policy](#change-the-host-policy)):

   ```bash
   mina host apply resources.json --dry-run    # shows the diff and the risk flags only
   mina host apply resources.json              # writes the change after you confirm
   ```

   A change list for one resource:

   ```json
   [{"kind": "resource_set", "scope": "machine", "name": "GPU_A",
     "resource": {"locks": [{"path": "/tmp/gpu-locks/GPU_A.lock", "turnstile": "/tmp/gpu-locks/GPU_A.turn"}],
                  "device": {"nvidia": ["00000000:01:00.0"]}}}]
   ```

   As an alternative, `mina host edit` opens a copy of the file in `$VISUAL` or `$EDITOR`. You can also edit the file directly and then run `mina host validate`.
   The example that follows shows the resources in the file: two GPU groups, a host-quiet lock for timed measurements, and a `BUILD` resource:

   ```json
   {
    "version": 1,
    "resources": {
     "GPU_A": {"locks": [{"path": "/tmp/gpu-locks/GPU_A.lock", "turnstile": "/tmp/gpu-locks/GPU_A.turn"}],
               "device": {"nvidia": ["00000000:01:00.0"]}},
     "GPU_B": {"locks": [{"path": "/tmp/gpu-locks/GPU_B.lock", "turnstile": "/tmp/gpu-locks/GPU_B.turn"}],
               "device": {"nvidia": ["00000000:02:00.0"]}},
     "QUIET": {"locks": [{"path": "/tmp/gpu-locks/HOST_QUIET.lock", "turnstile": "/tmp/gpu-locks/HOST_QUIET.turn"}]},
     "BUILD": {"locks": [{"path": "/tmp/gpu-locks/HOST_QUIET.lock", "turnstile": "/tmp/gpu-locks/HOST_QUIET.turn",
                          "mode": "shared"}]}
    },
    "projects": {},
    "defaults": {}
   }
   ```

   `QUIET` holds the host-quiet lock exclusively, for a timed measurement. `BUILD` holds the same lock shared.
   Thus, builds can run at the same time as other builds, but not during a timed measurement. See [resource coordination](#resource-coordination).

4. Register the project under `projects`. Use a change list with `project_register`, or `mina host edit`.
   The example that follows shows the entry in the file. It registers one service, two workloads, and its own version of `GPU_A`:

   ```json
   "projects": {
    "/home/you/work/myproject": {
     "classes": {"observe": "allow", "reserve": "ask", "workload": "ask", "monitor": "allow", "restart": "ask"},
     "services": {
      "my-safety-watchdog": {
       "unit": "my-safety-watchdog.service", "restart": "ask",
       "sources": ["scripts/watchdog.py"], "process_match": "scripts/watchdog.py",
       "restart_requires_idle": ["GPU_A"],
       "logs": ["/home/you/work/myproject/logs/watchdog.log"],
       "health": {"log": "/home/you/work/myproject/logs/watchdog.log", "pattern": "START watchdog pid={pid} ",
                  "fail_pattern": "ENFORCEMENT_FAILED", "timeout_s": 30, "stable_s": 30}}
     },
     "resources": {
      "GPU_A": {"locks": [{"path": "/tmp/gpu-locks/GPU_A.lock", "turnstile": "/tmp/gpu-locks/GPU_A.turn"}],
                "lockouts": ["/home/you/work/myproject/state/lockout-GPU_A"],
                "requires_active": ["my-safety-watchdog.service"],
                "device": {"nvidia": ["00000000:01:00.0"]}}
     },
     "workloads": {
      "gpu-smoke": {"argv": ["/usr/bin/nvidia-smi"], "resources": ["GPU_A"], "max_s": 60},
      "gpu-cell": {"argv": ["{command}"], "resources": ["QUIET", "GPU_A"], "max_s": 3600, "queue_s": 900,
                   "sandbox": {"write": ["{project}"], "network": "offline"},
                   "requires_fresh": ["my-safety-watchdog"]}
     },
     "monitor_paths": ["/home/you/work/myproject/logs", "/sys/class/hwmon/hwmonN"]
    }
   }
   ```

   The effective resources of a project are the machine resources, plus the project's own `resources`.
   When the project has a resource with the same name as a machine resource, the project's entry replaces the machine entry completely.
   The two entries are not merged. Thus, the project's `GPU_A` repeats the lock and the device, and adds a lockout and a supervisor.
   `capabilities` shows the source of each resource: `machine` or `project`.

5. Show what the agent can do in the project:

   ```bash
   cd /home/you/work/myproject
   mina host show                        # the effective policy of the project
   python3 <mina>/host/hostd.py status   # the capabilities, from the running broker
   ```

The broker reads `host.json` for each request. After a change, you do not restart it.

A project that is not registered gets a full host session if `defaults` applies to it (see the next section).
Otherwise, it gets a limited session until you give it an access level: the agent can see the machine with `inventory` and propose a registration with `policy_propose` (see [proposals from the agent](#proposals-from-the-agent)).
An older broker that does not support proposals gives such a project no host session.
`MINA_HOST=0` turns off the profile for one launch.

The broker keeps its state in `~/.local/state/mina/hostd/`. This folder and its audit log are private to your user (modes 0700 and 0600).

## Defaults for unregistered projects

The optional top-level `defaults` object is a project entry for projects that you did not register.
It has the same keys as a project entry, for example `classes`, `workloads`, `resources`, `max_reserve_s`, `max_monitors`, and `max_monitor_ttl_s`.
It also has the required `roots` list:

```json
"defaults": {
 "roots": ["~/work"],
 "classes": {"observe": "allow", "reserve": "ask", "workload": "ask"},
 "workloads": {
  "build": {"argv": ["{command}"], "resources": ["BUILD"], "max_s": 1800, "queue_s": 600,
            "sandbox": {"write": ["{project}"], "network": "offline"}},
  "gpu-cell": {"argv": ["{command}"], "resources": ["QUIET", "GPU_A"], "max_s": 3600, "queue_s": 900,
               "sandbox": {"write": ["{project}"], "network": "offline"}}
 }
}
```

These rules apply:

- A project gets the defaults only if its real path is strictly inside a folder in `roots`. The broker expands `~` and resolves symbolic links in `roots`.
- A root must be an absolute path or start with `~`. The broker ignores a root of `/`.
- The defaults never apply to a root itself, to `/`, or to your home folder.
  They also never apply in folders for credentials or in the folders of Mina's configuration and state, for example `~/.ssh` or `~/.config/mina`.
- A project under `projects` never gets the defaults. Its entry is complete: the broker does not merge it with the defaults.
- `{project}` in a workload of the defaults is the path of the project that uses it. This also applies to `argv`, `env`, `sandbox`, and the keys of `pin`.
- The broker ignores `services` in the defaults, because a service belongs to one project. The [machine services](#services-of-the-machine) apply.
  Thus, `requires_fresh` and `unit_active` monitors in the defaults can name only machine services. To give a project its own services, register it.

`session_open` gives `registered: true` and `policy_source: "defaults"` for such a project. `capabilities` also shows `policy_source`.
Audit records for operations on such a project contain `"policy_source": "defaults"`.
A remediation for such a project names a change to `defaults`, which changes all projects under `roots`.

Review the defaults as carefully as a project entry. With `ask`, you confirm each operation, but the workloads apply to every project under the roots.

## Share the GPUs of a machine

Use this procedure when more than one project on a machine uses the GPUs.
Each GPU gets one machine resource. All projects on the machine then use the same lock files, so their jobs wait for each other.
The coordination is only for one machine. A machine on the same tailnet or LAN has its own broker and its own locks.

### Decide how jobs can overlap

Each resource has a list of lock files. Each lock is `exclusive` (the default) or `shared`.
A job holds all the locks of its resources while it runs.

| You want | Give the resource these locks |
|---|---|
| Jobs on different GPUs run at the same time. | A lock for the GPU, and no other exclusive lock. |
| A job on one GPU does not run during a timed measurement. | Also a host-quiet lock in `shared` mode. |
| A timed measurement has the host to itself. | A resource, for example `QUIET`, with the host-quiet lock in `exclusive` mode. The job lists it with its GPU. |
| A group of GPUs is always used together. | One resource for the group, with one lock. |

### Procedure

1. Find the GPUs and their bus IDs:

   ```bash
   mina host discover
   ```

   A GPU that no resource covers is shown as not covered. The command also prints a suggested change list.

2. Write a change list with one resource for each GPU, and the `QUIET` resource.
   Put a `description` on each resource. Its first sentence goes into the system prompt of the agent, so start with the device and its bus ID:

   ```json
   [{"kind": "resource_set", "scope": "machine", "name": "GPU_0", "resource": {
      "description": "GPU 0 at 01:00.0. Runs beside jobs on other GPUs, never during a timed measurement.",
      "locks": [{"path": "/tmp/gpu-locks/HOST_QUIET.lock", "turnstile": "/tmp/gpu-locks/HOST_QUIET.turn", "mode": "shared"},
                {"path": "/tmp/gpu-locks/GPU_0.lock"}],
      "device": {"nvidia": ["00000000:01:00.0"]}}},
    {"kind": "resource_set", "scope": "machine", "name": "GPU_1", "resource": {
      "description": "GPU 1 at 02:00.0. Runs beside jobs on other GPUs, never during a timed measurement.",
      "locks": [{"path": "/tmp/gpu-locks/HOST_QUIET.lock", "turnstile": "/tmp/gpu-locks/HOST_QUIET.turn", "mode": "shared"},
                {"path": "/tmp/gpu-locks/GPU_1.lock"}],
      "device": {"nvidia": ["00000000:02:00.0"]}}},
    {"kind": "resource_set", "scope": "machine", "name": "QUIET", "resource": {
      "description": "The host to itself for a timed measurement. List it before the GPU resources of the job.",
      "locks": [{"path": "/tmp/gpu-locks/HOST_QUIET.lock", "turnstile": "/tmp/gpu-locks/HOST_QUIET.turn"}]}}]
   ```

   If a safety watchdog guards the GPUs, add `"requires_active": ["<watchdog>.service"]` and the lockout files of the watchdog to each GPU resource.
   Add them only if the watchdog really watches these devices. If it does not, the check gives false protection.
   An AMD GPU uses `"device": {"kfd": true}` in place of `nvidia`.

3. Examine the change, then apply it:

   ```bash
   mina host apply gpus.json --dry-run
   mina host apply gpus.json
   mina host discover        # each GPU now shows "covered by machine:<name>"
   ```

4. Give the projects access. Use one of these procedures:
   - Give each project an [access level](#the-access-level-of-a-project). Its jobs get one workload for each machine resource.
   - Register each project with workloads that use the resources (see [write the policy yourself](#write-the-policy-yourself)).
   - Give all projects in a folder the same workloads with [`defaults`](#defaults-for-unregistered-projects).
   - Start Mina in the project and let the agent propose its registration. You approve the diff in a dialog (see [proposals from the agent](#proposals-from-the-agent)).

   A workload has a fixed list of resources. Thus, register one workload for each set of GPUs that the project needs, for example:

   ```json
   "gpu0-cell":  {"argv": ["{command}"], "resources": ["GPU_0"], "max_s": 3600, "queue_s": 900,
                  "sandbox": {"write": ["{project}"], "network": "offline"}},
   "gpu0-timed": {"argv": ["{command}"], "resources": ["QUIET", "GPU_0"], "max_s": 3600, "queue_s": 900,
                  "sandbox": {"write": ["{project}"], "network": "offline"}}
   ```

### Rules that you must keep

- **Lock order.** Every runner that uses the same lock files must take them in the same order: exclusive host locks first, then the GPU locks.
  In a workload, list `QUIET` before the GPU resources. If the order is different, two jobs can each hold a lock that the other waits for. They then block each other until `queue_s` ends.
  Nothing enforces the order. The agent gets this rule in its prompt.
- **Host runners outside Mina.** A script that uses the GPUs without the broker must take the same lock files, in the same order. If it does not, the broker cannot protect its jobs, and its jobs cannot protect the broker's jobs.
  Set `protocol_source` on a resource to the script, and `capabilities` makes sure that the script names the same lock files.
- **Bus IDs can change.** If you move a card, its bus ID can change. `mina host discover` then shows the GPU as not covered. Update the resource, and the configuration of your watchdog.
- **A project resource replaces a machine resource** with the same name completely. The project then stops using the machine locks and checks. `mina host apply` shows a risk flag for this.

### What the agent sees

The system prompt of each session lists the host capabilities of the project.
Each resource line tells the agent:

- **machine-wide** or **this project only**;
- **exclusive**, or which locks it **shares**;
- the first sentence of the `description`.

For the example above, the resource lines are:

```text
- resource:GPU_0 (machine-wide; shares HOST_QUIET; GPU 0 at 01:00.0)
- resource:GPU_1 (machine-wide; shares HOST_QUIET; GPU 1 at 02:00.0)
- resource:QUIET (machine-wide; exclusive; The host to itself for a timed measurement)
```

A section with the boundaries follows. It is the same in each session:

```text
Boundaries:
- A machine-wide resource is shared with the other Mina projects on this machine: their jobs wait for each other through the same host locks. Other machines are not coordinated. A project resource is for this project only.
- Your commands run without GPU devices. Use a GPU only through a mina_host workload: it holds the locks of its resources.
- A workload gets the broker resources of its registration. Its params cannot add resources.
- Reserve a resource only for the time that you use it. Only the operator clears a lockout.
- policy_propose can change this project's entry or add a new machine resource, not an existing machine resource, another project, or the defaults. In a proposed workload, list exclusive resources before shared ones.
```

A project that is not registered gets a short note, the list of machine-wide resources, and the same boundaries.
Thus, its agent knows what it can propose before it calls `inventory`.
The text has no timestamps, so the prompt cache of a local model stays valid. An older broker gives the resource names only, and no boundaries.

The boundaries are not only text. The broker and the sandbox enforce them:

| Boundary | Enforced by |
|---|---|
| No GPU devices for the agent's commands | The sandbox gives each worker a minimal `/dev`, without GPU, KFD, or DRI devices. |
| A workload gets only the resources of its registration | The broker takes the locks from `host.json`, not from the request. |
| Lockouts | The broker refuses a resource while a lockout file exists. It never deletes a lockout. |
| What `policy_propose` can change | The broker refuses other changes, and you approve each allowed change in a dialog. |
| The agent cannot change `host.json` | The sandbox never makes `~/.config/mina` writable. |
| Lock order | Not enforced. The agent gets the rule as text. |

## Change the host policy

There are two procedures to change `host.json`. Both use the same code (`host/policy.py`) for validation, changes, the diff, the risk flags, and the write.

- **You, in a terminal:** the `mina host` commands.
- **The agent, with your approval:** `mina_host policy_propose`. The broker shows you the diff in a dialog. It writes the change only if you approve it.

The broker reads the policy for each request. After a change, you do not restart it.

### The `mina host` commands

| Command | What it does |
|---|---|
| `mina host setup [--yes] [--lock-dir DIR] [--max-hours H] [--network offline\|open] [--restart ask\|allow] [--no-install]` | Finds the GPUs, asks a few questions, writes the policy, and starts the broker. See [set up](#set-up). |
| `mina host access [look\|ask\|trusted\|none\|reset] [--project DIR] [--yes]` | Shows or sets the access level of the project of the current folder. See [the access level of a project](#the-access-level-of-a-project). |
| `mina host discover [--json]` | Shows the GPUs (bus IDs), the resources that cover them, the lock files with their holders, the lockouts, and suggested resources. It changes nothing. |
| `mina host show [PROJECT] [--json]` | Shows the effective policy of a project: its source (`project` or `defaults`), the classes, the resources, and the workloads. The default is the project of the current folder. |
| `mina host validate` | Shows the errors and the warnings of `host.json`. |
| `mina host apply FILE\|- [--project DIR] [--dry-run] [--yes]` | Applies a change list from a file or from standard input. |
| `mina host edit [--yes]` | Opens a copy of `host.json` in `$VISUAL`, `$EDITOR`, or `vi`. Then it examines the copy and applies it. |

The exit status is 0 for success, 1 for a refusal or a failure, and 2 for a usage error.
`MINA_HOST_CONFIG` selects another policy file, for example for a test.

`apply` and `edit` show the diff and the risk flags before they write. Then they ask you to confirm.
Without a terminal, they refuse, unless you add `--yes`. `--dry-run` shows the diff and writes nothing.
`edit` records the SHA-256 of the file when it starts. If another change writes the file before you finish, `edit` refuses and writes nothing.
After a write, the commands show the backup file and tell you that no restart is necessary.

The agent cannot use these commands. Its sandbox cannot write `~/.config/mina`.

### Change lists

A change list is a JSON list. Each change has a `kind`:

| Kind | Fields | The agent can propose it |
|---|---|---|
| `resource_set` | `scope` (`machine` or `project`), `name`, `resource` | `machine`: only a new name. `project`: only its own project. |
| `resource_remove` | `scope`, `name` | `project` only, for its own project |
| `project_register` | `project`, `entry` (optional) | Only its own project |
| `project_remove` | `project` | No |
| `workload_set`, `workload_remove` | `project`, `name`, `workload` | Only its own project |
| `workload_update` | `project`, `name`, and one or more of `set`, `unset`, `repin` | Only its own project |
| `classes_set` | `project`, `classes` (merged into the current classes) | Only its own project, and not the `policy` class |
| `monitor_paths_set` | `project`, `paths` | Only its own project |
| `access_set` | `project`, `level` (`none`, `look`, `ask`, `trusted`, or `null` to remove it) | No |
| `defaults_set`, `defaults_remove` | `defaults` | No |
| `raw_set`, `raw_remove` | `path` (a list of keys), `value` | No |

`project` is an absolute path. Without `project`, a change applies to the project of the current folder (`mina host apply`) or of the session (`policy_propose`).
`raw_set` and `raw_remove` change any key, for example `alarm_command`, `version`, or a limit. Only you can use them.

`project_register` without `entry` registers the project with a copy of the defaults (without `roots`).
A project-scoped change to a project that gets the defaults first registers the project with a copy of the defaults. The defaults do not change.
The diff tells you about this registration. After it, the project's own entry replaces the defaults for that project.

An example change list for the project of the current folder:

```json
[{"kind": "workload_set", "name": "gpu-smoke",
  "workload": {"argv": ["/usr/bin/nvidia-smi"], "resources": ["GPU_A"], "max_s": 60}},
 {"kind": "classes_set", "classes": {"workload": "ask"}}]
```

`workload_update` changes an existing workload. The other keys of the workload stay as they are.

- `set`: an object of keys and values. Each value replaces the value of its key, for example `{"argv": [...]}`.
- `unset`: a list of keys to remove.
- `repin`: `true` pins every file in the workload's `pin` at its current content. A list pins only the files in the list, and can add a file.
  The broker, or `mina host apply` in your terminal, reads each file and calculates its SHA-256. The agent does not supply the hash.

When a pinned file changed, `capabilities` shows the workload as BLOCKED and gives the change that fixes it.
For example, the agent of the project changed its guard script and asks you to approve the new version:

```json
{"kind": "workload_update", "name": "gpu-cell", "repin": true}
```

The agent sends this change with `policy_propose`, or you apply it in the project folder with `mina host apply -`.
Add `set` when another key must change at the same time, for example a device address in `argv`.

### What each change does

1. The tool applies the changes to a copy of the policy.
2. It validates the complete result. An error refuses the change. An unknown key is only a warning.
   A key that starts with `_`, for example `"_comment"`, is a note for people: no warning, and the broker ignores it.
   Use it in an object of settings, not in a map of names such as `projects`, `resources`, or `workloads`.
   The broker uses the same rules when it reads the policy, so the two cannot disagree.
3. It shows a line-based diff. Keys are sorted, so the same change always gives the same diff.
4. It shows the risk flags:
   - a workload that runs any command (`{command}`);
   - a workload with network `open`, or with write access outside `{project}`;
   - a workload without the broker's sandbox;
   - a class that becomes `allow`;
   - a new or changed `alarm_command`;
   - changed or removed defaults, with their `roots`;
   - a changed or removed machine resource, with the projects that use it;
   - a project resource that replaces a machine resource of the same name.
     The flag names the locks, lockouts, `requires_active` units, and device checks that the project then does not use;
   - a resource that loses a lockout or a `requires_active` unit;
   - a workload that loses a pin, or that pins a new version of a file.
     For a new version, the flag also tells you if the new hash is the hash of the file now, and if the file is committed.
     If the file is in a git repository, the flag names the commit of the old pin, the commits that changed the file since, and the `git diff` command that shows the change.
     The broker reads the repository without hooks, the fsmonitor, signature checks, or external diff programs, because the agent can write to it.
5. It writes the file only if the file did not change after step 1 (the SHA-256 is the same). Otherwise, it refuses and writes nothing.
6. It copies the old file to `host.json.bak-<UTC time>`, for example `host.json.bak-20261029T170000Z`. It keeps the 10 newest backups.
7. It writes a temporary file, syncs it, and renames it to `host.json`. The policy file and the backups have mode 0600.
   If `host.json` does not exist, the tool makes it, with its folder (mode 0700). A new file starts with `{"version": 1}`.
8. It adds a `policy_change` record to the audit log (`~/.local/state/mina/hostd/audit.jsonl`), if that folder exists.

### Proposals from the agent

The agent can propose a change with `mina_host policy_propose`, with `changes` (a change list) and `reason` (at most 500 characters).
It is a mutation in the `policy` class. Thus, it uses the same request-bound confirmation as the other mutations.

- The default level of the `policy` class is `ask`. This also applies to a project that gets the defaults, and to a project that is not registered.
- The broker handles `allow` as `ask`: you approve each proposal in the dialog. With `deny`, the broker refuses all proposals.
- The agent can propose changes only to its own project, and a machine resource only with a new name.
  It cannot set the `policy` class. The broker refuses other changes and gives the `mina host apply` procedure for you.

The broker applies the changes, validates the result, and computes the diff and the risk flags itself.
The dialog shows a header, the reason labeled as the agent's words, the risk flags, and the diff.
Pi shows the complete text. If the text is taller than the terminal, Mina also puts it into the chat, so you can scroll up to read it.
If the diff has more than 60 lines, or the text has more than 4000 characters, the broker refuses with `INVALID`.
Then the agent can split the change, or write a change file in the project for you to apply with `mina host apply`.

The confirmation is bound to the request, the session, and the revision of the policy.
If the policy changes after the dialog opens, the approval does not apply. The broker then refuses, and it writes nothing.
After a write, the broker returns the new revision, the SHA-256 of the diff, and the risk flags.
The audit record contains the project, the session, the change kinds, and the SHA-256 values before and after.
It also contains the flags, the backup, and the SHA-256 of the diff.
The next `capabilities` call reads the new policy.

`mina_host inventory` (class `observe`) shows the agent the GPUs of the machine and the resources that cover them.
It also shows the lock files and the lockouts of the machine resources and of the project's resources.
For each lock file, it shows the holder processes (PID and the first two arguments).
It does not show the resources of other projects.

### Projects that are not registered

When the broker supports proposals (`policy_protocol: "mina-policy-v1"`), the launcher opens a host session also for a project that is not registered.
In such a session, `capabilities` shows only `inventory` and `policy_propose` (REQUIRES AUTHORIZATION). The broker refuses all other operations.
The manifest in the system prompt tells the agent that it can see the machine, and that you give access with `mina host access` in a terminal.
After `mina host access`, the open session gets the new level at its next `capabilities` call. You do not restart Mina.
For a project with the level `none`, `session_open` returns `declined: true` and no grant: the launcher opens no session.
It also lists the machine-wide resources and the boundaries (see [what the agent sees](#what-the-agent-sees)).
As before, only the launcher can open a session (`session_open`) for a project that is not registered. `MINA_HOST=0` turns off the profile.

## Operations and approval

| Class | Operations | Default |
|---|---|---|
| observe | `capabilities`, `inventory`, `service_status`, `service_logs`, `workload_status`, `workload_budget`, `workload_output`, `monitor_list`, `alarms` | `allow` |
| reserve | `reserve`, `release` | `deny` |
| workload | `workload_run`, `workload_stop` | `deny` |
| restart | `service_restart` | `deny` |
| monitor | `monitor_add`, `monitor_remove` | `deny` |
| policy | `policy_propose` | `ask` (`allow` is handled as `ask`) |

Each class is `allow`, `ask`, or `deny`. A service also has its own `restart` level. The lower of the two levels applies.

- With `ask`, `mina_host` asks you to confirm each mutation. Without an interactive terminal, the mutation stays refused.
- The client removes approval fields that the model supplies. It adds an approval only after you confirm.
- The broker also enforces these rules when a handler is called directly.

The broker refuses a class at `deny`, or a target that is not registered, with `REQUIRES_AUTHORIZATION`.
The refusal includes the exact `host.json` change that approves it. A new class of host operation is always your decision.

The operation list has no general host shell, no command to send a signal to a PID, no user bus proxy, and no command to clear a lockout.
A registered workload can accept command arguments, and it can open file, device, and network access.
Registration is an authority boundary, not a safety review. Review the permissions and the cleanup effects of each workload that accepts a command.

### Request-bound confirmation

The client sends mutations through the `mutate_v2` envelope. This envelope also requires that the broker enforces admission budgets.

- An old broker refuses `mutate_v2` before any effect. The client never falls back to an older envelope.
- The capability list marks mutation capabilities BLOCKED when the broker is not compatible.
- A compatible broker advertises `mina-confirmation-v1` and `mutation_protocol: mutate_v2`.
- Read operations keep their wire format.

For an `ask` mutation, the broker returns `approval_request` with a private challenge, a request digest, the protocol, and an expiry.
The challenge binds the session, the project, the full request, the prompt, and the policy revision.

1. The client copies the arguments before the dialog.
2. Only a boolean `true` from the dialog permits the retry with the confirmation.
3. Before the retry, the client makes sure that the session did not shut down and the request was not aborted.

The transport does not cancel a request that it already sent. An abort does not prove that a host job stopped.

The broker uses each challenge once, before any effect. A changed request, another session, an expiry, or a replay cannot use it again.

- Challenges expire after 15 minutes. A broker restart makes all open challenges invalid.
- The broker keeps at most 64 open challenges for each session and project, and 1,024 in total.
- Identical open requests share one challenge. When the queue is full, the broker refuses new requests and keeps the existing ones.
- A declined dialog leaves its challenge open until it is used or expires.
- Tokens never go into model output or audit records. Audit records keep a hash of the challenge for correlation.

The broker reads the policy bytes and the file identity for each request. An atomic replacement of the policy file is found even if the modification time is the same.
A policy change before admission causes a refusal. After admission, the request uses one policy snapshot. Later requests use the later policy.
The snapshot does not freeze executable files or cleanup policy.

The Mina UI is a trusted client. Request binding does not prove that a person clicked the dialog.
It does not create an instance grant, reset a budget, or permit another attempt.

The `observe` class keeps an older behavior: `ask` permits observation without a dialog. For a clear read policy, use `allow` or `deny`.

### Updates of the broker and the client

A new client refuses mutations against an old broker. A source update does not reload a running broker or a running Mina.
Restart a running Mina only at a safe point.

At each start, the launcher compares the code of the running broker with the files in its own `host/` folder.
This includes a start with `-c` or `--continue`. The broker gives these items in its `ping` reply:

- `code`: the SHA-256 of each module that the broker loaded, and one digest over them. The push gate is not in the list. Each push starts it as a new program.
- `dir`: the folder of these modules.
- `started_at`: the time when the broker started.
- `busy`: the counts of the items in the memory of the broker. A restart drops these items.

| Count | Items | Effect of a restart |
|---|---|---|
| `reservations` | Reservations | The kernel releases their locks. |
| `approvals` | Open approval requests | The requests become invalid. The agent asks again. |
| `requests` | Mutations and session openings in progress | The restart interrupts them. |
| `budget_sessions` | Live sessions whose project has an `instance_budget` | Their budgeted launches stop. See "After a broker restart". |

Running workloads, monitors, and alarms are not in `busy`. Their state is in files, and the new broker continues them.

When the broker runs older code, the launcher does one of these things:

1. All counts are zero, and the broker runs in the systemd user unit `mina-hostd`. The launcher restarts the unit. Then it waits until the broker gives the new code.
2. A count is not zero, or the broker is older than the code check. In a terminal, the launcher shows what a restart drops. Then it asks you. The default answer is no.
3. In other conditions, the launcher does not restart the broker. It writes a note in the terminal. The session also shows the note at its start.

The launcher does not restart a broker outside the unit, a broker on macOS, or a broker that runs from a different checkout.
The note of a broker from a different checkout gives the folder of that broker.
The launcher does not examine the broker with `--dry-run`, with a Pi subcommand, or with `MINA_HOST=0`.

To restart the broker yourself, first make sure that the items in the table do not apply. Then run `systemctl --user restart mina-hostd`.

## Admission budgets

An optional `instance_budget` limits admissions across all registered workloads for one launcher instance.
A workload can also have its own `instance_budget`. Both limits apply.

```json
"instance_budget": {"max_admissions": 4, "max_reserved_s": 7200}
```

- Each field can occur alone. Limits must be integers of zero or more. Zero prohibits new admissions.
- Without limits, admissions are not limited. A malformed limit causes a refusal, not an unlimited fallback.
- `max_s` must be a positive integer within the registered maximum. `queue_s` must be an integer of zero or more.

The unit is a broker admission, not an experiment or a successful result.
Each admission reserves one slot and the full `max_s + queue_s` time.
This sum is not measured CPU time, GPU time, energy, or provider cost. It does not count work inside a command.

The broker counts all admissions from the start of the session, also before you set a limit.
A goal change, a model change, a new client, or a later policy edit does not reset the counters. A higher limit keeps the earlier spending.

- The broker examines the remaining budget before a dialog. Then it charges the budget atomically, before job files or the systemd launch.
- It examines the policy revision again inside the charge lock.
- Errors before the charge cost nothing. Errors after the charge do not refund it.
- Errors after the charge include the admission identity. Long diagnostics do not hide this identity.
- A missing reply does not prove a refund or a stop.
- When the budget is spent, only a new limit from you permits more admissions. A confirmation dialog cannot raise a limit.

`workload_budget` shows the counters, the limits, the remaining allowances, and the coverage of the accounting.
Workload records keep their admission identity and charge.

### After a broker restart

The live broker keeps the counters in memory. Audit records and workload records are evidence, not a source of authority.
The broker does not rebuild an allowance from files or transcripts.
After a restart, the coverage of a surviving session is unknown. Configured budgets then block new launches.
A new launcher is a new instance, not a refund of the old budget.

## Capability preflight

`capabilities` gives each capability one of three states: AVAILABLE, BLOCKED, or REQUIRES_AUTHORIZATION.
Each entry has its evidence, what is missing, and the smallest change that fixes it. The broker examines these items:

- **Host observation:** the registered monitor paths are readable.
- **Services:** each unit is loaded. The entry also shows the restart approval and the deployment state.
- **Resources:** the lock files, the lockouts, and the units in `requires_active`.
  If `protocol_source` names the script of your host runner, the broker makes sure that the script uses the same lock paths.
  The broker also makes sure that it shares one mount namespace with the running supervisor, so both see the same `/tmp`.
- **Process containment:** systemd runs a delegated cgroup v2 user manager with `cgroup.kill`.
- **Monitoring:** the broker loop is alive. External alarm delivery has its own line.

The broker caches the result until a fingerprint changes. The fingerprint covers the registry, the boot, the state and main PID of the services, the source files, the lock files, and the lockouts.
The system prompt shows the result as stable text without timestamps, so the prompt cache of a local model stays valid.
Each resource line shows its scope, its lock mode, and its description. A section with the boundaries follows. See [what the agent sees](#what-the-agent-sees).
The agent does AVAILABLE operations itself, does not try BLOCKED ones, and gives you the remediation once.

## Retained workload output

`workload_status` includes only the last 20 log lines. For the full output, use `workload_output`:

```json
{"action": "workload_output", "id": "JOB_ID", "offset": 0, "limit": 4096}
```

- `JOB_ID` is the broker job ID, not a path. The project of the session must own the job.
- The default page is 4096 bytes. The maximum is 8192 bytes.
- The response has `next_offset`, `source_id`, `size_bytes`, `eof`, readable `text`, and exact `data_base64`.
- Offsets count bytes. `text` can replace split or invalid UTF-8. `data_base64` keeps the exact bytes.
- The broker refuses other paths, symlinks, hard-linked logs, and files that are not regular files.

To read more, use `next_offset`. Compare `source_id` before you join pages, so that you find a replaced log.
`eof` tells only that the reader is at the current end of the file. It does not tell that the job is complete. `workload_status` gives the completion and the cleanup.
Reads need no admission or confirmation, and they work after a broker restart. If the log is missing, do not run the job again only to get its output.

## Pushing

Workers cannot push. They have no SSH keys, no port 22, and no credential helper.
Commits use your git name and email from `git config --global`. A push goes through one registered workload, which runs `host/git-push-gate.py` on the host with your SSH setup:

```json
"git-push": {
  "argv": ["/usr/bin/python3", "<mina>/host/git-push-gate.py",
           "--remote-url", "git@github.com:OWNER/REPO.git", "--branches", "^(main|feature/.*)$", "{project}", "{branch}"],
  "params": {"branch": "^[A-Za-z0-9._/-]{1,100}$"}, "max_s": 300,
  "pin": {"<mina>/host/git-push-gate.py": "SHA256", "<mina>/host/gitleaks.toml": "SHA256"}
}
```

Replace `<mina>` with the absolute path of your Mina folder, and `SHA256` with the hash of each file.

The gate refuses these pushes:

- A push to an `origin` URL other than `--remote-url`.
- A `--remote-url` that is not ssh (`user@host:path` or `ssh://`), `https://`, or a local path (`file://`).
- A git config rule `url.<base>.insteadOf` or `url.<base>.pushInsteadOf` that rewrites `--remote-url`.
- A `remote` section in the git config that has the name of `--remote-url`.
- For `https://`, an `http.*` or `credential.*` key in the git config of the repository. The gate uses only these keys from your global git config.
- A branch that `--branches` does not match.
- A push that is not a fast-forward. Thus, the gate never force-pushes, rewrites history, or deletes a branch.
- Outgoing files larger than `--max-mb` (20 MiB by default).
- A gitleaks finding in an outgoing commit.

The agent can write the `.git` folder of the project, but the gate runs git on the host with your user.
Thus, the gate fetches from and pushes to the literal `--remote-url`, never to the remote name `origin`.
As a result, `remote.origin.pushurl` and other `remote.origin.*` keys do not change the destination.
After a fetch or a push, the gate updates `refs/remotes/origin/<branch>`, as before.

Each git command of the gate, and the git command that gitleaks starts, ignores these items in the repository:

- Hooks in `.git/hooks`, in `core.hooksPath`, and in `hook.*` keys.
- The commands in `core.fsmonitor`, `core.askPass`, `core.alternateRefsCommand`, `core.sshCommand`, and `gpg.*`.
- Credential helpers, for ssh and local paths.
- textconv and external diff drivers.
- Signed pushes, submodule recursion, and automatic garbage collection.

The gate ignores the system git config (`GIT_CONFIG_NOSYSTEM=1`). It uses your global git config.
If your global git config sets `core.sshCommand`, the gate uses it. If not, the gate uses `ssh`.
The gate permits only the transport of `--remote-url`.

gitleaks runs offline with `host/gitleaks.toml`, which has only the default rules.
The repository's `.gitleaks.toml`, `.gitleaksignore`, and `gitleaks:allow` comments do not apply, because the agent can edit them. The gate fails closed.
It prints one JSON line: `pushed`, `up_to_date`, or `refused`, with the reason. A finding names the file, the line, and the rule, never the secret.
The workload class sets the approval. The gate reduces accidental disclosure. It does not prove that nothing sensitive goes out.

## Resource coordination

The broker uses the lock files of your host runners. It makes no lock files of its own.
All projects on the machine use the same lock files, so GPU jobs and host jobs from different projects do not overlap.

The coordination is only for one machine. The locks are `flock` locks on files of this machine.
Another machine, for example one on the same tailnet, runs its own broker with its own locks. The brokers do not coordinate.

### Lock entries

A resource has a `locks` list. Each entry has these fields:

- `path`: the lock file.
- `turnstile` (optional): the lock file that runners hold while they wait in the queue for `path`.
- `mode` (optional): `exclusive` (the default) or `shared`. Shared holders can hold the lock at the same time. An exclusive holder excludes all others.

A resource can also have a `description`. The first sentence goes into the system prompt of the agent.

The broker takes the locks in the order of the list, and in the order of the resources in the request.
When two requested resources contain the same path, the broker takes it once, at its first position.
If one of them asks for `exclusive`, the lock is exclusive.

Use `shared` for work that can overlap other work of the same type, but not a timed measurement.
In the example, `BUILD` holds the host-quiet lock shared, and `QUIET` holds it exclusively. Builds overlap each other, and a measurement waits until all builds end.

### Without a wait

`reserve`, the idle check of a restart, and a workload with `queue_s` 0 take the locks without a wait:

- A held lock is a CONFLICT. The refusal names the holder, from `/proc/locks`.
- A held turnstile lock is also a conflict, because a runner is in the queue. The broker never jumps a queue.
- The idle check of a restart takes all its locks exclusively, also shared entries, because idle means that nobody holds the lock.

### With a wait (`queue_s`)

A workload with `queue_s` greater than 0 waits for its locks, for a maximum of `queue_s` seconds in total.
`lockrun.py` waits in the unit of the workload. The broker does not wait. It uses the queue protocol of the host runners:

- **Exclusive entry with a turnstile:** it takes the turnstile (it waits if necessary). It waits for the lock while it holds the turnstile. Then it releases the turnstile.
  Thus, it keeps its place in the queue, and nobody who comes later gets ahead of it.
- **Shared entry with a turnstile:** it takes the turnstile (it waits if necessary) and releases it immediately. Then it takes the lock shared.
  Thus, a shared taker cannot get ahead of an exclusive waiter that holds the turnstile.
- **Entry without a turnstile:** it waits for the lock.

While the workload waits, `workload_status` shows the state `queued`, the lock that it waits for, and the holders of that lock.
`queued` is a live state: `workload_stop` stops the job, and the job has not ended.
When `queue_s` ends, the workload releases every lock that it took, and its state is `conflict`, with the lock and its holders as evidence.

The workload can wait while it holds the locks that come earlier in its list.
Thus, list the locks in the same order as the host runners that share them.
In a different order, a workload and a runner can each hold a lock that the other waits for. They then block each other until `queue_s` ends.

### A runner that takes the locks itself

Some workloads run a host runner, for example `crun.py`, that takes the host locks itself. Such a workload has no `resources`, and the runner waits inside the job.
The broker sees this wait in `/proc/locks`:

- If a process of the job waits for a coordination lock, `workload_status` shows the state `queued` with `queued_by: "runner"`. It also shows the lock, its mode, and its holders.
  A coordination lock is a lock or turnstile of a machine resource or a project resource, or a path in the `runner_queue` of the workload.
  A wait for another lock, for example a cache lock of a build, is work. The state stays `running`.
  The broker compares the file itself (device and inode), not only its path. Thus, a lock in the private `/tmp` of a command sandbox is not a coordination lock, also if its path is the same.
- A holder that is in a broker workload has a `workload` field: its id, project, workload name and params. This also applies to holders of other projects on the machine.
  A wait in the broker's own queue shows `queued_by: "broker"`.

Without `runner_queue`, `queue_s` does not limit the runner's wait. The unit deadline `max_s + queue_s` from the launch applies, so a long wait takes run time away from the job.
To make `queue_s` a queue limit, give the workload the lock files or directories (with a final `/`) of the runner:

```json
"crun-cell": {"argv": ["...crun.py", "..."], "max_s": 2400, "queue_s": 3600,
              "runner_queue": ["/tmp/llmbench-campaign/", "/tmp/llmbench-measurement.lock"]}
```

- If a process of the job still waits for one of these locks when `queue_s` from the launch ends, the broker stops the unit. The state is `conflict`. Its evidence gives the lock, the holders and `waited_s`. The kernel releases every lock that the runner held.
- Thus, a job either starts within `queue_s` and has at least `max_s` left, or it never starts. systemd does not stop it in the middle of its work because of the queue.
- The broker reads the setting at the admission. A later change applies to new jobs only.
- List only locks that the runner takes before it starts its command. A wait for a listed lock after `queue_s` stops the job, also if the command itself waits.

### Exclusive use

The broker gets exclusive use in two steps:

1. It takes the locks.
2. With the locks held, it makes sure that no process outside the protocol uses the device.
   `{"kfd": true}` reads `/sys/class/kfd/kfd/proc` for AMD GPUs. `{"nvidia": [bus IDs]}` reads the `nvidia-smi` compute apps.
   Both list the processes of all users.

Step 2 also occurs after a wait, before the command starts.
If the device users cannot be read, the result is BLOCKED: the broker fails closed.
A file in `lockouts` that exists, or a unit in `requires_active` that is not active, also gives BLOCKED. The broker reads lockouts and never clears them.

There are two kinds of hold:

- **`reserve`:** the broker holds the locks, for at most `max_reserve_s` (3600 s by default). If the broker stops, the kernel releases the locks.
  The broker does not contain processes that the agent starts itself.
- **`workload_run`:** the unit of the workload holds the locks. `lockrun.py` gives the lock descriptors to the command, so the locks stay held while a process of the workload is alive.

## Containment

Each workload is a transient user service: `systemd-run --user` in `mina.slice`, with `Type=exec`, `RuntimeMaxSec` of `max_s + queue_s`, `KillMode=control-group`, `TimeoutStopSec=5`, and `SendSIGKILL=yes`.
With `delegate`, it also has `Delegate=yes`.

- The broker writes the record before the launch. After a restart, it finds an interrupted launch.
- After the unit ends, the broker makes sure that the cgroup is gone and that each process it saw has exited. It identifies a process by PID and start time, so a reused PID does not confuse it.
- `workload_stop` stops only the cgroup of that unit.
- When the main process exits, systemd stops the unit and kills the processes that are left.
- systemd enforces the deadline, also when the broker is down.

On macOS, each workload is a launchd job with its own coalition. See [macOS](#macos).

## Parameterized workloads

A project's work often does not fit fixed commands. Its own launcher can also need host access that the sandbox removes, for example the host lock files or the user bus.
Some tools cannot start inside bubblewrap at all. For example, rootless podman needs `newuidmap`, and `no_new_privs` blocks it.
Thus, a workload can take arguments, with these controls:

- **`params`:** named values. Each value must match its registered pattern. The broker puts them into `argv` and `env` (`{name}`).
  `{max_s}` is the requested time limit, at most the registered one.
- **`queue_s`:** the maximum time in seconds that the workload waits for its locks (see [resource coordination](#resource-coordination)). The default is 0: no wait.
- **`{command}`:** the agent's own argv. By default, it runs in a bubblewrap sandbox that the broker makes:
  - A read-only root, with the devices available.
  - A private `/tmp` and runtime folder: no user bus and no host lock files.
  - An empty home folder (a `tmpfs`). Other projects, transcripts, caches, browser profiles, and shell history are not visible.
    The command can write in this empty folder. The broker discards its contents at the end of the command.
  - The project comes back read-only. Folders in `sandbox.write` come back writable. Folders in `sandbox.readonly` come back read-only.
    An inner folder comes after its outer folder. Thus, a `readonly` folder in a `write` folder is read-only, and a `write` folder in a `readonly` folder is writable.
  - Hidden credential paths, also in the folders that come back. The broker also hides `~/.pi` (or `PI_CODING_AGENT_DIR`), `~/.cache/mina`, and `~/.local/share/mina`.
    These folders hold the transcripts of all projects, tool results, literature, and artifacts. A folder that holds the project stays visible.
  - No network, unless the workload sets `"network": "open"` in `sandbox`.

  If a command needs a tool or data in your home folder, add its folder to `sandbox.readonly`. An example is a conda environment in `~/miniforge3`.
  The command can read the host outside your home folder, for example `/opt`, `/usr`, and projects in other folders.

  With `command_sandbox: false`, the broker gives the command to a launcher that runs it in its own sandbox, for example a podman container.
- **`pin`:** the SHA-256 of each file that runs on the host side. The agent can edit project files, so the broker refuses a pinned file that changed.
  The result is BLOCKED. The remediation gives a `workload_update` change with `repin`. You review the file and approve the new pin (see [change lists](#change-lists)).
- **`delegate`:** cgroup delegation for the unit. Then `podman --cgroups=split` keeps the container inside the unit, and a stop of the unit stops the container.
- **`cleanup`:** a registered host command that runs after each workload ends.
- **`requires_fresh`:** services that must be FRESH (see the next section) before the workload can start.

In the example registry, `gpu-cell` runs the agent's command with the host-quiet lock and `GPU_A` locked, write access to the project only, and no network.

## Deployment verification

`service_status` compares the start time of the main process with the change time and SHA-256 of each source file. It also gives the git HEAD and the uncommitted sources.
The result is FRESH, STALE (a source changed after the process started), NOT_RUNNING, or UNKNOWN.

`service_restart` does these steps:

1. It takes the resources in `restart_requires_idle`, so nothing measures while the supervisor is down.
2. It makes sure that no process uses the devices.
3. It restarts the unit.
4. It examines the result. All of these must be true:
   - The unit is active.
   - The main process is new: a new PID and start time.
   - The deployment is FRESH.
   - Exactly one process matches `process_match`.
   - The health line has appeared since the restart. `{pid}` in the pattern is the new PID.
5. It waits for a settling window (`health.stable_s`, 5 s by default). The same main process must still be active, and no line that matches `health.fail_pattern` must appear.

Step 5 exists because a service can pass every check of step 4 and fail a few seconds later.
The broker records a verified restart in `deployments/<service>.json` in its state folder. A failed restart is reported with its failures and is never recorded as a success.

A workload with `requires_fresh` is BLOCKED while the service is not FRESH. Thus, an experiment cannot run on stale deployed code without notice.

## Monitoring and alarms

`monitor_add` registers a monitor in the broker, with a time to live (TTL). These are the kinds:

- `unit_active`: an alarm when the unit is not active, and when its main PID changes.
- `file_fresh`: an alarm when the file did not change for `max_age_s`.
- `log_match`: an alarm on new lines that match the pattern, at most once for each `min_interval_s` (300 s by default).
  The broker counts the matching lines between alarms and reports them with the next alarm.
- `sensor_max`: an alarm when the value is more than the maximum. A sensor that cannot be read two times in a row also gives an alarm.
- `workload`: an alarm when the workload ends. If the `monitor` class of the project is `allow`, each `workload_run` adds one automatically.
  Its TTL is `max_s + 900` seconds, at most `max_monitor_ttl_s`. Trusted projects have `monitor: allow`. Projects at the `ask` level do not.
  With `ask` or `deny`, the broker adds no end alarm. The agent reads the result with `workload_status`.
  For a run of less than 120 seconds (`MINA_HOST_AUTO_QUIET_S`), the broker holds this alarm for 45 seconds (`MINA_HOST_AUTO_HOLD_S`).
  It drops the alarm if the agent already read the result of the workload.

Paths must be in the project or in the registered `monitor_paths`.
The broker examines each monitor every 2 seconds (`MINA_HOST_TICK_S`) and keeps the state in `monitors.json`.
It records each alarm in `alarms.json`, in the audit log, and in its journal. A monitor that gets to its TTL is removed, and the removal is audited.

The client polls for alarms every 10 seconds and at session start.
It puts each alarm into the conversation: into the current turn if the agent works, or into a new turn if the agent is idle.
While a goal waits for a usage limit to reset, the client only records the alarm. It does not start a turn.
After the alarm is in the conversation, the client acknowledges it.

- An alarm belongs to the session that created its monitor. While that session's launcher lives, only that session gets the alarm.
- After the launcher exits, any session of the project can take the alarm, for example a session after a handoff or a restart.
- An alarm that occurs while no session is live waits for the next session of the project.

### External alarm delivery

`alarm_command` is optional. Without it, alarms stay on this machine.
With no live Mina session, an alarm reaches a person only through the audit log and `journalctl --user -u mina-hostd`.
`capabilities` reports this as `alarm_delivery_external: BLOCKED`.

To add a channel, set `"alarm_command": ["<notifier>", ...]` at the top level of `host.json`.
The command gets each alarm as JSON on standard input, after `alarm_external_after_s` (120 s by default) without an acknowledgement from a session.
Exit code 0 counts as delivered. The alarm text then goes wherever your notifier sends it.

## Who can call the broker

The broker accepts a grant only from the Pi process of the session that opened it:

- Only a process outside every sandbox can open a session. It must share the mount namespace of the broker. The Mina launcher is such a process. Sandboxed processes are not.
- A request with a grant is accepted only from the launcher's child, or its grandchild through `bwrap`. In practice, that is the Pi process. The session binds to this one process identity.
- On Ubuntu, the outer layer runs as `/usr/local/bin/mina-bwrap` when that helper is installed (see [Ubuntu AppArmor](sandbox.md#ubuntu-apparmor)). The broker accepts this parent only if its program is that root-owned file (the same file, not only the same name).
  The broker also requires that no group or other user can write the file. A worker under the helper is refused.
- A command of the agent is refused, because it is deeper in the process tree. The socket folder and the grant file are also hidden from the agent's commands and from the read tool.
- Subagents run inside the Pi process, but only the top-level instance of the host extension holds the session. Subagents have no host operations.
- A handoff shuts down the old instance before the new one loads, so the successor keeps the session.

The broker appends each request, decision, verification, and alarm delivery to `~/.local/state/mina/hostd/audit.jsonl`. It never logs grants.

macOS has no mount namespaces. The same rules use other facts there: see [macOS](#macos).

## macOS

The broker runs on macOS 27.2 or later, with the system Python (`/usr/bin/python3`) and no other packages.
It does the same operations with the same results as on Linux. Where macOS cannot do the same thing, the broker uses the closest replacement that keeps each protection.
The code is in `host/darwin.py`. The differences are at the end of this section.

### Install on macOS

- `mina host setup` does this. By hand: build the helpers first (`npm run macos:helpers`), then run `/usr/bin/python3 -I host/hostd.py install`. It writes `~/Library/LaunchAgents/com.mina.hostd.plist` and loads it with `launchctl bootstrap gui/UID`. It removes a loaded earlier version first.
- launchd starts the broker at login. It starts the broker again when it fails (`KeepAlive` with `SuccessfulExit` false, as `Restart=on-failure`).
- The output of the broker goes to `~/.local/state/mina/hostd/hostd.log`.
- The socket is `~/.local/state/mina/run/hostd/sock`, because macOS has no runtime folder such as `/run/user/UID`. `MINA_HOST_RUNTIME` sets another folder.
- A socket path can have at most 103 bytes. With a longer path, the broker does not start, and it tells why.
- The launcher uses the same folder: `MINA_HOSTD_RUNTIME`, else `MINA_HOST_RUNTIME`, else `~/.local/state/mina/run/hostd`.

### What replaces what

| Linux | macOS |
|---|---|
| `/proc/PID/stat` and `cmdline` | `proc_pidinfo` and `sysctl` `KERN_PROCARGS2`. A process is identified by its PID and its start time in microseconds, so a reused PID does not confuse the broker. |
| The boot ID | `kern.bootsessionuuid` |
| A transient user service for each workload | A launchd job `com.mina.hostd.workload.TAG-ID` in `gui/UID`. It runs `lockrun.py` once (`RunAtLoad`, `LaunchOnlyOnce`, no `KeepAlive`). Its plist is in the folder of the workload in the state folder. |
| The cgroup of the unit | The resource coalition of the job. launchd gives each job its own coalition. No process can leave it, also with `setsid` or a double fork. |
| `KillMode=control-group` and `TimeoutStopSec=5` | SIGTERM to each process of the coalition, then SIGKILL after 5 seconds, in rounds (SIGSTOP, then SIGKILL) until none remains. `lockrun.py` does this when the command ends and when it gets SIGTERM. The broker does it for `workload_stop`, and when `lockrun.py` is gone. |
| `RuntimeMaxSec` | `lockrun.py` enforces the deadline with a timer. If it does not, the broker stops the job one second after the deadline. |
| The cgroup check after the end | The coalition must have no process left, and each process that the broker saw must have exited. The record shows `coalition_remaining`. |
| The bwrap command sandbox | A Seatbelt profile with `sandbox-exec`. See [the command sandbox on macOS](#the-command-sandbox-on-macos). |
| `/proc/locks` | The open files of your processes (`proc_pidfdinfo`), and `F_GETLK`. See the differences. |
| KFD and `nvidia-smi` | `{"apple_gpu": true}`: each process that has a GPU user client (`ioreg -r -c IOGPUDeviceUserClient`), except applications and the parts of macOS. |
| `SO_PEERCRED` | `LOCAL_PEERPID` and `LOCAL_PEERCRED` |
| The mount namespace of the caller | `sandbox_check` and coalitions. See [who can call the broker on macOS](#who-can-call-the-broker-on-macos). |
| A systemd user service in `services` | A launchd job in `gui/UID`: `unit` is its label. `requires_active` names labels too. |
| `systemctl restart` | `launchctl kickstart -k`, then the same verification. |
| The journal of a service | The files of the job (`StandardOutPath`, `StandardErrorPath`). launchd keeps no journal. |

### The command sandbox on macOS

The command of a parameterized workload runs as `sandbox-exec -p PROFILE -D NAME=PATH ... -- COMMAND`. Paths go in as `-D` parameters, never into the profile text.

- Everything is readable and the GPU is usable, as with the read-only root of bwrap.
  The home folder is not empty on macOS. The profile hides only the hidden paths, which include `~/.pi`, `~/.cache/mina`, and `~/.local/share/mina`.
- Writes go only to the writable folders of the workload and to a private `TMPDIR`. The private `TMPDIR` is new for each workload, and it is removed at its end.
- `/private/tmp` and your temporary folder (`getconf DARWIN_USER_TEMP_DIR`) are hidden. They are the private `/tmp` and runtime folder of Linux. Writable folders inside them stay visible.
- The read-only folders and the hidden paths come after the writable folders. Your Keychain folder is hidden too, because on Linux the private runtime folder hides the user bus and its secret service.
- A writable folder cannot be renamed or deleted, as a mount point cannot.
- Unix sockets: only the system log, and sockets inside the writable folders and `TMPDIR`. With `"network": "open"`, also `mDNSResponder` (DNS).
- `offline`: no IP network and no listening on a port.
- The pasteboard, `open` (LaunchServices), AppleEvents, and `launchctl` are denied. On Linux the command has no user bus, so it has no `systemctl --user`.
- The command starts in the project, as with `bwrap --chdir`.

### Who can call the broker on macOS

- Only a process outside every sandbox can open a session. The broker requires two facts: `sandbox_check` finds no sandbox, and the process is not in the coalition of a running Mina instance or call job (`com.mina.instance.*`, `com.mina.call.*`).
- The launcher sends the ID of the instance in `session_open` (`instance`). Then a request with the grant is accepted only from a process with three facts:
  - It is in a sandbox.
  - It is in the coalition of the job `com.mina.instance.ID`.
  - Its parent is the supervisor of the instance: a process without a sandbox, in the same coalition, and a child of the main process of the job.
- In practice, that is the Pi process. The session binds to its identity, as on Linux.
- A command of the agent is refused. It is a child of Pi, or it runs in a call job with its own coalition.
- Without `instance` (`mina --nosandbox`), the launcher's child is accepted, as on Linux.
- The session ends when the launcher exits.

### Differences from Linux

- **Lock waits.** macOS does not show a blocked `flock`: `lsof` shows no lock state, and `ps` shows no wait channel.
  The broker counts a process as waiting for a lock file when it has the file open without a lock, another open file holds the lock, and none of its threads runs.
  When the lock is held exclusively, the mode of the wait is `unknown`.
- **Lock holders.** The kernel marks an open file that took a lock. The mark stays after `LOCK_UN`, until the file is closed. Such a file shows as a holder while another process holds the lock.
  Processes that share one locked open file, for example a child that inherited it, are one holder: the topmost process.
  Only your own processes are examined. On Linux, `/proc/locks` shows the locks of all users.
- **Apple GPU.** macOS has no list of compute users, as `nvidia-smi` and KFD have. The window server and each app that draws have a GPU user client too. Thus, the broker does not count applications (programs in `/Applications` or `~/Applications`) and the parts of macOS (`/System`, `/usr/libexec`, `/usr/sbin`, `/Library/Apple`). It counts each other program with a GPU client, for example a Python job on Metal, and each process whose program it cannot read. `mina host discover` lists the Apple GPU, but it suggests no resource for it.
- **podman.** podman runs its containers in a virtual machine, outside the coalition. `delegate` has no effect. The broker does not stop the containers, and it does not verify that they ended. The record and the capability say so.
- **setuid programs.** A setuid program in a workload runs as another user. The broker cannot signal it or read its start time. It counts as alive, so the state becomes `containment_unknown` if it stays.
- **The deadline.** `lockrun.py` and the broker enforce it, not the kernel or launchd. If both are stopped, the deadline waits.
- **offline.** On Linux the command has a private loopback interface. Seatbelt cannot give one: a port that the command opened would be open to the host and the LAN. Thus, the command cannot listen on a port. Unix sockets in its writable folders work.
- **Unix sockets.** On Linux the command can connect to each socket that it can see. On macOS, only to the sockets listed above.
- **Hidden paths.** A hidden path gives "Operation not permitted", not an empty folder or file.
- **The private `/tmp`.** The command gets `TMPDIR`, not a private `/tmp`. Some Apple tools ignore `TMPDIR`, and `xcrun` writes a warning about its cache.
- **launchctl.** The program `launchctl` is denied. A program that speaks the launchd protocol itself can still stop or restart your launchd jobs. Bootstrapping or submitting a job is refused by launchd.
- **A sandbox inside the sandbox.** A command in a Seatbelt sandbox cannot start a sandbox of its own. The broker sets `SWIFTPM_DISABLE_SANDBOX=1`. Do not register a command that starts `sandbox-exec`.
- **`--die-with-parent`.** It has no counterpart. The stop of the coalition at the end of the workload covers it.
- **Privacy permissions.** The program of the broker's LaunchAgent and of each workload job is `mina-instance` (`run`), when it is built (`npm run macos:helpers`). It starts Python and stays its parent. Thus, for a project in `~/Documents`, `~/Desktop`, or iCloud Drive, macOS asks once for `mina-instance`, the same permission as for an instance, and not for every program that runs the Python of the Command Line Tools (see [macOS](macos.md#privacy-permissions)).
- **Service figures.** `restarts` counts each start after the first one, also a start by `kickstart`. The memory is the footprint of the live processes of the job. The CPU time includes processes that exited.
- **Names in records.** The verification has `coalition_remaining` instead of `cgroup_remaining`. A restart result has `launchctl_rc` instead of `systemctl_rc`.
- **`PATH`.** The `PATH` of a workload starts with `/opt/homebrew/bin`, the place of `/usr/local/bin` on Apple silicon.

## Tests

- `python3 host/test_hostd.py` runs an isolated broker against real systemd units, cgroups, file locks, and process trees. It uses no installed state. The tests cover:
  - Authentication: the Pi process is accepted directly, through bwrap, and through the Ubuntu `mina-bwrap` helper (only where the helper is installed). A worker under the helper is refused. A shell child, a forged grant, and a sandboxed session opener are refused.
  - Preflight and caching, status, and logs.
  - Restarts: verified, failed, approval levels, and refusal while resources are busy.
  - Stale deployments that block workloads.
  - Reservation conflicts: a holder, a turnstile in use, a second session, a lockout, a stopped supervisor, and a device user.
  - Machine resources: two projects share one lock, and a project resource with the same name replaces the machine resource.
  - Defaults: the folders that get them, `{project}` expansion, ignored services, and `policy_source` in sessions, capabilities, and audit records.
  - Waits: a queued workload runs after the release, keeps the turnstile, raises no false end alarm, and can be stopped. The end of `queue_s` releases every lock.
  - Shared locks: two builds overlap, a measurement waits for both, a new build cannot pass the measurement, and mixed modes become exclusive.
  - Workloads: completion, a conflict that runs nothing, a leader exit with a surviving child, a stop, the systemd deadline, an interrupted launch, and a broker restart during a run.
  - The `ping` reply: the loaded modules and their digest, and each `busy` count.
  - Monitors: alarms across sessions, log matching, TTL expiry, and the path allowlist.
  - The audit log never contains grants.
- `python3 host/test_policy.py` covers the host policy and proposals. It uses temporary policy files and fixture GPUs:
  - Validation: each field error at its path, unknown keys as warnings, and the same rules in the broker.
  - Each change kind, the registration with a copy of the defaults, and the agent's limits.
  - Each risk flag, the stable diff, and escaped control characters.
  - The write: a new private file with `version` 1, backups and their pruning, and a refusal after a concurrent change.
  - The inventory, and `policy_propose` with a real broker: the dialog, a write after approval, the audit record, and unregistered projects.
- On macOS, `/usr/bin/python3 -I host/test_hostd.py` runs the same tests against launchd jobs, coalitions, and Seatbelt. Run it as a user who is logged in to the Mac. The macOS tests also cover:
  - A detached descendant (`setsid` and a double fork) that is stopped and verified gone: at a stop, at the end of the leader, at the deadline, and after the lock holder was killed.
  - The command sandbox: the private `TMPDIR`, hidden paths, no network, no `launchctl`, no pasteboard, and a usable GPU.
  - Sessions: a sandboxed opener and an opener in a Mina job are refused. Only the Pi process of the instance can use the session. A process outside the coalition and a command of the agent are refused.
  - Lock holders and waits, Apple GPU users (from a real Metal client and from captured `ioreg` output), the LaunchAgent, and the limit of the socket path.
- `node --test test/host.test.mjs` covers the capability text, the exclusion of subagents, the handoff successor, delivery before acknowledgement, approval that the model cannot forge, and the sandbox binds.
  It also covers `policy_propose`, `inventory`, the one-line manifest of a project that is not registered, and the complete dialog text.
  A test with a real sandbox shows that the agent cannot write `~/.config/mina`.
- On macOS, `node --test test/macos-host-session.test.mjs` runs the host session end to end: a real broker, and the Pi of a real instance that calls `mina_host`.
  The instance is a launchd job under the outer profile. A command of the agent cannot reach the broker.
- `node --test test/broker-refresh.test.mjs` covers the code check at the start. A real broker runs from a copy of `host/`. The tests change and remove its modules, and examine each decision, the question, and the restart.
- `node --test test/host-policy-cli.test.mjs` covers the `mina host` commands: exit codes, `apply`, `--dry-run`, the refusal without a terminal, `discover` with fixtures, and `edit`.

## Limits

- **Your decisions.** Only you approve a class, register a service, resource, workload, or monitor path, set `defaults`, or set `alarm_command`.
  These are changes to `host.json`, through `mina host` or an approved proposal, or by hand.
- **Proposals.** The broker computes the diff and the risk flags, but the reason is the agent's text. An approved proposal has the same effect as your own edit.
  A new machine resource from a proposal applies to all projects. The risk flags do not find every risk: read the diff.
- **One machine.** Locks coordinate only the jobs of this machine. Brokers on other machines, also on the same tailnet, do not coordinate with this one.
- **Lock order.** A workload that waits holds the locks that come earlier in its list. If its order is different from the order of a host runner, both wait until `queue_s` ends.
- **Waits that a runner does not do with `flock`.** The broker sees only flock waits in `/proc/locks`. If a runner waits in another way, for example when it polls for the clear of a lockout, the state stays `running`, and `runner_queue` does not apply.
- **The instant of the stop.** At the end of `queue_s`, the runner can get its lock in the same instant as the broker stops it. The command can then run for a very short time before it stops. The state is `conflict`.
- **Defaults.** The defaults apply to every project under `roots`, also to a project that you did not expect. They cannot give services.
- **Lockouts.** An operator clears a safety lockout. Mina never clears one.
- **No root.** The broker cannot list the open files of other users' processes. Device ownership uses the KFD process list and `nvidia-smi`, which cover all users. NVIDIA graphics clients that do not compute are not listed.
- **Files that a workload runs.** The argv of a workload is fixed, but the files that it runs are not. A workload that runs a script from the project runs what the agent last wrote there, unless you pin it.
- **Processes under a `reserve`.** Processes that the agent starts itself stay in the agent's sandbox, not in a broker cgroup. Run measurements as registered workloads where possible.
- **`--nosandbox`.** Any process of your user can then reach the grant file and the socket. The protection of the profile depends on the sandbox.
- **Model sessions.** The tests replace the model with a scripted caller. They do not prove how a model uses `mina_host` over a long goal.

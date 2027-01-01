#!/usr/bin/env python3
"""Push one branch to origin after checks: mina's only push path (docs/host-profile.md, "Pushing").

Runs as a registered broker workload on the host, outside every sandbox, so git uses the owner's SSH setup; the agent
never sees credentials. The agent can write the repository's .git folder, so git here ignores the repository's hooks and
command settings, and fetches from and pushes to the literal --remote-url, never the name origin (see SAFE_CONFIG). It refuses another remote URL, a branch outside the allowlist, a non-fast-forward push (so no
force push or history rewrite), gitleaks findings in any outgoing commit, and outgoing files over the size limit.
gitleaks runs offline with mina's own config: the repository's .gitleaks.toml, .gitleaksignore and gitleaks:allow
comments are ignored, because the agent can edit them. Prints one JSON line; findings name file, line and rule, never
the secret. This reduces accidental disclosure; it does not prove that nothing sensitive is pushed.

usage: git-push-gate.py --remote-url URL --branches REGEX [--max-mb N] [--check-only] PROJECT BRANCH
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG = os.path.join(HERE, 'gitleaks.toml')
# The agent can write the repository's .git folder, but git runs here as the owner, outside the sandbox. So every git
# command, and the git that gitleaks starts, gets GIT_CONFIG_NOSYSTEM and these command-line settings, which win over the
# repository's config. They stop hooks (files and hook.* config), the fsmonitor, askpass, credential helpers, signing,
# alternate-ref commands, submodule recursion and automatic gc. main() adds the transport and the owner's ssh command.
# textconv and external diff drivers are off in gitleaks' git log (--no-textconv --no-ext-diff). (Compare policy._git.)
HOOK_EVENTS = ('applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg commit-msg '
               'post-commit pre-rebase post-checkout post-merge pre-push pre-receive update proc-receive post-receive '
               'post-update reference-transaction push-to-checkout pre-auto-gc post-rewrite sendemail-validate '
               'fsmonitor-watchman p4-changelist p4-prepare-changelist p4-post-changelist p4-pre-submit post-index-change').split()
SAFE_CONFIG = [('core.hooksPath', '/dev/null'), *((f'hook.{e}.enabled', 'false') for e in HOOK_EVENTS),
               ('core.fsmonitor', 'false'), ('core.askPass', ''), ('core.alternateRefsCommand', '/bin/true'),
               ('core.pager', 'cat'), ('protocol.allow', 'never'), ('push.gpgSign', 'false'), ('log.showSignature', 'false'),
               ('gpg.program', '/bin/false'), ('gpg.ssh.program', '/bin/false'), ('gpg.x509.program', '/bin/false'),
               ('submodule.recurse', 'false'), ('fetch.recurseSubmodules', 'false'), ('push.recurseSubmodules', 'no'),
               ('gc.auto', '0'), ('maintenance.auto', 'false')]


def git_env(settings):
    env = {'PATH': '/usr/bin:/bin', 'HOME': os.environ.get('HOME', ''), 'GIT_TERMINAL_PROMPT': '0', 'LANG': 'C.UTF-8',
           'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_COUNT': str(len(settings)),
           **{k: os.environ[k] for k in ('SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR') if k in os.environ}}
    for i, (k, v) in enumerate(settings):
        env[f'GIT_CONFIG_KEY_{i}'], env[f'GIT_CONFIG_VALUE_{i}'] = k, v
    return env


ENV = git_env(SAFE_CONFIG)  # main() replaces it when it knows the transport


def transport(url):
    """The git transport of a URL: 'ssh', 'https' or 'file', else None (the gate refuses other transports)."""
    if re.match(r'[A-Za-z0-9][A-Za-z0-9+.-]*::', url):  # a remote helper, for example ext::
        return None
    m = re.match(r'([A-Za-z][A-Za-z0-9+.-]*)://', url)
    if m:
        return {'ssh': 'ssh', 'git+ssh': 'ssh', 'ssh+git': 'ssh', 'https': 'https', 'file': 'file'}.get(m[1].lower())
    colon, slash = url.find(':'), url.find('/')
    return 'file' if colon < 0 or 0 <= slash < colon else 'ssh'  # git's rule: user@host:path is ssh


def config_entries(repo):
    """(scope, key, value) of every git config entry that applies to the repository, without the command line."""
    out = git(repo, 'config', '-z', '--show-scope', '--list').stdout
    rows, parts = [], out.split('\0')
    for scope, entry in zip(parts[0::2], parts[1::2]):
        key, _, value = entry.partition('\n')
        if scope != 'command':
            rows.append((scope, key, value))
    return rows


def config_problem(url, scheme, rows):
    """Why the config can redirect the push or weaken https, else None. git matches url.*.insteadOf and a remote
    section named after the URL also for a literal URL, so the gate refuses them instead of overriding them."""
    for scope, key, value in rows:
        low = key.lower()
        if low.startswith('url.') and low.endswith(('.insteadof', '.pushinsteadof')) and url.startswith(value):
            return f'the {scope} git config key {key} = {value!r} would rewrite the registered URL'
        if key.startswith(f'remote.{url}.'):
            return f'the {scope} git config has a remote section named after the registered URL ({key})'
        if scheme == 'https' and scope != 'global' and low.split('.')[0] in ('http', 'credential'):
            return f'the {scope} git config sets {key}; the gate uses only your global http. and credential. settings'
    return None


def git(repo, *args, check=True):
    r = subprocess.run(['/usr/bin/git', '-C', repo, *args], capture_output=True, text=True, env=ENV, timeout=240)
    if check and r.returncode:
        raise RuntimeError(f'git {args[0]} failed: {r.stderr.strip()[:300]}')
    return r


def main():
    a = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    a.add_argument('--remote-url', required=True)
    a.add_argument('--branches', required=True, help='regular expression the branch must match in full')
    a.add_argument('--max-mb', type=float, default=20)
    a.add_argument('--check-only', action='store_true')
    a.add_argument('project')
    a.add_argument('branch')
    args = a.parse_args()
    out = {'branch': args.branch}

    def done(decision, code=0, **fields):
        print(json.dumps({'decision': decision, **out, **fields}))
        sys.exit(code)

    def refuse(reason, **fields):
        done('refused', 1, reason=reason, **fields)

    try:
        repo, branch = os.path.realpath(args.project), args.branch
        if not re.fullmatch(args.branches, branch) or git(repo, 'check-ref-format', '--branch', branch, check=False).returncode:
            refuse(f'branch {branch!r} is not allowlisted for pushing')
        url, scheme = args.remote_url, transport(args.remote_url)
        if scheme is None:
            refuse(f'the URL scheme of {url!r} is not supported; use ssh, https or a local path')
        rows = config_entries(repo)
        problem = config_problem(url, scheme, rows)
        if problem:
            refuse(problem)
        # Only the registered transport. The owner's global ssh command, if any, else plain ssh. For https, git uses
        # only the owner's global credential helpers (config_problem refuses others); for ssh and files, no helper.
        global ENV
        owner_ssh = [v for scope, k, v in rows if scope == 'global' and k.lower() == 'core.sshcommand']
        ENV = git_env([*SAFE_CONFIG, (f'protocol.{scheme}.allow', 'always'), ('core.sshCommand', (owner_ssh or ['ssh'])[-1]),
                       *([] if scheme == 'https' else [('credential.helper', '')])])
        expanded = git(repo, 'ls-remote', '--get-url', url, check=False).stdout.strip()
        if expanded != url:
            refuse(f'git would use {expanded!r} for the registered URL; remove the rewrite from the repository')
        origin = git(repo, 'remote', 'get-url', 'origin', check=False).stdout.strip()
        if origin != url:
            refuse(f'origin is {origin!r}, not the registered remote')
        head = git(repo, 'rev-parse', '--verify', f'refs/heads/{branch}^{{commit}}').stdout.strip()
        # The literal URL, never the name origin: remote.origin.pushurl and other remote settings do not apply.
        fetched = git(repo, 'fetch', '--no-tags', '-q', '--no-recurse-submodules', url,
                      f'+refs/heads/{branch}:refs/remotes/origin/{branch}', check=False)
        base = git(repo, 'rev-parse', '--verify', '-q', f'refs/remotes/origin/{branch}', check=False).stdout.strip() if not fetched.returncode else ''
        if fetched.returncode and "couldn't find remote ref" not in fetched.stderr:
            refuse(f'fetch failed: {fetched.stderr.strip()[:300]}')
        if base == head:
            done('up_to_date', commits=0, to=head)
        if base and git(repo, 'merge-base', '--is-ancestor', base, head, check=False).returncode:
            refuse('not a fast-forward of the remote branch; mina never force-pushes')
        span = [f'{base}..{head}'] if base else [head, '--not', '--remotes=origin']
        commits = int(git(repo, 'rev-list', '--count', *span).stdout.strip())
        out.update({'from': base or None, 'to': head, 'commits': commits})
        # Outgoing blobs over the limit (raw data, tensors).
        objects = git(repo, 'rev-list', '--objects', *span).stdout
        sizes = subprocess.run(['/usr/bin/git', '-C', repo, 'cat-file', '--batch-check=%(objecttype) %(objectsize) %(rest)'],
                               input=objects, capture_output=True, text=True, env=ENV, check=True).stdout
        big = [f'{p} ({int(s) / 2**20:.1f} MiB)' for t, s, p in (l.split(' ', 2) for l in sizes.splitlines() if l.count(' ') >= 2)
               if t == 'blob' and int(s) > args.max_mb * 2**20]
        if big:
            refuse(f'outgoing files over {args.max_mb:g} MiB: {", ".join(big[:10])}')
        # Secrets in every outgoing commit, with mina's config only.
        with tempfile.TemporaryDirectory(prefix='mina-push-gate-') as tmp:
            report = os.path.join(tmp, 'report.json')
            log_opts = ' '.join(['--no-textconv', '--no-ext-diff', *span])
            r = subprocess.run(['/usr/bin/gitleaks', 'git', repo, '--log-opts', log_opts, '-c', CONFIG, '-i', tmp,
                                '--ignore-gitleaks-allow', '--redact', '--no-banner', '--log-level', 'error', '--exit-code', '7',
                                '-f', 'json', '-r', report], capture_output=True, text=True, env=ENV, timeout=240)
            if r.returncode not in (0, 7):
                refuse(f'gitleaks failed (exit {r.returncode}): {r.stderr.strip()[-300:]}')
            leaks = json.load(open(report)) if os.path.exists(report) and os.path.getsize(report) else []
        if r.returncode == 7 or leaks:
            refuse('possible secrets in outgoing commits; remove them from history before pushing',
                   findings=[{'file': f.get('File'), 'line': f.get('StartLine'), 'rule': f.get('RuleID'), 'commit': f.get('Commit', '')[:12]}
                             for f in leaks[:20]])
        if args.check_only:
            done('checked')
        pushed = git(repo, 'push', '--porcelain', '--no-verify', '--no-signed', '--no-recurse-submodules', url,
                     f'refs/heads/{branch}:refs/heads/{branch}', check=False)
        if not pushed.returncode:
            git(repo, 'update-ref', f'refs/remotes/origin/{branch}', head, check=False)  # as a push to origin does
        if pushed.returncode:
            refuse(f'push failed: {pushed.stderr.strip()[:300]}')
        done('pushed')
    except SystemExit:
        raise
    except Exception as e:  # fail closed
        refuse(f'{type(e).__name__}: {e}')


if __name__ == '__main__':
    main()

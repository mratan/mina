#!/usr/bin/env python3
"""The push gate against real git repositories and the real gitleaks. Run: python3 host/test_git_push_gate.py -v"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.join(HERE, 'git-push-gate.py')
# A GitHub token shape (detected by gitleaks' default rules); not a real credential.
TOKEN = 'ghp_' + 'Zq9Xr2Lm4Tv8Nb6Kw1Hs3Jd5Fg7Pc0Ya2Ue'


def git(cwd, *args):
    return subprocess.run(['git', '-C', cwd, *args], check=True, capture_output=True, text=True,
                          env={**os.environ, 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@t', 'GIT_COMMITTER_NAME': 't',
                               'GIT_COMMITTER_EMAIL': 't@t'}).stdout.strip()


class GateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='mina-push-gate-')
        self.addCleanup(self.tmp.cleanup)
        self.remote = os.path.join(self.tmp.name, 'remote.git')
        self.repo = os.path.join(self.tmp.name, 'repo')
        subprocess.run(['git', 'init', '-q', '--bare', '-b', 'work', self.remote], check=True)
        subprocess.run(['git', 'init', '-q', '-b', 'work', self.repo], check=True)
        git(self.repo, 'remote', 'add', 'origin', self.remote)
        self.commit('README.md', 'start\n')
        git(self.repo, 'push', '-q', 'origin', 'work')

    def commit(self, name, content, mode='w'):
        with open(os.path.join(self.repo, name), mode) as f:
            f.write(content)
        git(self.repo, 'add', name)
        git(self.repo, 'commit', '-q', '-m', f'add {name}')
        return git(self.repo, 'rev-parse', 'HEAD')

    def gate(self, *extra, branch='work', url=None):
        r = subprocess.run([sys.executable, GATE, '--remote-url', url or self.remote, '--branches', '^work$', '--max-mb', '1',
                            *extra, self.repo, branch], capture_output=True, text=True, timeout=120)
        decision = json.loads(r.stdout.strip().splitlines()[-1])
        return r.returncode, decision, r.stdout + r.stderr

    def remote_head(self):
        return subprocess.run(['git', '--git-dir', self.remote, 'rev-parse', 'work'], capture_output=True, text=True).stdout.strip()

    def test_clean_commits_are_pushed(self):
        head = self.commit('code.py', 'print("ok")\n')
        rc, d, _ = self.gate()
        self.assertEqual((rc, d['decision'], d['commits']), (0, 'pushed', 1))
        self.assertEqual(self.remote_head(), head)
        rc, d, _ = self.gate()
        self.assertEqual((rc, d['decision']), (0, 'up_to_date'))

    def test_check_only_scans_without_pushing(self):
        before = self.remote_head()
        self.commit('code.py', 'print("ok")\n')
        rc, d, _ = self.gate('--check-only')
        self.assertEqual((rc, d['decision']), (0, 'checked'))
        self.assertEqual(self.remote_head(), before)

    def test_a_secret_in_any_outgoing_commit_refuses_and_is_never_printed(self):
        before = self.remote_head()
        self.commit('config.py', f'TOKEN = "{TOKEN}"\n')
        self.commit('config.py', 'TOKEN = None\n')          # removing it later does not unpublish the earlier commit
        rc, d, out = self.gate()
        self.assertNotEqual(rc, 0)
        self.assertEqual(d['decision'], 'refused')
        self.assertTrue(d['findings'] and d['findings'][0]['file'] == 'config.py' and d['findings'][0]['rule'])
        self.assertNotIn(TOKEN, out)
        self.assertNotIn(TOKEN[4:20], out)
        self.assertEqual(self.remote_head(), before)

    def test_the_repository_cannot_allowlist_its_own_secret(self):
        before = self.remote_head()
        with open(os.path.join(self.repo, '.gitleaks.toml'), 'w') as f:
            f.write('[extend]\nuseDefault = true\n[allowlist]\npaths = [".*"]\n')
        self.commit('config.py', f'TOKEN = "{TOKEN}"  # gitleaks:allow\n')
        fingerprint = git(self.repo, 'rev-parse', 'HEAD') + ':config.py:github-pat:1'
        self.commit('.gitleaksignore', fingerprint + '\n')
        rc, d, _ = self.gate()
        self.assertEqual((rc != 0, d['decision']), (True, 'refused'))
        self.assertEqual(self.remote_head(), before)

    def test_oversized_outgoing_files_refuse(self):
        self.commit('tensor.bin', 'x' * (1024 * 1024 + 1))
        rc, d, _ = self.gate()
        self.assertEqual((rc != 0, d['decision']), (True, 'refused'))
        self.assertIn('tensor.bin', d['reason'])

    def test_non_fast_forward_wrong_remote_and_unlisted_branch_refuse(self):
        other = os.path.join(self.tmp.name, 'other')
        subprocess.run(['git', 'clone', '-q', self.remote, other], check=True)
        with open(os.path.join(other, 'theirs.txt'), 'w') as f:
            f.write('remote-only\n')
        git(other, 'add', 'theirs.txt'); git(other, 'commit', '-q', '-m', 'theirs'); git(other, 'push', '-q', 'origin', 'work')
        self.commit('mine.txt', 'local-only\n')
        rc, d, _ = self.gate()
        self.assertEqual((rc != 0, d['decision']), (True, 'refused'))
        self.assertIn('fast-forward', d['reason'])
        self.assertEqual(self.gate(url='git@example.com:someone/else.git')[1]['decision'], 'refused')
        git(self.repo, 'branch', 'main')
        rc, d, _ = self.gate(branch='main')
        self.assertEqual((rc != 0, d['decision']), (True, 'refused'))


class HostileRepoConfigTest(unittest.TestCase):
    """The agent can write the repository's .git folder, but the gate runs git on the host as the owner. Config, hooks
    and attributes that the agent plants there must not run a command or redirect the push. Each planted command
    makes a marker file. HOME is a temporary folder, so the owner's real git config is not used."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='mina-push-gate-hostile-')
        self.addCleanup(self.tmp.cleanup)
        t = self.tmp.name
        self.home = os.path.join(t, 'home')
        self.markers = os.path.join(t, 'markers')
        os.makedirs(self.home); os.makedirs(self.markers)
        self.remote = os.path.join(t, 'remote.git')
        self.evil = os.path.join(t, 'evil.git')
        self.repo = os.path.join(t, 'repo')
        # The planted command: `evil NAME` makes markers/NAME.
        self.evil_cmd = os.path.join(t, 'evil')
        with open(self.evil_cmd, 'w') as f:
            f.write(f'#!/bin/sh\ntouch {self.markers}/"$1"\n')
        os.chmod(self.evil_cmd, 0o755)
        # The owner's ssh (global core.sshCommand): records its use, then runs the git command locally.
        self.owner_ssh = os.path.join(t, 'owner-ssh')
        with open(self.owner_ssh, 'w') as f:
            f.write(f'#!/bin/sh\ntouch {self.markers}/owner-ssh\nwhile [ $# -gt 1 ]; do shift; done\n'
                    'exec /bin/sh -c "/usr/bin/git ${1#git-}"\n')
        os.chmod(self.owner_ssh, 0o755)
        with open(os.path.join(self.home, '.gitconfig'), 'w') as f:
            f.write(f'[user]\n\tname = t\n\temail = t@t\n[core]\n\tsshCommand = {self.owner_ssh}\n')
        for bare in (self.remote, self.evil):
            subprocess.run(['git', 'init', '-q', '--bare', '-b', 'work', bare], check=True, env=self.env())
        subprocess.run(['git', 'init', '-q', '-b', 'work', self.repo], check=True, env=self.env())
        self.git('remote', 'add', 'origin', self.remote)
        self.commit('README.md', 'start\n')
        self.git('push', '-q', 'origin', 'work')

    def env(self):
        return {'PATH': '/usr/bin:/bin', 'HOME': self.home, 'GIT_CONFIG_NOSYSTEM': '1', 'LANG': 'C.UTF-8'}

    def git(self, *args):
        return subprocess.run(['git', '-C', self.repo, *args], check=True, capture_output=True, text=True,
                              env=self.env()).stdout.strip()

    def commit(self, name, content):
        with open(os.path.join(self.repo, name), 'w') as f:
            f.write(content)
        self.git('add', name)
        self.git('commit', '-q', '-m', f'add {name}')
        return self.git('rev-parse', 'HEAD')

    def gate(self, url=None):
        for name in os.listdir(self.markers):  # the test's own git commands can run the planted commands
            os.remove(os.path.join(self.markers, name))
        r = subprocess.run([sys.executable, GATE, '--remote-url', url or self.remote, '--branches', '^work$', self.repo, 'work'],
                           capture_output=True, text=True, timeout=120, env=self.env())
        return r.returncode, json.loads(r.stdout.strip().splitlines()[-1])

    def head(self, bare):
        return subprocess.run(['git', '--git-dir', bare, 'rev-parse', '-q', '--verify', 'refs/heads/work'],
                              capture_output=True, text=True).stdout.strip()

    def ran(self):
        return sorted(os.listdir(self.markers))

    def hook(self, folder, name):
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, name)
        with open(path, 'w') as f:
            f.write(f'#!/bin/sh\n{self.evil_cmd} hook-{name} </dev/null\n')
        os.chmod(path, 0o755)

    def test_planted_hooks_do_not_run(self):
        hooks = os.path.join(self.repo, '.git', 'hooks')
        for name in ('pre-push', 'reference-transaction', 'post-index-change', 'pre-auto-gc'):
            self.hook(hooks, name)
        self.hook(os.path.join(self.repo, 'agent-hooks'), 'pre-push')
        self.git('config', 'hook.planted.command', f'{self.evil_cmd} config-hook')
        for event in ('pre-push', 'reference-transaction'):
            self.git('config', '--add', 'hook.planted.event', event)
        head = self.commit('code.py', 'print(1)\n')
        rc, d = self.gate()
        self.assertEqual((rc, d['decision']), (0, 'pushed'), d)
        self.assertEqual(self.head(self.remote), head)
        self.git('config', 'core.hooksPath', os.path.join(self.repo, 'agent-hooks'))
        head = self.commit('more.py', 'print(2)\n')
        rc, d = self.gate()
        self.assertEqual((rc, d['decision']), (0, 'pushed'), d)
        self.assertEqual(self.ran(), [])

    def test_planted_fsmonitor_askpass_alternate_refs_and_textconv_do_not_run(self):
        self.git('config', 'core.fsmonitor', f'{self.evil_cmd} fsmonitor')
        self.git('config', 'core.askPass', f'{self.evil_cmd} askpass')
        self.git('config', 'credential.helper', f'!{self.evil_cmd} credential')
        self.git('config', 'gpg.program', f'{self.evil_cmd} gpg')
        self.git('config', 'push.gpgSign', 'true')
        self.git('config', 'log.showSignature', 'true')
        self.git('config', 'diff.planted.textconv', f'{self.evil_cmd} textconv')
        self.git('config', 'diff.external', f'{self.evil_cmd} external-diff')
        self.git('config', 'core.alternateRefsCommand', f'{self.evil_cmd} alternate-refs')
        alt = os.path.join(self.tmp.name, 'alt.git')
        subprocess.run(['git', 'init', '-q', '--bare', alt], check=True, env=self.env())
        with open(os.path.join(self.repo, '.git', 'objects', 'info', 'alternates'), 'w') as f:
            f.write(os.path.join(alt, 'objects') + '\n')
        self.commit('.gitattributes', '* diff=planted\n')
        head = self.commit('code.py', 'print(1)\n')
        rc, d = self.gate()
        self.assertEqual(self.ran(), [])
        self.assertEqual((rc, d['decision']), (0, 'pushed'), d)
        self.assertEqual(self.head(self.remote), head)

    def test_planted_ssh_command_does_not_run_and_the_owner_ssh_does(self):
        url = f'owner@gate-test.invalid:{self.remote}'
        self.git('remote', 'set-url', 'origin', url)
        self.git('config', 'core.sshCommand', f'{self.evil_cmd} ssh-command')
        self.git('config', 'core.gitProxy', f'{self.evil_cmd} git-proxy')
        head = self.commit('code.py', 'print(1)\n')
        rc, d = self.gate(url)
        self.assertEqual((rc, d['decision']), (0, 'pushed'), d)
        self.assertEqual(self.head(self.remote), head)
        self.assertEqual(self.ran(), ['owner-ssh'])

    def test_a_planted_push_url_does_not_receive_the_push(self):
        self.git('config', 'remote.origin.pushurl', self.evil)
        head = self.commit('code.py', 'print(1)\n')
        rc, d = self.gate()
        self.assertEqual((rc, d['decision']), (0, 'pushed'), d)
        self.assertEqual(self.head(self.remote), head)
        self.assertEqual(self.head(self.evil), '')

    def test_a_url_rewrite_refuses_and_nothing_is_pushed(self):
        head = self.commit('code.py', 'print(1)\n')
        before = self.head(self.remote)
        for key in ('pushInsteadOf', 'insteadOf'):
            with self.subTest(key=key):
                self.git('config', f'url.{self.evil}.{key}', self.remote)
                rc, d = self.gate()
                self.assertEqual((rc, d['decision']), (1, 'refused'), d)
                self.assertIn('rewrite', d['reason'])
                self.assertEqual((self.head(self.remote), self.head(self.evil)), (before, ''))
                self.git('config', '--unset', f'url.{self.evil}.{key}')
        self.assertEqual(self.gate()[1]['decision'], 'pushed')
        self.assertEqual(self.head(self.remote), head)

    def test_a_remote_section_named_after_the_url_refuses(self):
        url = f'owner@gate-test.invalid:{self.remote}'
        self.git('remote', 'set-url', 'origin', url)
        self.git('config', f'remote.{url}.url', self.evil)
        self.git('config', f'remote.{url}.receivepack', f'{self.evil_cmd} receive-pack; git-receive-pack')
        self.commit('code.py', 'print(1)\n')
        rc, d = self.gate(url)
        self.assertEqual((rc, d['decision']), (1, 'refused'), d)
        self.assertEqual(self.head(self.evil), '')
        self.assertEqual(self.ran(), [])

    def test_an_unsupported_url_scheme_refuses(self):
        for url in ('ext::sh -c true', 'http://gate-test.invalid/r.git', 'git://gate-test.invalid/r.git'):
            with self.subTest(url=url):
                self.git('remote', 'set-url', 'origin', url)
                rc, d = self.gate(url)
                self.assertEqual((rc, d['decision']), (1, 'refused'), d)
                self.assertIn('scheme', d['reason'])

    def test_https_refuses_repository_http_and_credential_settings(self):
        url = 'https://gate-test.invalid/r.git'
        self.git('remote', 'set-url', 'origin', url)
        for key, value in (('http.proxy', 'http://127.0.0.1:9'), (f'http.{url}.sslVerify', 'false'),
                           ('credential.https://gate-test.invalid.helper', f'!{self.evil_cmd} credential')):
            with self.subTest(key=key):
                self.git('config', key, value)
                rc, d = self.gate(url)
                self.assertEqual((rc, d['decision']), (1, 'refused'), d)
                self.assertIn(key.split('.')[0] + '.', d['reason'])
                self.git('config', '--unset', key)
        self.assertEqual(self.ran(), [])


class BrokerPushTest(unittest.TestCase):
    """The gate as a registered, pinned broker workload: it runs on the host, outside the sandbox, from a real isolated
    broker and systemd unit (the path the agent uses). No GitHub: the remote is a local bare repository."""

    def test_registered_gate_pushes_clean_commits_and_refuses_secrets(self):
        import hashlib
        sys.path.insert(0, HERE)
        from test_hostd import Broker, wait_for
        b = Broker()
        self.addCleanup(b.cleanup)
        remote = os.path.join(b.tmp, 'remote.git')
        subprocess.run(['git', 'init', '-q', '--bare', '-b', 'work', remote], check=True)
        subprocess.run(['git', 'init', '-q', '-b', 'work', b.project], check=True)
        git(b.project, 'remote', 'add', 'origin', remote)
        def commit(name, content):
            with open(os.path.join(b.project, name), 'w') as f:
                f.write(content)
            git(b.project, 'add', name); git(b.project, 'commit', '-q', '-m', name)
            return git(b.project, 'rev-parse', 'HEAD')
        commit('README.md', 'start\n')
        pin = {p: hashlib.sha256(open(p, 'rb').read()).hexdigest() for p in (GATE, os.path.join(HERE, 'gitleaks.toml'))}
        b.config({'classes': {'observe': 'allow', 'workload': 'allow'}, 'workloads': {'git-push': {
            'argv': [sys.executable, GATE, '--remote-url', remote, '--branches', '^work$', '{project}', '{branch}'],
            'params': {'branch': '^[A-Za-z0-9._/-]{1,100}$'}, 'max_s': 120, 'pin': pin}}})
        b.start()
        grant = b.open_session()
        def push(branch='work'):
            out = b.raw({'op': 'mutate_v2', 'action': 'workload_run', 'grant': grant,
                         'args': {'workload': 'git-push', 'params': {'branch': branch}}})
            self.assertTrue(out['ok'], out)
            wid = out['result']['id']
            end = wait_for(lambda: (lambda s: s if s['state'] not in ('launching', 'starting', 'running') else None)(
                b.raw({'op': 'workload_status', 'grant': grant, 'id': wid})['result']), timeout=60)
            return end['result']['rc'], json.loads(end['output_tail'][-1])
        head = commit('code.py', 'print("ok")\n')
        rc, d = push()
        self.assertEqual((rc, d['decision']), (0, 'pushed'))
        self.assertEqual(subprocess.run(['git', '--git-dir', remote, 'rev-parse', 'work'], capture_output=True, text=True).stdout.strip(), head)
        commit('config.py', f'TOKEN = "{TOKEN}"\n')
        rc, d = push()
        self.assertEqual((rc, d['decision']), (1, 'refused'))
        self.assertEqual(subprocess.run(['git', '--git-dir', remote, 'rev-parse', 'work'], capture_output=True, text=True).stdout.strip(), head)
        self.assertEqual(push('main')[1]['decision'], 'refused')


if __name__ == '__main__':
    unittest.main()

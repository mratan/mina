// Hidden folders that the launch checks leave out (sandbox/sandbox.mjs hiddenExclusions, docs/sandbox.md "Hidden folders").
// The checks validate what a worker can reach: a hidden folder that no worker path leads into may hold Unix sockets (a host
// service's runtime folder in the project); every reachable socket, special file and shared hard link is still refused.
// Each worker call checks the left-out folder again and pins its parent folders, so a move cannot uncover it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hiddenExclusions, validateWritableRoots, validateReadableRoots, workerRoots, wrapCommand, sandboxSettingsFromEnv, MACOS } from '../sandbox/sandbox.mjs';
import { runFileOperation } from '../sandbox/worker-client.mjs';
import { workerProfile } from '../sandbox/macos/profile.mjs';
import { workerVars } from '../bin/mina.mjs';
import { needsSandbox } from './capabilities.mjs';

// macOS leaves no hidden folder out (hiddenExclusions): Seatbelt's link(2) and clonefile(2) rules are not tested yet.
const LINUX_ONLY = MACOS ? 'macOS scans hidden folders as before' : false;
const dirs = [];
const tmp = (name) => { const d = realpathSync(mkdtempSync(join(tmpdir(), `mina-hide-${name}-`))); dirs.push(d); return d; };
const servers = [];
after(() => { for (const s of servers) s.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// A project with a host service's runtime folder: deploy/run holds a listening Unix socket.
async function project() {
  const p = tmp('project');
  mkdirSync(join(p, 'deploy', 'run'), { recursive: true });
  writeFileSync(join(p, 'deploy', 'notes.txt'), 'deploy notes');
  writeFileSync(join(p, 'deploy', 'run', 'state.txt'), 'service state');
  const sock = join(p, 'deploy', 'run', 'live.sock');
  const server = createServer((c) => { c.on('error', () => {}); c.end('SERVICE\n'); });
  await new Promise((r) => server.listen(sock, r));
  servers.push(server);
  return { p, run: join(p, 'deploy', 'run'), sock };
}
const reach = (path) => new Promise((resolve) => {
  const c = connect(path); c.on('connect', () => { c.destroy(); resolve('CONNECTED'); }); c.on('error', (e) => resolve(e.code));
});

test('which hidden paths are left out: an existing folder strictly inside a root, with nothing shown inside it', { skip: LINUX_ONLY }, async () => {
  const { p, run } = await project();
  const [e] = hiddenExclusions({ writable: [p], hidden: [run] });
  assert.equal(e.path, run);
  assert.match(e.dev, /^\d+$/); assert.match(e.ino, /^\d+$/);
  writeFileSync(join(p, 'secret.txt'), 'x');
  const data = tmp('data');
  mkdirSync(join(data, 'shown'));
  // Checked as before: a hidden file, a hidden root, a folder outside the roots, a missing path, a folder that holds a root
  // or an exposed path.
  for (const box of [{ writable: [p], hidden: [join(p, 'secret.txt')] }, { writable: [p], hidden: [p] },
    { writable: [p], hidden: [data] }, { writable: [p], hidden: [join(p, 'missing')] },
    { writable: [p], readable: [join(run)], hidden: [join(p, 'deploy')] },
    { writable: [p, join(run)], hidden: [join(p, 'deploy')] },
    { writable: [p], exposed: [join(run, 'state.txt')], hidden: [run] },
    { writable: [p], readable: [data], hidden: [data] }]) assert.deepEqual(hiddenExclusions(box), [], JSON.stringify(box));
  // A hidden path given through a symlink is the folder it names; an inner hidden folder is covered by the outer one.
  symlinkSync(join(p, 'deploy'), join(p, 'alias'));
  assert.deepEqual(hiddenExclusions({ writable: [p], hidden: [join(p, 'alias', 'run')] }).map((x) => x.path), [run]);
  assert.deepEqual(hiddenExclusions({ writable: [p], hidden: [run, join(p, 'deploy')] }).map((x) => x.path), [join(p, 'deploy')]);
  // In a read-only root too.
  mkdirSync(join(data, 'private'));
  assert.deepEqual(hiddenExclusions({ writable: [p], readable: [data], hidden: [join(data, 'private')] }).map((x) => x.path), [join(data, 'private')]);
});

test('the launch checks leave out only that folder: reachable sockets, special files and shared hard links are refused', { skip: LINUX_ONLY }, async () => {
  const { p, run } = await project();
  const excluded = hiddenExclusions({ writable: [p], hidden: [run] }).map((e) => e.path);
  assert.throws(() => validateWritableRoots([p]), /Unix socket in declared root/);          // the default: not hidden
  assert.throws(() => validateWritableRoots([p], { hidden: [run] }), /Unix socket in declared root/); // hidden alone is not enough
  assert.equal(validateWritableRoots([p], { hidden: [run], excluded }), true);
  // A second name of the socket outside the folder is reachable: refused.
  linkSync(join(run, 'live.sock'), join(p, 'other.sock'));
  assert.throws(() => validateWritableRoots([p], { excluded }), /Unix socket in declared root.*other\.sock/);
  rmSync(join(p, 'other.sock'));
  // A FIFO outside the folder is refused; inside it is left out.
  execFileSync('mkfifo', [join(run, 'fifo')]);
  assert.equal(validateWritableRoots([p], { excluded }), true);
  execFileSync('mkfifo', [join(p, 'deploy', 'fifo')]);
  assert.throws(() => validateWritableRoots([p], { excluded }), /special file/);
  rmSync(join(p, 'deploy', 'fifo'));
  // Hard links: each visible name is checked where it is. A file in the folder linked to a visible name is refused (at the
  // visible name); links among unreachable names are not, because no worker can change those inodes.
  writeFileSync(join(run, 'a'), 'a'); linkSync(join(run, 'a'), join(run, 'b'));
  const outside = tmp('outside'); writeFileSync(join(outside, 'c'), 'c'); linkSync(join(outside, 'c'), join(run, 'c'));
  assert.equal(validateWritableRoots([p], { excluded }), true);
  linkSync(join(run, 'a'), join(p, 'visible-a'));
  assert.throws(() => validateWritableRoots([p], { excluded }), (e) => /writable hardlink: 1 file/.test(e.message) && /visible-a/.test(e.message));
  rmSync(join(p, 'visible-a'));
  // A readable root: the same rule.
  const data = tmp('data'); mkdirSync(join(data, 'svc'));
  const server = createServer(); await new Promise((r) => server.listen(join(data, 'svc', 's.sock'), r)); servers.push(server);
  assert.throws(() => validateReadableRoots([data]), /Unix socket/);
  const ex = hiddenExclusions({ writable: [p], readable: [data], hidden: [join(data, 'svc')] }).map((e) => e.path);
  assert.equal(validateReadableRoots([data], { excluded: ex }), true);
});

test('each worker call checks the left-out folder again: moved, replaced, retargeted or shown, no worker starts', { skip: LINUX_ONLY }, async () => {
  const { p, run } = await project();
  const box = () => ({ cwd: p, project: p, writable: [p], hidden: [run], env: {} });
  const excluded = hiddenExclusions({ writable: [p], hidden: [run] });
  const roots = workerRoots({ ...box(), excluded });
  assert.deepEqual([roots.hidden, roots.pins], [[run], [join(p, 'deploy')]]);
  const refused = /the hidden folder .*deploy\/run changed after Mina started.*no worker starts/;
  assert.throws(() => workerRoots({ ...box(), hidden: [], excluded }), refused);                     // no longer hidden
  assert.throws(() => workerRoots({ ...box(), readable: [], writable: [p, run], excluded }), refused); // a root inside it
  assert.throws(() => workerRoots({ ...box(), exposed: [join(run, 'state.txt')], excluded }), refused);
  renameSync(join(p, 'deploy'), join(p, 'moved'));
  assert.throws(() => workerRoots({ ...box(), excluded }), refused);                                 // moved away
  mkdirSync(join(p, 'deploy', 'run'), { recursive: true });
  assert.throws(() => workerRoots({ ...box(), excluded }), refused);                                 // a new folder there
  rmSync(join(p, 'deploy'), { recursive: true }); renameSync(join(p, 'moved'), join(p, 'deploy'));
  assert.ok(workerRoots({ ...box(), excluded }));                                                    // the same folder again
  // A hidden path through a symlink: retargeting the link changes what is hidden.
  mkdirSync(join(p, 'elsewhere'));
  symlinkSync(join(p, 'deploy', 'run'), join(p, 'link'));
  const viaLink = hiddenExclusions({ writable: [p], hidden: [join(p, 'link')] });
  assert.ok(workerRoots({ ...box(), hidden: [join(p, 'link')], excluded: viaLink }));
  rmSync(join(p, 'link')); symlinkSync(join(p, 'elsewhere'), join(p, 'link'));
  assert.throws(() => workerRoots({ ...box(), hidden: [join(p, 'link')], excluded: viaLink }), refused);
  // The settings of a worker carry the record; a malformed record is refused.
  const env = workerVars({ project: p, network: 'offline', writable: [p], readable: [], hidden: [run], excluded });
  assert.deepEqual(sandboxSettingsFromEnv(env).excluded, excluded);
  for (const bad of ['{', '[{"path":"rel","dev":"1","ino":"2"}]', '[{"path":"/x","dev":"1"}]', '[{"path":"/x","dev":"1","ino":"2x"}]'])
    assert.throws(() => sandboxSettingsFromEnv({ ...env, MINA_SANDBOX_EXCLUDED: bad }), /invalid MINA_SANDBOX_EXCLUDED/);
});

test('pins: the parents of hidden paths in writable roots, not roots, and not parts of a read-only root', () => {
  const p = tmp('pins'), data = join(p, 'data');
  mkdirSync(join(p, 'a', 'b', 'secret'), { recursive: true });
  mkdirSync(join(data, 'x', 'private'), { recursive: true });
  writeFileSync(join(p, 'a', 'key'), 'k');
  const r = workerRoots({ cwd: p, project: p, writable: [p], readable: [data], hidden: [join(p, 'a', 'b', 'secret'), join(p, 'a', 'key'), join(data, 'x', 'private')], env: {} });
  assert.deepEqual(r.pins.sort(), [join(p, 'a'), join(p, 'a', 'b')]);
  // macOS: the profile denies their unlink, as for a writable root.
  const profile = workerProfile(r, { home: tmp('home'), tmp: tmp('t') });
  for (const pin of r.pins) {
    const key = Object.entries(profile.params).find(([, v]) => v === pin)?.[0];
    assert.ok(key && profile.text.includes(`(deny file-write-unlink (require-all (literal (param "${key}")) (vnode-type DIRECTORY)))`), pin);
  }
});

// ---- Real workers, with a listening socket ----
const NODE = MACOS ? process.execPath : '/run/mina-node';
const inWorker = (script, options) => spawnSync('/bin/bash', ['-c', wrapCommand(script, { network: 'offline', ...options })], { encoding: 'utf8', timeout: 60_000 });
const probe = (path) => `${NODE} -e 'const c=require("net").connect(process.argv[1]);c.on("connect",()=>{console.log("CONNECTED");c.destroy()});c.on("error",(e)=>console.log(e.code))' ${JSON.stringify(path)}`;

test('a worker cannot reach a socket in a hidden folder, through any name, while ordinary work in the project succeeds', { skip: LINUX_ONLY || needsSandbox }, async () => {
  const { p, run, sock } = await project();
  assert.equal(await reach(sock), 'CONNECTED');                         // the service listens
  symlinkSync(sock, join(p, 'alias.sock'));                             // a name for it outside the hidden folder
  symlinkSync(join(p, 'deploy'), join(p, 'deploy-link'));
  const env = { ...process.env };
  // Without hiding, a worker reaches the service: the test can see a failure.
  const open = inWorker(probe(sock), { cwd: p, project: p, writable: [p], hidden: [], env });
  assert.equal(open.stdout.trim(), 'CONNECTED', open.stderr);
  const excluded = hiddenExclusions({ writable: [p], hidden: [run] });
  validateWritableRoots([p], { hidden: [run], excluded: excluded.map((e) => e.path) });
  const box = { cwd: p, project: p, writable: [p], hidden: [run], excluded, env };
  const r = inWorker([
    probe(sock), probe(join(p, 'alias.sock')), probe(join(p, 'deploy-link', 'run', 'live.sock')),
    `ls -A ${run} | wc -l`,
    `mv ${join(p, 'deploy')} ${join(p, 'moved')} 2>/dev/null && echo MOVED-PARENT || echo parent-pinned`,
    `mv ${run} ${join(p, 'run2')} 2>/dev/null && echo MOVED-HIDDEN || echo hidden-pinned`,
    `rm -rf ${join(p, 'deploy')} 2>/dev/null; test -d ${run} && echo still-there`,
    `echo work > ${join(p, 'work.txt')} && cat ${join(p, 'work.txt')}`,
    `cat ${join(p, 'deploy', 'notes.txt')} 2>/dev/null || echo notes-gone`,
    `mkdir -p ${join(p, 'deploy', 'build')} && echo out > ${join(p, 'deploy', 'build', 'out.txt')} && cat ${join(p, 'deploy', 'build', 'out.txt')}`,
    `mv ${join(p, 'work.txt')} ${join(p, 'deploy', 'build', 'work.txt')} && echo moved-file`,
  ].join('; '), box);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), ['ENOENT', 'ENOENT', 'ENOENT', '0', 'parent-pinned', 'hidden-pinned', 'still-there',
    'work', 'notes-gone', 'out', 'moved-file']);
  // The rm above removed what a worker may remove; the hidden folder and its service are untouched.
  assert.equal(readFileSync(join(run, 'state.txt'), 'utf8'), 'service state');
  assert.equal(await reach(sock), 'CONNECTED');
  // The file worker: the same view.
  const fileEnv = { ...process.env, ...workerVars({ project: p, network: 'offline', writable: [p], readable: [], hidden: [run], excluded }) };
  await assert.rejects(runFileOperation('read', { path: join(run, 'state.txt') }, { cwd: p, env: fileEnv }), (e) => e.code === 'ENOENT');
  writeFileSync(join(p, 'deploy', 'ok.txt'), 'ok');
  assert.equal((await runFileOperation('read', { path: join(p, 'deploy', 'ok.txt') }, { cwd: p, env: fileEnv })).toString(), 'ok');
  // A change made outside the workers: the folder is replaced, and its old contents are now at a visible path.
  renameSync(run, join(p, 'old-run'));
  mkdirSync(run);
  assert.throws(() => inWorker(probe(join(p, 'old-run', 'live.sock')), box), /changed after Mina started.*no worker starts/);   // before any process
  await assert.rejects(runFileOperation('read', { path: join(p, 'deploy', 'ok.txt') }, { cwd: p, env: fileEnv }), /changed after Mina started/);
});

test('without the record of the launch, a hidden folder is still masked and pinned (the default list, read grants)', { skip: needsSandbox }, async () => {
  const p = tmp('creds');
  mkdirSync(join(p, 'conf', 'keys'), { recursive: true });
  writeFileSync(join(p, 'conf', 'keys', 'id'), 'KEY');
  // Before: a worker could rename the parent folder, and the next call no longer masked the moved keys.
  const box = { cwd: p, project: p, writable: [p], hidden: [join(p, 'conf', 'keys')], env: { ...process.env } };
  const r = inWorker(`mv ${join(p, 'conf')} ${join(p, 'moved')} 2>/dev/null && echo MOVED || echo pinned; cat ${join(p, 'conf', 'keys', 'id')} 2>/dev/null || echo masked`, box);
  assert.deepEqual(r.stdout.trim().split('\n'), ['pinned', 'masked'], r.stderr);
  assert.ok(existsSync(join(p, 'conf', 'keys', 'id')));
});

test('macOS leaves no hidden folder out: its sockets still stop the launch', () => {
  const p = tmp('mac'); mkdirSync(join(p, 'svc'));
  assert.deepEqual(hiddenExclusions({ writable: [p], hidden: [join(p, 'svc')] }, { macos: true }), []);
});

test('the roots and hidden paths of the workers are the real paths of the launch: a changed symlink moves neither', { skip: needsSandbox }, async () => {
  const p = tmp('aliases'), data = tmp('data'), other = tmp('other');
  writeFileSync(join(data, 'table.tsv'), 'data'); writeFileSync(join(other, 'private.txt'), 'private');
  mkdirSync(join(p, 'conf', 'keys'), { recursive: true }); writeFileSync(join(p, 'conf', 'keys', 'id'), 'KEY');
  symlinkSync(data, join(p, 'vendor'));                       // --sandbox-read <project>/vendor
  symlinkSync(join(p, 'conf', 'keys'), join(p, 'keys-link'));  // "hide": ["<project>/keys-link"]
  const vars = workerVars({ project: p, network: 'offline', writable: [p], readable: [join(p, 'vendor')], hidden: [join(p, 'keys-link')] });
  assert.deepEqual([JSON.parse(vars.MINA_SANDBOX_READ), JSON.parse(vars.MINA_SANDBOX_HIDE)], [[data], [join(p, 'conf', 'keys')]]);
  const env = { ...process.env, ...vars };
  // The agent changes both links; the next calls still mount the data folder and mask the keys.
  rmSync(join(p, 'vendor')); symlinkSync(other, join(p, 'vendor'));
  rmSync(join(p, 'keys-link')); symlinkSync(join(p, 'conf'), join(p, 'keys-link'));
  assert.equal((await runFileOperation('read', { path: join(data, 'table.tsv') }, { cwd: p, env })).toString(), 'data');
  await assert.rejects(runFileOperation('read', { path: join(other, 'private.txt') }, { cwd: p, env }));
  await assert.rejects(runFileOperation('read', { path: join(p, 'conf', 'keys', 'id') }, { cwd: p, env }), (e) => e.code === 'ENOENT' || e.code === 'EPERM');
});

test('a protected check keeps the pins: no parent of a hidden path can be renamed there either', { skip: MACOS ? 'Linux check runner' : needsSandbox }, () => {
  // sandbox/check-runner.mjs mounts a private view over the project and binds back its top-level entries. The pins stay
  // mount points of the worker's namespace, and Linux refuses to rename a mount point through any path (EBUSY).
  const p = tmp('check'), snap = tmp('snap'), out = tmp('outputs');
  mkdirSync(join(p, '.mina', 'checks'), { recursive: true }); writeFileSync(join(p, '.mina', 'checks', 'probe.sh'), 'echo accepted');
  writeFileSync(join(snap, 'probe.sh'), 'echo accepted');
  const H = join(p, 'config', 'keys', 'x', 'prod'); mkdirSync(H, { recursive: true }); writeFileSync(join(H, 'id'), 'KEY');
  const rename = (a, b) => `try{fs.renameSync(${JSON.stringify(join(p, a))},${JSON.stringify(join(p, b))});console.log("RENAMED")}catch(e){console.log(e.code)}`;
  const script = `cat ${join(H, 'id')} 2>/dev/null || echo masked; /run/mina-node -e '${['const fs=require("fs")', rename('config/keys/x', 'config/xx'), rename('config/keys', 'config/kk'), rename('config', 'cc')].join(';')}'; bash .mina/checks/probe.sh`;
  const r = inWorker(script, { cwd: p, project: p, writable: [p], hidden: [H], excluded: hiddenExclusions({ writable: [p], hidden: [H] }),
    env: { ...process.env, MINA_WORKER_OUTPUTS: out }, protectedChecksSnapshot: { source: snap, target: join(p, '.mina', 'checks') } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), ['masked', 'EBUSY', 'EBUSY', 'EBUSY', 'accepted']);
  assert.ok(existsSync(join(H, 'id')));
});


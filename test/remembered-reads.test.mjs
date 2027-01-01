import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rememberRead, rememberedReads, rememberedReadsFile } from '../lib/remembered-reads.mjs';
import minaSandbox from '../extensions/sandbox/index.js';
import { plan, REPO } from '../bin/mina.mjs';
import { spawnSync } from 'node:child_process';
import { needsLauncher } from './capabilities.mjs';

const TMP = realpathSync(tmpdir());
const scratchDirs = [];
const scratch = (prefix) => { const d = mkdtempSync(join(TMP, prefix)); scratchDirs.push(d); return d; };
after(() => { for (const d of scratchDirs) rmSync(d, { recursive: true, force: true }); });

test('the store: one list per real project path, private, without duplicates; other projects stay', () => {
  const agent = scratch('mina-rr-agent-');
  const file = rememberedReadsFile({ PI_CODING_AGENT_DIR: agent });
  assert.equal(file, join(agent, 'mina-sandbox-reads.json'));
  const a = scratch('mina-rr-a-'), b = scratch('mina-rr-b-');
  assert.deepEqual(rememberedReads(a, { file }), { paths: [], problem: null });
  writeFileSync(`${file}.${process.pid}.tmp`, 'left by a failed write', { mode: 0o644 });
  rememberRead(a, '/data/one', { file });
  assert.equal(statSync(file).mode & 0o777, 0o600, 'also over a file left by a failed write');
  rememberRead(a, '/data/one', { file });
  rememberRead(a, '/data/two', { file });
  rememberRead(b, '/data/three', { file });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, projects: { [a]: ['/data/one', '/data/two'], [b]: ['/data/three'] } });
  assert.deepEqual(rememberedReads(a, { file }).paths, ['/data/one', '/data/two']);
  // A project reached through a symlink has the entry of its real path.
  const link = join(scratch('mina-rr-link-'), 'a');
  symlinkSync(a, link);
  assert.deepEqual(rememberedReads(link, { file }).paths, ['/data/one', '/data/two']);
  rememberRead(link, '/data/four', { file });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).projects), [a, b]);
});

test('the store: a malformed file or entry is reported, not applied; a path must be absolute', () => {
  const agent = scratch('mina-rr-agent-');
  const file = rememberedReadsFile({ PI_CODING_AGENT_DIR: agent });
  const p = scratch('mina-rr-p-');
  writeFileSync(file, '{not json');
  const bad = rememberedReads(p, { file });
  assert.deepEqual(bad.paths, []);
  assert.match(bad.problem, /mina-sandbox-reads\.json/);
  assert.throws(() => rememberRead(p, '/x', { file }), /mina-sandbox-reads\.json/);          // never overwrites a file it cannot read
  writeFileSync(file, JSON.stringify({ version: 1, projects: { [p]: ['/ok', 'relative', 7, '/ok'] } }));
  const mixed = rememberedReads(p, { file });
  assert.deepEqual(mixed.paths, ['/ok']);
  assert.match(mixed.problem, /ignored 2 invalid/);
  assert.throws(() => rememberRead(p, 'relative', { file }), /absolute/);
});

function grantPi() {
  const tools = {}, handlers = {}, commands = {}, entries = [], messages = [];
  return { tools, handlers, commands, entries, messages, pi: { registerTool: (t) => { tools[t.name] = t; }, on: (e, f) => { (handlers[e] ??= []).push(f); },
    registerCommand: (n, o) => { commands[n] = o; }, appendEntry: (type, data) => entries.push({ type, data }), sendMessage: (m, o) => messages.push({ m, o }) } };
}
const grantEnv = (project, agent) => ({ MINA_SANDBOX: '1', MINA_SANDBOX_PROJECT: project, MINA_SANDBOX_WRITE: JSON.stringify([project]), MINA_SANDBOX_READ: '[]',
  MINA_SANDBOX_HIDE: '[]', MINA_SANDBOX_NET: 'offline', MINA_SANDBOX_PRIVATE: '[]', PI_CODING_AGENT_DIR: agent });

test('the dialog: "for this project" grants now and remembers; "until mina exits" and "Deny" remember nothing', async () => {
  const project = scratch('mina-rr-project-'), agent = scratch('mina-rr-agent-');
  const [one, two, three] = [scratch('mina-rr-data-'), scratch('mina-rr-data-'), scratch('mina-rr-data-')];
  const env = grantEnv(project, agent);
  const f = grantPi(); minaSandbox(f.pi, { env, available: true });
  const file = rememberedReadsFile(env);
  let answer, options;
  const ctx = { cwd: project, hasUI: true, ui: { notify: () => {}, select: async (_t, o) => { options = o; return answer(o); } } };
  const call = (path) => f.tools.mina_sandbox_request.execute('id', { path, reason: 'data' }, null, null, ctx);

  answer = (o) => o[0];
  const kept = await call(one);
  assert.equal(options.length, 3);
  assert.match(options[0], /for this project/);
  assert.match(options[1], /until mina exits/);
  assert.equal(options[2], 'Deny');
  assert.match(kept.content[0].text, /allowed read-only access[^]*later sessions in this project/);
  assert.deepEqual(kept.details, { path: one, decision: 'allowed', remembered: true });
  assert.deepEqual(JSON.parse(env.MINA_SANDBOX_READ), [one]);
  assert.deepEqual(rememberedReads(project, { file }).paths, [one]);
  assert.deepEqual(f.entries.at(-1).data.decision, 'allowed for this project');

  answer = (o) => o[1];
  await call(two);
  answer = () => 'Deny';
  await call(three);
  assert.deepEqual(JSON.parse(env.MINA_SANDBOX_READ), [one, two]);
  assert.deepEqual(rememberedReads(project, { file }).paths, [one]);

  // A queued request decided with /mina-sandbox is remembered the same way.
  const four = scratch('mina-rr-data-');
  const queued = await f.tools.mina_sandbox_request.execute('id', { path: four, reason: 'later' }, null, null, { cwd: project, hasUI: false });
  assert.match(queued.content[0].text, /no interactive user/);
  await f.commands['mina-sandbox'].handler('', { cwd: project, hasUI: true, ui: { notify: () => {}, select: async (_t, o) => o[0] } });
  assert.deepEqual(rememberedReads(project, { file }).paths, [one, four]);
  assert.match(f.messages.at(-1).m.content, /later sessions in this project/);
});

test('the dialog: when the store cannot be written, the grant still applies to this session, and the agent is told', async () => {
  const project = scratch('mina-rr-project-'), agent = scratch('mina-rr-agent-'), data = scratch('mina-rr-data-');
  const env = grantEnv(project, agent);
  writeFileSync(rememberedReadsFile(env), '{broken');
  const f = grantPi(); minaSandbox(f.pi, { env, available: true });
  const ctx = { cwd: project, hasUI: true, ui: { notify: () => {}, select: async (_t, o) => o[0] } };
  const out = await f.tools.mina_sandbox_request.execute('id', { path: data, reason: 'data' }, null, null, ctx);
  assert.deepEqual(JSON.parse(env.MINA_SANDBOX_READ), [data]);
  assert.match(out.content[0].text, /allowed read-only access[^]*could not remember it[^]*mina-sandbox-reads\.json/);
  assert.equal(out.details.remembered, false);
  assert.equal(readFileSync(rememberedReadsFile(env), 'utf8'), '{broken');
});

test('the launcher adds the remembered folders of the project to the read folders of the sandbox', () => {
  const root = scratch('mina-rr-launch-');
  const project = join(root, 'project'), agent = join(root, 'agent'), data = join(root, 'data'), other = join(root, 'other');
  for (const d of [project, agent, data, other, join(root, 'not-for-this-project')]) mkdirSync(d);
  chmodSync(agent, 0o700);
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'openai-codex', defaultModel: 'gpt-6.1-sol' }));
  const env = { PI_CODING_AGENT_DIR: agent, MINA_CWD: project, MINA_SANDBOX_CONFIG: join(root, 'sandbox.json') };
  rememberRead(project, data, { file: rememberedReadsFile(env) });
  rememberRead(other, join(root, 'not-for-this-project'), { file: rememberedReadsFile(env) });
  const p = plan(['--full'], env);
  assert.deepEqual(p.sandbox.readable, [data]);
  const flagged = plan(['--full', '--sandbox-read', other], env);
  assert.deepEqual(flagged.sandbox.readable.sort(), [data, other].sort());
  assert.deepEqual(plan(['--full'], { ...env, MINA_CWD: other }).sandbox.readable, [join(root, 'not-for-this-project')]);
});

test('a remembered folder that fails the launch checks is left out with a note; a refused flag folder still stops the launch', async () => {
  const { checkRootsLeavingOutRemembered } = await import('../bin/mina.mjs');
  const { createServer } = await import('node:net');
  const root = scratch('mina-rr-check-');
  const good = join(root, 'good'), bad = join(root, 'bad'), flagged = join(root, 'flagged');
  for (const d of [good, bad, flagged]) mkdirSync(d);
  const server = createServer();
  await new Promise((r) => server.listen(join(bad, 'sock'), r));
  try {
    const notes = [];
    const box = { readable: [good, bad], remembered: [good, bad] };
    const check = (b) => { for (const r of b.readable) if (r === bad) throw new Error(`mina sandbox: Unix socket in declared root; remove it: ${join(bad, 'sock')}`); return ['/private']; };
    assert.deepEqual(checkRootsLeavingOutRemembered(box, (m) => notes.push(m), check), ['/private']);
    assert.deepEqual(box.readable, [good]);
    assert.match(notes.join(''), new RegExp(`remembered read folder ${bad} is left out of this session: Unix socket`));
    const eacces = { readable: [good, bad], remembered: [bad] };
    const denied = (b) => { if (b.readable.includes(bad)) { const e = new Error(`EACCES: permission denied, lstat '${join(bad, 'x')}'`); e.code = 'EACCES'; throw e; } return []; };
    assert.deepEqual(checkRootsLeavingOutRemembered(eacces, () => {}, denied), []);
    assert.deepEqual(eacces.readable, [good]);
    const typed = { readable: [flagged], remembered: [good] };
    assert.throws(() => checkRootsLeavingOutRemembered(typed, () => {}, () => { throw new Error(`mina sandbox: Unix socket in declared root: ${join(flagged, 's')}`); }), /Unix socket/);
    const prefix = { readable: [good, `${good}2`], remembered: [good] };   // a folder whose name only starts with a remembered one
    assert.throws(() => checkRootsLeavingOutRemembered(prefix, () => {}, () => { throw new Error(`mina sandbox: x: ${good}2/s`); }), /x:/);
    assert.deepEqual(prefix.readable, [good, `${good}2`]);
  } finally { server.close(); }
});

test('plan marks only the folders that come from the store alone as remembered', () => {
  const root = scratch('mina-rr-mark-');
  const project = join(root, 'project'), agent = join(root, 'agent'), a = join(root, 'a'), b = join(root, 'b'), c = join(root, 'c');
  for (const d of [project, agent, a, b, c]) mkdirSync(d);
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'openai-codex', defaultModel: 'gpt-6.1-sol' }));
  writeFileSync(join(root, 'sandbox.json'), JSON.stringify({ read: [b] }));
  const env = { PI_CODING_AGENT_DIR: agent, MINA_CWD: project, MINA_SANDBOX_CONFIG: join(root, 'sandbox.json') };
  for (const x of [a, b, c]) rememberRead(project, x, { file: rememberedReadsFile(env) });
  const p = plan(['--full', '--sandbox-read', c], env);
  assert.deepEqual(p.sandbox.remembered, [a]);
  assert.deepEqual([...p.sandbox.readable].sort(), [a, b, c].sort());
});

test('a real launch: a remembered folder with a socket is left out with a note; the launch goes on', { skip: needsLauncher }, async () => {
  const { createServer } = await import('node:net');
  const root = scratch('mina-rr-real-');
  const home = join(root, 'home'), project = join(root, 'project'), bad = join(root, 'bad'), good = join(root, 'good');
  for (const d of [home, project, bad, good]) mkdirSync(d, { recursive: true });
  const agent = join(home, '.pi/agent');
  mkdirSync(agent, { recursive: true });
  const env = { ...process.env, HOME: home, MINA_HOST: '0', PI_CODING_AGENT_DIR: agent, XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
    XDG_DATA_HOME: join(root, 'data'), MINA_SANDBOX_CONFIG: join(root, 'sandbox.json') };
  delete env.MINA_CWD;
  rememberRead(project, good, { file: rememberedReadsFile(env, home) });
  rememberRead(project, bad, { file: rememberedReadsFile(env, home) });
  const server = createServer();
  await new Promise((r) => server.listen(join(bad, 'sock'), r));
  try {
    const out = spawnSync(process.execPath, [join(REPO, 'bin/mina.mjs'), '--lean', '--version'], { cwd: project, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stderr, new RegExp(`remembered read folder ${bad} is left out of this session: Unix socket`));
    assert.doesNotMatch(out.stderr, new RegExp(`folder ${good}`));
    writeFileSync(rememberedReadsFile(env, home), '{broken');
    const broken = spawnSync(process.execPath, [join(REPO, 'bin/mina.mjs'), '--lean', '--version'], { cwd: project, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(broken.status, 0, broken.stderr);
    assert.match(broken.stderr, /mina-sandbox-reads\.json is not valid JSON[^]*no remembered read folder applies/);
  } finally { server.close(); }
});

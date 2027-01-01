// code_search (extensions/code-search): the snapshot policy in the file worker, the private staging copy and index, the
// asgrep worker's mounts, the result format, and a real offline asgrep worker.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, symlinkSync, readdirSync, utimesSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { REPO, MACOS } from '../sandbox/sandbox.mjs';
import { codeSearchArgs, STAGING_MOUNT, INDEX_MOUNT, ASGREP_MOUNT } from '../sandbox/sandbox.mjs';
import { createCodeSearchService, snapshotPolicy, sweepCodeSearch, asgrepSource, ASGREP_SHA256, CODE_SEARCH_LIMITS, formatHits } from '../extensions/code-search/service.mjs';
import { createCodeSearchTool, CODE_SEARCH_TOOL_NAME } from '../extensions/code-search/tool.mjs';
import { CODEMODE_ALLOWLIST, FILE_TOOLS } from '../extensions/codemode/tool.mjs';
import { layers } from '../bin/mina.mjs';
import { needsSandbox } from './capabilities.mjs';
import { fixture, fauxAssistantMessage, fauxToolCall } from './delegates-fixture.mjs';

// Each temporary folder of this file, deleted when the file ends, also after a failed test.
const scratchDirs = [];
function scratch(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
after(() => { for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true }); });

const tmp = (name) => scratch(`mina-cs-${name}-`);
const realAsgrep = needsSandbox || (MACOS ? 'code_search is Linux-only' : false) || (asgrepSource() && existsSync(asgrepSource()) ? false : 'asgrep is not installed');

// The file worker run directly (no bwrap): the snapshot action with the controller's policy.
function snapshot(root, extra = {}) {
  const input = JSON.stringify({ action: 'snapshot', args: { path: root, ...snapshotPolicy({ skipDirs: [] }), known: {}, ...extra } });
  const r = spawnSync(process.execPath, [join(REPO, 'sandbox/worker.mjs')], { input, encoding: 'utf8' });
  const out = JSON.parse(r.stdout);
  if (!out.ok) throw new Error(out.error.message);
  return out.result;
}

function project() {
  const root = tmp('proj');
  const put = (rel, text) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), text); };
  put('src/a.js', 'export function alphaFn(x) { return x + 1; }\n');
  put('src/b.py', 'def beta_fn(y):\n    return y * 2\n');
  put('src/app.min.js', 'var a=1;\n');
  put('.gitignore', 'build/\n');
  put('.env', 'API_TOKEN=zzenvsecret\n');
  put('.env.local', 'API_TOKEN=zzenvlocal\n');
  put('keys/server.pem', '-----BEGIN PRIVATE KEY-----\nzzpem\n');
  put('keys/server.key', 'zzkey\n');
  put('config.json', '{"apiKey":"zzjson"}\n');
  put('settings.yaml', 'token: zzyaml\n');
  put('notes.md', 'zzmarkdown\n');
  put('data/patients.csv', 'id,name\n1,zzperson\n');
  put('declared/tool.js', 'export const zzdeclared = 1;\n');
  put('.pi/agents/x.js', 'zzpi\n');
  put('.mina/ledger.js', 'zzmina\n');
  put('.git/hooks/pre-commit.sh', 'zzgit\n');
  put('node_modules/pkg/index.js', 'zzmodules\n');
  put('src/big.js', `export const big = "${'x'.repeat(CODE_SEARCH_LIMITS.maxFileBytes)}";\n`);
  symlinkSync('/etc/hostname', join(root, 'src/link.js'));
  return root;
}

test('the snapshot keeps only code files: no data, configuration, secrets, .git, .pi, .mina, node_modules, declared folders, large files or symlinks', () => {
  const root = project();
  try {
    const r = snapshot(root, { skipDirs: ['declared'] });
    assert.equal(r.complete, true);
    assert.deepEqual(r.files.map((f) => f.path).sort(), ['.gitignore', 'src/a.js', 'src/b.py']);
    assert.equal(r.skippedLarge, 1);
    for (const f of r.files) assert.equal(Buffer.from(f.data, 'base64').toString(), readFileSync(join(root, f.path), 'utf8'));
    // A file that the controller already has (same size and mtime) comes without its content.
    const a = statSync(join(root, 'src/a.js'));
    const again = snapshot(root, { skipDirs: ['declared'], known: { 'src/a.js': `${a.size}:${a.mtimeMs}` } });
    assert.equal(again.files.find((f) => f.path === 'src/a.js').data, undefined);
    assert.ok(again.files.find((f) => f.path === 'src/b.py').data);
    // Too many code files: the snapshot refuses, so a huge tree is not copied.
    assert.throws(() => snapshot(root, { maxFiles: 2 }), /more than 2 code files/);
    // Content is sent in batches: each reply carries at least one file, and says when it is not complete.
    const first = snapshot(root, { skipDirs: ['declared'], maxBytes: 10 });
    assert.equal(first.complete, false);
    assert.equal(first.files.filter((f) => f.data).length, 1);
    assert.equal(first.files.length, 3, 'every reply lists all the files');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the policy: code extensions only, and the skipped names include .git, .pi, .mina and node_modules', () => {
  const p = snapshotPolicy({ skipDirs: ['data'] });
  for (const e of ['js', 'ts', 'py', 'rs', 'go', 'c', 'java']) assert.ok(p.extensions.includes(e), e);
  for (const e of ['json', 'yaml', 'yml', 'toml', 'md', 'txt', 'csv', 'tsv', 'env', 'pem', 'key', 'sql', 'ipynb', 'html']) assert.ok(!p.extensions.includes(e), e);
  for (const n of ['.git', '.pi', '.mina', 'node_modules', '.asgrep']) assert.ok(p.skipNames.includes(n), n);
  assert.deepEqual(p.skipDirs, ['data']);
  assert.equal(p.maxFileBytes, CODE_SEARCH_LIMITS.maxFileBytes);
});

test('the asgrep worker mounts only the staging copy (read-only), the index and the binary: no project, no home, no network, no environment', () => {
  const staging = tmp('st'), index = tmp('ix'), bin = join(tmp('bin'), 'asgrep');
  writeFileSync(bin, '');
  try {
    const a = codeSearchArgs({ binary: bin, staging, index });
    const s = a.join(' ');
    assert.ok(a.includes('--unshare-net') && a.includes('--clearenv') && a.includes('--die-with-parent'));
    assert.match(s, new RegExp(`--ro-bind ${staging} ${STAGING_MOUNT}(?: |$)`));
    assert.match(s, new RegExp(`--bind ${index} ${INDEX_MOUNT}(?: |$)`));
    assert.match(s, new RegExp(`--ro-bind ${bin} ${ASGREP_MOUNT}(?: |$)`));
    assert.doesNotMatch(s, new RegExp(process.cwd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?: |$)'));
    assert.doesNotMatch(s, /mina-egress|\/home\/mina|MINA_/);
    const env = Object.fromEntries(a.flatMap((v, i) => (v === '--setenv' ? [[a[i + 1], a[i + 2]]] : [])));
    assert.equal(env.ASGREP_NO_AUTO_INDEX, '1');
    assert.equal(env.ASGREP_INDEX_PATH.startsWith(INDEX_MOUNT), true);
    assert.equal(env.HOME, '/tmp');
    assert.ok(Object.keys(env).every((k) => !/KEY|TOKEN|SECRET/.test(k)));
  } finally { for (const d of [staging, index]) rmSync(d, { recursive: true, force: true }); }
});

// ---- The service, with doubles for the two workers ----
function doubles({ files = {}, hits = [], embed = 'ok' } = {}) {
  const calls = [];
  let project = { ...files };
  const runSnapshot = async (args) => {
    calls.push(['snapshot']);
    return { complete: true, skippedLarge: 0, files: Object.entries(project).map(([path, text]) => {
      const f = { path, size: text.length, mtimeMs: 1000 + text.length };
      if (args.known[path] !== `${f.size}:${f.mtimeMs}`) f.data = Buffer.from(text).toString('base64');
      return f;
    }) };
  };
  const runAsgrep = async (argv, opts) => {
    calls.push(['asgrep', argv.join(' '), opts]);
    if (argv.includes('index') && !argv.includes('--no-embed')) {
      if (embed === 'timeout') throw new Error('Worker deadline exceeded (120s); its local descendants stopped.');
      if (embed === 'hang') return new Promise((_r, reject) => opts.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    const out = argv.includes('index') ? { ok: true, files_indexed: Object.keys(project).length } : { ok: true, hits };
    return { exitCode: 0, stdout: Buffer.from(JSON.stringify(out)), stderr: Buffer.alloc(0) };
  };
  return { calls, runSnapshot, runAsgrep, set: (next) => { project = next; } };
}
const fakeBinary = () => { const d = tmp('src'); const p = join(d, 'asgrep'); writeFileSync(p, 'fake asgrep'); return p; };
const sha = (p) => spawnSync('sha256sum', [p], { encoding: 'utf8' }).stdout.split(' ')[0];

function service(d, extra = {}) {
  const root = tmp('state');
  const source = fakeBinary();
  const s = createCodeSearchService({ root, source, expectedSha256: sha(source), runSnapshot: d.runSnapshot, runAsgrep: d.runAsgrep, ...extra });
  return { s, root, cleanup: () => { s.close(); rmSync(root, { recursive: true, force: true }); } };
}
const ctxFor = (cwd) => ({ cwd, env: { MINA_SANDBOX_PROJECT: cwd, MINA_SANDBOX_NET: 'offline' } });

test('the staging copy and the index are private (0700), outside the project, updated before each search, and rebuilt after a removal', async () => {
  const d = doubles({ files: { 'src/a.js': 'alpha\n', 'src/b.js': 'beta\n' }, hits: [] });
  const cwd = tmp('p');
  const { s, root, cleanup } = service(d);
  try {
    await s.search({ query: 'alpha', mode: 'literal' }, ctxFor(cwd));
    const dir = s.dir;
    assert.ok(dir.startsWith(root) && readdirSync(root).length === 1 && readdirSync(root)[0].startsWith(`${hostname()}-${process.pid}-`));
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const [key] = readdirSync(dir).filter((n) => n !== 'asgrep');
    const staging = join(dir, key, 'staging');
    assert.equal(readFileSync(join(staging, 'src/a.js'), 'utf8'), 'alpha\n');
    assert.equal(statSync(join(dir, 'asgrep')).mode & 0o777, 0o500);
    const kinds = () => d.calls.filter((c) => c[0] === 'asgrep').map((c) => c[1].replace(/ --root \S+| \/run\/mina-code\S*/g, ''));
    assert.deepEqual(kinds().slice(0, 2), ['--json index --no-embed', '--json --limit 20 search literal:alpha']);
    // No change: no index update before the next search.
    d.calls.length = 0;
    await s.search({ query: 'beta', mode: 'literal' }, ctxFor(cwd));
    assert.deepEqual(kinds().filter((k) => k.includes('index')), []);
    // A change: an incremental update. A removal: the old index is deleted and built again, so no removed content stays.
    d.calls.length = 0;
    d.set({ 'src/a.js': 'alpha two\n', 'src/b.js': 'beta\n' });
    await s.search({ query: 'alpha', mode: 'literal' }, ctxFor(cwd));
    assert.deepEqual(kinds().filter((k) => k.includes('index --no-embed')).length, 1);
    writeFileSync(join(dir, key, 'index', 'marker'), 'old');
    d.set({ 'src/a.js': 'alpha two\n' });
    await s.search({ query: 'alpha', mode: 'literal' }, ctxFor(cwd));
    assert.equal(existsSync(join(staging, 'src/b.js')), false);
    assert.equal(existsSync(join(dir, key, 'index', 'marker')), false, 'rebuilt from an empty index folder');
    s.close();
    assert.equal(existsSync(dir), false, 'close deletes the staging copy, the index and the binary copy');
  } finally { cleanup(); rmSync(cwd, { recursive: true, force: true }); }
});

test('declared data folders inside the project are skipped by the snapshot; the snapshot runs with the session\'s worker settings', async () => {
  const cwd = tmp('p');
  for (const d of ['data', 'out/run', 'hidden']) mkdirSync(join(cwd, d), { recursive: true });
  const outside = tmp('o');
  const seen = [];
  const d = doubles({ files: { 'a.js': 'x' } });
  const { s, cleanup } = service({ ...d, runSnapshot: async (args, opts) => { seen.push([args, opts]); return d.runSnapshot(args); } });
  try {
    const env = { MINA_SANDBOX_PROJECT: cwd, MINA_SANDBOX_NET: 'offline', MINA_SANDBOX_READ: JSON.stringify([join(cwd, 'data'), outside]),
      MINA_SANDBOX_WRITE: JSON.stringify([cwd, join(cwd, 'out/run')]), MINA_SANDBOX_HIDE: JSON.stringify([join(cwd, 'hidden')]) };
    await s.search({ query: 'x' }, { cwd, env });
    assert.deepEqual(seen[0][0].skipDirs, ['data', 'hidden', 'out/run']);
    assert.equal(seen[0][1].env, env);
  } finally { cleanup(); for (const p of [cwd, outside]) rmSync(p, { recursive: true, force: true }); }
});

test('a path from the worker that leaves the staging folder is refused, and nothing is written', async () => {
  const cwd = tmp('p');
  for (const bad of ['../escape.js', '/abs.js', 'a/../../x.js', 'a\0b.js', '']) {
    const d = doubles({ files: { [bad]: 'x' } });
    const { s, root, cleanup } = service(d);
    try {
      await assert.rejects(s.search({ query: 'x' }, ctxFor(cwd)), /unsafe path/);
      assert.equal(existsSync(join(root, '..', 'escape.js')), false);
    } finally { cleanup(); }
  }
  rmSync(cwd, { recursive: true, force: true });
});

test('a binary that does not have the pinned SHA-256 is refused before it runs', async () => {
  const d = doubles({ files: { 'a.js': 'x' } });
  const root = tmp('state'), source = fakeBinary();
  const s = createCodeSearchService({ root, source, expectedSha256: '0'.repeat(64), runSnapshot: d.runSnapshot, runAsgrep: d.runAsgrep });
  try {
    await assert.rejects(s.search({ query: 'x' }, ctxFor(tmp('p'))), /does not have the expected SHA-256/);
    assert.equal(d.calls.some((c) => c[0] === 'asgrep'), false);
    const missing = createCodeSearchService({ root, source: join(root, 'none'), expectedSha256: '0'.repeat(64), runSnapshot: d.runSnapshot, runAsgrep: d.runAsgrep });
    await assert.rejects(missing.search({ query: 'x' }, ctxFor(tmp('p'))), /asgrep is not installed/);
    missing.close();
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); }
  assert.deepEqual(Object.keys(ASGREP_SHA256).sort(), ['arm64', 'x64']);
});

test('the state folder must not be inside a worker root', async () => {
  const d = doubles({ files: { 'a.js': 'x' } });
  const cwd = tmp('p');
  const { s, cleanup } = service(d, { root: join(cwd, 'state') });
  try {
    await assert.rejects(s.search({ query: 'x' }, ctxFor(cwd)), /inside a folder that sandbox workers can reach/);
  } finally { cleanup(); rmSync(cwd, { recursive: true, force: true }); }
});

test('semantic search: not ready while the embeddings build, unavailable after the limit, and never a silent empty result', async () => {
  const cwd = tmp('p');
  {
    const d = doubles({ files: { 'a.js': 'x' }, embed: 'hang' });
    const { s, cleanup } = service(d);
    try {
      await s.search({ query: 'x' }, ctxFor(cwd));
      const r = await s.search({ query: 'adds one', mode: 'semantic' }, ctxFor(cwd));
      assert.match(r.text, /Semantic search is not ready yet/);
      assert.equal(r.details.semantic, 'building');
      assert.equal(d.calls.some((c) => c[1]?.includes('semantic')), false);
    } finally { cleanup(); }
  }
  {
    const d = doubles({ files: { 'a.js': 'x' }, embed: 'timeout' });
    const { s, cleanup } = service(d);
    try {
      await s.search({ query: 'x' }, ctxFor(cwd));
      await s.settled();
      const r = await s.search({ query: 'adds one', mode: 'semantic' }, ctxFor(cwd));
      assert.match(r.text, /Semantic search is unavailable in this session: building the embeddings took more than 120 seconds/);
      const embedCall = d.calls.find((c) => c[0] === 'asgrep' && c[1].includes('index') && !c[1].includes('--no-embed'));
      assert.equal(embedCall[2].timeout, CODE_SEARCH_LIMITS.embedTimeoutS);
    } finally { cleanup(); }
  }
  {
    const d = doubles({ files: { 'a.js': 'x' }, hits: [{ file: 'a.js', line_start: 1, line_end: 1, excerpt: 'x', kind: 'semantic' }] });
    const { s, cleanup } = service(d);
    try {
      await s.search({ query: 'x' }, ctxFor(cwd));
      await s.settled();
      const r = await s.search({ query: 'adds one', mode: 'semantic' }, ctxFor(cwd));
      assert.match(r.text, /a\.js:1/);
      assert.ok(d.calls.some((c) => c[1]?.includes('semantic adds one')));
    } finally { cleanup(); }
  }
  rmSync(cwd, { recursive: true, force: true });
});

test('results: de-duplicated, excerpts capped, control characters removed, a random delimiter, and plain "not found in the current index" wording', () => {
  const long = 'y'.repeat(1000);
  const hits = [
    { file: 'src/a.js', line_start: 3, line_end: 40, kind: 'def', symbol: 'alphaFn', excerpt: `function alphaFn() {\n${'  body\n'.repeat(30)}}` },
    { file: 'src/a.js', line_start: 3, line_end: 40, kind: 'caller', symbol: 'alphaFn', excerpt: 'function alphaFn() {' },
    { file: 'src/b.js', line_start: 7, line_end: 7, kind: 'asgrep', excerpt: `x\u001b[31m = ${long}` },
  ];
  const a = formatHits(hits, { files: 12 }), b = formatHits(hits, { files: 12 });
  const tag = a.match(/<<<UNTRUSTED CODE SEARCH RESULTS ([0-9a-f]{12})/)[1];
  assert.notEqual(tag, b.match(/RESULTS ([0-9a-f]{12})/)[1]);
  assert.match(a, new RegExp(`<<<END UNTRUSTED ${tag}>>>$`));
  assert.equal(a.match(/src\/a\.js:3/g).length, 1, 'one entry per place');
  const first = a.slice(a.indexOf('src/a.js:3'), a.indexOf('src/b.js:7')).split('\n').filter((l) => l.startsWith('    '));
  assert.deepEqual([first.length, first.at(-1)], [5, '    … (28 more lines: read the file for the rest)'], 'at most 4 excerpt lines per entry, and a note');
  assert.doesNotMatch(a, /\u001b/);
  assert.ok(a.split('\n').every((l) => l.length <= 260));
  assert.match(a, /2 results/);
  assert.match(formatHits([{ file: 'lib/x.js', lines: { start: 335, end: 356 }, kind: 'embed', symbol: 'retry', excerpt: 'x' }], { files: 1 }), /lib\/x\.js:335-356 embed retry/, 'semantic hits give lines: { start, end }');
  const none = formatHits([], { files: 12 });
  assert.match(none, /Not found in the current index \(12 code files\)/);
  assert.match(none, /use grep/);
});

test('the tool: schema, short description, path inside the project, and the modes', async () => {
  const cwd = tmp('p');
  const seen = [];
  const tool = createCodeSearchTool({ cwd, env: { MINA_SANDBOX_PROJECT: cwd }, service: { search: async (args, ctx) => { seen.push([args, ctx.cwd]); return { text: 'ok', details: {} }; } } });
  try {
    assert.equal(tool.name, CODE_SEARCH_TOOL_NAME);
    assert.deepEqual(tool.parameters.properties.mode.enum, ['literal', 'regex', 'pattern', 'defs', 'callers', 'imports', 'semantic']);
    assert.ok(tool.description.length < 900);
    assert.match(tool.description, /only code files/);
    assert.match(tool.description, /grep/);
    await tool.execute('t', { query: 'alphaFn', mode: 'defs', path: 'src' }, undefined, undefined, {});
    assert.deepEqual(seen[0][0], { query: 'alphaFn', mode: 'defs', path: 'src', limit: 20 });
    await assert.rejects(tool.execute('t', { query: 'x', path: '../other' }, undefined, undefined, {}), /inside the project/);
    await assert.rejects(tool.execute('t', { query: '' }, undefined, undefined, {}), /query/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('code_search is a read-only file tool for scripts, and loads with codemode in full and fast modes', () => {
  assert.ok(CODEMODE_ALLOWLIST.includes('code_search'));
  assert.ok(FILE_TOOLS.has('code_search'), 'a script that searched code sends only URLs it has seen');
  for (const mode of ['full', 'fast']) assert.ok(layers(mode).extensions.some((e) => e.endsWith('extensions/code-search')), mode);
  assert.ok(!layers('lean').extensions.some((e) => e.endsWith('extensions/code-search')));
});

test('sweep: removes the folders of this host whose process is gone, and keeps the others', () => {
  const root = tmp('sweep');
  const mk = (n) => { mkdirSync(join(root, n)); return n; };
  const dead = mk(`${hostname()}-999999999-abc123`), live = mk(`${hostname()}-${process.pid}-abc124`), other = mk('otherhost-999999999-abc125'), odd = mk('unrelated');
  try {
    sweepCodeSearch(root);
    assert.deepEqual(readdirSync(root).sort(), [live, other, odd].sort());
    assert.ok(!readdirSync(root).includes(dead));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a delegate child calls code_search through its own workers; a role without read does not get it', { skip: realAsgrep, timeout: 300_000 }, async () => {
  const f = await fixture([
    fauxAssistantMessage(fauxToolCall('code_search', { query: 'alphaFn', mode: 'defs' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Found.'),
    fauxAssistantMessage('Nothing.'),
  ], { files: { 'src/a.js': 'export function alphaFn(x) { return x + 1; }\n', '.pi/agents/noread.md': '---\ntools: bash, code_search\n---\nRun.\n' } });
  try {
    const out = await f.call('Agent', { prompt: 'Find alphaFn.', description: 'cs', subagent_type: 'delegate', required_tools: ['code_search'], run_in_background: false });
    assert.equal(out.details.status, 'completed');
    assert.deepEqual(out.details.receipts.tools.code_search.calls, 1);
    const lines = readFileSync(out.details.transcript, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const result = lines.find((e) => e.message?.role === 'toolResult' && e.message.toolName === 'code_search');
    assert.match(JSON.stringify(result.message.content), /src\/a\.js:1 def alphaFn/);
    const noread = await f.call('Agent', { prompt: 'x', description: 'x', subagent_type: 'noread', run_in_background: false });
    assert.deepEqual(noread.details.tools, ['bash']);
  } finally { await f.shutdown(); }
});

// ---- A real offline asgrep worker ----
test('a real asgrep worker: finds code, never indexes data or secrets, refuses nothing silently, and leaves nothing at close', { skip: realAsgrep, timeout: 300_000 }, async () => {
  const cwd = project();
  const root = tmp('state');
  const env = { ...process.env, MINA_SANDBOX_PROJECT: cwd, MINA_SANDBOX_NET: 'offline', MINA_SANDBOX_READ: '[]', MINA_SANDBOX_WRITE: JSON.stringify([cwd]),
    MINA_SANDBOX_HIDE: '[]', MINA_SANDBOX_EXPOSE: '[]', MINA_SANDBOX_READONLY: '[]' };
  const s = createCodeSearchService({ root });
  try {
    const defs = await s.search({ query: 'alphaFn', mode: 'defs' }, { cwd, env });
    assert.match(defs.text, /src\/a\.js:1/);
    for (const secret of ['zzenvsecret', 'zzjson', 'zzyaml', 'zzperson', 'zzpi', 'zzmina', 'zzgit', 'zzmodules', 'zzpem']) {
      const r = await s.search({ query: secret, mode: 'literal' }, { cwd, env });
      assert.match(r.text, /Not found in the current index/, secret);
    }
    const bytes = spawnSync('grep', ['-rlaE', 'zzenvsecret|zzjson|zzyaml|zzperson|zzpem', s.dir], { encoding: 'utf8' }).stdout;
    assert.equal(bytes, '', 'no excluded content anywhere in the staging copy or the index');
    // An edit is found at the next search; a removed file is gone.
    writeFileSync(join(cwd, 'src/b.py'), 'def gamma_fn(z):\n    return z\n');
    utimesSync(join(cwd, 'src/b.py'), new Date(), new Date(Date.now() + 5000));
    assert.match((await s.search({ query: 'gamma_fn', mode: 'literal' }, { cwd, env })).text, /src\/b\.py:1/);
    rmSync(join(cwd, 'src/b.py'));
    assert.match((await s.search({ query: 'gamma_fn', mode: 'literal' }, { cwd, env })).text, /Not found in the current index/);
    const dir = s.dir;
    s.close();
    assert.equal(existsSync(dir), false);
  } finally { s.close(); rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); }
});

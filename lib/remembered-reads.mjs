// Read folders that the user allowed "for this project" in the dialog of mina_sandbox_request. The Pi process writes the
// store in its agent folder, which no worker command can see or write. The launcher adds the project's folders to the
// read folders of each later session, with the checks of --sandbox-read. docs/usage.md, "Read access during a session".
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const REMEMBERED_READS = 'mina-sandbox-reads.json';

export function rememberedReadsFile(env = process.env, home = homedir()) {
  return join(env.PI_CODING_AGENT_DIR?.trim() || join(home, '.pi', 'agent'), REMEMBERED_READS);
}

const real = (p) => { try { return realpathSync(p); } catch { return p; } };

// { projects } from the file, or a problem. A missing file is an empty store.
function load(file) {
  if (!existsSync(file)) return { projects: {} };
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { return { problem: `${file} is not valid JSON (${error.message})` }; }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1 || !data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects)) {
    return { problem: `${file} is not a version 1 store of remembered read folders` };
  }
  return { projects: data.projects };
}

// The remembered folders of a project: { paths, problem }. A problem is for a note; it never stops a launch.
export function rememberedReads(project, { file = rememberedReadsFile() } = {}) {
  const store = load(file);
  if (store.problem) return { paths: [], problem: `${store.problem}: no remembered read folder applies` };
  const list = store.projects[real(project)] ?? [];
  const entries = Array.isArray(list) ? list : [];
  const paths = [...new Set(entries.filter((p) => typeof p === 'string' && isAbsolute(p)))];
  const invalid = Array.isArray(list) ? entries.filter((p) => typeof p !== 'string' || !isAbsolute(p)).length : 1;
  return { paths, problem: invalid ? `${file}: ignored ${invalid} invalid entr${invalid === 1 ? 'y' : 'ies'} for ${real(project)}` : null };
}

// Adds a folder to the project's list. Refuses a file that it cannot read, so that it never replaces it.
export function rememberRead(project, path, { file = rememberedReadsFile() } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error(`mina: a remembered read folder must be an absolute path, not ${path}`);
  const store = load(file);
  if (store.problem) throw new Error(store.problem);
  const key = real(project);
  const list = Array.isArray(store.projects[key]) ? store.projects[key] : [];
  if (list.includes(path)) return list;
  const projects = { ...store.projects, [key]: [...list, path] };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, projects }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);   // also a file left by an earlier failed write
  renameSync(tmp, file);
  return projects[key];
}

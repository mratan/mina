// mina's working folder in the user's project: <project>/.mina/. It holds the operator ledger mirror (the user's messages
// word for word), the plan, briefs, check scripts and host reports. A user project usually does not ignore .mina/, so
// `git add -A` would put this data (and a secret pasted into a message) into a commit.
// Each site that creates the folder calls ensureMinaDir. It writes .mina/.gitignore with "*", which ignores the folder
// and the .gitignore itself. This works in each git repository that holds the folder, changes no tracked file, and needs
// no access to .git (the sandbox can hide .git or make it read-only).
// If .mina/.gitignore exists, mina does not change it: the user can edit it to track files on purpose.
// Files that git already tracks stay tracked: git shows their changes. Only new files in .mina/ are ignored.
import { join } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from '../sandbox/project-fs.mjs';

export const MINA_DIR = '.mina';
export const MINA_GITIGNORE = '# mina wrote this file. Git ignores this folder: it holds your messages to mina word for word.\n'
  + '# mina does not replace this file. To track files here, edit it.\n*\n';

/** Create <cwd>/.mina/ (recursive) and, if it is not there, its .gitignore. Returns the folder path. */
export function ensureMinaDir(cwd) {
  const dir = join(cwd ?? '.', MINA_DIR);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, MINA_GITIGNORE);
  return dir;
}

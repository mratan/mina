// mina's codemode: mina_codemode runs a model-written script in an offline sandbox worker, and the script can call only the
// read-only research tools of CODEMODE_ALLOWLIST, each dispatched and recorded by the controller (./tool.mjs).
// The script's confinement is its own worker, not Pi's outer layer, so it loads with and without --nosandbox. It needs
// bubblewrap (Linux): on macOS it does not load, and without bwrap the tool refuses. No fallback runs a script in the
// controller. Pi's own codemode is a different tool (`codemode`); a sandboxed Pi does not load it (--no-extensions).
import { MACOS } from '../../sandbox/sandbox.mjs';
import { createCodemodeTool, codemodeWorkersAvailable } from './tool.mjs';

export default function minaCodemode(pi, { env = process.env, available = () => codemodeWorkersAvailable(env), run } = {}) {
  if (MACOS) return;
  const tool = createCodemodeTool({ appendEntry: (type, data) => pi.appendEntry?.(type, data), env, ...(run ? { run } : {}) });
  if (!available()) tool.execute = async () => { throw new Error('mina codemode: bubblewrap (bwrap) is unavailable; the script did not start.'); };
  pi.registerTool(tool);
}

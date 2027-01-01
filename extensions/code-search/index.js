// mina's code_search: a read-only index search of the project's code files (./tool.mjs, ./service.mjs). Like mina_codemode,
// its confinement is its own workers, so it loads with and without --nosandbox. It needs bubblewrap (Linux) and the pinned
// asgrep build: on macOS it does not load, and without them the tool refuses. No fallback runs asgrep outside a worker.
import { MACOS } from '../../sandbox/sandbox.mjs';
import { codeSearchProblem, createCodeSearchTool } from './tool.mjs';
import { defaultRoot, sharedCodeSearch, sweepCodeSearch } from './service.mjs';

export default function minaCodeSearch(pi, { env = process.env, problem = () => codeSearchProblem(env), service } = {}) {
  if (MACOS) return;
  sweepCodeSearch(defaultRoot(env));
  const shared = service ?? sharedCodeSearch();
  const tool = createCodeSearchTool({ env, service: shared });
  const why = problem();
  if (why) tool.execute = async () => { throw new Error(`mina code_search: ${why}. The search did not run.`); };
  pi.registerTool(tool);
  pi.on?.('session_shutdown', () => shared.close());
}

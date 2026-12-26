// Codemode script runner. Started ONLY by sandbox/worker-client.mjs runCodemodeWorker, inside an offline worker that mounts
// no project, home or output folder. The script runs in the QuickJS VM of @earendil-works/pi-codemode, which has no
// filesystem or network API; this process itself stays inside the worker's namespaces.
// stdin/stdout are newline-delimited JSON. The first stdin line starts the script; each tools.<name>() call of the script is
// one {type:"call"} line out, answered by one {type:"result"} line in; the last stdout line is {type:"done"}.
// The controller validates and runs every call (extensions/codemode): nothing here decides what a tool may do.
import { createInterface } from 'node:readline';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';

const send = (message) => new Promise((resolve) => process.stdout.write(`${JSON.stringify(message)}\n`, resolve));
const pending = new Map();
let started = false;
let next = 0;

function call(name, args, signal) {
  return new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    signal?.addEventListener('abort', () => {
      if (!pending.delete(id)) return;
      void send({ type: 'cancel', id });
      reject(new Error(`tools.${name}() was cancelled`));
    }, { once: true });
    void send({ type: 'call', id, name, args: args ?? {} });
  });
}

async function run({ code, tools = [], store = {}, timeoutMs, memoryLimitBytes }) {
  const sandbox = new CodemodeSandbox({
    tools: tools.map(({ name, description }) => ({ name, description, execute: (args, { signal }) => call(name, args, signal) })),
    timeoutMs, memoryLimitBytes,
  });
  let result;
  try { result = await sandbox.execute(code, { store }); } finally { await sandbox.close(); }
  // The controller keeps its own record of the calls; the VM's copy is not sent.
  const { calls: _calls, ...rest } = result;
  await send({ type: 'done', result: rest });
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { process.stderr.write('codemode runner: invalid JSON from the controller\n'); process.exit(70); }
  if (!started) {
    started = true;
    run(message).then(() => process.exit(0), async (error) => {
      await send({ type: 'done', result: { ok: false, output: [], error: { kind: 'sandbox', message: String(error?.message ?? error) } } });
      process.exit(0);
    });
    return;
  }
  const waiter = message?.type === 'result' ? pending.get(message.id) : undefined;
  if (!waiter) return;                                                    // a result for a call the script already gave up
  pending.delete(message.id);
  if (message.ok) waiter.resolve(message.value);
  else waiter.reject(new Error(String(message.error ?? 'tool call failed')));
});
lines.on('close', () => process.exit(started ? 75 : 64));                  // the controller hung up: stop the script

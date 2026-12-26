import { guardRepetition, REPETITION_ENTRY } from '../../lib/repetition-guard.mjs';

// Pi 1.12 has no stream middleware hook. At its context boundary, decorate the current runtime's
// provider stream in place; do not replace registrations, auth, routing, or catalogue refresh.
export default function repetitionGuard(pi) {
  if (process.env.MINA_REPETITION_GUARD === '0') return;
  const wrapped = new Map();
  const unavailable = new WeakSet();
  const restore = (provider, { descriptor, replacement }) => {
    if (provider.streamSimple === replacement) {
      if (descriptor) Reflect.defineProperty(provider, 'streamSimple', descriptor);
      else Reflect.deleteProperty(provider, 'streamSimple');
    }
    wrapped.delete(provider);
  };
  let current;
  pi.on('context', (_event, ctx) => {
    const registry = ctx.modelRegistry;
    if (!ctx.model || !registry?.getProvider) return;
    current = { id: ctx.sessionManager.getSessionId(), ui: ctx.ui };
    // Pi routes virtual selections before this hook but keeps the virtual model as ctx.model.
    const ids = ctx.model.api === 'pi-virtual' ? registry.getAvailable().map(m => m.provider) : [ctx.model.provider];
    const providers = new Set(ids.map(id => registry.getProvider(id)).filter(Boolean));
    for (const [provider, patch] of wrapped) if (!providers.has(provider)) restore(provider, patch);
    for (const provider of providers) {
      if (wrapped.get(provider)?.replacement === provider.streamSimple) continue;
      const original = provider.streamSimple;
      const stream = original.bind(provider);
      const replacement = function (model, context, options) {
        const request = current;
        if (!request || options?.sessionId !== request.id) return stream(model, context, options);
        return guardRepetition(stream, model, context, options, (event) => {
          // Field data: each retry and stop, with what repeated, in the session (not sent to the model).
          try { pi.appendEntry?.(REPETITION_ENTRY, { at: new Date().toISOString(), ...event }); } catch { /* No session. */ }
          if (event.action !== 'retried') return;
          try { request.ui?.notify?.(`Mina stopped repetitive ${event.block}. Retrying this reply once.`, 'warning'); } catch { /* No UI. */ }
        });
      };
      const descriptor = Object.getOwnPropertyDescriptor(provider, 'streamSimple');
      if (Reflect.set(provider, 'streamSimple', replacement)) wrapped.set(provider, { descriptor, replacement });
      else if (!unavailable.has(provider)) {
        unavailable.add(provider);
        ctx.ui?.notify?.(`Mina cannot guard the stream of ${provider.id}: the provider is read-only.`, 'warning');
      }
    }
  });
  pi.on('session_shutdown', () => {
    current = undefined;
    for (const [provider, patch] of wrapped) restore(provider, patch);
  });
}

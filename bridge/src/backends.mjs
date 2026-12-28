import { lookup } from './backends/registry.mjs';

export { DEFAULT_MODEL } from './backends/agy.mjs';
export { configureBackend, initializeBackend, backendNames } from './backends/registry.mjs';
export { chatMessages } from './backends/messages.mjs';

// One call per queued turn. Only AGY receives resume callbacks, relay and worker privileges.
export function createBackend(config, dependencies = {}) {
  const adapter = lookup(config.backend);
  if (config.backend === 'agy') return adapter.create(config, dependencies);
  const { pool, ...io } = dependencies;
  const { systemPrompt, contextMaxChars, contextMaxMessages, sessionStorePath } = config;
  const run = adapter.create({ ...config.backendSettings, systemPrompt, contextMaxChars,
    contextMaxMessages, sessionStorePath }, io);
  return async turn => {
    const { sessionKey, sessionId, isFreshWindow, messages, context, featureContext, style, model } = turn;
    const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(config.modelTimeoutMs)].filter(Boolean));
    signal.throwIfAborted();
    const result = await run({ sessionKey, sessionId, isFreshWindow, messages, context,
      featureContext, style, model: model || config.model, signal });
    signal.throwIfAborted();
    if (typeof result?.text !== 'string') throw new Error('Expected backend text');
    return result;
  };
}

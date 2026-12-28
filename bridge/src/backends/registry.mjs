import * as agy from './agy.mjs';
import * as mock from './mock.mjs';
import * as openai from './openai.mjs';
import * as dsh from './dsh.mjs';
import * as astrbot from './astrbot.mjs';
import * as maibot from './maibot.mjs';

// Trusted, local modules only. Never resolve module paths from configuration or chat.
const modules = Object.freeze({ mock, openai, agy, dsh, astrbot, maibot });
export const backendNames = Object.freeze(Object.keys(modules));

export function lookup(name) {
  if (!Object.hasOwn(modules, name)) throw new Error('BACKEND must be one of ' + backendNames.join(', '));
  return modules[name];
}

export function configureBackend(name, options) {
  const adapter = lookup(name);
  const settings = adapter.configure(options);
  if (adapter === agy) return settings;
  if (!settings.model || (settings.modelEnv && settings.modelEnv !== name.toUpperCase() + '_MODEL')) {
    throw new Error('Invalid model configuration for ' + name);
  }
  const { model, modelEnv, sessionScope, detachDuringRun, includeSummary } = settings;
  return { model, modelEnv, sessionScope, detachDuringRun, includeSummary,
    backendSettings: Object.freeze(settings), defaultModel: model,
    remoteEnabled: false, agyAdminOps: false, agyMedia: false, quietEnv: {} };
}

export function initializeBackend(config) {
  const adapter = lookup(config.backend);
  return adapter === agy ? agy.initialize(config) : {};
}

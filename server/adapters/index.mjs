import { claudeAdapter } from './claude.mjs';
import { codexAdapter } from './codex.mjs';

/**
 * Registry of supported teammate CLI adapters.
 * Add new adapters (e.g. opencode, cursor, gemini) by exporting an object
 * implementing { id, displayName, checkStatus, runTurn, formatResumeCommand, shellToolName, killChild }
 * and registering it here.
 */
const registry = new Map([
  [claudeAdapter.id, claudeAdapter],
  [codexAdapter.id, codexAdapter],
]);

export function listAdapters() {
  return [...registry.values()];
}

export function listAdapterIds() {
  return [...registry.keys()];
}

export function getAdapter(teammateId = 'claude') {
  const key = String(teammateId || 'claude').trim().toLowerCase();
  const adapter = registry.get(key);
  if (!adapter) {
    throw new Error(
      `Unsupported teammate adapter "${teammateId}". Currently registered adapters: ${listAdapterIds().join(', ')}.`
    );
  }
  return adapter;
}

export function formatResumeCommandFor(teammateId, sessionId) {
  const adapter = registry.get(String(teammateId || '').toLowerCase());
  return adapter?.formatResumeCommand ? adapter.formatResumeCommand(sessionId) : null;
}

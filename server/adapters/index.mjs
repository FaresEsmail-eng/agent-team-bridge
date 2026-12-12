import { agyAdapter } from './agy.mjs';
import { claudeAdapter } from './claude.mjs';
import { codexAdapter } from './codex.mjs';
import { opencodeAdapter } from './opencode.mjs';

/**
 * Registry of supported teammate CLI adapters.
 * Add new adapters by exporting an object implementing
 * { id, displayName, checkStatus, runTurn, formatResumeCommand, shellToolName, killChild }
 * and registering it here.
 */
const registry = new Map([
  [agyAdapter.id, agyAdapter],
  [codexAdapter.id, codexAdapter],
  [claudeAdapter.id, claudeAdapter],
  [opencodeAdapter.id, opencodeAdapter],
]);

export function listAdapters() {
  return [...registry.values()];
}

export function listAdapterIds() {
  return [...registry.keys()];
}

export function getAdapter(teammateId = 'claude') {
  const key = String(teammateId || 'claude').trim().toLowerCase();
  // Accept "antigravity" as a friendly alias for "agy".
  const normalized = key === 'antigravity' ? 'agy' : key;
  const adapter = registry.get(normalized);
  if (!adapter) {
    throw new Error(
      `Unsupported teammate adapter "${teammateId}". Currently registered adapters: ${listAdapterIds().join(', ')}.`
    );
  }
  return adapter;
}

export function formatResumeCommandFor(teammateId, sessionId) {
  const key = String(teammateId || '').toLowerCase();
  const normalized = key === 'antigravity' ? 'agy' : key;
  const adapter = registry.get(normalized);
  return adapter?.formatResumeCommand ? adapter.formatResumeCommand(sessionId) : null;
}

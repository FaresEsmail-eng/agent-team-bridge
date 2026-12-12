import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureTeamDir, teamDir } from '../board.mjs';

const DEFAULT_TIMEOUT_MS =
  Number(process.env.AGENT_TEAM_TIMEOUT_MS || process.env.AGY_TEAM_TIMEOUT_MS) || 540_000;

let cachedModels = null;
let cachedModelsAt = 0;
const MODELS_CACHE_MS = 300_000;

function isFile(filePath) {
  try {
    return Boolean(filePath && statSync(filePath, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

function killChildTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 3000,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Ignore cleanup error.
    }
  }
}

export function resolveAgyCommand() {
  const envOverride = process.env.AGENT_TEAM_AGY_EXECUTABLE || process.env.AGY_EXECUTABLE;
  if (envOverride && isFile(envOverride)) {
    return { found: true, command: envOverride, displayPath: envOverride };
  }

  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const candidates = [
    join(localAppData, 'agy', 'bin', 'agy.exe'),
    join(home, '.local', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy'),
  ];
  for (const c of candidates) {
    if (isFile(c)) return { found: true, command: c, displayPath: c };
  }

  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const lookup = spawnSync(locator, ['agy'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  if (lookup.status === 0 && lookup.stdout) {
    const match = lookup.stdout
      .split(/\r?\n/)
      .map(s => s.trim())
      .find(p => isFile(p));
    if (match) return { found: true, command: match, displayPath: match };
  }

  return { found: false, command: null, displayPath: null };
}

function parseAgyModelsOutput(output) {
  const models = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line) || /^available models/i.test(line) || /^model\s+/i.test(line) || /^-+$/.test(line)) continue;
    const parts = line.split(/\t+|\s{2,}/).map(s => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      models.push({ id: parts[0], label: parts[1] });
    } else if (/^[a-z0-9][a-z0-9._-]+$/i.test(parts[0])) {
      models.push({ id: parts[0], label: parts[0] });
    }
  }
  return models;
}

function discoverAgyModels(resolved) {
  if (!resolved.found) return [];
  if (cachedModels && Date.now() - cachedModelsAt < MODELS_CACHE_MS) {
    return cachedModels;
  }
  try {
    const res = spawnSync(resolved.command, ['models'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (res.status === 0 && combined.trim()) {
      cachedModels = parseAgyModelsOutput(combined);
      cachedModelsAt = Date.now();
      return cachedModels;
    }
  } catch {
    // Non-fatal.
  }
  return cachedModels || [];
}

function parseConversationIdFromLog(logPath) {
  if (!existsSync(logPath)) return null;
  try {
    const text = readFileSync(logPath, 'utf8');
    const patterns = [
      /Print mode: conversation=([0-9a-f-]+)/i,
      /Created conversation ([0-9a-f-]+)/i,
      /conversation[_ ]?id[=:\s"]+([0-9a-f-]{8,})/i,
    ];
    for (const pattern of patterns) {
      const m = text.match(pattern);
      if (m) return m[1];
    }
  } catch {
    // Non-fatal.
  }
  return null;
}

export const agyAdapter = {
  id: 'agy',
  displayName: 'Google Antigravity',
  shellToolName() {
    return 'Antigravity Auto Shell';
  },
  installHint: 'Install the Google Antigravity CLI (`agy`) and complete first-launch sign-in.',

  formatResumeCommand(sessionId) {
    return `agy --conversation ${sessionId}`;
  },

  checkStatus({ includeModels = false } = {}) {
    const resolved = resolveAgyCommand();
    let version = null;
    if (resolved.found) {
      try {
        const res = spawnSync(resolved.command, ['--version'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 8000,
        });
        const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
        version = out || (res.status === 0 ? 'installed' : null);
      } catch {
        version = null;
      }
    }
    return {
      id: 'agy',
      displayName: 'Google Antigravity',
      found: resolved.found,
      displayPath: resolved.displayPath,
      version,
      shellTool: this.shellToolName(),
      installHint: this.installHint,
      models: includeModels ? discoverAgyModels(resolved) : cachedModels || [],
    };
  },

  runTurn({
    cwd,
    stdinPayload,
    systemPrompt,
    mode = 'edit',
    sessionId = null,
    model = null,
    effort = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    activeChildren = new Set(),
  }) {
    const resolved = resolveAgyCommand();
    if (!resolved.found) {
      throw new Error(
        `Google Antigravity CLI (\`agy\`) was not found on this PC.\n${this.installHint}`
      );
    }

    ensureTeamDir(cwd, true);
    const logPath = join(teamDir(cwd), `agy-${process.pid}-${Date.now()}.log`);
    const isReadOnly = mode === 'read_only' || mode === 'plan' || mode === 'discuss';

    const cliArgs = [];
    if (sessionId) {
      cliArgs.push('--conversation', sessionId);
    } else {
      cliArgs.push('--new-project', '--add-dir', cwd);
    }

    if (model && typeof model === 'string' && model.trim()) {
      cliArgs.push('--model', model.trim());
    }
    if (effort && typeof effort === 'string' && effort.trim()) {
      const normalizedEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort.trim())
        ? effort.trim()
        : 'high';
      cliArgs.push('--effort', normalizedEffort);
    }

    if (isReadOnly) {
      cliArgs.push('--sandbox', '--dangerously-skip-permissions');
    } else {
      cliArgs.push('--settings', JSON.stringify({ agentMode: 'auto' }));
    }

    const combinedPrompt = [
      systemPrompt ? `[TEAM SYSTEM PROTOCOL]\n${systemPrompt}` : '',
      isReadOnly ? 'STRICT READ-ONLY MODE: Do NOT create, edit, or delete any files in the workspace.' : '',
      stdinPayload,
    ]
      .filter(Boolean)
      .join('\n\n---\n\n');

    cliArgs.push('--log-file', logPath);
    cliArgs.push(`--print=${combinedPrompt}`);

    const startedAt = Date.now();

    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(resolved.command, cliArgs, {
        cwd,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      activeChildren.add(child);

      let stdout = '';
      let stderr = '';
      let settled = false;

      const cleanupLog = () => {
        try {
          if (existsSync(logPath)) unlinkSync(logPath);
        } catch {
          // Non-fatal.
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChildTree(child);
        activeChildren.delete(child);
        cleanupLog();
        rejectPromise(
          new Error(`Google Antigravity timed out after ${Math.round(timeoutMs / 1000)}s while working in ${cwd}.`)
        );
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdout += chunk;
      });
      child.stderr.on('data', chunk => {
        stderr += chunk;
      });

      child.on('error', err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);
        cleanupLog();
        rejectPromise(new Error(`Failed to launch Antigravity CLI (${resolved.displayPath}): ${err.message}`));
      });

      child.on('close', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);

        const convId = parseConversationIdFromLog(logPath) || sessionId || null;
        cleanupLog();

        const trimmedOut = stdout.trim();
        const trimmedErr = stderr.trim();
        if (code !== 0) {
          rejectPromise(
            new Error(
              `Google Antigravity exited with code ${code}.${trimmedErr ? `\nStderr: ${trimmedErr}` : ''}${
                trimmedOut ? `\nStdout: ${trimmedOut}` : ''
              }`
            )
          );
          return;
        }
        if (!trimmedOut) {
          rejectPromise(new Error('Google Antigravity exited cleanly (code 0) without returning output.'));
          return;
        }

        resolvePromise({
          result: trimmedOut,
          sessionId: convId,
          durationMs: Date.now() - startedAt,
          numTurns: 1,
          totalCostUsd: null,
        });
      });
    });
  },

  killChild: killChildTree,
};

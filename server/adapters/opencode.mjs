import { spawn, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_TIMEOUT_MS =
  Number(process.env.AGENT_TEAM_TIMEOUT_MS || process.env.OPENCODE_TEAM_TIMEOUT_MS) || 540_000;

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

function quoteCmdArgStrict(value) {
  const str = String(value);
  if (/[\0\r\n"%!]/.test(str)) {
    throw new Error('Cannot safely serialize argument containing %, !, quotes, or newlines through a .cmd shim.');
  }
  return /\s/.test(str) ? `"${str}"` : str;
}

function spawnSpecForResolved(resolved, rawArgs) {
  if (!resolved.useShell) {
    return {
      command: resolved.command,
      args: [...rawArgs],
      windowsVerbatimArguments: false,
    };
  }
  const fullCmdLine = [resolved.command, ...rawArgs].map(quoteCmdArgStrict).join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `"${fullCmdLine}"`],
    windowsVerbatimArguments: true,
  };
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

export function resolveOpenCodeCommand() {
  const envOverride = process.env.AGENT_TEAM_OPENCODE_EXECUTABLE || process.env.OPENCODE_EXECUTABLE;
  if (envOverride && isFile(envOverride)) {
    return {
      found: true,
      command: envOverride,
      displayPath: envOverride,
      useShell: /\.(cmd|bat)$/i.test(envOverride),
    };
  }

  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const lookup = spawnSync(locator, ['opencode'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });

  if (lookup.status === 0 && lookup.stdout) {
    const matches = lookup.stdout
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean)
      .filter(p => isFile(p));
    const directExe = matches.find(
      p => /\.exe$/i.test(p) || (process.platform !== 'win32' && !/\.(cmd|bat|ps1)$/i.test(p))
    );
    if (directExe) {
      return { found: true, command: directExe, displayPath: directExe, useShell: false };
    }
    const cmdShim = matches.find(p => /\.(cmd|bat)$/i.test(p));
    if (cmdShim) {
      return { found: true, command: cmdShim, displayPath: cmdShim, useShell: true };
    }
  }

  const appData = process.env.APPDATA;
  if (appData) {
    const npmCmd = join(appData, 'npm', 'opencode.cmd');
    if (isFile(npmCmd)) {
      return { found: true, command: npmCmd, displayPath: npmCmd, useShell: true };
    }
  }

  return { found: false, command: null, displayPath: null, useShell: false };
}

function discoverOpenCodeModels(resolved) {
  if (!resolved.found) return [];
  if (cachedModels && Date.now() - cachedModelsAt < MODELS_CACHE_MS) {
    return cachedModels;
  }
  try {
    const spec = spawnSpecForResolved(resolved, ['models']);
    const res = spawnSync(spec.command, spec.args, {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      timeout: 30_000,
    });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (res.status === 0 && combined.trim()) {
      const list = combined
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(s => s && s.includes('/') && !s.startsWith('#'))
        .slice(0, 60)
        .map(id => ({ id, label: id }));
      cachedModels = list;
      cachedModelsAt = Date.now();
      return cachedModels;
    }
  } catch {
    // Non-fatal.
  }
  return cachedModels || [];
}

export const opencodeAdapter = {
  id: 'opencode',
  displayName: 'OpenCode',
  shellToolName() {
    return 'OpenCode Build Agent';
  },
  installHint: 'Install OpenCode (`npm install -g opencode-ai`) and run `opencode auth login`.',

  formatResumeCommand(sessionId) {
    return `opencode --session ${sessionId}`;
  },

  checkStatus({ includeModels = false } = {}) {
    const resolved = resolveOpenCodeCommand();
    let version = null;
    if (resolved.found) {
      try {
        const spec = spawnSpecForResolved(resolved, ['--version']);
        const res = spawnSync(spec.command, spec.args, {
          encoding: 'utf8',
          windowsHide: true,
          windowsVerbatimArguments: spec.windowsVerbatimArguments,
          timeout: 15_000,
        });
        const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
        version = out || (res.status === 0 ? 'installed' : null);
      } catch {
        version = null;
      }
    }
    return {
      id: 'opencode',
      displayName: 'OpenCode',
      found: resolved.found,
      displayPath: resolved.displayPath,
      version,
      shellTool: this.shellToolName(),
      installHint: this.installHint,
      models: includeModels ? discoverOpenCodeModels(resolved) : cachedModels || [],
    };
  },

  runTurn({
    cwd,
    stdinPayload,
    systemPrompt,
    mode = 'edit',
    sessionId = null,
    model = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    activeChildren = new Set(),
  }) {
    const resolved = resolveOpenCodeCommand();
    if (!resolved.found) {
      throw new Error(`OpenCode CLI (\`opencode\`) was not found on this PC.\n${this.installHint}`);
    }

    const isReadOnly = mode === 'read_only' || mode === 'plan' || mode === 'discuss';
    const agent = isReadOnly ? 'plan' : 'build';

    const cliArgs = ['run', '--format', 'json'];
    if (sessionId) {
      cliArgs.push('--session', sessionId);
    }
    cliArgs.push('--agent', agent);
    if (model && typeof model === 'string' && model.trim()) {
      cliArgs.push('--model', model.trim());
    }
    if (!isReadOnly) {
      cliArgs.push('--auto');
    }

    const effectiveStdin = systemPrompt
      ? `[TEAM SYSTEM PROTOCOL]\n${systemPrompt}\n\n---\n\n${stdinPayload}`
      : stdinPayload;

    const spec = spawnSpecForResolved(resolved, cliArgs);
    const startedAt = Date.now();

    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(spec.command, spec.args, {
        cwd,
        env: { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      activeChildren.add(child);

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChildTree(child);
        activeChildren.delete(child);
        rejectPromise(
          new Error(`OpenCode timed out after ${Math.round(timeoutMs / 1000)}s while working in ${cwd}.`)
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
        rejectPromise(new Error(`Failed to launch OpenCode (${resolved.displayPath}): ${err.message}`));
      });

      child.on('close', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);

        let detectedSession = sessionId || null;
        const textChunks = [];
        let errorMsg = null;

        for (const rawLine of stdout.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.startsWith('{')) continue;
          try {
            const event = JSON.parse(line);
            const sid = event.sessionID || event.session_id || event.sessionId;
            if (typeof sid === 'string' && sid) detectedSession = sid;
            if (event.type === 'text' && event.part?.text) {
              textChunks.push(event.part.text);
            } else if (typeof event.text === 'string' && event.type !== 'reasoning') {
              textChunks.push(event.text);
            } else if (event.type === 'error') {
              errorMsg = event.error?.message || event.message || JSON.stringify(event);
            }
          } catch {
            // Skip non-JSON line.
          }
        }

        const finalMessage = textChunks.join('').trim() || stdout.trim();
        const trimmedErr = stderr.trim();

        if (code !== 0 || (errorMsg && !finalMessage)) {
          rejectPromise(
            new Error(
              `OpenCode failed (exit ${code}).${errorMsg ? `\nError: ${errorMsg}` : ''}${
                trimmedErr ? `\nStderr: ${trimmedErr}` : ''
              }`
            )
          );
          return;
        }

        if (!finalMessage) {
          rejectPromise(new Error('OpenCode exited cleanly (code 0) without returning output.'));
          return;
        }

        resolvePromise({
          result: finalMessage,
          sessionId: detectedSession,
          durationMs: Date.now() - startedAt,
          numTurns: 1,
          totalCostUsd: null,
        });
      });

      child.stdin.on('error', () => {
        // Handled in close listener.
      });
      child.stdin.write(effectiveStdin, 'utf8');
      child.stdin.end();
    });
  },

  killChild: killChildTree,
};

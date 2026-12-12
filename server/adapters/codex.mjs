import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureTeamDir, teamDir } from '../board.mjs';

const DEFAULT_TIMEOUT_MS =
  Number(process.env.AGENT_TEAM_TIMEOUT_MS || process.env.CODEX_TEAM_TIMEOUT_MS) || 540_000;
const WINDOWS_APPS_PATH_ENTRY = /(^|[\\/])WindowsApps([\\/]|$)/i;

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
    throw new Error(
      'Cannot safely serialize argument containing %, !, quotes, or newlines through a .cmd shim.'
    );
  }
  return `"${str}"`;
}

function spawnSpecForResolved(resolved, rawArgs) {
  if (!resolved.useShell) {
    return {
      command: resolved.command,
      args: [...resolved.prefixArgs, ...rawArgs],
      windowsVerbatimArguments: false,
    };
  }
  const fullCmdLine = [resolved.command, ...resolved.prefixArgs, ...rawArgs]
    .map(quoteCmdArgStrict)
    .join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `"${fullCmdLine}"`],
    windowsVerbatimArguments: true,
  };
}

function removeWindowsAppsFromPath(env) {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== 'PATH') continue;
    env[key] = String(env[key])
      .split(';')
      .filter(entry => !WINDOWS_APPS_PATH_ENTRY.test(entry))
      .join(';');
  }
}

function buildChildEnv({ sandbox = 'workspace-write' } = {}) {
  const env = {
    ...process.env,
    CODEX_HOME: process.env.CODEX_HOME || join(homedir(), '.codex'),
  };
  const allowApiKey = process.env.AGENT_TEAM_ALLOW_API_KEY === '1';
  if (!allowApiKey) {
    for (const key of Object.keys(env)) {
      if (/^(OPENAI_API_KEY|CODEX_API_KEY)$/i.test(key)) {
        delete env[key];
      }
    }
  }
  // Microsoft Store WindowsApps ACLs block Codex's restricted Windows sandbox token (0xC0070005).
  if (process.platform === 'win32' && sandbox !== 'danger-full-access') {
    removeWindowsAppsFromPath(env);
  }
  return env;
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

export function resolveCodexCommand() {
  const envOverride =
    process.env.AGENT_TEAM_CODEX_EXECUTABLE ||
    process.env.CODEX_BRIDGE_EXECUTABLE ||
    process.env.CODEX_EXECUTABLE;
  if (envOverride && isFile(envOverride)) {
    return {
      found: true,
      command: envOverride,
      prefixArgs: [],
      displayPath: envOverride,
      useShell: /\.(cmd|bat)$/i.test(envOverride),
    };
  }

  // On Windows, Codex Desktop bundles the newest codex.exe under %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe.
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const binRoot = join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    const candidates = [];
    for (const entry of readdirSync(binRoot, { withFileTypes: true, throwIfNoEntry: false }) ?? []) {
      if (!entry.isDirectory()) continue;
      const candidate = join(binRoot, entry.name, 'codex.exe');
      const info = statSync(candidate, { throwIfNoEntry: false });
      if (info?.isFile()) {
        candidates.push({ path: candidate, updated: info.mtimeMs });
      }
    }
    candidates.sort((a, b) => b.updated - a.updated);
    if (candidates[0]) {
      return {
        found: true,
        command: candidates[0].path,
        prefixArgs: [],
        displayPath: candidates[0].path,
        useShell: false,
      };
    }
  }

  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const lookup = spawnSync(locator, ['codex'], {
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
      return {
        found: true,
        command: directExe,
        prefixArgs: [],
        displayPath: directExe,
        useShell: false,
      };
    }

    const cmdShim = matches.find(p => /\.(cmd|bat)$/i.test(p));
    if (cmdShim) {
      return {
        found: true,
        command: cmdShim,
        prefixArgs: [],
        displayPath: cmdShim,
        useShell: true,
      };
    }
  }

  return {
    found: false,
    command: null,
    prefixArgs: [],
    displayPath: null,
    useShell: false,
  };
}

function extractThreadId(event) {
  return (
    event?.thread_id ??
    event?.threadId ??
    event?.thread?.thread_id ??
    event?.thread?.id ??
    null
  );
}

function extractAgentMessage(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'item.completed') {
    const item = event.item;
    if (item && (item.type === 'agent_message' || item.type === 'agentMessage') && typeof item.text === 'string') {
      return item.text;
    }
  }
  if (event.type === 'agent_message' && typeof event.text === 'string') {
    return event.text;
  }
  return null;
}

function discoverCodexModels() {
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  let configuredModel = null;
  try {
    const cfgPath = join(codexHome, 'config.toml');
    if (existsSync(cfgPath)) {
      const m = readFileSync(cfgPath, 'utf8').match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (m) configuredModel = m[1];
    }
  } catch {
    // Non-fatal.
  }

  const discovered = [];
  const seen = new Set();
  const addModel = (id, label) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    discovered.push({ id, label: label || id });
  };

  // Read Codex's live local models_cache.json (populated by Codex CLI / Desktop).
  const cacheCandidates = [
    join(codexHome, 'models_cache.json'),
    join(codexHome, 'models_cache.codex_work_desktop.json'),
  ];
  for (const cachePath of cacheCandidates) {
    if (!existsSync(cachePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
      const list = Array.isArray(parsed?.models) ? parsed.models : [];
      // Pin configured default first if present in cache.
      if (configuredModel) {
        const match = list.find(m => m?.slug === configuredModel);
        if (match) {
          addModel(match.slug, `${match.display_name || match.slug} (default)`);
        }
      }
      for (const m of list) {
        if (!m?.slug) continue;
        if (m.visibility && m.visibility !== 'list') continue;
        const label = m.display_name ? `${m.display_name} (${m.slug})` : m.slug;
        addModel(m.slug, m.slug === configuredModel ? `${m.display_name || m.slug} (default)` : label);
      }
      if (discovered.length > 0) break;
    } catch {
      // Try next cache file.
    }
  }

  if (configuredModel) {
    addModel(configuredModel, `${configuredModel} (default)`);
  }
  if (discovered.length === 0) {
    for (const fallback of ['gpt-5.4', 'gpt-5.3-codex', 'o3']) {
      addModel(fallback, fallback);
    }
  }
  return discovered;
}

export const codexAdapter = {
  id: 'codex',
  displayName: 'OpenAI Codex',
  shellToolName() {
    return process.platform === 'win32' ? 'Codex Windows Sandbox' : 'Codex Sandbox';
  },
  installHint:
    'Install OpenAI Codex Desktop / CLI (`npm install -g @openai/codex`) and sign into your ChatGPT subscription with `codex login`.',

  formatResumeCommand(sessionId) {
    return `codex resume ${sessionId}`;
  },

  checkStatus() {
    const resolved = resolveCodexCommand();
    let version = null;
    if (resolved.found) {
      try {
        const spec = spawnSpecForResolved(resolved, ['--version']);
        const res = spawnSync(spec.command, spec.args, {
          encoding: 'utf8',
          env: buildChildEnv({ sandbox: 'read-only' }),
          windowsHide: true,
          windowsVerbatimArguments: spec.windowsVerbatimArguments,
          timeout: 15_000,
        });
        const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
        version = out || (res.status === 0 ? 'installed (version output empty)' : null);
      } catch {
        version = null;
      }
    }
    return {
      id: 'codex',
      displayName: 'OpenAI Codex',
      found: resolved.found,
      displayPath: resolved.displayPath,
      version,
      shellTool: this.shellToolName(),
      installHint: this.installHint,
      models: resolved.found ? discoverCodexModels() : [],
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
    const resolved = resolveCodexCommand();
    if (!resolved.found) {
      throw new Error(
        [
          'OpenAI Codex CLI (`codex`) was not found on this PC.',
          this.installHint,
          '(Or set AGENT_TEAM_CODEX_EXECUTABLE in mcp_config.json env if installed in a custom path.)',
        ].join('\n')
      );
    }

    ensureTeamDir(cwd, true);
    const lastMessagePath = join(
      teamDir(cwd),
      `codex-last-${process.pid}-${Date.now()}.txt`
    );

    const isReadOnly = mode === 'read_only' || mode === 'plan' || mode === 'discuss';
    const sandbox = isReadOnly ? 'read-only' : 'workspace-write';
    const allowApiKey = process.env.AGENT_TEAM_ALLOW_API_KEY === '1';

    const cliArgs = ['exec'];
    if (sessionId) {
      // Shared exec options (like -s) must precede `resume`; `-c` overrides must follow `resume`.
      cliArgs.push('-s', sandbox, 'resume', sessionId);
    }

    if (process.env.AGENT_TEAM_CODEX_IGNORE_CONFIG === '1') {
      cliArgs.push('--ignore-user-config');
    }
    cliArgs.push('--json', '-o', lastMessagePath, '--skip-git-repo-check');
    if (!sessionId) {
      cliArgs.push('-C', cwd, '-s', sandbox);
    }

    if (model && typeof model === 'string' && model.trim()) {
      cliArgs.push('-m', model.trim());
    }

    if (effort && typeof effort === 'string' && effort.trim()) {
      // Map Claude's ultracode/max aliases gracefully to xhigh if passed to Codex.
      const codexEffort = effort.trim() === 'ultracode' || effort.trim() === 'max' ? 'xhigh' : effort.trim();
      cliArgs.push('-c', `model_reasoning_effort=${codexEffort}`);
    }

    cliArgs.push('-c', 'approval_policy=never', '-c', 'mcp_servers={}');
    if (!allowApiKey) {
      cliArgs.push('-c', 'forced_login_method=chatgpt');
    }
    cliArgs.push('--disable', 'plugins', '--disable', 'apps');
    cliArgs.push('-'); // Read combined prompt from stdin.

    const effectiveStdin = systemPrompt
      ? `[TEAM SYSTEM PROTOCOL]\n${systemPrompt}\n\n---\n\n${stdinPayload}`
      : stdinPayload;

    const spec = spawnSpecForResolved(resolved, cliArgs);
    const env = buildChildEnv({ sandbox });
    const startedAt = Date.now();

    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(spec.command, spec.args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      activeChildren.add(child);

      let stdout = '';
      let stderr = '';
      let settled = false;

      const cleanupLastMsg = () => {
        try {
          if (existsSync(lastMessagePath)) unlinkSync(lastMessagePath);
        } catch {
          // Non-fatal.
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChildTree(child);
        activeChildren.delete(child);
        cleanupLastMsg();
        rejectPromise(
          new Error(`OpenAI Codex timed out after ${Math.round(timeoutMs / 1000)}s while working in ${cwd}.`)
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
        cleanupLastMsg();
        rejectPromise(new Error(`Failed to launch OpenAI Codex (${resolved.displayPath}): ${err.message}`));
      });

      child.on('close', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);

        let detectedThreadId = sessionId || null;
        const streamedMessages = [];
        let turnError = null;
        let turnCount = 0;

        for (const rawLine of stdout.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.startsWith('{')) continue;
          try {
            const event = JSON.parse(line);
            const tid = extractThreadId(event);
            if (typeof tid === 'string' && tid) detectedThreadId = tid;
            const msg = extractAgentMessage(event);
            if (msg) streamedMessages.push(msg);
            if (event.type === 'turn.completed') turnCount += 1;
            if (event.type === 'turn.failed' || event.type === 'error') {
              turnError = event.error?.message || event.message || JSON.stringify(event);
            }
          } catch {
            // Skip non-JSON diagnostic lines.
          }
        }

        let finalMessage = '';
        if (existsSync(lastMessagePath)) {
          try {
            finalMessage = readFileSync(lastMessagePath, 'utf8').trim();
          } catch {
            finalMessage = '';
          }
        }
        cleanupLastMsg();

        if (!finalMessage && streamedMessages.length > 0) {
          finalMessage = streamedMessages.join('\n\n').trim();
        }

        const trimmedErr = stderr.trim();
        if (code !== 0 || (turnError && !finalMessage)) {
          rejectPromise(
            new Error(
              `OpenAI Codex failed (exit ${code}).${turnError ? `\nError: ${turnError}` : ''}${
                trimmedErr ? `\nStderr: ${trimmedErr}` : ''
              }`
            )
          );
          return;
        }

        if (!finalMessage) {
          rejectPromise(new Error('OpenAI Codex exited cleanly (code 0) without returning a final message.'));
          return;
        }

        resolvePromise({
          result: finalMessage,
          sessionId: detectedThreadId,
          durationMs: Date.now() - startedAt,
          numTurns: turnCount || 1,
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

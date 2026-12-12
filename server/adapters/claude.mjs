import { spawn, spawnSync } from 'node:child_process';
import { statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureTeamDir, teamDir } from '../board.mjs';

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];
const DEFAULT_TIMEOUT_MS = Number(process.env.AGENT_TEAM_TIMEOUT_MS || process.env.CLAUDE_TEAM_TIMEOUT_MS) || 540_000;

function isFile(filePath) {
  try {
    return Boolean(filePath && statSync(filePath, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

export function shellToolName() {
  return process.platform === 'win32' ? 'PowerShell' : 'Bash';
}

function quoteCmdArgStrict(value) {
  const str = String(value);
  if (/[\0\r\n"%!]/.test(str)) {
    throw new Error(
      'Cannot safely serialize argument containing %, !, quotes, or newlines through a .cmd shim. Use native claude.exe or a path without those characters.'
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

function buildChildEnv() {
  const env = { ...process.env };
  const allowApiKey =
    process.env.AGENT_TEAM_ALLOW_API_KEY === '1' || process.env.CLAUDE_TEAM_ALLOW_API_KEY === '1';
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'CLAUDECODE') delete env[key];
    if (upper === 'ANTHROPIC_API_KEY' && !allowApiKey) delete env[key];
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

export function resolveClaudeCommand() {
  const envOverride =
    process.env.AGENT_TEAM_CLAUDE_EXECUTABLE ||
    process.env.CLAUDE_TEAM_EXECUTABLE ||
    process.env.CLAUDE_EXECUTABLE;
  if (envOverride && isFile(envOverride)) {
    return {
      found: true,
      command: envOverride,
      prefixArgs: [],
      displayPath: envOverride,
      useShell: /\.(cmd|bat)$/i.test(envOverride),
    };
  }

  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming');

  const exeCandidates = [
    join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude'),
    join(localAppData, 'Programs', 'claude-code', 'claude.exe'),
    join(localAppData, 'Microsoft', 'WinGet', 'Links', 'claude.exe'),
  ];

  for (const candidate of exeCandidates) {
    if (isFile(candidate)) {
      return {
        found: true,
        command: candidate,
        prefixArgs: [],
        displayPath: candidate,
        useShell: false,
      };
    }
  }

  const npmCliJs = join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  if (isFile(npmCliJs)) {
    return {
      found: true,
      command: process.execPath,
      prefixArgs: [npmCliJs],
      displayPath: `${process.execPath} ${npmCliJs}`,
      useShell: false,
    };
  }

  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const lookup = spawnSync(locator, ['claude'], {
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
      const siblingCliJs = join(dirname(cmdShim), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
      if (isFile(siblingCliJs)) {
        return {
          found: true,
          command: process.execPath,
          prefixArgs: [siblingCliJs],
          displayPath: `${process.execPath} ${siblingCliJs}`,
          useShell: false,
        };
      }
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

function writePerRunProfileSettings(cwd, mode) {
  ensureTeamDir(cwd, true);
  const isReadOnly = mode === 'read_only' || mode === 'plan' || mode === 'discuss';
  const isFull = mode === 'full';
  const denyShellNames = ['PowerShell', 'Bash'];
  const denyRules = isReadOnly
    ? []
    : denyShellNames.flatMap(shell => [
        `${shell}(git commit *)`,
        `${shell}(git * commit *)`,
        `${shell}(git * commit)`,
        `${shell}(git push *)`,
        `${shell}(git * push *)`,
        `${shell}(git * push)`,
        `${shell}(claude *)`,
        `${shell}(*agent-team-bridge*)`,
      ]);

  const settings = {
    disableClaudeAiConnectors: true,
    ...(isFull && process.platform === 'win32'
      ? { env: { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' } }
      : {}),
    permissions: {
      deny: denyRules,
    },
    ...(isFull && process.platform !== 'win32'
      ? {
          sandbox: {
            enabled: true,
            failIfUnavailable: true,
            autoAllowBashIfSandboxed: true,
            allowUnsandboxedCommands: false,
            excludedCommands: [],
            filesystem: { disabled: false },
          },
        }
      : {}),
  };

  const path = join(teamDir(cwd), 'last-profile-claude.json');
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return path;
}

export const claudeAdapter = {
  id: 'claude',
  displayName: 'Claude Code',
  shellToolName,
  installHint:
    'Install via PowerShell: `irm https://claude.ai/install.ps1 | iex` (or `winget install Anthropic.ClaudeCode`), then run `claude` once to sign in.',

  formatResumeCommand(sessionId) {
    return `claude --resume ${sessionId}`;
  },

  checkStatus() {
    const resolved = resolveClaudeCommand();
    let version = null;
    if (resolved.found) {
      try {
        const spec = spawnSpecForResolved(resolved, ['--version']);
        const res = spawnSync(spec.command, spec.args, {
          encoding: 'utf8',
          env: buildChildEnv(),
          windowsHide: true,
          windowsVerbatimArguments: spec.windowsVerbatimArguments,
          timeout: 8000,
        });
        const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
        version = out || (res.status === 0 ? 'installed (version output empty)' : null);
      } catch {
        version = null;
      }
    }
    return {
      id: 'claude',
      displayName: 'Claude Code',
      found: resolved.found,
      displayPath: resolved.displayPath,
      version,
      shellTool: shellToolName(),
      installHint: this.installHint,
      models: [
        { id: 'sonnet', label: 'Claude Sonnet (alias)' },
        { id: 'opus', label: 'Claude Opus (alias)' },
        { id: 'haiku', label: 'Claude Haiku (alias)' },
      ],
    };
  },

  runTurn({
    cwd,
    stdinPayload,
    systemPrompt,
    mode = 'edit',
    sessionId = null,
    maxTurns = 25,
    model = null,
    effort = null,
    maxBudgetUsd = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    activeChildren = new Set(),
  }) {
    const resolved = resolveClaudeCommand();
    if (!resolved.found) {
      throw new Error(
        [
          'Claude Code CLI (`claude`) was not found on this PC.',
          this.installHint,
          '(Or set AGENT_TEAM_CLAUDE_EXECUTABLE in mcp_config.json env if installed in a custom path.)',
        ].join('\n')
      );
    }

    const settingsFile = writePerRunProfileSettings(cwd, mode);
    const shell = shellToolName();

    const cliArgs = [
      '-p',
      'Process the team message provided via stdin and follow its instructions.',
      '--output-format',
      'json',
      '--max-turns',
      String(maxTurns),
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--settings',
      settingsFile,
    ];

    if (sessionId) {
      cliArgs.push('--resume', sessionId);
    }

    if (model && typeof model === 'string' && model.trim()) {
      cliArgs.push('--model', model.trim());
    }

    if (effort && EFFORT_LEVELS.includes(effort)) {
      cliArgs.push('--effort', effort);
    }

    if (typeof maxBudgetUsd === 'number' && Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0) {
      cliArgs.push('--max-budget-usd', String(maxBudgetUsd));
    }

    if (mode === 'read_only' || mode === 'plan' || mode === 'discuss') {
      cliArgs.push('--tools', 'Read,Glob,Grep');
      cliArgs.push('--permission-mode', 'plan');
      cliArgs.push('--disallowedTools', 'Write,Edit,NotebookEdit,Bash,PowerShell,mcp__*');
    } else if (mode === 'full') {
      const surface = `Read,Glob,Grep,Edit,Write,NotebookEdit,${shell}`;
      cliArgs.push('--tools', surface);
      cliArgs.push('--permission-mode', 'acceptEdits');
      cliArgs.push('--allowedTools', surface);
      cliArgs.push('--disallowedTools', 'mcp__*');
    } else {
      cliArgs.push('--tools', 'Read,Glob,Grep,Edit,Write,NotebookEdit');
      cliArgs.push('--permission-mode', 'acceptEdits');
      cliArgs.push('--disallowedTools', 'Bash,PowerShell,mcp__*');
    }

    let effectiveStdin = stdinPayload;
    if (systemPrompt) {
      if (resolved.useShell) {
        effectiveStdin = `[TEAM SYSTEM PROTOCOL]\n${systemPrompt}\n\n---\n\n${stdinPayload}`;
      } else {
        cliArgs.push('--append-system-prompt', systemPrompt);
      }
    }

    const spec = spawnSpecForResolved(resolved, cliArgs);
    const env = buildChildEnv();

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

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChildTree(child);
        activeChildren.delete(child);
        rejectPromise(
          new Error(`Claude Code timed out after ${Math.round(timeoutMs / 1000)}s while working in ${cwd}.`)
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
        rejectPromise(new Error(`Failed to launch Claude Code (${resolved.displayPath}): ${err.message}`));
      });

      child.on('close', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);

        const trimmedOut = stdout.trim();
        const trimmedErr = stderr.trim();

        let parsed = null;
        if (trimmedOut) {
          try {
            parsed = JSON.parse(trimmedOut);
          } catch {
            const lines = trimmedOut.split(/\r?\n/).reverse();
            for (const line of lines) {
              const candidate = line.trim();
              if (candidate.startsWith('{') && candidate.endsWith('}')) {
                try {
                  parsed = JSON.parse(candidate);
                  break;
                } catch {
                  // Keep scanning.
                }
              }
            }
          }
        }

        if (parsed && typeof parsed === 'object') {
          const text =
            typeof parsed.result === 'string'
              ? parsed.result
              : typeof parsed.message === 'string'
                ? parsed.message
                : JSON.stringify(parsed, null, 2);

          if (parsed.is_error || (code !== 0 && !parsed.result)) {
            rejectPromise(
              new Error(
                `Claude Code returned an error (exit ${code}): ${text}${trimmedErr ? `\nStderr: ${trimmedErr}` : ''}`
              )
            );
            return;
          }

          resolvePromise({
            result: text,
            sessionId: parsed.session_id || parsed.sessionId || sessionId || null,
            durationMs: parsed.duration_ms ?? null,
            numTurns: parsed.num_turns ?? parsed.numTurns ?? null,
            totalCostUsd: parsed.total_cost_usd ?? parsed.cost_usd ?? null,
          });
          return;
        }

        if (code !== 0) {
          rejectPromise(
            new Error(
              `Claude Code exited with code ${code}.${trimmedErr ? `\nStderr: ${trimmedErr}` : ''}${
                trimmedOut ? `\nStdout: ${trimmedOut}` : ''
              }`
            )
          );
          return;
        }

        if (!trimmedOut) {
          rejectPromise(new Error('Claude Code exited cleanly (code 0) without returning any output.'));
          return;
        }

        resolvePromise({
          result: trimmedOut,
          sessionId: sessionId || null,
          durationMs: null,
          numTurns: null,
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

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const serverEntry = join(repoRoot, 'server', 'index.mjs');

const tempRoot = mkdtempSync(join(tmpdir(), 'agent-team-bridge-test-'));
const workspaceDir = join(tempRoot, 'demo-repo');
const mockClaudeJs = join(tempRoot, 'mock-claude.mjs');
const mockCodexJs = join(tempRoot, 'mock-codex.mjs');
const isWin = process.platform === 'win32';
const mockLauncher = join(tempRoot, isWin ? 'mock-claude.cmd' : 'mock-claude.sh');
const mockCodexLauncher = join(tempRoot, isWin ? 'mock-codex.cmd' : 'mock-codex.sh');

try {
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });

  execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspaceDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: workspaceDir, stdio: 'ignore' });
  writeFileSync(join(workspaceDir, 'AGENTS.md'), 'REPO_RULE_SENTINEL: Never use raw eval().\n', 'utf8');
  writeFileSync(join(workspaceDir, 'src', 'ui.ts'), 'export const ui = 1;\n', 'utf8');
  writeFileSync(join(workspaceDir, 'src', 'dirty.ts'), 'export const dirty = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: workspaceDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workspaceDir, stdio: 'ignore' });
  // Pre-dirty src/dirty.ts before run to verify SHA-256 fingerprinting catches edits to already-dirty files.
  writeFileSync(join(workspaceDir, 'src', 'dirty.ts'), 'export const dirty = 2;\n', 'utf8');

  writeFileSync(
    mockClaudeJs,
    `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.274 (Claude Code Mock)');
  process.exit(0);
}

const stdin = readFileSync(0, 'utf8');
const getArg = flag => {
  const idx = args.indexOf(flag);
  return idx !== -1 ? args[idx + 1] : null;
};

const resumed = getArg('--resume');
const tools = getArg('--tools');
const perm = getArg('--permission-mode');
const effort = getArg('--effort');
const budget = getArg('--max-budget-usd');
const settingsPath = getArg('--settings');
const disallowed = getArg('--disallowedTools');
const allowed = getArg('--allowedTools');
const strictMcp = args.includes('--strict-mcp-config');
const disableSlash = args.includes('--disable-slash-commands');
const sessionId = resumed || 'session-multi-9001';

const settings = settingsPath ? JSON.parse(readFileSync(settingsPath, 'utf8')) : null;

if (stdin.includes('TRIGGER_READONLY_VIOLATION')) {
  writeFileSync(join(process.cwd(), 'src', 'dirty.ts'), 'export const dirty = 999;\\n', 'utf8');
} else if (stdin.includes('EDIT_UI_FILE')) {
  writeFileSync(join(process.cwd(), 'src', 'ui.ts'), 'export const ui = 42;\\n', 'utf8');
}

const meta = {
  strictMcp,
  disableSlash,
  tools,
  perm,
  effort,
  budget,
  disallowed,
  allowed,
  resumed,
  hasAgentsRule: stdin.includes('REPO_RULE_SENTINEL'),
  hasCommitDeny: Boolean(settings?.permissions?.deny?.includes('PowerShell(git commit *)')),
  hasPsEnv: settings?.env?.CLAUDE_CODE_USE_POWERSHELL_TOOL === '1',
  strippedClaudeCodeEnv: process.env.CLAUDECODE === undefined,
  strippedApiKeyEnv: process.env.ANTHROPIC_API_KEY === undefined,
};

const reply = 'META=' + JSON.stringify(meta) + '\\n\\n### Handoff to antigravity\\n(1) Status: DONE';

console.log(JSON.stringify({
  result: reply,
  session_id: sessionId,
  duration_ms: 250,
  num_turns: 2,
}));
`,
    'utf8'
  );

  writeFileSync(
    mockCodexJs,
    `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('codex-cli 0.177.1 (Mock)');
  process.exit(0);
}

const stdin = readFileSync(0, 'utf8');
const outIdx = args.indexOf('-o');
const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
const sandboxIdx = args.indexOf('-s');
const sandbox = sandboxIdx !== -1 ? args[sandboxIdx + 1] : null;
const resumeIdx = args.indexOf('resume');
const resumed = resumeIdx !== -1 ? args[resumeIdx + 1] : null;
const threadId = resumed || 'codex-thread-777';

if (stdin.includes('CODEX_EDIT_FILE')) {
  writeFileSync(join(process.cwd(), 'src', 'codex-worker.ts'), 'export const worker = true;\\n', 'utf8');
}

const meta = {
  sandbox,
  resumed,
  strippedOpenAiKey: process.env.OPENAI_API_KEY === undefined,
  strippedWindowsApps: !(process.env.PATH || '').toLowerCase().includes('windowsapps'),
  hasChatGptForced: args.some(a => a.includes('forced_login_method=chatgpt')),
  hasMcpDisabled: args.some(a => a.includes('mcp_servers={}')),
  hasApprovalNever: args.some(a => a.includes('approval_policy=never')),
};

const finalText = 'CODEX_META=' + JSON.stringify(meta) + '\\n\\n### Handoff to antigravity\\n(1) Status: DONE';
if (outFile) {
  writeFileSync(outFile, finalText, 'utf8');
}
console.log(JSON.stringify({ type: 'thread.started', thread_id: threadId }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`,
    'utf8'
  );

  if (isWin) {
    writeFileSync(mockLauncher, `@echo off\r\n"${process.execPath}" "${mockClaudeJs}" %*\r\n`, 'utf8');
    writeFileSync(mockCodexLauncher, `@echo off\r\n"${process.execPath}" "${mockCodexJs}" %*\r\n`, 'utf8');
  } else {
    writeFileSync(mockLauncher, `#!/bin/sh\nexec "${process.execPath}" "${mockClaudeJs}" "$@"\n`, 'utf8');
    writeFileSync(mockCodexLauncher, `#!/bin/sh\nexec "${process.execPath}" "${mockCodexJs}" "$@"\n`, 'utf8');
    chmodSync(mockLauncher, 0o755);
    chmodSync(mockCodexLauncher, 0o755);
  }

  function startBridge(extraEnv = {}) {
    const proc = spawn(process.execPath, [serverEntry], {
      env: {
        ...process.env,
        CLAUDECODE: '1',
        ANTHROPIC_API_KEY: 'sk-should-be-stripped',
        OPENAI_API_KEY: 'sk-openai-should-be-stripped',
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    });
    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const pending = new Map();
    rl.on('line', line => {
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    });
    let nextId = 1;
    return {
      request(method, params) {
        const id = nextId++;
        return new Promise((resolvePromise, rejectPromise) => {
          const timer = setTimeout(() => rejectPromise(new Error(`Timeout waiting for ${method}`)), 35_000);
          pending.set(id, msg => {
            clearTimeout(timer);
            resolvePromise(msg);
          });
          proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
      },
      close() {
        rl.close();
        proc.stdin.end();
        proc.kill();
      },
    };
  }

  function extractMeta(text) {
    const match = /META=(\{[^\n]+\})/.exec(text);
    assert.ok(match, `Expected META JSON in output:\n${text}`);
    return JSON.parse(match[1]);
  }

  const client = startBridge({
    AGENT_TEAM_CLAUDE_EXECUTABLE: mockLauncher,
    AGENT_TEAM_CODEX_EXECUTABLE: mockCodexLauncher,
  });

  try {
    const init = await client.request('initialize', { protocolVersion: '2025-11-25' });
    assert.equal(init.result.serverInfo.name, 'agent-team-bridge');

    const list = await client.request('tools/list', {});
    const toolNames = list.result.tools.map(t => t.name).sort();
    assert.deepEqual(toolNames, [
      'team_assign_task',
      'team_init_plan',
      'team_review',
      'team_send_message',
      'team_status',
    ]);

    const statusRes = await client.request('tools/call', { name: 'team_status', arguments: {} });
    assert.ok(!statusRes.result.isError);
    assert.ok(statusRes.result.content[0].text.includes('Claude Code (`claude`):** Ready'));
    assert.ok(statusRes.result.content[0].text.includes('OpenAI Codex (`codex`):** Ready'));

    const planRes = await client.request('tools/call', {
      name: 'team_init_plan',
      arguments: {
        cwd: workspaceDir,
        goal: 'Build Auth + UI flow',
        shared_context: 'POST /api/auth returns { userId, role }',
        tasks: [
          { id: 'T1', title: 'Backend auth API', owner: 'antigravity', files: ['src/api.ts'] },
          { id: 'T2', title: 'Frontend UI hook', owner: 'claude', files: ['src/ui.ts'], depends_on: ['T1'] },
        ],
      },
    });
    assert.ok(!planRes.result.isError);
    assert.ok(existsSync(join(workspaceDir, '.ai-team', 'TEAM_BOARD.md')));
    assert.ok(readFileSync(join(workspaceDir, '.git', 'info', 'exclude'), 'utf8').includes('.ai-team/'));

    // 1. Assign task to Claude in edit mode
    const editRes = await client.request('tools/call', {
      name: 'team_assign_task',
      arguments: {
        cwd: workspaceDir,
        teammate: 'claude',
        task_id: 'T2',
        prompt: 'EDIT_UI_FILE now.',
        mode: 'edit',
        effort: 'high',
        max_budget_usd: 2.5,
      },
    });
    assert.ok(!editRes.result.isError, editRes.result.content[0].text);
    const editText = editRes.result.content[0].text;
    const editMeta = extractMeta(editText);
    assert.equal(editMeta.strictMcp, true);
    assert.equal(editMeta.disableSlash, true);
    assert.equal(editMeta.tools, 'Read,Glob,Grep,Edit,Write,NotebookEdit');
    assert.equal(editMeta.perm, 'acceptEdits');
    assert.equal(editMeta.effort, 'high');
    assert.equal(editMeta.budget, '2.5');
    assert.equal(editMeta.disallowed, 'Bash,PowerShell,mcp__*');
    assert.equal(editMeta.hasAgentsRule, true);
    assert.equal(editMeta.hasCommitDeny, true);
    assert.equal(editMeta.strippedClaudeCodeEnv, true);
    assert.equal(editMeta.strippedApiKeyEnv, true);
    assert.ok(editText.includes('Touched Files (Git delta):** `src/ui.ts`'), editText);

    // 2. Send direct teammate message in full mode & auto-mark T1 done + auto-resume session
    const msgRes = await client.request('tools/call', {
      name: 'team_send_message',
      arguments: {
        cwd: workspaceDir,
        teammate: 'claude',
        completed_task_id: 'T1',
        message: 'Backend endpoint is ready; run verification.',
        mode: 'full',
      },
    });
    assert.ok(!msgRes.result.isError, msgRes.result.content[0].text);
    const fullMeta = extractMeta(msgRes.result.content[0].text);
    assert.equal(fullMeta.resumed, 'session-multi-9001');
    assert.equal(fullMeta.hasCommitDeny, true);
    if (isWin) {
      assert.ok(fullMeta.tools.includes('PowerShell'));
      assert.ok(fullMeta.allowed.includes('PowerShell'));
      assert.equal(fullMeta.hasPsEnv, true);
    } else {
      assert.ok(fullMeta.tools.includes('Bash'));
      assert.ok(fullMeta.allowed.includes('Bash'));
    }

    // 3. Clean read-only review
    const cleanRev = await client.request('tools/call', {
      name: 'team_review',
      arguments: {
        cwd: workspaceDir,
        teammate: 'claude',
        summary: 'Review auth endpoint implementation.',
      },
    });
    assert.ok(!cleanRev.result.isError, cleanRev.result.content[0].text);
    assert.ok(cleanRev.result.content[0].text.includes('Read-Only Git Tripwire:** `clean`'));

    // 4. Read-only violation tripwire on already-dirty file
    const violationRev = await client.request('tools/call', {
      name: 'team_review',
      arguments: {
        cwd: workspaceDir,
        teammate: 'claude',
        summary: 'TRIGGER_READONLY_VIOLATION',
      },
    });
    assert.ok(!violationRev.result.isError, violationRev.result.content[0].text);
    assert.ok(
      violationRev.result.content[0].text.includes('VIOLATION DETECTED') &&
        violationRev.result.content[0].text.includes('src/dirty.ts')
    );

    // 5. Unknown adapter fails cleanly with helpful message
    const badAdapter = await client.request('tools/call', {
      name: 'team_send_message',
      arguments: {
        cwd: workspaceDir,
        teammate: 'nonexistent-ai',
        message: 'Hello?',
      },
    });
    assert.equal(badAdapter.result.isError, true);
    assert.ok(badAdapter.result.content[0].text.includes('Unsupported teammate adapter'));

    // 6. Test Codex adapter: assign task (workspace-write) -> resume message -> read-only review
    const codexAssign = await client.request('tools/call', {
      name: 'team_assign_task',
      arguments: {
        cwd: workspaceDir,
        teammate: 'codex',
        prompt: 'CODEX_EDIT_FILE now.',
        mode: 'edit',
        effort: 'medium',
      },
    });
    assert.ok(!codexAssign.result.isError, codexAssign.result.content[0].text);
    const codexAssignText = codexAssign.result.content[0].text;
    const codexMeta1 = JSON.parse(/CODEX_META=(\{[^\n]+\})/.exec(codexAssignText)[1]);
    assert.equal(codexMeta1.sandbox, 'workspace-write');
    assert.equal(codexMeta1.resumed, null);
    assert.equal(codexMeta1.strippedOpenAiKey, true);
    assert.equal(codexMeta1.hasChatGptForced, true);
    assert.equal(codexMeta1.hasMcpDisabled, true);
    assert.equal(codexMeta1.hasApprovalNever, true);
    if (isWin) assert.equal(codexMeta1.strippedWindowsApps, true);
    assert.ok(codexAssignText.includes('src/codex-worker.ts'), codexAssignText);

    const codexMsg = await client.request('tools/call', {
      name: 'team_send_message',
      arguments: {
        cwd: workspaceDir,
        teammate: 'codex',
        message: 'Great, now double-check exports in read-only discuss mode.',
        mode: 'discuss',
      },
    });
    assert.ok(!codexMsg.result.isError, codexMsg.result.content[0].text);
    const codexMeta2 = JSON.parse(/CODEX_META=(\{[^\n]+\})/.exec(codexMsg.result.content[0].text)[1]);
    assert.equal(codexMeta2.resumed, 'codex-thread-777');
    assert.equal(codexMeta2.sandbox, 'read-only');
    assert.ok(codexMsg.result.content[0].text.includes('Read-Only Git Tripwire:** `clean`'));

    // 7. Verify board.json persisted multi-agent sessions map & statuses
    const board = JSON.parse(readFileSync(join(workspaceDir, '.ai-team', 'board.json'), 'utf8'));
    assert.equal(board.sessions.claude, 'session-multi-9001');
    assert.equal(board.sessions.codex, 'codex-thread-777');
    assert.equal(board.tasks.find(t => t.id === 'T1').status, 'done');
    assert.equal(board.tasks.find(t => t.id === 'T2').status, 'done');

    // 8. Test Control Center HTTP server endpoints (/api/health, /api/adapters, /api/workspace, /api/board, /)
    const { createControlCenterServer } = await import(
      `file:///${join(repoRoot, 'ui', 'server.mjs').replace(/\\/g, '/')}`
    );
    const uiServer = createControlCenterServer({ defaultCwd: workspaceDir, preferDefaultCwd: true, disablePrefs: true });
    await new Promise(resolveListen => uiServer.listen(0, '127.0.0.1', resolveListen));
    try {
      const port = uiServer.address().port;
      const base = `http://127.0.0.1:${port}`;

      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes('Agent Team Bridge'));

      const healthRes = await fetch(`${base}/api/health`).then(r => r.json());
      assert.equal(healthRes.ok, true);

      const adaptersRes = await fetch(`${base}/api/adapters?models=0`).then(r => r.json());
      const ids = adaptersRes.adapters.map(a => a.id).sort();
      assert.deepEqual(ids, ['agy', 'claude', 'codex', 'opencode']);

      const wsRes = await fetch(`${base}/api/workspace?cwd=${encodeURIComponent(workspaceDir)}`).then(r => r.json());
      assert.equal(wsRes.board.tasks.length, 2);
      assert.ok(wsRes.transcript.length >= 3);
      assert.equal(wsRes.git.isGitRepo, true);

      const previewRes = await fetch(
        `${base}/api/file-preview?cwd=${encodeURIComponent(workspaceDir)}&file=${encodeURIComponent('src/ui.ts')}`
      ).then(r => r.json());
      assert.equal(previewRes.binary, false);
      assert.ok(previewRes.content.includes('export const ui'));
    } finally {
      await new Promise(resolveClose => uiServer.close(resolveClose));
    }

    console.log('ALL_AGENT_TEAM_BRIDGE_TESTS_PASSED');
  } finally {
    client.close();
  }
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

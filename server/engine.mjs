import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
  formatResumeCommandFor,
  getAdapter,
  listAdapterIds,
  listAdapters,
} from './adapters/index.mjs';
import {
  appendTranscript,
  boardMarkdownPath,
  buildTeamSystemPrompt,
  loadBoard,
  loadRepoAgentsRules,
  renderBoardMarkdown,
  saveBoard,
  transcriptPath,
} from './board.mjs';
import {
  captureGitBaseline,
  compareGitAfterRun,
  formatGitAuditLines,
  getGitDetailedDiff,
  getGitSnapshot,
} from './git-audit.mjs';

export const BRIDGE_VERSION = '2.0.0';
export const engineEvents = new EventEmitter();
export const activeChildren = new Set();
const runningJobs = new Map();

function isDirectory(dirPath) {
  try {
    return Boolean(dirPath && statSync(dirPath, { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

export function validateWorkspace(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new Error('cwd is required and must be an absolute path to an existing workspace directory.');
  }
  const normalized = resolve(cwd);
  if (!isAbsolute(cwd) || !isDirectory(normalized)) {
    throw new Error(`cwd must be an absolute path to an existing directory. Received: ${cwd}`);
  }
  return normalized;
}

export function listRunningJobs() {
  return [...runningJobs.values()].map(j => ({
    id: j.id,
    cwd: j.cwd,
    teammate: j.teammate,
    action: j.action,
    taskId: j.taskId,
    mode: j.mode,
    startedAt: j.startedAt,
  }));
}

export function cancelRunningJob(jobId) {
  const job = runningJobs.get(jobId);
  if (!job) return false;
  for (const child of job.children) {
    job.adapter.killChild?.(child);
  }
  runningJobs.delete(jobId);
  engineEvents.emit('job:cancelled', { id: jobId, cwd: job.cwd });
  return true;
}

export function killAllActiveChildren() {
  for (const child of activeChildren) {
    for (const adapter of listAdapters()) {
      adapter.killChild?.(child);
    }
  }
  runningJobs.clear();
}

export function getAdaptersStatus({ includeModels = false } = {}) {
  return listAdapters().map(a => a.checkStatus({ includeModels }));
}

export function readTranscriptEntries(cwd) {
  const path = transcriptPath(cwd);
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  const blocks = raw.split(/\r?\n---\r?\n/);
  const entries = [];
  for (const block of blocks) {
    const m = block.match(/## \[([^\]]+)\]\s+(.+?)\s+—\s+([^\r\n]+)\r?\n([\s\S]*)/);
    if (!m) continue;
    entries.push({
      timestamp: m[1].trim(),
      speaker: m[2].trim(),
      heading: m[3].trim(),
      body: m[4].trim(),
    });
  }
  return entries;
}

export function getWorkspaceState(cwd) {
  const normalized = validateWorkspace(cwd);
  const board = loadBoard(normalized);
  const git = getGitDetailedDiff(normalized);
  const transcript = readTranscriptEntries(normalized);
  return {
    cwd: normalized,
    board,
    boardMarkdownPath: boardMarkdownPath(normalized),
    transcriptPath: transcriptPath(normalized),
    transcript,
    git,
    runningJobs: listRunningJobs().filter(j => j.cwd === normalized),
  };
}

export async function handleTeamStatus(args = {}) {
  const adapterStatuses = getAdaptersStatus({ includeModels: false });
  const lines = [
    '### Agent Team Bridge Status',
    `- **Bridge Version:** \`${BRIDGE_VERSION}\``,
    `- **Registered Adapters:** ${listAdapterIds().map(id => `\`${id}\``).join(', ')}`,
    '',
    '#### Teammate CLI Readiness',
  ];

  for (const st of adapterStatuses) {
    lines.push(`- **${st.displayName} (\`${st.id}\`):** ${st.found ? 'Ready' : 'Not Installed'}`);
    if (st.found) {
      lines.push(`  - Executable: \`${st.displayPath}\``);
      if (st.version) lines.push(`  - Version: \`${st.version}\``);
      if (st.shellTool) lines.push(`  - Full-Mode Shell Tool: \`${st.shellTool}\``);
    } else if (st.installHint) {
      lines.push(`  - Setup: ${st.installHint}`);
    }
  }

  if (args.cwd) {
    const cwd = validateWorkspace(args.cwd);
    let board = loadBoard(cwd);

    if (args.update_task) {
      if (!board) {
        throw new Error(`No team board exists yet in ${cwd}. Call team_init_plan first.`);
      }
      const target = (board.tasks || []).find(t => t.id === args.update_task.task_id);
      if (!target) {
        throw new Error(`Task "${args.update_task.task_id}" was not found on the team board.`);
      }
      target.status = args.update_task.status;
      if (args.update_task.notes !== undefined) {
        target.notes = args.update_task.notes;
      }
      board = saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });
      appendTranscript(
        cwd,
        board.lead || 'Lead',
        `Board Update (${target.id} -> ${target.status})`,
        args.update_task.notes || `Updated task \`${target.id}\` (${target.title}) status to \`${target.status}\`.`
      );
      engineEvents.emit('board:updated', { cwd, board });
    }

    lines.push('', `### Workspace Team State (\`${cwd}\`)`);
    if (!board) {
      lines.push('- No `.ai-team/board.json` initialized yet for this workspace.');
    } else {
      lines.push(`- **Board File:** \`${boardMarkdownPath(cwd)}\``);
      lines.push(`- **Transcript File:** \`${transcriptPath(cwd)}\``);
      lines.push('', renderBoardMarkdown(board, formatResumeCommandFor));
    }
  }

  return lines.join('\n');
}

export async function handleTeamInitPlan(args = {}) {
  const cwd = validateWorkspace(args.cwd);
  if (typeof args.goal !== 'string' || !args.goal.trim()) {
    throw new Error('goal must be a non-empty string.');
  }
  if (!Array.isArray(args.tasks)) {
    throw new Error('tasks must be an array of split tasks.');
  }

  const existing = loadBoard(cwd);
  const excludeFromGit = args.exclude_from_git !== false;
  const board = saveBoard(
    cwd,
    {
      goal: args.goal.trim(),
      lead: typeof args.lead === 'string' && args.lead.trim() ? args.lead.trim() : existing?.lead || 'antigravity',
      shared_context: typeof args.shared_context === 'string' ? args.shared_context.trim() : '',
      sessions: args.reset_sessions ? {} : existing?.sessions || {},
      created_at: existing?.created_at || new Date().toISOString(),
      tasks: args.tasks.map(t => ({
        id: String(t.id).trim(),
        title: String(t.title).trim(),
        owner: String(t.owner).trim(),
        files: Array.isArray(t.files) ? t.files.map(String) : [],
        depends_on: Array.isArray(t.depends_on) ? t.depends_on.map(String) : [],
        status: t.status || 'pending',
        notes: t.notes ? String(t.notes).trim() : '',
      })),
    },
    { excludeFromGit, formatResumeCommand: formatResumeCommandFor }
  );

  appendTranscript(cwd, board.lead, 'Updated Team Plan', renderBoardMarkdown(board, formatResumeCommandFor));
  engineEvents.emit('board:updated', { cwd, board });

  return [
    `Initialized shared team board at \`${boardMarkdownPath(cwd)}\` and transcript at \`${transcriptPath(cwd)}\`.`,
    '',
    renderBoardMarkdown(board, formatResumeCommandFor),
  ].join('\n');
}

async function runTrackedAdapterTurn({ cwd, adapter, action, taskId, mode, runFn }) {
  const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const jobChildren = new Set();
  const job = {
    id: jobId,
    cwd,
    teammate: adapter.id,
    action,
    taskId: taskId || null,
    mode,
    startedAt: new Date().toISOString(),
    adapter,
    children: jobChildren,
  };
  runningJobs.set(jobId, job);
  engineEvents.emit('job:started', {
    id: job.id,
    cwd: job.cwd,
    teammate: job.teammate,
    action: job.action,
    taskId: job.taskId,
    mode: job.mode,
    startedAt: job.startedAt,
  });

  const proxySet = {
    add(child) {
      activeChildren.add(child);
      jobChildren.add(child);
    },
    delete(child) {
      activeChildren.delete(child);
      jobChildren.delete(child);
    },
  };

  try {
    const result = await runFn(proxySet);
    runningJobs.delete(jobId);
    engineEvents.emit('job:finished', { id: jobId, cwd, teammate: adapter.id, taskId: job.taskId, ok: true });
    return result;
  } catch (err) {
    runningJobs.delete(jobId);
    engineEvents.emit('job:finished', {
      id: jobId,
      cwd,
      teammate: adapter.id,
      taskId: job.taskId,
      ok: false,
      error: err?.message || String(err),
    });
    throw err;
  }
}

export async function handleTeamAssignTask(args = {}) {
  const cwd = validateWorkspace(args.cwd);
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
    throw new Error('prompt must be a non-empty string.');
  }

  const adapter = getAdapter(args.teammate || 'claude');
  const mode = args.mode || 'edit';
  const isReadOnly = mode === 'plan';
  const maxTurns = Number.isInteger(args.max_turns) && args.max_turns > 0 ? args.max_turns : 25;
  let board = loadBoard(cwd);
  const leadName = board?.lead || 'Antigravity';
  let ownedFiles = Array.isArray(args.owned_files) ? args.owned_files : [];
  let activeTask = null;

  if (args.task_id && board) {
    activeTask = (board.tasks || []).find(t => t.id === args.task_id) || null;
    if (activeTask) {
      activeTask.status = 'in_progress';
      if (ownedFiles.length === 0 && Array.isArray(activeTask.files)) {
        ownedFiles = activeTask.files;
      }
      board = saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });
      engineEvents.emit('board:updated', { cwd, board });
    }
  }

  const sessionToResume = args.new_session
    ? null
    : args.session_id || board?.sessions?.[adapter.id] || null;

  const systemPrompt = buildTeamSystemPrompt({
    cwd,
    board,
    teammateId: adapter.id,
    teammateName: adapter.displayName,
    leadName,
    activeTaskId: args.task_id || null,
    ownedFiles,
    modeLabel:
      mode === 'plan'
        ? 'Task Planning (strictly read-only proposal, do not edit files)'
        : mode === 'full'
          ? `Task Implementation (file edits + ${adapter.shellToolName()} commands allowed within your scope; git commit/push blocked)`
          : 'Task Implementation (autonomous file edits allowed within your owned scope; shell disabled)',
  });

  const payload = [
    `# Team Task Assignment from ${leadName}`,
    args.task_id ? `**Assigned Task ID:** \`${args.task_id}\`${activeTask ? ` — ${activeTask.title}` : ''}` : '',
    ownedFiles.length ? `**Your Owned Files:** ${ownedFiles.map(f => `\`${f}\``).join(', ')}` : '',
    '',
    args.prompt.trim(),
  ]
    .filter(Boolean)
    .join('\n');

  appendTranscript(
    cwd,
    `${leadName} -> ${adapter.displayName}`,
    `Task Assignment${args.task_id ? ` (${args.task_id})` : ''} [mode=${mode}]`,
    payload
  );
  engineEvents.emit('transcript:updated', { cwd });

  const gitBefore = captureGitBaseline(cwd);

  const response = await runTrackedAdapterTurn({
    cwd,
    adapter,
    action: 'assign_task',
    taskId: args.task_id || null,
    mode,
    runFn: async proxyChildren => {
      try {
        return await adapter.runTurn({
          cwd,
          stdinPayload: payload,
          systemPrompt,
          mode,
          sessionId: sessionToResume,
          maxTurns,
          model: args.model || null,
          effort: args.effort || null,
          maxBudgetUsd: args.max_budget_usd ?? null,
          activeChildren: proxyChildren,
        });
      } catch (err) {
        if (sessionToResume && !args.session_id && /session|resume|conversation|not found/i.test(err.message)) {
          return await adapter.runTurn({
            cwd,
            stdinPayload: payload,
            systemPrompt,
            mode,
            sessionId: null,
            maxTurns,
            model: args.model || null,
            effort: args.effort || null,
            maxBudgetUsd: args.max_budget_usd ?? null,
            activeChildren: proxyChildren,
          });
        }
        appendTranscript(cwd, 'System', `${adapter.displayName} Execution Error`, err.message);
        engineEvents.emit('transcript:updated', { cwd });
        throw err;
      }
    },
  });

  const gitCheck = compareGitAfterRun(cwd, gitBefore);
  const auditLines = formatGitAuditLines(gitCheck, isReadOnly);

  board = loadBoard(cwd) || {
    goal: `Ad-hoc multi-agent collaboration (${leadName} + ${adapter.displayName})`,
    lead: leadName,
    shared_context: '',
    sessions: {},
    created_at: new Date().toISOString(),
    tasks: [],
  };

  if (response.sessionId) {
    board.sessions[adapter.id] = response.sessionId;
  }

  if (activeTask) {
    const refreshedTask = (board.tasks || []).find(t => t.id === activeTask.id);
    if (refreshedTask && /\bSTATUS\s*[*_:\-—]+\s*DONE\b|\(1\)\s*Status\s*[:=-]?\s*DONE\b/i.test(response.result)) {
      refreshedTask.status = 'done';
    }
  }
  board = saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });

  appendTranscript(
    cwd,
    `${adapter.displayName} -> ${leadName}`,
    `Task Reply${args.task_id ? ` (${args.task_id})` : ''} [session=${response.sessionId || 'unknown'}]`,
    [...auditLines, '', response.result].join('\n')
  );
  engineEvents.emit('board:updated', { cwd, board });
  engineEvents.emit('transcript:updated', { cwd });

  return [
    `**Teammate:** ${adapter.displayName} (\`${adapter.id}\`) | **Session ID:** \`${response.sessionId || 'none'}\`${
      response.numTurns ? ` | **Turns:** ${response.numTurns}` : ''
    }${response.durationMs ? ` | **Duration:** ${(response.durationMs / 1000).toFixed(1)}s` : ''}`,
    `**Transcript:** \`${transcriptPath(cwd)}\``,
    ...auditLines,
    '',
    response.result,
  ].join('\n');
}

export async function handleTeamSendMessage(args = {}) {
  const cwd = validateWorkspace(args.cwd);
  if (typeof args.message !== 'string' || !args.message.trim()) {
    throw new Error('message must be a non-empty string.');
  }

  const adapter = getAdapter(args.teammate || 'claude');
  const mode = args.mode || 'edit';
  const isReadOnly = mode === 'discuss';
  const maxTurns = Number.isInteger(args.max_turns) && args.max_turns > 0 ? args.max_turns : 20;
  let board = loadBoard(cwd);
  const leadName = board?.lead || 'Antigravity';

  if (args.completed_task_id && board) {
    const doneTask = (board.tasks || []).find(t => t.id === args.completed_task_id);
    if (doneTask) {
      doneTask.status = 'done';
      board = saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });
      engineEvents.emit('board:updated', { cwd, board });
    }
  }

  const sessionToResume = args.session_id || board?.sessions?.[adapter.id] || null;
  const teammateOwnedFiles = board
    ? (board.tasks || [])
        .filter(t => String(t.owner || '').toLowerCase() === adapter.id)
        .flatMap(t => t.files || [])
    : [];

  const systemPrompt = buildTeamSystemPrompt({
    cwd,
    board,
    teammateId: adapter.id,
    teammateName: adapter.displayName,
    leadName,
    ownedFiles: teammateOwnedFiles,
    modeLabel:
      mode === 'discuss'
        ? 'Peer Discussion / Alignment (strictly read-only, do not edit files)'
        : mode === 'full'
          ? `Peer Handoff & Follow-up (file edits + ${adapter.shellToolName()} commands allowed in your owned files; git commit/push blocked)`
          : 'Peer Handoff & Follow-up (file edits allowed in your owned files; shell disabled)',
  });

  const payload = [
    `# Direct Teammate Message from ${leadName}`,
    args.completed_task_id
      ? `_(${leadName} marked task \`${args.completed_task_id}\` as DONE on the team board.)_`
      : '',
    '',
    args.message.trim(),
  ]
    .filter(Boolean)
    .join('\n');

  appendTranscript(cwd, `${leadName} -> ${adapter.displayName}`, `Peer Message [mode=${mode}]`, payload);
  engineEvents.emit('transcript:updated', { cwd });

  const gitBefore = captureGitBaseline(cwd);

  const response = await runTrackedAdapterTurn({
    cwd,
    adapter,
    action: 'send_message',
    taskId: args.completed_task_id || null,
    mode,
    runFn: async proxyChildren => {
      try {
        return await adapter.runTurn({
          cwd,
          stdinPayload: payload,
          systemPrompt,
          mode,
          sessionId: sessionToResume,
          maxTurns,
          model: args.model || null,
          effort: args.effort || null,
          maxBudgetUsd: args.max_budget_usd ?? null,
          activeChildren: proxyChildren,
        });
      } catch (err) {
        if (sessionToResume && !args.session_id && /session|resume|conversation|not found/i.test(err.message)) {
          return await adapter.runTurn({
            cwd,
            stdinPayload: payload,
            systemPrompt,
            mode,
            sessionId: null,
            maxTurns,
            model: args.model || null,
            effort: args.effort || null,
            maxBudgetUsd: args.max_budget_usd ?? null,
            activeChildren: proxyChildren,
          });
        }
        appendTranscript(cwd, 'System', `${adapter.displayName} Message Error`, err.message);
        engineEvents.emit('transcript:updated', { cwd });
        throw err;
      }
    },
  });

  const gitCheck = compareGitAfterRun(cwd, gitBefore);
  const auditLines = formatGitAuditLines(gitCheck, isReadOnly);

  if (response.sessionId) {
    board = board || {
      goal: `Ad-hoc multi-agent collaboration (${leadName} + ${adapter.displayName})`,
      lead: leadName,
      shared_context: '',
      sessions: {},
      created_at: new Date().toISOString(),
      tasks: [],
    };
    board.sessions[adapter.id] = response.sessionId;
    board = saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });
  }

  appendTranscript(
    cwd,
    `${adapter.displayName} -> ${leadName}`,
    `Peer Reply [session=${response.sessionId || 'unknown'}]`,
    [...auditLines, '', response.result].join('\n')
  );
  engineEvents.emit('board:updated', { cwd, board });
  engineEvents.emit('transcript:updated', { cwd });

  return [
    `**Teammate:** ${adapter.displayName} (\`${adapter.id}\`) | **Session ID:** \`${response.sessionId || 'none'}\`${
      response.numTurns ? ` | **Turns:** ${response.numTurns}` : ''
    }`,
    `**Transcript:** \`${transcriptPath(cwd)}\``,
    ...auditLines,
    '',
    response.result,
  ].join('\n');
}

export async function handleTeamReview(args = {}) {
  const cwd = validateWorkspace(args.cwd);
  if (typeof args.summary !== 'string' || !args.summary.trim()) {
    throw new Error('summary must be a non-empty string.');
  }

  const adapter = getAdapter(args.teammate || 'claude');
  const maxTurns = Number.isInteger(args.max_turns) && args.max_turns > 0 ? args.max_turns : 15;
  let board = loadBoard(cwd);
  const leadName = board?.lead || 'Antigravity';

  if (args.task_id && board) {
    const target = (board.tasks || []).find(t => t.id === args.task_id);
    if (target && target.status !== 'done') {
      target.status = 'review';
      board = saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });
      engineEvents.emit('board:updated', { cwd, board });
    }
  }

  const sessionToResume = args.fresh_session ? null : board?.sessions?.[adapter.id] || null;
  const gitSnap = getGitSnapshot(cwd);
  const repoRules = loadRepoAgentsRules(cwd);

  const systemPrompt = [
    `You are ${adapter.displayName} acting as a rigorous, constructive peer code reviewer for your teammate ${leadName}.`,
    'This review turn is STRICTLY READ-ONLY: inspect the files carefully and check correctness, edge cases, types/contracts, test integrity (flag weakened assertions or skipped tests), security, and regressions.',
    board ? `Team Goal: ${board.goal}` : '',
    board?.shared_context ? `Shared Contracts:\n${board.shared_context}` : '',
    repoRules ? `Repository rules (${repoRules.file}):\n${repoRules.content}` : '',
    'Structure your review clearly with:\n1. **Verdict:** `APPROVED` or `CHANGES_REQUESTED`\n2. **Blocking Findings:** (concrete file + line/symbol + fix needed, or "None")\n3. **Non-Blocking Suggestions:** (optional concise improvements)',
  ]
    .filter(Boolean)
    .join('\n\n');

  const payloadParts = [
    `# Peer Review Request from ${leadName}`,
    args.task_id ? `**Task Under Review:** \`${args.task_id}\`` : '',
    Array.isArray(args.files) && args.files.length > 0
      ? `**Focus Files:** ${args.files.map(f => `\`${f}\``).join(', ')}`
      : '',
    args.criteria ? `**Review Criteria:**\n${args.criteria.trim()}` : '',
    '',
    `## Summary of Changes from ${leadName}`,
    args.summary.trim(),
  ].filter(Boolean);

  if (gitSnap && (gitSnap.statusShort || gitSnap.diffStat)) {
    payloadParts.push(
      '',
      '## Current Workspace Git Snapshot',
      gitSnap.statusShort ? `\`\`\`text\n${gitSnap.statusShort}\n\`\`\`` : '',
      gitSnap.diffStat ? `\`\`\`text\n${gitSnap.diffStat}\n\`\`\`` : ''
    );
  }

  const payload = payloadParts.filter(Boolean).join('\n');
  appendTranscript(
    cwd,
    `${leadName} -> ${adapter.displayName}`,
    `Review Request${args.task_id ? ` (${args.task_id})` : ''}`,
    payload
  );
  engineEvents.emit('transcript:updated', { cwd });

  const gitBefore = captureGitBaseline(cwd);

  const response = await runTrackedAdapterTurn({
    cwd,
    adapter,
    action: 'review',
    taskId: args.task_id || null,
    mode: 'read_only',
    runFn: async proxyChildren => {
      try {
        return await adapter.runTurn({
          cwd,
          stdinPayload: payload,
          systemPrompt,
          mode: 'read_only',
          sessionId: sessionToResume,
          maxTurns,
          model: args.model || null,
          effort: args.effort || null,
          activeChildren: proxyChildren,
        });
      } catch (err) {
        if (sessionToResume && /session|resume|conversation|not found/i.test(err.message)) {
          return await adapter.runTurn({
            cwd,
            stdinPayload: payload,
            systemPrompt,
            mode: 'read_only',
            sessionId: null,
            maxTurns,
            model: args.model || null,
            effort: args.effort || null,
            activeChildren: proxyChildren,
          });
        }
        appendTranscript(cwd, 'System', `${adapter.displayName} Review Error`, err.message);
        engineEvents.emit('transcript:updated', { cwd });
        throw err;
      }
    },
  });

  const gitCheck = compareGitAfterRun(cwd, gitBefore);
  const auditLines = formatGitAuditLines(gitCheck, true);

  if (!args.fresh_session && response.sessionId && board) {
    board.sessions[adapter.id] = response.sessionId;
    board = saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });
  }

  appendTranscript(
    cwd,
    `${adapter.displayName} -> ${leadName}`,
    `Peer Review Verdict${args.task_id ? ` (${args.task_id})` : ''}`,
    [...auditLines, '', response.result].join('\n')
  );
  engineEvents.emit('board:updated', { cwd, board });
  engineEvents.emit('transcript:updated', { cwd });

  return [
    `**Reviewer:** ${adapter.displayName} (\`${adapter.id}\`) | **Session ID:** \`${response.sessionId || 'ephemeral'}\``,
    `**Transcript:** \`${transcriptPath(cwd)}\``,
    ...auditLines,
    '',
    response.result,
  ].join('\n');
}

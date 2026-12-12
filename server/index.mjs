import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  formatResumeCommandFor,
  getAdapter,
  listAdapterIds,
  listAdapters,
} from './adapters/index.mjs';
import { EFFORT_LEVELS } from './adapters/claude.mjs';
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
  getGitSnapshot,
} from './git-audit.mjs';

const serverInfo = {
  name: 'agent-team-bridge',
  version: '1.2.0',
};

const mcpVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const activeChildren = new Set();

const tools = [
  {
    name: 'team_status',
    description:
      'Check installed teammate CLI adapters, inspect the shared team board and active sessions for a workspace, or update a task status on the board.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Optional absolute path to the workspace directory to inspect or update.',
        },
        update_task: {
          type: 'object',
          description: 'Optional task status update to apply to the workspace team board.',
          properties: {
            task_id: { type: 'string', description: 'ID of the task to update.' },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'review', 'done', 'blocked'],
              description: 'New status for the task.',
            },
            notes: { type: 'string', description: 'Optional progress or handoff note.' },
          },
          required: ['task_id', 'status'],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'team_init_plan',
    description:
      'Create or replace the shared multi-agent task split and file-ownership board in <cwd>/.ai-team/ so teammates coordinate without overwriting each other.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the project workspace.',
        },
        goal: {
          type: 'string',
          description: 'High-level feature or project goal shared by the agent team.',
        },
        lead: {
          type: 'string',
          description: 'Optional name of the orchestrating lead agent (default: "antigravity").',
        },
        shared_context: {
          type: 'string',
          description: 'Optional architectural decisions, interfaces, conventions, or exact test/build gate commands.',
        },
        tasks: {
          type: 'array',
          description: 'Ordered list of split tasks assigned to agents (e.g. "antigravity", "claude", "codex", etc.).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Short task identifier (e.g. "T1", "backend-auth").' },
              title: { type: 'string', description: 'Concise task title.' },
              owner: {
                type: 'string',
                description: 'Which agent owns implementing this task (e.g. "antigravity", "claude", "codex").',
              },
              files: {
                type: 'array',
                items: { type: 'string' },
                description: 'Relative file paths or globs owned by this task to prevent edit collisions.',
              },
              depends_on: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional task IDs that must finish or hand off before this task completes.',
              },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'review', 'done', 'blocked'],
                description: 'Initial status (defaults to "pending").',
              },
              notes: { type: 'string', description: 'Optional implementation details or acceptance criteria.' },
            },
            required: ['id', 'title', 'owner'],
            additionalProperties: false,
          },
        },
        reset_sessions: {
          type: 'boolean',
          description: 'If true, clears stored teammate session IDs on the board so the new plan starts fresh.',
        },
        exclude_from_git: {
          type: 'boolean',
          description: 'If true (default), adds .ai-team/ to .git/info/exclude when a git repo is detected.',
        },
      },
      required: ['cwd', 'goal', 'tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'team_assign_task',
    description:
      'Assign a split task to a teammate agent (default: "claude"). Persists/reuses that teammate\'s session_id, forwards repo AGENTS.md rules, blocks accidental git commits/pushes, reports Git touchedFiles, and logs the exchange to .ai-team/TRANSCRIPT.md.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the project workspace.',
        },
        teammate: {
          type: 'string',
          description: `Target teammate adapter ID (default: "claude"; registered: ${listAdapterIds().join(', ')}).`,
        },
        task_id: {
          type: 'string',
          description: 'Optional task ID from team_init_plan; marks that task in_progress and loads its owned_files.',
        },
        prompt: {
          type: 'string',
          description: 'Detailed instructions, API contracts, verification gates, and handoff context for the teammate.',
        },
        owned_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional explicit list of relative files/directories this teammate is allowed to create or edit.',
        },
        mode: {
          type: 'string',
          enum: ['edit', 'full', 'plan'],
          description:
            '"edit" (default): file edits inside cwd without shell commands. "full": file edits + shell commands (PowerShell on Windows, sandboxed Bash on POSIX; git commit/push blocked). "plan": strictly read-only design proposal with Git tripwire.',
        },
        session_id: {
          type: 'string',
          description: 'Optional specific session_id to resume. Defaults to the workspace session for this teammate.',
        },
        new_session: {
          type: 'boolean',
          description: 'Set true to start a brand-new session instead of resuming the stored workspace session.',
        },
        max_turns: {
          type: 'integer',
          description: 'Maximum agentic turns for this call (default: 25).',
        },
        model: {
          type: 'string',
          description: 'Optional model alias or ID override for the teammate.',
        },
        effort: {
          type: 'string',
          enum: EFFORT_LEVELS,
          description: 'Optional reasoning effort level (low | medium | high | xhigh | max | ultracode).',
        },
        max_budget_usd: {
          type: 'number',
          description: 'Optional positive USD budget cap for this call.',
        },
      },
      required: ['cwd', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'team_send_message',
    description:
      'Send a direct teammate message or handoff update on the active session without making the user relay messages. The teammate can reply or immediately update its owned files.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the project workspace.',
        },
        teammate: {
          type: 'string',
          description: `Target teammate adapter ID (default: "claude"; registered: ${listAdapterIds().join(', ')}).`,
        },
        message: {
          type: 'string',
          description: 'What to tell or ask the teammate (e.g. completed task details, updated contracts, follow-up question, or review fix notification).',
        },
        completed_task_id: {
          type: 'string',
          description: 'Optional task ID the lead agent just completed; automatically marks it "done" on the board before messaging.',
        },
        mode: {
          type: 'string',
          enum: ['edit', 'discuss', 'full'],
          description:
            '"edit" (default): teammate can inspect and update its owned files. "discuss": strictly read-only discussion with Git tripwire. "full": file edits + shell.',
        },
        session_id: {
          type: 'string',
          description: 'Optional session_id override (defaults to the workspace session for this teammate).',
        },
        max_turns: {
          type: 'integer',
          description: 'Maximum agentic turns for this call (default: 20).',
        },
        effort: {
          type: 'string',
          enum: EFFORT_LEVELS,
          description: 'Optional reasoning effort level.',
        },
        max_budget_usd: {
          type: 'number',
          description: 'Optional positive USD budget cap for this call.',
        },
      },
      required: ['cwd', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'team_review',
    description:
      'Ask a teammate agent to perform a strictly read-only peer code review, verify readOnlyViolation via Git tripwire, and return APPROVED or CHANGES_REQUESTED with concrete findings.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the project workspace.',
        },
        teammate: {
          type: 'string',
          description: `Reviewer teammate adapter ID (default: "claude"; registered: ${listAdapterIds().join(', ')}).`,
        },
        summary: {
          type: 'string',
          description: 'Summary of what was implemented or fixed and what the reviewer should verify.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of relative file paths to focus the review on.',
        },
        task_id: {
          type: 'string',
          description: 'Optional task ID being reviewed (marks task as "review" on the board during review).',
        },
        criteria: {
          type: 'string',
          description: 'Optional extra review checklist or constraints.',
        },
        fresh_session: {
          type: 'boolean',
          description: 'If true, runs review in an independent fresh session instead of resuming the active team session.',
        },
        max_turns: {
          type: 'integer',
          description: 'Maximum read/search turns for the review (default: 15).',
        },
        effort: {
          type: 'string',
          enum: EFFORT_LEVELS,
          description: 'Optional reasoning effort level.',
        },
      },
      required: ['cwd', 'summary'],
      additionalProperties: false,
    },
  },
];

function isDirectory(dirPath) {
  try {
    return Boolean(dirPath && statSync(dirPath, { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

function validateWorkspace(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    throw new Error('cwd is required and must be an absolute path to an existing workspace directory.');
  }
  const normalized = resolve(cwd);
  if (!isAbsolute(cwd) || !isDirectory(normalized)) {
    throw new Error(`cwd must be an absolute path to an existing directory. Received: ${cwd}`);
  }
  return normalized;
}

async function handleTeamStatus(args = {}) {
  const adapterStatuses = listAdapters().map(a => a.checkStatus());
  const lines = [
    '### Agent Team Bridge Status',
    `- **Bridge Version:** \`${serverInfo.version}\``,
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
      if (args.update_task.notes) {
        target.notes = args.update_task.notes;
      }
      board = saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });
      appendTranscript(
        cwd,
        board.lead || 'Lead',
        `Board Update (${target.id} -> ${target.status})`,
        args.update_task.notes || `Updated task \`${target.id}\` (${target.title}) status to \`${target.status}\`.`
      );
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

async function handleTeamInitPlan(args = {}) {
  const cwd = validateWorkspace(args.cwd);
  if (typeof args.goal !== 'string' || !args.goal.trim()) {
    throw new Error('goal must be a non-empty string.');
  }
  if (!Array.isArray(args.tasks) || args.tasks.length === 0) {
    throw new Error('tasks must be a non-empty array of split tasks.');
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

  appendTranscript(cwd, board.lead, 'Initialized Team Plan', renderBoardMarkdown(board, formatResumeCommandFor));

  return [
    `Initialized shared team board at \`${boardMarkdownPath(cwd)}\` and transcript at \`${transcriptPath(cwd)}\`.`,
    '',
    renderBoardMarkdown(board, formatResumeCommandFor),
  ].join('\n');
}

async function handleTeamAssignTask(args = {}) {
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

  const gitBefore = captureGitBaseline(cwd);

  let response;
  try {
    response = await adapter.runTurn({
      cwd,
      stdinPayload: payload,
      systemPrompt,
      mode,
      sessionId: sessionToResume,
      maxTurns,
      model: args.model || null,
      effort: args.effort || null,
      maxBudgetUsd: args.max_budget_usd ?? null,
      activeChildren,
    });
  } catch (err) {
    if (sessionToResume && !args.session_id && /session|resume|not found/i.test(err.message)) {
      response = await adapter.runTurn({
        cwd,
        stdinPayload: payload,
        systemPrompt,
        mode,
        sessionId: null,
        maxTurns,
        model: args.model || null,
        effort: args.effort || null,
        maxBudgetUsd: args.max_budget_usd ?? null,
        activeChildren,
      });
    } else {
      appendTranscript(cwd, 'System', `${adapter.displayName} Execution Error`, err.message);
      throw err;
    }
  }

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
    if (refreshedTask && /\bSTATUS\s*[:=-]?\s*DONE\b|\(1\)\s*Status\s*[:=-]?\s*DONE\b/i.test(response.result)) {
      refreshedTask.status = 'done';
    }
  }
  saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });

  appendTranscript(
    cwd,
    `${adapter.displayName} -> ${leadName}`,
    `Task Reply${args.task_id ? ` (${args.task_id})` : ''} [session=${response.sessionId || 'unknown'}]`,
    [...auditLines, '', response.result].join('\n')
  );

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

async function handleTeamSendMessage(args = {}) {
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

  const gitBefore = captureGitBaseline(cwd);

  let response;
  try {
    response = await adapter.runTurn({
      cwd,
      stdinPayload: payload,
      systemPrompt,
      mode,
      sessionId: sessionToResume,
      maxTurns,
      effort: args.effort || null,
      maxBudgetUsd: args.max_budget_usd ?? null,
      activeChildren,
    });
  } catch (err) {
    if (sessionToResume && !args.session_id && /session|resume|not found/i.test(err.message)) {
      response = await adapter.runTurn({
        cwd,
        stdinPayload: payload,
        systemPrompt,
        mode,
        sessionId: null,
        maxTurns,
        effort: args.effort || null,
        maxBudgetUsd: args.max_budget_usd ?? null,
        activeChildren,
      });
    } else {
      appendTranscript(cwd, 'System', `${adapter.displayName} Message Error`, err.message);
      throw err;
    }
  }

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
    saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });
  }

  appendTranscript(
    cwd,
    `${adapter.displayName} -> ${leadName}`,
    `Peer Reply [session=${response.sessionId || 'unknown'}]`,
    [...auditLines, '', response.result].join('\n')
  );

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

async function handleTeamReview(args = {}) {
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

  const gitBefore = captureGitBaseline(cwd);

  let response;
  try {
    response = await adapter.runTurn({
      cwd,
      stdinPayload: payload,
      systemPrompt,
      mode: 'read_only',
      sessionId: sessionToResume,
      maxTurns,
      effort: args.effort || null,
      activeChildren,
    });
  } catch (err) {
    if (sessionToResume && /session|resume|not found/i.test(err.message)) {
      response = await adapter.runTurn({
        cwd,
        stdinPayload: payload,
        systemPrompt,
        mode: 'read_only',
        sessionId: null,
        maxTurns,
        effort: args.effort || null,
        activeChildren,
      });
    } else {
      appendTranscript(cwd, 'System', `${adapter.displayName} Review Error`, err.message);
      throw err;
    }
  }

  const gitCheck = compareGitAfterRun(cwd, gitBefore);
  const auditLines = formatGitAuditLines(gitCheck, true);

  if (!args.fresh_session && response.sessionId && board) {
    board.sessions[adapter.id] = response.sessionId;
    saveBoard(cwd, board, { formatResumeCommand: formatResumeCommandFor });
  }

  appendTranscript(
    cwd,
    `${adapter.displayName} -> ${leadName}`,
    `Peer Review Verdict${args.task_id ? ` (${args.task_id})` : ''}`,
    [...auditLines, '', response.result].join('\n')
  );

  return [
    `**Reviewer:** ${adapter.displayName} (\`${adapter.id}\`) | **Session ID:** \`${response.sessionId || 'ephemeral'}\``,
    `**Transcript:** \`${transcriptPath(cwd)}\``,
    ...auditLines,
    '',
    response.result,
  ].join('\n');
}

function respond(id, body) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
}

async function handleRpcLine(line) {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    respond(null, { error: { code: -32700, message: 'Invalid JSON.' } });
    return;
  }

  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    respond(message?.id ?? null, { error: { code: -32600, message: 'Invalid JSON-RPC request.' } });
    return;
  }

  const { id, method, params } = message;
  if (id === undefined) return;

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      const protocolVersion = mcpVersions.includes(requested) ? requested : mcpVersions[0];
      respond(id, {
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo,
        },
      });
      return;
    }
    case 'ping':
      respond(id, { result: {} });
      return;
    case 'resources/list':
      respond(id, { result: { resources: [] } });
      return;
    case 'tools/list':
      respond(id, { result: { tools } });
      return;
    case 'tools/call': {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        let outputText;
        switch (toolName) {
          case 'team_status':
            outputText = await handleTeamStatus(toolArgs);
            break;
          case 'team_init_plan':
            outputText = await handleTeamInitPlan(toolArgs);
            break;
          case 'team_assign_task':
            outputText = await handleTeamAssignTask(toolArgs);
            break;
          case 'team_send_message':
            outputText = await handleTeamSendMessage(toolArgs);
            break;
          case 'team_review':
            outputText = await handleTeamReview(toolArgs);
            break;
          default:
            respond(id, { error: { code: -32602, message: `Unknown tool: ${toolName}` } });
            return;
        }
        respond(id, {
          result: {
            content: [{ type: 'text', text: outputText }],
          },
        });
      } catch (error) {
        respond(id, {
          result: {
            isError: true,
            content: [{ type: 'text', text: error?.message || String(error) }],
          },
        });
      }
      return;
    }
    default:
      respond(id, { error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  void handleRpcLine(line);
});
input.on('close', () => {
  for (const child of activeChildren) {
    for (const adapter of listAdapters()) {
      adapter.killChild?.(child);
    }
  }
});

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const MAX_AGENTS_MD_CHARS = 6000;

function isFile(filePath) {
  try {
    return Boolean(filePath && statSync(filePath, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

export function teamDir(cwd) {
  return join(cwd, '.ai-team');
}

export function boardPath(cwd) {
  return join(teamDir(cwd), 'board.json');
}

export function boardMarkdownPath(cwd) {
  return join(teamDir(cwd), 'TEAM_BOARD.md');
}

export function transcriptPath(cwd) {
  return join(teamDir(cwd), 'TRANSCRIPT.md');
}

export function ensureTeamDir(cwd, excludeFromGit = true) {
  const dir = teamDir(cwd);
  mkdirSync(dir, { recursive: true });
  if (excludeFromGit) {
    const gitExclude = join(cwd, '.git', 'info', 'exclude');
    if (isFile(gitExclude)) {
      try {
        const current = readFileSync(gitExclude, 'utf8');
        if (!current.split(/\r?\n/).some(line => line.trim() === '.ai-team/' || line.trim() === '.ai-team')) {
          const prefix = current.endsWith('\n') || current.length === 0 ? '' : '\n';
          appendFileSync(gitExclude, `${prefix}.ai-team/\n`, 'utf8');
        }
      } catch {
        // Non-fatal if .git/info/exclude is read-only.
      }
    }
  }
  return dir;
}

export function normalizeBoard(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sessions = { ...(raw.sessions || {}) };
  // Backwards-compatible migration from v1.x single-session field.
  if (raw.claude_session_id && !sessions.claude) {
    sessions.claude = raw.claude_session_id;
  }
  return {
    goal: raw.goal || '',
    lead: raw.lead || 'antigravity',
    shared_context: raw.shared_context || '',
    sessions,
    created_at: raw.created_at || new Date().toISOString(),
    updated_at: raw.updated_at || new Date().toISOString(),
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
  };
}

export function loadBoard(cwd) {
  const path = boardPath(cwd);
  if (!isFile(path)) return null;
  try {
    return normalizeBoard(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

export function renderBoardMarkdown(board, formatResumeCommand) {
  const sessionEntries = Object.entries(board.sessions || {}).filter(([, id]) => Boolean(id));
  const lines = [
    '# AI Agent Team Board',
    '',
    `- **Goal:** ${board.goal || '(unset)'}`,
    `- **Lead Agent:** \`${board.lead || 'antigravity'}\``,
    `- **Updated:** ${board.updated_at}`,
  ];

  if (sessionEntries.length === 0) {
    lines.push('- **Active Teammate Sessions:** _(none started yet)_');
  } else {
    lines.push('- **Active Teammate Sessions:**');
    for (const [teammate, sessionId] of sessionEntries) {
      const resumeCmd = formatResumeCommand ? formatResumeCommand(teammate, sessionId) : null;
      lines.push(
        `  - **${teammate}:** \`${sessionId}\`${resumeCmd ? ` (resume in terminal: \`${resumeCmd}\`)` : ''}`
      );
    }
  }

  lines.push('');
  if (board.shared_context) {
    lines.push('## Shared Architecture & Contracts', '', board.shared_context.trim(), '');
  }

  lines.push('## Split Tasks', '');
  lines.push('| ID | Owner | Status | Title | Owned Files | Depends On | Notes |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const t of board.tasks || []) {
    const files = (t.files || []).length ? t.files.map(f => `\`${f}\``).join(', ') : '—';
    const deps = (t.depends_on || []).length ? t.depends_on.join(', ') : '—';
    const notes = (t.notes || '—').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
    const title = (t.title || '').replace(/\|/g, '\\|');
    lines.push(
      `| \`${t.id}\` | **${t.owner}** | \`${t.status || 'pending'}\` | ${title} | ${files} | ${deps} | ${notes} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function saveBoard(cwd, board, { excludeFromGit = true, formatResumeCommand = null } = {}) {
  ensureTeamDir(cwd, excludeFromGit);
  const normalized = normalizeBoard(board);
  normalized.updated_at = new Date().toISOString();
  writeFileSync(boardPath(cwd), JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  writeFileSync(boardMarkdownPath(cwd), renderBoardMarkdown(normalized, formatResumeCommand), 'utf8');
  return normalized;
}

export function appendTranscript(cwd, speaker, heading, body) {
  ensureTeamDir(cwd, true);
  const path = transcriptPath(cwd);
  if (!existsSync(path)) {
    writeFileSync(
      path,
      '# Agent Team Transcript\n\nLive log of task assignments, teammate handoffs, and peer code reviews.\n\n---\n\n',
      'utf8'
    );
  }
  const entry = [
    `## [${new Date().toISOString()}] ${speaker} — ${heading}`,
    '',
    (body || '').trim(),
    '',
    '---',
    '',
  ].join('\n');
  appendFileSync(path, entry, 'utf8');
}

export function loadRepoAgentsRules(cwd) {
  const candidates = [join(cwd, 'AGENTS.md'), join(cwd, 'GEMINI.md')];
  for (const candidate of candidates) {
    if (!isFile(candidate)) continue;
    try {
      const content = readFileSync(candidate, 'utf8').trim();
      if (!content) continue;
      const truncated =
        content.length > MAX_AGENTS_MD_CHARS
          ? `${content.slice(0, MAX_AGENTS_MD_CHARS)}\n\n... [truncated; read ${candidate} for full text]`
          : content;
      return { file: candidate, content: truncated };
    } catch {
      // Ignore unreadable file.
    }
  }
  return null;
}

export function buildTeamSystemPrompt({
  cwd,
  board,
  teammateId,
  teammateName,
  leadName = 'Lead Agent',
  activeTaskId = null,
  ownedFiles = [],
  modeLabel = '',
}) {
  const parts = [
    `You are ${teammateName} working as a peer software engineer in a multi-AI engineering team alongside ${leadName}.`,
    'The user split this project so the agents collaborate directly, hand off completed work to each other, and review each other.',
    `Current collaboration mode: ${modeLabel}.`,
    'Safety rule: NEVER run git commit, git push, or spawn nested agent processes. Leave your edits uncommitted in the working tree for review and integration.',
  ];

  if (board) {
    parts.push(`Team Goal: ${board.goal}`);
    if (board.shared_context) {
      parts.push(`Shared Contracts & Context:\n${board.shared_context}`);
    }
    const otherFiles = (board.tasks || [])
      .filter(t => String(t.owner || '').toLowerCase() !== teammateId.toLowerCase())
      .flatMap(t => t.files || []);
    if (otherFiles.length > 0) {
      parts.push(
        `Files owned by other teammates (DO NOT modify these unless explicitly asked in the prompt; coordinate via handoff notes instead): ${otherFiles.join(', ')}`
      );
    }
    const summaryLines = (board.tasks || []).map(
      t =>
        `- [${t.id}] (${t.owner}, ${t.status || 'pending'}): ${t.title}${
          t.files?.length ? ` | files: ${t.files.join(', ')}` : ''
        }`
    );
    if (summaryLines.length > 0) {
      parts.push(`Current Team Board:\n${summaryLines.join('\n')}`);
    }
  }

  const repoRules = loadRepoAgentsRules(cwd);
  if (repoRules) {
    parts.push(
      `Repository rules forwarded from ${repoRules.file}:\n${repoRules.content}`
    );
  }

  if (activeTaskId) {
    parts.push(`Active Task ID assigned to you: ${activeTaskId}.`);
  }
  if (ownedFiles && ownedFiles.length > 0) {
    parts.push(`Your owned file scope for this turn: ${ownedFiles.join(', ')}. Keep edits within your scope.`);
  }

  parts.push(
    `End your response with a concise "### Handoff to ${leadName}" section stating: (1) Status (DONE, IN_PROGRESS, or NEEDS_LEAD), (2) Files modified (if any), (3) Key contracts/decisions your teammates need to know, and (4) Any questions or follow-ups.`
  );

  return parts.join('\n\n');
}

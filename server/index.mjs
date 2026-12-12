import { createInterface } from 'node:readline';
import { EFFORT_LEVELS } from './adapters/claude.mjs';
import { listAdapterIds } from './adapters/index.mjs';
import {
  BRIDGE_VERSION,
  handleTeamAssignTask,
  handleTeamInitPlan,
  handleTeamReview,
  handleTeamSendMessage,
  handleTeamStatus,
  killAllActiveChildren,
} from './engine.mjs';

const serverInfo = {
  name: 'agent-team-bridge',
  version: BRIDGE_VERSION,
};

const mcpVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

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
        cwd: { type: 'string', description: 'Absolute path to the project workspace.' },
        goal: { type: 'string', description: 'High-level feature or project goal shared by the agent team.' },
        lead: { type: 'string', description: 'Optional name of the orchestrating lead agent (default: "antigravity").' },
        shared_context: {
          type: 'string',
          description: 'Optional architectural decisions, interfaces, conventions, or exact test/build gate commands.',
        },
        tasks: {
          type: 'array',
          description: 'Ordered list of split tasks assigned to agents (e.g. "agy", "codex", "claude", "opencode").',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Short task identifier (e.g. "T1", "backend-auth").' },
              title: { type: 'string', description: 'Concise task title.' },
              owner: { type: 'string', description: 'Which agent owns implementing this task.' },
              files: { type: 'array', items: { type: 'string' }, description: 'Relative file paths or globs owned by this task.' },
              depends_on: { type: 'array', items: { type: 'string' }, description: 'Optional task IDs this task depends on.' },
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
        reset_sessions: { type: 'boolean', description: 'If true, clears stored teammate session IDs on the board.' },
        exclude_from_git: { type: 'boolean', description: 'If true (default), adds .ai-team/ to .git/info/exclude.' },
      },
      required: ['cwd', 'goal', 'tasks'],
      additionalProperties: false,
    },
  },
  {
    name: 'team_assign_task',
    description:
      'Assign a split task to a teammate agent. Persists/reuses that teammate\'s session_id, forwards repo AGENTS.md rules, blocks accidental git commits/pushes, reports Git touchedFiles, and logs the exchange to .ai-team/TRANSCRIPT.md.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Absolute path to the project workspace.' },
        teammate: {
          type: 'string',
          description: `Target teammate adapter ID (registered: ${listAdapterIds().join(', ')}; default: "claude").`,
        },
        task_id: { type: 'string', description: 'Optional task ID from team_init_plan.' },
        prompt: { type: 'string', description: 'Detailed instructions, API contracts, verification gates, and handoff context.' },
        owned_files: { type: 'array', items: { type: 'string' }, description: 'Optional explicit owned files.' },
        mode: {
          type: 'string',
          enum: ['edit', 'full', 'plan'],
          description: '"edit" (default), "full" (edits + shell), or "plan" (strictly read-only with Git tripwire).',
        },
        session_id: { type: 'string', description: 'Optional specific session_id to resume.' },
        new_session: { type: 'boolean', description: 'Set true to start a brand-new session.' },
        max_turns: { type: 'integer', description: 'Maximum agentic turns for this call (default: 25).' },
        model: { type: 'string', description: 'Optional model alias or ID override for the teammate.' },
        effort: { type: 'string', enum: EFFORT_LEVELS, description: 'Optional reasoning effort level.' },
        max_budget_usd: { type: 'number', description: 'Optional positive USD budget cap for this call.' },
      },
      required: ['cwd', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'team_send_message',
    description:
      'Send a direct teammate message or handoff update on the active session without making the user relay messages.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Absolute path to the project workspace.' },
        teammate: {
          type: 'string',
          description: `Target teammate adapter ID (registered: ${listAdapterIds().join(', ')}; default: "claude").`,
        },
        message: { type: 'string', description: 'What to tell or ask the teammate.' },
        completed_task_id: { type: 'string', description: 'Optional task ID to mark "done" before messaging.' },
        mode: {
          type: 'string',
          enum: ['edit', 'discuss', 'full'],
          description: '"edit" (default), "discuss" (strictly read-only), or "full" (edits + shell).',
        },
        session_id: { type: 'string', description: 'Optional session_id override.' },
        max_turns: { type: 'integer', description: 'Maximum agentic turns (default: 20).' },
        model: { type: 'string', description: 'Optional model override.' },
        effort: { type: 'string', enum: EFFORT_LEVELS, description: 'Optional reasoning effort level.' },
        max_budget_usd: { type: 'number', description: 'Optional positive USD budget cap.' },
      },
      required: ['cwd', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'team_review',
    description:
      'Ask a teammate agent to perform a strictly read-only peer code review verified by a Git tripwire, returning APPROVED or CHANGES_REQUESTED.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Absolute path to the project workspace.' },
        teammate: {
          type: 'string',
          description: `Reviewer teammate adapter ID (registered: ${listAdapterIds().join(', ')}; default: "claude").`,
        },
        summary: { type: 'string', description: 'Summary of what was implemented or fixed.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Optional focus files.' },
        task_id: { type: 'string', description: 'Optional task ID being reviewed.' },
        criteria: { type: 'string', description: 'Optional extra review criteria.' },
        fresh_session: { type: 'boolean', description: 'Run review in a fresh session instead of resuming.' },
        max_turns: { type: 'integer', description: 'Maximum read/search turns (default: 15).' },
        model: { type: 'string', description: 'Optional model override.' },
        effort: { type: 'string', enum: EFFORT_LEVELS, description: 'Optional reasoning effort level.' },
      },
      required: ['cwd', 'summary'],
      additionalProperties: false,
    },
  },
];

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
  killAllActiveChildren();
});

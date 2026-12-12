---
name: agent-team
description: >-
  Multi-AI engineering team workflow connecting a lead agent (such as Antigravity)
  with external AI coding CLIs (starting with Claude Code, extensible to Codex,
  OpenCode, and more) via the agent-team-bridge MCP server. Use whenever the user
  asks to split tasks across multiple AI tools, collaborate as a team, send
  handoffs/updates directly between agents, or run mutual peer code reviews.
---

# Multi-Agent Team Collaboration (`agent-team-bridge`)

This skill turns your lead coding agent and external AI CLI subscriptions into a
coordinated engineering team sharing a workspace, persistent per-teammate
sessions, explicit file-ownership boundaries, Git verification tripwires, and a
live transcript.

## MCP Server & Tools (`agent-team-bridge_bridge`)

Read tool schemas in `<appDataDir>/mcp/agent-team-bridge_bridge/<tool>.json`
before your first `call_mcp_tool` if lazy-loaded:

1. `team_status` — Check installed teammate CLI adapters, inspect
   `.ai-team/TEAM_BOARD.md` and active per-teammate session IDs, or update a task
   status (`update_task`).
2. `team_init_plan` — Create/update `.ai-team/board.json` and
   `.ai-team/TEAM_BOARD.md` with split tasks (`owner`: `"antigravity"`,
   `"claude"`, `"codex"`, etc.), owned `files` per task, `depends_on`, and
   `shared_context` (interfaces, API contracts, real test/lint/build commands).
3. `team_assign_task` — Assign a split task to a teammate (`teammate`, default
   `"claude"`):
   - `mode`: `"edit"` (default: workspace file edits, shell disabled), `"full"`
     (file edits + `PowerShell` on Windows / sandboxed `Bash` on POSIX with
     `git commit`/`push` blocked), or `"plan"` (strictly read-only design with
     Git tripwire).
   - Optional dials: `effort`, `model`, `max_turns`, `max_budget_usd`.
   - Automatically persists/resumes `sessions[teammate]`, forwards repo
     `AGENTS.md`/`GEMINI.md` rules, and reports `Touched Files (Git delta)`.
4. `team_send_message` — Talk directly to a teammate on its active session
   without making the user relay messages. Pass `completed_task_id` when
   notifying a teammate that your task is done so the board updates automatically.
5. `team_review` — Run a strictly read-only peer code review with a teammate,
   verified by a Git `readOnlyViolation` tripwire, returning `APPROVED` or
   `CHANGES_REQUESTED`.

---

## Core Team Workflow

### 1. Pre-flight & Task Splitting (`team_status` -> `team_init_plan`)

1. On the first team action in a workspace, call `team_status` with `cwd` to
   confirm which teammate adapters are installed and check any existing board.
2. Define clean **file-ownership boundaries** so agents do not overwrite the
   same file concurrently:
   - Split by module/layer (e.g., backend API vs frontend UI, implementation vs
     integration tests), or sequence shared-file work via `depends_on`.
   - Document shared types, contracts, and exact verification commands in
     `shared_context`.
3. Call `team_init_plan` to write `.ai-team/TEAM_BOARD.md`.

### 2. Autonomous Execution & Direct Agent-to-Agent Handoffs

**Never ask the user to copy-paste messages between agents.** Communicate
directly with `team_assign_task` and `team_send_message`:

- **When a teammate's task can start immediately:** Call `team_assign_task` with
  `teammate`, `task_id`, acceptance criteria, and contracts.
- **When you finish a task a teammate needs to hear about:** Immediately call
  `team_send_message` (passing `completed_task_id`) with the exact summary of
  what you built, exported symbols/endpoints, and any contract updates.
- **When a teammate replies with questions or finishes a milestone:**
  - Check `Touched Files (Git delta)` to verify it respected file ownership (and
    treat `Read-Only Git Tripwire: VIOLATION DETECTED` as a hard warning on any
    read-only turn).
  - Answer questions or send follow-ups directly via `team_send_message` until
    both sides converge.

### 3. Mutual Review & Verification Discipline (When User Requests Review)

Whenever the user asks the team to review each other's work:

1. **Teammate reviews lead's work:**
   - Call `team_review` with `teammate`, `cwd`, `summary`, `files`, and any user
     `criteria`.
   - Confirm `Read-Only Git Tripwire: clean`.
   - If `CHANGES_REQUESTED`, address valid blocking findings and confirm
     `APPROVED`.
2. **Lead reviews teammate's work (never trust self-reports blindly):**
   - Inspect every file in `Touched Files (Git delta)` and `git diff` /
     untracked files.
   - **Audit test edits first:** inspect changes to existing tests before
     trusting green gates (reject weakened assertions, skipped tests, or fake
     fallbacks).
   - **Re-run the project's actual test/lint/build gates yourself.**
   - Send concrete rework feedback directly via `team_send_message(mode: "edit")`
     so the teammate fixes its own owned files, then re-verify.
3. **Commit boundary:** Teammates never commit or push behind the user's back;
   leave work uncommitted until reviewed and requested.

### 4. Reporting Back to the User

Summarize who built what, key decisions resolved between teammates, gate
results, and review verdicts, linking `.ai-team/TEAM_BOARD.md` and
`.ai-team/TRANSCRIPT.md`.

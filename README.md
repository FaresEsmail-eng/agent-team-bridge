# Agent Team Bridge (`agent-team-bridge`)

**Turn multiple AI coding subscriptions into one coordinated engineering team.**

`agent-team-bridge` is a zero-dependency Node.js **Model Context Protocol (MCP) server + Antigravity plugin** that lets a lead AI agent (such as Google Antigravity) split projects with external AI coding CLIs, exchange direct agent-to-agent handoffs without manual copy-paste, enforce file-ownership boundaries, and run mutual peer code reviews with Git verification tripwires.

---

## Why This Exists

Most single-prompt bridges only let one AI "ask a quick question" in a stateless read-only call. `agent-team-bridge` is designed for **peer-to-peer multi-agent teamwork**:

- **Shared Team Board (`.ai-team/TEAM_BOARD.md`)**: Split a feature into tasks with explicit per-agent **owned files** so teammates don't overwrite each other's work.
- **Persistent Per-Teammate Sessions**: Automatically stores and resumes each teammate's CLI session ID per workspace (`sessions.claude`, etc.) so teammates remember prior context across handoffs.
- **Direct Agent-to-Agent Handoffs (`team_send_message`)**: When the lead agent finishes an API/contract that a teammate depends on, it notifies the teammate directly—no human copy-paste relay required.
- **Mutual Peer Reviews (`team_review`)**: Strictly read-only review turns with a **SHA-256 Git Read-Only Tripwire** (`clean` vs `VIOLATION DETECTED`) that catches even silent edits to already-dirty files.
- **Hardened Safety Defaults**: Strips API keys by default so CLIs use your existing Pro/Max/Team subscription logins; blocks accidental `git commit`, `git push`, and recursive agent loops; automatically forwards repo `AGENTS.md`/`GEMINI.md` rules; auto-excludes `.ai-team/` via `.git/info/exclude`.
- **Live Human-Readable Transcript (`.ai-team/TRANSCRIPT.md`)**: Watch every assignment, handoff, and code review between agents, or jump directly into a teammate's terminal session via the resume command printed on `TEAM_BOARD.md`.

---

## Architecture & Extensibility

```text
agent-team-bridge/
├── plugin.json                  # Antigravity plugin manifest
├── mcp_config.json              # Stdio MCP server config
├── server/
│   ├── index.mjs                # MCP JSON-RPC server & team tools
│   ├── board.mjs                # Shared .ai-team/ board, transcript & AGENTS.md forwarding
│   ├── git-audit.mjs            # Git touchedFiles delta & SHA-256 read-only tripwire
│   └── adapters/
│       ├── index.mjs            # Teammate adapter registry
│       ├── claude.mjs           # Hardened Claude Code CLI adapter
│       └── codex.mjs            # OpenAI Codex CLI (ChatGPT subscription) adapter
├── skills/agent-team/SKILL.md   # Multi-agent team workflow skill
├── rules/AGENTS.md              # Always-on team coordination rule
├── scripts/install-plugin.ps1   # Windows installer into ~/.gemini/config/plugins/
└── test/bridge.test.mjs         # End-to-end automated test suite
```

### Teammate Adapters

| Adapter ID | Agent CLI | Status | Notes |
| :--- | :--- | :--- | :--- |
| `claude` | [Claude Code](https://code.claude.com/docs/en/overview) (`claude`) | **Implemented** | Native Windows `PowerShell` + POSIX sandbox support, `--settings` commit/push deny rules, `--effort`, `--max-budget-usd`, persistent `--resume`. |
| `codex` | [OpenAI Codex](https://github.com/openai/codex) (`codex`) | **Implemented** | Uses ChatGPT subscription (`forced_login_method="chatgpt"`), Windows `WindowsApps` sandbox PATH fix, `read-only` / `workspace-write` sandboxes, persistent `exec resume <thread_id>`. |
| `opencode` | OpenCode (`opencode`) | **Planned** | Adapter slot ready in `server/adapters/index.mjs`. |
| `cursor` / `gemini` | Cursor Agent / Gemini CLI | **Planned** | Adapter slot ready in `server/adapters/index.mjs`. |

To add a new teammate CLI, create `server/adapters/<name>.mjs` exporting `{ id, displayName, checkStatus, runTurn, formatResumeCommand, shellToolName, killChild }` and register it in `server/adapters/index.mjs`.

---

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `team_status` | Check readiness/version of all registered teammate adapters, inspect `.ai-team/TEAM_BOARD.md`, or update a task status. |
| `team_init_plan` | Initialize or update the shared task split, file-ownership table, and shared architectural contracts. |
| `team_assign_task` | Assign a task to a teammate (`mode`: `edit`, `full`, or `plan`) with Git `Touched Files` tracking and persistent session resume. |
| `team_send_message` | Send a direct teammate handoff or follow-up message on the active session (optionally marking the lead's completed task `done`). |
| `team_review` | Run a strictly read-only peer code review verified by the Git `Read-Only Tripwire`, returning `APPROVED` or `CHANGES_REQUESTED`. |

---

## Setup (Windows / Antigravity)

### 1. Prerequisites
- **Node.js 20+** and **Git**
- At least one supported teammate CLI installed and authenticated—for **Claude Code**:
  ```powershell
  irm https://claude.ai/install.ps1 | iex
  claude
  ```

### 2. Install as an Antigravity Plugin
Clone this repo and run the installer script:
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-plugin.ps1
```
This copies the plugin bundle into `%USERPROFILE%\.gemini\config\plugins\agent-team-bridge`, where Antigravity discovers and loads `agent-team-bridge_bridge` automatically.

### 3. Run the Automated Test Suite
```powershell
npm test
```

---

## Environment Variables (Optional)
- `AGENT_TEAM_CLAUDE_EXECUTABLE` — Override path to the `claude` CLI binary.
- `AGENT_TEAM_CODEX_EXECUTABLE` — Override path to the `codex` CLI binary.
- `AGENT_TEAM_ALLOW_API_KEY=1` — Keep `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` instead of stripping them (by default API keys are stripped so CLIs use your Claude/ChatGPT subscription logins).
- `AGENT_TEAM_TIMEOUT_MS` — Per-turn timeout in milliseconds (default: `540000` / 9 minutes).

## License
MIT

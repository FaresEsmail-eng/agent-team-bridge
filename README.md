# Agent Team Bridge (`agent-team-bridge`)

**One lightweight Control Center & MCP bridge to organize Google Antigravity, OpenAI Codex, Claude Code, and OpenCode as a single engineering team.**

`agent-team-bridge` is a zero-dependency Node.js **MCP Server + Local Web Control Center + Antigravity Plugin** that lets you manage multi-AI coding projects from one place—without jumping back and forth between separate chat apps or copy-pasting messages between models.

---

## Highlights (v2.0.0)

- **Standalone Local Web Control Center (`npm run ui` → `http://127.0.0.1:4310`)**:
  - **Available Agents & Models Sidebar:** Live CLI readiness scan + discovered model dropdowns (`agy models`, `opencode models`, Codex config default, Claude aliases) and one-click session resume copy.
  - **Interactive 4-Column Kanban Board:** Create/edit goals, shared contracts, split tasks, owned files, and dependencies (`Pending` → `In Progress` → `Review` → `Done`) with one-click **Run**, **Review** (by a different agent), and **Hand Off** buttons.
  - **Live Team Chat & Transcript:** Real-time SSE updates showing `.ai-team/TRANSCRIPT.md` plus a direct composer to steer any agent on its persistent session.
  - **Built-in Git Diff Viewer:** Inspect changed/untracked files and syntax-highlighted diffs before committing.
- **4 Built-In Teammate Adapters:**
  - **`agy`** — Google Antigravity CLI (`agy --print`, Auto mode, live `agy models`, persistent `--conversation` resume).
  - **`codex`** — OpenAI Codex CLI (ChatGPT subscription via `forced_login_method=chatgpt`, Windows `WindowsApps` sandbox fix, `workspace-write` / `read-only` sandboxes, persistent `exec resume`).
  - **`claude`** — Claude Code CLI (Claude subscription, native Windows `PowerShell` / POSIX sandbox support, per-run `--settings` commit/push deny rules, `--effort`, `--max-budget-usd`, persistent `--resume`).
  - **`opencode`** — OpenCode CLI (`build` / `plan` agents, live `opencode models`, persistent `--session` resume).
- **Hardened Team Guardrails:** Shared `.ai-team/board.json` synced identically between the Web UI and MCP server; automatic `AGENTS.md`/`GEMINI.md` forwarding; Git `Touched Files` deltas; SHA-256 `Read-Only Git Tripwire`; auto-excluded from Git via `.git/info/exclude`.

---

## Architecture

```text
agent-team-bridge/
├── plugin.json                  # Antigravity plugin manifest (v2.0.0)
├── mcp_config.json              # Stdio MCP server config
├── server/
│   ├── engine.mjs               # Shared orchestration engine, live job tracking & EventEmitter
│   ├── index.mjs                # MCP stdio JSON-RPC server (5 team tools)
│   ├── board.mjs                # .ai-team/ board, transcript & AGENTS.md forwarding
│   ├── git-audit.mjs            # Git diff, touchedFiles delta & SHA-256 read-only tripwire
│   └── adapters/
│       ├── index.mjs            # Adapter registry (agy, codex, claude, opencode)
│       ├── agy.mjs              # Google Antigravity CLI adapter
│       ├── codex.mjs            # OpenAI Codex (ChatGPT subscription) adapter
│       ├── claude.mjs           # Claude Code CLI adapter
│       └── opencode.mjs         # OpenCode CLI adapter
├── ui/
│   ├── server.mjs               # Zero-dependency local HTTP + SSE server (127.0.0.1:4310)
│   └── public/                  # Control Center single-page web app (HTML/CSS/JS)
├── skills/agent-team/SKILL.md   # Multi-agent team workflow skill
├── rules/AGENTS.md              # Always-on team coordination rule
├── scripts/
│   ├── start-ui.ps1             # One-click Windows Control Center launcher
│   └── install-plugin.ps1       # Syncs plugin into ~/.gemini/config/plugins/agent-team-bridge
└── test/bridge.test.mjs         # Automated MCP + adapter + Control Center HTTP test suite
```

---

## Quick Start

### 1. Launch the Local Control Center UI
```powershell
npm run ui
# Then open http://127.0.0.1:4310
```
Or launch and open your browser automatically on Windows:
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-ui.ps1 -Cwd "C:\path\to\your\project"
```

### 2. Install as an Antigravity MCP Plugin
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-plugin.ps1
```
This installs `agent-team-bridge` into `%USERPROFILE%\.gemini\config\plugins\agent-team-bridge`, exposing `team_status`, `team_init_plan`, `team_assign_task`, `team_send_message`, and `team_review` on `agent-team-bridge_bridge`.

### 3. Run the Automated Test Suite
```powershell
npm test
```

---

## Environment Variables (Optional)
- `AGENT_TEAM_AGY_EXECUTABLE` / `AGENT_TEAM_CODEX_EXECUTABLE` / `AGENT_TEAM_CLAUDE_EXECUTABLE` / `AGENT_TEAM_OPENCODE_EXECUTABLE` — Override CLI binary paths.
- `AGENT_TEAM_ALLOW_API_KEY=1` — Keep `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` instead of stripping them (stripped by default so CLIs use your subscription logins).
- `AGENT_TEAM_TIMEOUT_MS` — Per-turn timeout in milliseconds (default: `540000`).
- `PORT` — Override Control Center HTTP port (default: `4310`).

## License
MIT

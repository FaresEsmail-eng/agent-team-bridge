# Agent Team Bridge (`agent-team-bridge`)

**One lightweight Control Center & MCP bridge to organize Google Antigravity, OpenAI Codex, Claude Code, and OpenCode as a single engineering team.**

`agent-team-bridge` is a zero-dependency Node.js **MCP Server + Local Web Control Center + Antigravity Plugin** that lets you manage multi-AI coding projects from one place—without jumping back and forth between separate chat apps or copy-pasting messages between models.

---

## Highlights (v2.1.0)

- **One-Click Windows Desktop Shortcut (`scripts/create-desktop-shortcut.ps1`)**:
  - Creates an **Agent Team Bridge** icon on your Desktop that launches the local Control Center silently (with no PowerShell window flash) and reuses the server if already running.
- **Standalone Local Web Control Center (`npm run ui` → `http://127.0.0.1:4310`)**:
  - **Native `📁 Open Project` Folder Picker + Quick Explorer & Terminal buttons:** Pick any local project folder right from the UI, jump into File Explorer or PowerShell in one click, and switch recent workspaces effortlessly.
  - **Available Agents & Searchable Models Sidebar:** Live CLI readiness scan + **full model discovery** (`agy models`, Codex `~/.codex/models_cache.json`, all 360+ `opencode models`, Claude aliases) with **live per-tool model search** and persistent selection.
  - **Interactive Drag-and-Drop 4-Column Kanban Board:** Filter tasks by owner or keyword, drag cards across `Pending` → `In Progress` → `Review` → `Done`, edit goals/contracts/owned files, and trigger **Run**, **Review** (by another agent), or **Hand Off** with one click.
  - **Live Team Chat & Transcript:** Real-time SSE updates, search/expand/copy/clear controls, and a direct composer to steer any agent on its persistent session.
  - **Git Diff & Untracked File Preview:** Click any changed or untracked file to inspect its contents directly, or view the full syntax-highlighted unified diff.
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

### 1. Create a Desktop Icon (Windows — Recommended)
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\create-desktop-shortcut.ps1
```
Then simply double-click **Agent Team Bridge** on your Desktop anytime—no terminal commands needed.

Or launch manually from the terminal:
```powershell
npm run ui
# Then open http://127.0.0.1:4310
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

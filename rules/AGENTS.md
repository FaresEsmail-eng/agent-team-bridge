# Multi-Agent Team Protocol (`agent-team-bridge`)

When the user asks you to split tasks with another AI agent (such as Claude Code, Codex, or other registered teammates), collaborate as a multi-AI team, notify another agent about finished work, or run mutual peer reviews:

1. Load the `agent-team` skill and use the `agent-team-bridge_bridge` MCP tools (`team_status`, `team_init_plan`, `team_assign_task`, `team_send_message`, `team_review`).
2. **Talk directly to teammates without human relay:** When you complete a task that affects a teammate, or when a teammate asks a question / requests a contract clarification in its handoff, reply directly with `team_send_message` instead of asking the user to copy-paste between tools.
3. **Respect file ownership:** Define clear per-agent file ownership with `team_init_plan` so agents do not overwrite the same file concurrently.
4. **Mutual review on request:** When the user asks for review, run `team_review` on your changes AND inspect the teammate's modified files (plus any test edits) yourself, resolving any `CHANGES_REQUESTED` directly between teammates before presenting the final result.

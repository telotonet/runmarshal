<div align="center">

# RunMarshal

**Run coding agents in parallel. See who’s working, who’s blocked, and what needs your call.**

Codex · Claude Code · OpenCode

[Quick start](#quick-start) · [Screenshots](#inside-runmarshal) · [MCP & API](docs/API.md) · [Russian guide](README.ru.md)

</div>

![A live checkout task split across parallel agents, with subagents, review stages and a team conversation](docs/screenshots/team.png?v=en)

## Quick start

On **macOS with Node.js 24+ and Git**, open your local sessions. No npm install required.

```sh
git clone https://github.com/telotonet/runmarshal.git
cd runmarshal
node scripts/live.ts
```

Open the private link from Terminal. Press **Ctrl+C** to stop.

### Run on your Mac

To connect your own tools, run these commands from the same directory.

```sh
"$PWD/bin/baton" install
~/.local/bin/baton open
```

The installer starts a local launchd service and backs up supported clients’ settings before connecting them. The CLI and MCP server retain the name `baton`. The dashboard opens in English by default. Set `RUNMARSHAL_LANG=ru` before starting the server for Russian.

## Inside RunMarshal

### Keep project context across agents

Open **Registry** from the dashboard. Group accounts into networks, find them by alias, inspect changes and share a project brief with Codex, Claude Code or OpenCode through MCP. Start with the two-network template or create your own records.

![Registry showing an English network, its channels, a linked decision and version history](docs/screenshots/registry.png)

[Configure context, profile sync, the encrypted vault and autonomy levels](docs/REGISTRY.md)

### Find sessions you started elsewhere

The dashboard separates active sessions from recent runs and failures. Expand a session to see its parent, last reported tool and timestamp. For a new local link run `node scripts/live.ts --link` in the same environment. The examples in the screenshots are synthetic and require an explicit `node web/demo.ts` launch.

Open **Agents ↗** to see local Codex, Claude Code and OpenCode sessions, their subagents and the last tool used. External sessions are read-only.

![OpenCode parent session and two subagents alongside independent Codex and Claude Code sessions](docs/screenshots/sessions.png?v=en)

### Follow a single agent

Select a node to see recent actions, helpers and token usage. Send a correction while the rest of the team keeps working.

![Agent inspector showing two active helpers, one finished helper and the split in token usage](docs/screenshots/agent.png?v=en)

### Decide what happens next

Review questions, failures and scheduled work across projects. Use MCP to delegate from your coding assistant with `baton_submit`, check progress with `baton_status` and steer a running task with `baton_say`.

![Project dashboard showing a checkout task in progress, a review and two decisions awaiting input](docs/screenshots/overview.png?v=en)

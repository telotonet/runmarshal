<div align="center">

# RunMarshal

**Run coding agents in parallel. See who’s working, who’s blocked, and what needs your call.**

Codex · Claude Code · OpenCode

[Quick start](#quick-start) · [Screenshots](#inside-runmarshal) · [MCP & API](docs/API.md) · [Russian guide](README.ru.md)

</div>

![The map: project teams and sessions with their subagents, who is at work and who waits for you](docs/screenshots/map.png)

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

### Talk to one lead

Open **Marshal** and write what you need in plain words. It knows every team, job and session, hands work to the right team and tells you what came out of it. Whatever would reach other people waits for your OK.

![The Marshal's page: a conversation in the middle, what waits for you and what is in progress on the right](docs/screenshots/marshal.png)

### Take a ticket all the way to production

A flow carries a Jira ticket through code, a GitLab merge request, review in GitLab and in the work chat, rollout, watching the service and its logs, and a report in the ticket. Every step can be changed, skipped or told not to ask. Several jobs run side by side, each with its own context.

![A flow board with six jobs at different steps from ticket to production](docs/screenshots/flows.png)

### Link two sessions

Pick any two Claude Code, Codex or OpenCode sessions, even ones you started in a terminal. Each learns what the other has done and hears the news after every turn.

![A session of Claude Code opened from the map, with its subagents and its talk](docs/screenshots/session.png)

[Marshal, flows, keys and the work chat (in Russian)](docs/MARSHAL.md)

### Make it yours

Eleven themes, five fonts and any text size. Places on the map stay where you put them, one-off sessions can be hidden, and the browser can call you when an agent has finished or needs you.

![Themes, fonts and notifications](docs/screenshots/look.png)

Agents share project context through MCP and the API: [registry, profile sync and the encrypted vault](docs/REGISTRY.md).

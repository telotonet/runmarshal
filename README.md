<div align="center">

# RunMarshal

**One map of every coding agent on your Mac. See who is working, who is stuck, and what needs your call.**

Claude Code · Codex · OpenCode

[Quick start](#quick-start) · [What you get](#what-you-get) · [API and MCP](docs/API.md) · [Русский](README.ru.md)

![A tour: the map, a session with its subagents, the lead, tickets on their way, themes](docs/screenshots/tour.gif)

</div>

## Quick start

macOS, Node.js 24+ and Git. No build, no npm install.

```sh
git clone https://github.com/telotonet/runmarshal.git
cd runmarshal
"$PWD/bin/baton" install
~/.local/bin/baton open
```

The sessions you already have are on the map. The installer starts a local background service and connects the agents it finds, keeping a backup of their settings. The command and the MCP server are called `baton`; `baton uninstall` takes the service and the connections away. For Russian set `RUNMARSHAL_LANG=ru` before you install.

**Without installing:** `node scripts/live.ts` opens your real sessions until you press Ctrl+C, and `node web/demo.ts` serves [a demo](http://127.0.0.1:4199/ui#demo) with made-up data.

## What you get

### Every agent on one map

Sessions you started in a terminal, in an app or through RunMarshal stand next to each other with their subagents. Open one to read what it has done and write to it. One that stopped with a question to you turns orange and waits under "Waiting for you", where you answer it on the spot. Drag one onto another and they share what they learn. Move them around, hide one-off sessions: the map remembers.

![A Claude Code session opened from the map, with its subagents and its talk](docs/screenshots/session.png)

### One lead to talk to

Write to the **Marshal** in plain words. It knows every team, job and session, hands work out and tells you what came of it: open the finished work to see which conditions were checked, what changed in the files and who did what. Ask "What did the agents do today?" or "Who is stuck?", or let it report every morning at the hour you pick. Whatever would reach other people waits for your OK.

![A conversation with the Marshal, what waits for you and what is in progress](docs/screenshots/marshal.png)

### From a ticket to production

A Jira ticket goes through code, a GitLab merge request, review, rollout and a watch over the service. Skip steps, change them, or choose which ones may go without asking. Several tickets move side by side, each with its own context.

![Seven tickets at different steps on their way to production](docs/screenshots/flows.png)

### Yours to arrange

Themes, fonts and text size. Browser notifications when an agent has finished or needs you.

![Themes, fonts and notifications](docs/screenshots/look.png)

## Your data

The service listens only on `127.0.0.1`. Keys are kept in an encrypted vault and are never shown again, neither on the page nor to agents. What agents read and write goes only to the AI services you use and the tools you connect. A Telegram hub is optional and off until you connect one.

## More

- [Marshal, tickets, keys and the work chat](docs/MARSHAL.md) (in Russian)
- [HTTP API and MCP tools](docs/API.md)
- [Shared project context](docs/REGISTRY.md)
- [How it is built](docs/ARCHITECTURE.md)

# mission-agent

A mission-driven open source agent harness, built on the Claude Agent SDK.

One personal agent runs many **missions**. A mission is a module with one ongoing purpose, such as "curate my inbox" or "hire someone this month". Each mission has its own instructions, tools, memory, conversation and safety rules. Missions can be added, frozen and deleted, and they share one core: the harness, the triggers, the approval queue and the chat.

The design is in [docs/design.md](docs/design.md).

## Status

This is an early version. It has not been used as a daily agent yet.

Built and tested:

- The agent configuration and the mission manifests, with validation. Each mission's folder is named after the mission and holds a generated overview note, so the root folder can be read in a Markdown notes app.
- One run of one mission through the SDK: its own prompt, memory folder, tools and session.
- The safety layer. A run reads only its own folder, `core/`, and the skills of the library that its mission may use. Every tool call passes one check. Each operation of a tool is Off, Ask or Allowed for each mission, and starts Off. You set the access in the Access tab of each mission, as a table of features and levels: Read, Write, Send and Delete. Each page of the Library lists the missions that hold access, with a button to revoke it. See [Access](docs/configure.md#access).
- Triggers (a timer, the chat, new mail of a Google account, changed and starting events of a Google calendar, changed files in a folder of Google Drive, and new mentions and posts of an X account), triage of chat messages, and the commands `/mission`, `/stop`, `/pause` and `/resume`.
- The mission admin, a system mission that creates, edits, freezes and deletes missions from the chat. Every change waits for your approval.
- The Settings page, where you manage the agent in person: missions (including archive, share and transfer) and their access to each tool, memory, the library of tools, skills, MCP servers and integrations, cost, the record of changes, and the configuration. A shared mission or tool is one zip file, and you choose which parts of a mission go in it.
- Skills: a mission's own skills, and a skill library in `library/skills/`. A mission gets a skill of the library only when you switch it on for that mission. The Settings page writes, adds from a shared file, edits, shares and deletes a skill of the library. See [Skills](docs/configure.md#skills).
- A user's own tools: a folder in `library/tools/` with a declaration and an ES module, which the harness loads at its start. The Settings page adds one from a folder or a shared file, and shares, transfers, archives and deletes it. See [Own tools](docs/tools.md).
- MCP servers that you connect in the Settings page, by a command or by an address. The harness reads their tools with a client of its own, with no model call. Each tool of a server is an operation, with the same access rule as any other. A server that needs a sign-in in a browser (OAuth) is not supported. See [MCP servers](docs/configure.md#mcp-servers).
- Secrets in the macOS Keychain.
- A chat in the terminal, the Settings page and a dashboard. All three are local. The harness opens the dashboard when it starts. An open page keeps its page session across a restart of the harness, and goes on by itself when the harness is back.
- The mission library: the `library` commands, and the mission admin's tools that list, read and add a published mission.
- The `check` command and the "Computer" part of the Settings page. They read the settings of macOS that the agent depends on, and say what to change.
- The maintenance program, which installs, uninstalls, updates and repairs the program. It is copied outside the program folder, so it runs when the program is broken. A real install test runs the install script, git and npm against a test repository in every `npm test`. The update, a failed update, a killed update, a repair and the move from version 0.1.3 were also run on one Mac with a real service and the real `launchctl`.
- The daily check for a newer release, and the Version part of the dashboard, with its buttons "Check for updates" and "Install".

Built, but never run against the real service:

- Google accounts, with Gmail, Google Calendar and Google Drive. You connect one or more Google accounts in the Settings page, each with a sign-in app (OAuth client) of your own Google Cloud project, and choose a level for each service. Each account gives the missions a Gmail tool, which searches, reads, drafts, sends, labels and moves mail to the trash, and a trigger for new mail. It also gives a Google Calendar tool, which lists calendars and events, reads events, gives free and busy times, creates, changes and deletes events and answers invitations, and two triggers: one for changed events and one shortly before an event starts. It also gives a Google Drive tool, which lists, searches, reads, downloads, creates, changes, renames, moves, shares and trashes files, and a trigger for changed files. Google's access reaches the whole Drive, so the agent keeps each mission to the folders that you list, in its own code, on every call. They follow the same access rule as any other tool. Their tests use a fake Google server. They have never signed in to a real Google account, and real-time push through Pub/Sub is the least checked part. See [Connect a Google account](docs/configure.md#connect-a-google-account).
- X accounts, for posts only. You connect one or more X accounts in the Settings page, each with a developer app of your own at X, and choose Read only or Read and write. Each account gives the missions a tool that searches and reads posts, users, mentions, the home timeline and the bookmarks, and posts, replies, deletes its own posts, likes, reposts and bookmarks, and two triggers: one for new mentions and one for new posts that match a search. X bills your app for each call, so each account has a monthly spending limit with an editable price table, and the agent refuses a call that would pass it. The spending is an estimate. Their tests use a fake X server. They have never signed in to a real X account. See [Connect an X account](docs/configure.md#connect-an-x-account).
- The Telegram surface. Its tests use a fake Bot API. It has never met a real bot.
- The start of the macOS service at login, and its restart after a crash. Installing, starting, stopping and removing the service were run with the real `launchctl`. The restart after a crash could not be checked: on the test Mac, launchd started no service by itself ([Install](docs/install.md), "Start at login").
- The two web pages. Their scripts are tested in a fake DOM, and no person has looked at them in a browser.

Not built yet:

- The self-improvement loop of the design (chapter I), signals and the rating buttons.
- Tools for other outside systems. They can be added as an [own tool](docs/tools.md) or an MCP server.
- A tool of your own that runs as its own process. A program that is already an MCP server can be connected instead.
- The sign-in in a browser (OAuth) of an MCP server, and the older SSE transport of MCP.
- The data format number, and the `library/triggers/` folder for a user's own triggers (design, chapter 7.6).

## Documentation

- [Install](docs/install.md): what you need, the install script, and the service that starts the agent at login.
- [Configure](docs/configure.md): the model login, the secrets, Telegram, the MCP servers, the Google accounts, the X accounts and the missions.
- [Own tools](docs/tools.md): how to write a tool of your own, with an example, and how to add it.
- [Update](docs/update.md): how to move to a newer version, how to repair the program, and how to go back.
- [Mission library](mission-library/README.md): missions that people publish, how to add one to your agent, and how to publish yours.
- [Design](docs/design.md): how the harness works, and why.
- [Security](SECURITY.md): how to report a problem, and what the harness does not protect against.

You can use your own Claude plan, which is the default, or an API key from the Claude Console.

With a plan, you sign in on Anthropic's own page. The Settings page starts Anthropic's own sign-in program, and that program opens the page in your browser. You can also run Anthropic's `claude auth login` command in a terminal instead. The harness shows no sign-in screen of its own. It reads nothing that the sign-in program prints and passes nothing to it. It never asks for the login of your plan, never reads it and never stores it. It sends no request through another server or another account. Claude Code, which comes with the Claude Agent SDK, runs on your computer and talks to Anthropic under your own plan and its limits. You need no other install of Claude Code.

Your use of Claude through this harness is under your own agreement with Anthropic. Anthropic decides what a plan may be used for, and it has changed those rules before: read its terms for the login you choose. Anthropic has not reviewed this project, and nothing here is a statement by Anthropic.

## No warranty

This is experimental software, and you use it at your own risk. It comes as it is, with no warranty of any kind, and its author is not liable for anything that comes from its use. The full terms are in [LICENSE](LICENSE).

An agent acts for you. It can spend money on model calls, send messages, change files and act in the outside systems that you connect. It can do the wrong thing. You decide what it may do, you approve its actions, and you carry the cost and the result of what it does. The tests check only the format of a mission in the mission library. Nobody promises that a mission is safe: read it before you add it.

To report a security problem, see [SECURITY.md](SECURITY.md).

## Tests

```
npm test               # unit tests with a fake model, and the real install test (about a minute)
npm run typecheck
npm run test:install   # the real install test alone
npm run test:service   # the service with the real launchctl
npm run test:live      # calls the real model with your own login, and costs a little
```

The real install test runs `install.sh`, git and npm against a repository that it makes in a temporary folder. It installs no service. It needs the packages in the npm cache, or the network.

The service test installs and removes a service for a temporary folder. Set `MISSION_AGENT_LAUNCH_AGENTS` to a temporary folder to keep its file out of `~/Library/LaunchAgents`.

## Layout of the code

| Folder | What it holds |
| --- | --- |
| `src/config` | The agent configuration and the creation of the root folder |
| `src/manifest` | The manifest schema, its validation and the mission registry |
| `src/db` | The SQLite database: the logbook and the harness state |
| `src/safety` | The path rules, the gate and the approval queue |
| `src/secrets` | The Keychain, the redaction of secrets and the `secret` commands |
| `src/run` | One run of one mission through the SDK |
| `src/triggers`, `src/triage` | The timer, the scheduler, the classifier and the chat commands |
| `src/tools` | The tool catalog and the tools that come with the harness |
| `src/server`, `src/surfaces` | The local connection, the terminal chat and the Telegram surface |
| `src/harness` | Start-up, and the dispatcher that decides which run starts when |
| `src/pages`, `src/service` | The Settings page, the dashboard and the macOS service |
| `src/maintenance` | The maintenance program: install, uninstall, update, repair, and the progress page of an update |
| `src/update`, `src/library` | The release check, the copies of the root folder made by an update, and the reader of the mission library |
| `src/system` | The checks of the computer's settings |
| `src/cli` | The command line program |
| `docs` | The documentation and the design |
| `mission-library` | Missions that people publish. The harness reads it, and copies a mission into an agent when asked |
| `install.sh` | The install script. It checks what the program needs, then runs the maintenance program |

## Trademarks and icons

Names and logos of other services belong to their owners. They appear only to identify each service, with no endorsement or link. The service icon shapes come from Simple Icons (CC0 1.0), except the Google "G" mark.

## Licence

MIT. See [LICENSE](LICENSE). The Claude Agent SDK, which this project depends on, has its own terms.

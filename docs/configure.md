# Configure

The configuration is in the agent's root folder ([Install](install.md), "The agent's folder"). Secrets are in the macOS Keychain, never in a file. The harness reads a change without a restart.

You configure the agent in the Settings page, or by hand.

## The Settings page

The harness must be running. Then:

```
mission-agent settings --root ~/agents/ada
```

`mission-agent setup` does the same. The page opens in the browser. It has a side bar with six sections and a group named Admin:

- Missions: add, edit, freeze, archive, share, transfer and remove missions.
- Memory: core memory, and the notes of each mission with their index lines. Add, edit, archive, restore, move, download and delete a note, and clear the memory of a mission.
- Tools: every tool, with its operations, credentials, missions and state. Add your own tool from a folder or a shared file, give a tool to missions, set its credentials, and share, transfer, archive or remove an own tool. See [Own tools](tools.md).
- Integrations: the model login, Telegram and the credentials.
- Cost center: the cost by mission, by model and by day, and a download of the runs.
- Audit: the runs, the approvals, the record of changes, the log, and how fast and how reliable each mission is.
- Admin, Agent: the agent name, the default surface, the core text, the paragraph about notes, how to reach the agent, and pause and resume.
- Admin, Models and limits: the models, the efforts, every limit, and `keep_chat_process_ready`.
- Admin, Computer: the service and the checks of the computer.
- Admin, Version: the installed version, and the buttons to check for an update and install it.

Every change you make there is written to the record of changes, which the Audit section shows. No model takes part in a change.

### First setup

On a new agent, the page opens the first setup. It asks for the agent name, the model login, Telegram (you can skip it), the limits and the service. Its last step shows the settings of the computer. It saves each answer when you give it. The harness ends its pause when the name and the model login are present.

The last step shows whether the settings of macOS that the agent depends on are in order, such as the service, the Keychain, sleep and automatic login. Check the box "This computer runs the agent with nobody at it" if nobody sits at the computer. The settings that such a computer needs then count as problems. You can finish the first setup with a problem still open, because some changes need you to log out first. The page says which problems are still open.

After the first setup, the page Admin, Computer shows the same list. The page reads the settings again every minute, and it changes none of them. See [Install](install.md), "Check the computer".

## By hand

```
mission-agent init --name Ada --root ~/agents/ada
```

This writes `agent.yaml` in the root folder. The model login is your own Claude plan. Add `--login api_key` to use an API key instead. Then edit the file. Each key has a comment above it.

The keys you are most likely to change:

| Key | Meaning | Default |
| --- | --- | --- |
| `agent_name` | The name of the agent. Required. | none |
| `model_login` | `subscription` (your own Claude plan) or `api_key`. | `subscription` |
| `default_surface` | Where the agent writes to you: `terminal` or `telegram`. | `terminal`, or `telegram` when Telegram is set |
| `default_model` | The model of a mission that sets none. | `claude-opus-5-5` |
| `max_cost_per_day_usd` | The cost limit per day, for the whole agent. | 20 |
| `run_limits` | The limits of one run: `max_steps`, `max_cost_usd`, `max_minutes`. | 50, 2, 30 |
| `approval_wait_hours` | How long an action waits for your approval before it is cancelled. | 24 |
| `keep_chat_process_ready` | Keeps one process started for the chat mission, so its next answer comes a few tenths of a second sooner. It holds one more process in memory, about 250 MB. Set it to `false` to save the memory. | `true` |

The other keys are in the [design](design.md), §A.1. If the file becomes invalid, the harness keeps the last valid values and tells you the error.

Every mission also reads one core text. You change it on the page Admin, Agent of the Settings page, or in the file `core-prompt.md` in the root folder. Without that file, the harness uses its default text.

## Model login

Choose one. Your own Claude plan is the default.

With your own Claude plan, sign in on the Settings page, in the first setup or in Integrations. Choose "My own Claude plan", or press "Sign in with my Claude plan". The page starts Anthropic's own sign-in program, which opens Anthropic's sign-in page in your browser. You approve there. The page waits, and moves on when the sign-in is done. The harness shows no sign-in screen of its own. It reads nothing that the sign-in program prints, and passes nothing to it. It never asks for the token of your plan, never reads it and never stores it.

You can also sign in from a terminal. The Settings page shows the command under "Sign in from a terminal instead". This prints it too:

```
mission-agent login-help --root ~/agents/ada
```

It is Anthropic's own sign-in command of Claude Code, for this agent's folder. Claude Code comes with the program, so you need no other install.

With an API key, set `model_login: api_key`, then store the key. The value is asked with hidden input.

```
mission-agent secret set credential:model.api_key --root ~/agents/ada
```

Nothing is sent through anyone else. Claude Code runs on your computer and talks to Anthropic with your own sign-in. The runs draw from the limits of your own plan. The author of this program has no part in that connection, and receives nothing from it.

Your use of Claude through this harness is under your own agreement with Anthropic. Read Anthropic's terms for the login you choose. Anthropic has not reviewed this project.

## Secrets

```
mission-agent secret set <id> --root ~/agents/ada
mission-agent secret delete <id> --root ~/agents/ada
mission-agent secret list --root ~/agents/ada
```

`secret list` shows each secret that your agent needs and whether it has a value. Never type a secret value in the chat.

## Telegram

Telegram is optional. Without it you chat in the terminal: `mission-agent chat --root ~/agents/ada`.

The Telegram step of the first setup, and the Telegram card in Integrations, have three stages:

1. Create a bot. In Telegram, search for `@BotFather` and open the chat with the blue check mark. The page also links to it. Send `/newbot`, a name, then a user name that ends in `bot`. BotFather answers with a token.
2. Paste the token. The page stores it in the macOS Keychain and checks the bot with Telegram at once. To store it from a terminal instead: `mission-agent secret set credential:telegram.bot_token --root ~/agents/ada`.
3. Connect your account. The page shows a link to your bot and a QR code of the same link. Open it on your phone and press Start. The page sees your account and moves on. You can also send the six-digit code that the page shows to your bot.

The agent writes to you in one chat. The bot needs no Threaded Mode.

The chat mission is your first contact. It answers simple messages, such as a greeting or a thanks, on a fast model. It hands every other message over to the mission that fits, and then writes "Calling inbox-curator." before that mission's answer. The general agent, shown as `agent`, takes what needs the web, current facts or longer work. A message of a mission starts with the mission's name on its own line. A message of the chat mission has no such line.

The pinned line at the top of the chat shows the current mission, such as `Mission: inbox-curator`. Your messages go to it until you change it:

- Send the mission's command to write to it: `/inbox_curator check my mail`. The command is the mission's name with each `-` replaced by `_`. The system missions are `/chat`, `/agent`, `/mission_admin` and `/self_improve`.
- Send the command alone, such as `/inbox_curator`, and your next messages go to that mission. `/chat` goes back to the chat mission.
- Reply to a message of a mission, and your reply goes to that mission.
- When the chat mission hands a message over, that mission becomes the current one.

When another mission is current, a quick check runs after each message. If the message looks like it belongs to another mission, the agent asks "This looks like a message for agent. Switch?" with two buttons. "Switch to agent" sends the same message there. "Stay with inbox-curator" keeps things as they are, and the agent does not ask again for 10 minutes.

The bot's menu lists the commands. It changes when you add, rename, freeze or delete a mission. `/mission` shows the missions and their commands. While the agent works on your message, Telegram shows that the bot is typing.

While a mission writes a long answer, Telegram shows the answer as it grows. The final message then replaces it. A short answer comes in one piece. If Telegram refuses this preview, the agent stops sending it and the answers arrive as before.

In the terminal it works the same way. The terminal prints `Mission: <name>` when the current mission changes, and instead of buttons it says which command to send.

The Telegram part has only been tested with a fake Telegram service so far.

## Missions

A new agent has three missions: the chat mission, the general agent and the mission admin. You get more in three ways:

- Ask in the chat, for example "create a mission that sends me the news each morning". The mission admin writes it, and every change waits for your approval.
- Add one that someone published. Ask the mission admin for it in the chat, or run `mission-agent library add <name> --root ~/agents/ada`. See the [mission library](../mission-library/README.md).
- Add one in the Missions section of the Settings page: from an empty form, from the mission library, or from a file that another agent shared.
- Edit a `missions/<id>/manifest.yaml` file by hand. The harness reads the change and reports an error in the file.

In the Missions section you also edit a mission, by form or as text, and freeze, archive, restore or remove it. An archived mission does nothing, and keeps its folder, memory and data until you restore it.

Share writes a mission to one file, `<name>.mission.json`, that another agent can add. You choose whether its memory, its data and the own tools it uses go in. The file never holds a secret, the conversation or the logbook. The files in it may add up to 64 MB, such as documents and pictures in the data folder. Share refuses a mission with more, and says to leave out the data. Transfer does the same, and then removes the mission here once you confirm that the file is saved. When you add a mission from a file, the page removes every `gate:allow` and says so. Read the memory and skills of a file from someone else first: the model will read them. An own tool in the file is code. The page names it and asks you to type its id before it adds the code. A tool whose id your agent already has is kept as it is.

## Memory

Each mission keeps notes in `missions/<id>/memory/`, and one index, `MEMORY.md`, with one line for each note. The model reads the index at the start of each run, and a note when it needs it. Core memory, `core/memory.md`, holds facts that every mission reads. It has at most 50 lines of 200 characters.

In the Memory section you read and change both. A note keeps its index line: when you add, archive, move or delete a note, the page changes its line too. An archived note goes to `archive/memory/<id>/`, where no run can read it. The page refuses a change to the memory of a mission while that mission has a run in progress, because the model may be writing the same files.

## Check it

```
mission-agent status --root ~/agents/ada
mission-agent dashboard --root ~/agents/ada
```

`status` says whether the harness runs and why it is paused. The dashboard shows the missions, the runs, the cost and the waiting approvals. It changes nothing. Each part links to the section of the Settings page where you change it.

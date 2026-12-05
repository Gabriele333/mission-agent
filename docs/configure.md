# Configure

The configuration is in the agent's root folder ([Install](install.md), "The agent's folder"). Secrets are in the macOS Keychain, never in a file. The harness reads a change without a restart.

You configure the agent in the Settings page, or by hand.

## The Settings page

The harness must be running. Then:

```
mission-agent settings --root ~/agents/ada
```

`mission-agent setup` does the same. The page opens in the browser. Its top bar holds a breadcrumb trail starting at Dashboard. Its side bar has two groups, Operate and Library, and an Admin item at the bottom:

- Operate, Missions: add, edit, freeze, archive, share, transfer and remove missions, and set access to tools and library skills.
- Operate, Memory: view a map of what every mission knows, inspect what the model sees, search notes, and edit core memory and mission notes.
- Operate, Cost center: view cost by mission, by model and by day, and download runs as CSV.
- Operate, Audit: inspect runs, approvals, the record of changes, harness logs, and mission answer times and failure rates.
- Library, Tools: view built-in, own, and integration tools as an icon grid, plus a Triggers table. Add, inspect who holds access and revoke, share, transfer, archive, restore, or delete own tools. See [Own tools](tools.md).
- Library, Skills: view library skills as an icon grid. Write or import skills, edit their text, inspect who holds access and revoke, and share or delete them. See [Skills](#skills).
- Library, MCP servers: connect and manage MCP servers from an icon grid. See [MCP servers](#mcp-servers).
- Library, Integrations: view and open Model login, Telegram, Google accounts, X accounts, and Credentials from an icon grid. See [Connect a Google account](#connect-a-google-account).
- Admin (tabs at the top of the page):
  - Agent: set the agent's logo, logo shape and light or dark theme (stored in `appearance/`), the agent name, default surface, core system prompt, notes paragraph, reach instructions, pause and resume, dashboard auto-open, and "End every page session".
  - Models and limits: set models, efforts, `keep_chat_process_ready`, and every agent limit.
  - Computer: install and inspect the service, set the port of the pages, and run macOS checks.
  - Version: see the installed version, check for updates, and install a new release.

Every change you make there is written to the record of changes, which the Audit section shows. No model takes part in a change.

### First setup

On a new agent, the page opens the first setup. It asks for the agent name, the model login, Telegram (you can skip it), the limits and the service. Its last step shows the settings of the computer. It saves each answer when you give it. The harness ends its pause when the name and the model login are present.

The last step shows whether the settings of macOS that the agent depends on are in order, such as the service, the Keychain, sleep and automatic login. Check the box "This computer runs the agent with nobody at it" if nobody sits at the computer. The settings that such a computer needs then count as problems. You can finish the first setup with a problem still open, because some changes need you to log out first. The page says which problems are still open.

After the first setup, the page Admin, Computer shows the same list. The page reads the settings again every minute, and it changes none of them. See [Install](install.md), "Check the computer".

### Address of the pages

Admin, Computer holds the card "Address of the pages". The IP address is fixed to `127.0.0.1`, so only this computer can open the pages. To open them from another computer, use an SSH tunnel to the port shown there.

The port is a whole number from 1024 to 65535. The agent asks for this port at each start. When you save a new port, the server moves to it while running, keeps the same token and page sessions, and moves the browser tab to the new address. Ports that browsers refuse to open (the blocked ports of the Fetch standard) and ports held by another program are refused.

If another program holds the stored port when the agent starts, the server uses a free port for that start only, keeps the stored port for the next start, and notifies you once. You can try the stored port again or choose another port in Admin, Computer.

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
| `open_dashboard_at_start` | Opens the dashboard in the browser when the harness starts and no page of the agent is open. `mission-agent start --no-open` skips it for one start. | `true` |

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

The Telegram step of the first setup, and the Telegram page under Library, Integrations, have three stages:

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

## MCP servers

An MCP server is a program that offers tools in the format of the Model Context Protocol. You can connect one on the page Library, MCP servers, in the Settings page. Only you can do this, in person. No model can connect, change or remove a server, the mission admin included.

Press "+ New" and choose how the agent reaches it:

- By a command. The agent starts a program on this computer, which speaks MCP on its standard input and output. You give the program, its arguments one on each line, and the names of the variables it needs. The page asks you to type the name of the connection again before it saves a command.
- By an address. The server runs somewhere else, and the agent reaches it over HTTP. The address must use `https`. Plain `http` works only for `127.0.0.1` and `localhost`. You give the names of the headers it needs, such as `Authorization`.

The value of each variable or header is a credential in the macOS Keychain. Its id is `credential:mcp_<name>.<variable or header name in lowercase>`, such as `credential:mcp_notes.api_token` for the variable `API_TOKEN`. Enter it on the page of the server, or with `mission-agent secret set`. No file holds a value. Never put a key in the arguments or the address: they are written to a file.

A server that needs a sign-in in a browser (OAuth) is not supported in this version. The older SSE transport of MCP is not supported either.

Read the three warnings on the page before you connect a server:

- A command server runs with the access of your own account. The path rules of the missions do not apply to it.
- An address server receives everything that the model sends to its tools.
- The names, descriptions and answers of a server reach the model, and can be written to mislead it. For a tool set to Ask, the approval request for each call is your check.

When no credential is missing, the agent starts the server once and reads its tools: their names, descriptions and input shapes. No model takes part in this. "Read the tools again" does it again later. The page of the server has five parts:

- Tools: the stored list. Every tool starts marked `change`. Mark a tool `read` when it changes nothing. The mark does not decide whether a call runs: the access of each mission does (see [Access](#access)). The shortcut "All reads on" uses the mark, and the page warns you before you let a `change` tool run with no approval. The page shows when the server says that a tool only reads, but the agent never applies that by itself. A tool that the server adds later can be called only after you read the tools again.
- Credentials: whether each value is present. Set, replace or delete it.
- Access: lists the missions that hold access to the server, with Revoke and Revoke all, and a link to open a mission's Access tab. See [Access](#access).
- Edit: change the command, its arguments and its variables, or the address and its headers. A change of the command, its arguments or the address sets every mark back to `change`.
- Delete: type the name of the server. The page refuses while a mission lists it, unless you choose to remove it from those missions too.

You can also disable a server and enable it again on its page. A mission that lists a disabled server does not start a run.

A change applies at once, with no restart. The next run uses it, and a run in progress uses the new list from its next call. A server that cannot start in a run leaves the run without its tools, and the page of the server shows the error.

Each connection is a file in `library/mcp-servers/` in the root folder. A mission that you share holds the id of the server, such as `tool:mcp_notes`, but never the connection. When you add such a mission, the page names the servers that are missing here. Their tools stay off for the mission. Connect each server under the same name, then give the mission access to it.

## Connect a Google account

A Google account gives your missions a Gmail tool, a Google Calendar tool, a Google Drive tool, and triggers for new mail, for calendar events and for changed files. You turn on each service with its own level. You can connect several accounts. Only you can do this, in person, on the page Library, Integrations, in the Settings page. No model can connect, change or remove an account.

The agent uses a sign-in app of your own, an OAuth client in your own Google Cloud project. The access then goes from Google to your computer only. Nothing is on until you give a mission access.

### Create the sign-in app

Do this once, in the Google Cloud console, with the Google account that you want to connect or with another one of yours.

1. Create a project, or choose one of yours.
2. Turn on the APIs of the services you will use, in APIs and services, Library: the Gmail API for Gmail, the Google Calendar API for Google Calendar, and the Google Drive API for Google Drive. For real-time push of mail (below), turn on the Cloud Pub/Sub API too.
3. Set up the consent screen of the project, in Google Auth Platform, and choose the audience:
   - Personal, when Google offers it and only the Google account that made the project will sign in. Google asks for no review and shows no warning, and the sign-in does not end after 7 days. The choice cannot be changed later for that project.
   - Internal, when the project belongs to an organization and you only connect accounts of that organization. Google asks for no review and shows no warning.
   - External, for any other case. Add each Google account that you will connect as a test user.
4. Create a client, in Google Auth Platform, Clients. Choose the type "Desktop app". When Google shows the box "Use this client for an AI-powered agent", leave it unticked: this agent calls the Google APIs itself. Copy the client id and the client secret.

The order of steps 2 and 4 does not matter, but an API must be on before the agent calls it for the first time.

While an External project is in the state "Testing", Google ends each sign-in after 7 days. The account page then says that the sign-in ended, and you sign in again. To avoid this, publish the app in Google Auth Platform, Audience. For an app that only you use, Google may still show a screen that says the app is not verified. You can go on from that screen for your own app.

A Desktop app client accepts the return address of the agent on any port of `127.0.0.1`. You do not need to enter an address in Google Cloud.

### Add the account

1. Open the Settings page at `http://127.0.0.1:<port>`, not at `localhost`. The sign-in needs the same address that Google sends the browser back to.
2. On the page Library, Integrations, press "Connect an account" and choose "Google account", or open the Google placeholder tile when no Google account is connected yet. The round "i" button at the title of the form opens a guide beside the form. It holds these steps, with the address of your page filled in.
3. Give the account a name: lowercase letters, digits and underscores, starting with a letter, at most 30 characters, such as `work`. Its tools will be `tool:gmail_work`, `tool:calendar_work` and `tool:drive_work`.
4. Paste the client id and the client secret. The secret goes to the macOS Keychain. Google's page says that a "Desktop app" client may work without it. Paste it anyway: when the sign-in fails at its last step, a missing secret is the first thing to check.
5. Choose the level of each service. At least one must be on.
   - Gmail: Read only, to search and read mail, or Read and write, to also save drafts, send, change labels and move mail to the trash. No level deletes mail for good.
   - Google Calendar: Read only, to list calendars and events, read an event and see free and busy times, or Read and write, to also create, change and delete events and answer invitations. Read only asks Google for `calendar.readonly`. Read and write also asks for `calendar.events`. No level asks for the right to change the calendars themselves or who they are shared with.
   - Google Drive: Read only, to list, search, read and download files, or Read and write, to also create, change, rename, move, share and trash them. Read only asks Google for `drive.readonly`, and Read and write for `drive`. Both reach the whole Drive of the account. The agent keeps each mission to the folders that you list (below). No level deletes a file for good.
6. Save, then press "Sign in". The browser opens the sign-in page of Google. Choose the account and allow the access. Google sends the browser back to the agent, and the page of the account opens.

The sign-in stores a refresh token in the Keychain, as `credential:google_work.refresh_token`. No file holds a token. If Google granted less than you chose, the page names what is missing. Sign in again and tick every box on the page of Google.

To turn on Google Calendar for an account that is already signed in, choose its level in the tab Edit of the account, save, and press "Sign in again". Google must grant the new access first. Until you sign in again, the Calendar tool refuses every call with a text that says so. Google Drive is turned on the same way.

### Choose the folders of Google Drive

Google's access reaches every file of the Drive. The agent limits it to the folders that you list, in its own code, on every call. With no folder, the Drive tool reaches nothing.

1. Sign in the account with Google Drive on.
2. In the tab Edit of the account, find the card Folders of Google Drive.
3. Paste the link of a folder, such as `https://drive.google.com/drive/folders/<id>`, or its id. Give it a key: lowercase letters, digits and hyphens, starting with a letter, at most 30 characters, such as `invoices`. Missions and triggers name the folder by this key.
4. Choose its level: Read, or Read and write. Read and write is offered only when Google Drive is Read and write.
5. Press "Add folder". The agent reads the folder from Google and shows its name. It refuses a file, a shortcut and a folder in the trash. A folder of a shared drive works too.

A folder covers everything below it, sub-folders included. A file with two parents counts as inside when one of them is inside. You can change the level of a folder or remove it later. When missions have it, the page names them and asks first: they get the lower level, or lose the folder and their subscriptions to changes in it. Setting Google Drive to Read only makes every folder Read.

### Give a mission access

The Gmail tool, the Google Calendar tool and the Google Drive tool appear as tiles in the Tools grid and under Integrations in the Access tab of each mission. Each operation is off for every mission. Open the Access tab of a mission to turn operations on. "Give a mission access", in the Access tab of the account, opens that tab with the account already open. See [Access](#access).

The tool reads mail with these operations: `search`, `read_message`, `read_thread`, `list_labels` and `save_attachment`, which saves an attachment in the mission's `data/` folder. With Read and write, it also has `create_draft`, `send`, `modify_labels`, `trash` and `untrash`. A mail that the tool sends can attach files of the mission's `data/` folder, at most 3 MB in all.

Mail comes from other people, and its text can try to mislead the model. The tool marks the text of each mail as data, but that does not make it safe. Keep `send` and the other changes on Ask: then each one waits for your approval, which shows the recipients, the subject and the text.

The Google Calendar tool reads with `list_calendars`, `list_events`, `get_event` and `free_busy`. With Read and write, it also has `create_event`, `update_event`, `delete_event` and `respond`, which accepts, declines or answers maybe to an invitation for this account. A calendar is named by its id, by its name, or by `primary`, which is the default. Times are in RFC 3339 with an offset, such as `2026-12-01T09:00:00+01:00`, or a date for an all-day event. Each time in a result names its time zone, which is the calendar's own unless the mission asks for another.

An invitation is written by other people, like a mail. The tool marks the title, the description and the place of each event as data. An event with attendees can make Google send mail from your account. The tool sends none unless the mission asks for it, and the approval of `create_event`, `update_event`, `delete_event` and `respond` says in one line whether Google will send mail. Keep these operations on Ask.

The Google Drive tool needs two things for a mission: its operations, as for any tool, and its folders. In the Access tab of the mission, under the Google Drive block, open the Folders section. Give the mission each folder at Off, Read, or Read and write. A mission never gets more than the folder has on the account. The mission's manifest then holds the tool in this form:

```yaml
tools:
  - use: tool:drive_work
    folders:
      invoices: read
      reports: write
```

The tool reads with `list_folders`, `list_folder`, `search`, `get_file`, `read_file`, which gives the text of a document, a spreadsheet as CSV or a text file, and `download`, which saves a file in the mission's `data/` folder. With Read and write, it also has `create_file`, `update_file`, `create_folder`, `rename`, `move`, `share`, `trash` and `untrash`. A change needs Read and write where the file is. A file outside the mission's folders gets the same answer as a file that does not exist. A change in the Access tab applies at the next call of the tool, also during a run.

Files and file names can be written by anyone who can write in a shared folder. The tool marks them as data, but that does not make them safe. Keep `share` on Ask: it gives a person access in Google Drive, outside this agent, until someone removes it there. Keep the other changes on Ask too, unless you trust the mission with the folder.

### Start a mission when mail arrives

A mission can start a run for each new mail of an account. Add this trigger to its manifest:

```yaml
triggers:
  - use: trigger:gmail.received
    account: work
    label: INBOX                  # optional, a label name or id; INBOX is the default
    from: [anna@example.com, example.org]   # optional, addresses or domains
    subject_contains: invoice     # optional
```

The mission must have the tool of the account with `read_message` on. The run receives the sender, the subject, the date, a short part of the text, and the ids of the mail. It reads the rest with the tool.

A mail that the mission sent or drafted with its own Gmail tool does not start that mission, also when it reaches the inbox, such as a mail to the account's own address. Other missions still get it. A change of labels never starts the trigger, because it adds no new mail. The agent remembers these mails for 5 check intervals, in memory, so the first check after a restart may give a mission its own last mail once.

The agent asks Gmail for new mail every 60 seconds. You can change this on the page of the account, in its tab Edit, from 30 to 3,600 seconds. At its first start, the trigger delivers no mail that was there before. After a restart it goes on from where it stopped. One check delivers at most 50 mails, and the mission gets a notice when it skipped some.

### Start a mission from the calendar

Two triggers read a calendar of an account. Both take `account`, which is required, `calendar`, an id or a name, by default the primary calendar, and `text_contains`, a text that the title must contain. The mission must have the Calendar tool of the account with `get_event` on.

- `trigger:calendar.changed` starts a run for each event that is created, changed or cancelled. At its first start it delivers nothing that was there before, and after a restart it goes on from where it stopped. If Google no longer accepts the saved position, the trigger starts again from now, and the mission gets a notice that changes may have been missed. One check delivers at most 50 changes.
- `trigger:calendar.starting` starts a run once for each event shortly before it starts. `minutes_before` is 0 to 1,440, 10 by default. All-day events are not given. After a restart, an event that has already started is not given.

```yaml
triggers:
  - use: trigger:calendar.starting
    account: work
    calendar: primary             # optional, an id or a name
    minutes_before: 15            # optional, 10 is the default
    text_contains: interview      # optional
  - use: trigger:calendar.changed
    account: work
```

The run receives the event id, the calendar, the title, the start, the end, the status and the organizer. It reads the rest with `get_event`. Both triggers check at the same interval as new mail. A mission does not start itself with its own changes: an event that it created, changed, deleted or answered with its Calendar tool is not given back to it by `trigger:calendar.changed`. Other missions on the same calendar still get it, and a later change by a person is delivered as usual. The agent remembers these writes for 5 check intervals, in memory. After a restart, the first check may give a mission its own last change once. `trigger:calendar.starting` still gives the mission its own events.

### Start a mission when a file changes

`trigger:drive.changed` starts a run for each file that is added, changed, renamed, moved in or put in the trash inside one folder of the account. It takes `account` and `folder`, the key of a folder, which are required, and `name_contains`, a text that the file name must contain. The mission must have the Drive tool of the account with `get_file` on, and the folder among its folders.

```yaml
triggers:
  - use: trigger:drive.changed
    account: work
    folder: invoices
    name_contains: invoice        # optional
```

The run receives the file id, the name, the type, the time of the change, who changed it and whether it is in the trash. It reads the file with the tool. The trigger checks at the same interval as new mail. At its first start it delivers nothing that was there before. If Google no longer accepts the saved position, the trigger starts again from now, and the mission gets a notice that changes may have been missed. One check delivers at most 50 changes. A file that the mission itself created or changed does not start it.

### Real-time push

With push, Google tells the agent within seconds when mail arrives, through the Pub/Sub service of your project. Push is new in this version and has not been confirmed with a real Google account.

1. Turn on the Cloud Pub/Sub API in the project.
2. In the form of a new account, or on the page of the account in its tab Edit, tick real-time push and give the project id. The page proposes names for the topic and the subscription.
3. Sign in again. The sign-in now also asks for the scope `pubsub`.
4. In the tab Push, press "Set up push". The agent creates the topic, lets Gmail publish to it, creates the subscription, and asks Gmail to publish the changes of the inbox. The tab shows each step with its result.

Your Google account needs the right to create topics and subscriptions in the project, and to change the access of a topic. The owner of the project has them. If you made the topic and the subscription yourself, give their names and tick "I made the topic and the subscription by hand". Then give `gmail-api-push@system.gserviceaccount.com` the role Pub/Sub Publisher on the topic yourself. The button is then named "Start push", and it only asks Gmail to publish.

The agent renews the request to Gmail once a day. When push works, it still checks every 10 minutes. When anything fails, the tab shows the error of Google, and the agent goes back to checking at its interval.

### Sign in again, change, disconnect

- When the page says that the sign-in ended, press "Sign in again". The settings and the access of the missions stay. Until then, the tools of the account refuse every call, and the triggers do not check. The agent tells you once for the account.
- A lower level of a service removes the access of the missions to the operations that go. The page asks first. A higher level takes effect after you sign in again.
- Disconnect asks you to type the name of the account. The page names the missions that use it, and can remove the account from them. The agent asks Google to revoke its access, then deletes the token and the client secret from the Keychain and the file of the account. If Google does not confirm the revoke, remove the access in the security settings of your Google account.

Each account is a file in `library/integrations/google/` in the root folder. A mission that you share names the accounts it uses, but never holds one. When you add such a mission, the page asks which account here takes the place of each one, or none. The choice covers every service. A tool of a service that the chosen account has off is left out, with its subscriptions. A shared mission never holds the folders of a Drive tool, nor a subscription to `trigger:drive.changed`. Such a mission arrives with no folder: give it folders in its Access tab, then add the subscription.

`mission-agent secret list` and the Credentials page under Library, Integrations list the Keychain items of each account, its refresh token and its client secret, with whether a value is present. They never show a value. Only the sign-in writes the refresh token.

## Connect an X account

An X account gives your missions a tool for posts and two triggers: one for new mentions, and one for new posts that match a search. Only posts are built: no direct messages, no images or videos, no quote posts and no follows. You can connect several accounts. Only you can do this, in person, on the page Library, Integrations, in the Settings page. No model can connect, change or remove an account.

The agent uses a developer app of your own at X. X bills that app for each call, so set a spending limit (below). These steps follow the documentation of X. They have not been tried with a real X account by the author of this version.

### Create the developer app

1. Sign in to the developer console of X with the X account that you want to connect, and buy credits if your plan needs them.
2. Open the app, or create one. Open its "User authentication settings" and press "Set up".
3. Choose the app permissions: "Read" for the level Read only, or "Read and write" for the level Read and write.
4. Choose the type of app:
   - "Web App, Automated App or Bot": X gives a client id and a client secret.
   - "Native App": X gives a client id and no secret.
5. In "Callback URI / Redirect URL", enter the return address of the agent exactly, with the slash at the end: `http://127.0.0.1:<port>/`. The Settings page shows this address, with its port, in the form of a new account. Fill "Website URL" with any address of yours; X needs one.
6. Save. On the page "Keys and tokens" of the app, copy the "OAuth 2.0 Client ID", and the "Client Secret" when there is one. Do not use the API key and secret: they are for another kind of sign-in.

The agent keeps its port across restarts. You can change the port in Admin, Computer: after a change, add the new return address to the app at X too. When another program holds the stored port at a start, the agent uses another port for that start only, and the form shows the address of the moment.

### Add the account

1. Open the Settings page at `http://127.0.0.1:<port>`, not at `localhost`.
2. On the page Library, Integrations, press "Connect an account" and choose "X account", or open the X placeholder tile when no X account is connected yet. The round "i" button at the title of the form opens a guide beside the form. It holds these steps, with the return address of your agent and its port filled in.
3. Give the account a name: lowercase letters, digits and underscores, starting with a letter, at most 30 characters, such as `news`. Its tool will be `tool:x_posts_news`.
4. Paste the client id, and the client secret when the app has one. The secret goes to the macOS Keychain.
5. Choose the level:
   - Read only: search and read posts, profiles, the mentions, the home timeline and the bookmarks. It asks X for `tweet.read users.read like.read bookmark.read offline.access`.
   - Read and write: also post, reply, delete a post of this account, like, repost and bookmark. It also asks for `tweet.write like.write bookmark.write`.
6. Tick "This account can post long texts" only for an account with X Premium. Without it, the agent refuses a post of more than 280 characters.
7. Set the spending limit in dollars a month. The default is 5.00. 0 means that no call that costs is made.
8. Set the minutes between two checks of the triggers, from 1 to 1,440. The default is 15. Each post that a check returns costs a read.
9. Leave "I own the developer app" on when the app belongs to this X account. X then charges less for reading its own mentions, posts and bookmarks.
10. Save, then press "Sign in". The browser opens the sign-in page of X. Allow the access. X sends the browser back to the agent, and the page of the account opens with your user name.

The sign-in stores a refresh token in the Keychain, as `credential:x_news.refresh_token`. No file holds a token. If the sign-in fails at its last step, check the client secret (a Web App or a bot needs it, a Native App has none) and the return address in the app at X.

### The spending limit and the prices

X charges for what the agent reads and writes. The agent counts it for each account, each mission and each month (UTC), and multiplies by a price table. The result is an estimate. The developer console of X shows the real amount. These are the default prices, the prices of X on 2026-11-30:

| What                             | Price  |
| -------------------------------- | ------ |
| A post read                      | $0.005 |
| A user read                      | $0.010 |
| An own item read (mentions, own posts, bookmarks), when you own the app | $0.001 |
| A post created                   | $0.015 |
| A post created with a link       | $0.200 |
| Another change (like, repost, bookmark, delete, and their undoing) | $0.015 |

X sets these prices and can change them. You can change the table on the page of each account, in its tab Edit. X counts a post or a user read twice on the same day (UTC) once. The agent does the same while it runs, so after a restart its estimate can be a little higher than the bill. An author that comes with a post counts as a user read.

The developer console of X has a spending limit of its own, per billing cycle, which X enforces. Set it too: the limit of the agent works from its own estimate, which can differ from the bill.

When a call would pass the limit, the agent makes no call and tells you once in the month. A read near the limit asks X for fewer posts. The tab Overview of the account shows the counts of the month, the estimate by mission and the limit. The Cost center shows the same estimate, apart from the cost of the model.

### Give a mission access

The tool appears as a tile in the Tools grid and under Integrations in the Access tab of each mission. Each operation is off for every mission. Open the Access tab of a mission to turn operations on. "Give a mission access", in the Access tab of the account, opens that tab with the account already open. See [Access](#access).

The tool reads with `search`, `get_post`, `get_user`, `user_posts`, `mentions`, `home_timeline` and `bookmarks`. With Read and write, it also has `post`, `reply`, `delete_post`, `like`, `unlike`, `repost`, `undo_repost`, `bookmark` and `remove_bookmark`. `delete_post` deletes only a post of this account.

Posts are written by other people, and can try to mislead the model. The tool marks their text as data from X, but that does not make it safe. A post, a reply, a like and a repost are public at once. Keep them on Ask: the approval shows the account, the whole text, its length, the post that a reply answers, and the estimated cost. A post with a link says that X charges $0.20 for it instead of $0.015.

### Start a mission when a post arrives

```yaml
triggers:
  - use: trigger:x.mention        # a new post that mentions the account
    account: news
    from: [somebody, "@other"]    # optional, user names
    text_contains: help           # optional
  - use: trigger:x.post           # a new post that matches a recent search
    account: news
    query: "from:somebody -is:retweet"
    text_contains: launch         # optional
```

The mission must have the tool of the account with `get_post` on. The run receives the post id, the author's user name and id, the text, the time, and the id of the post that it replies to. At its first start, a trigger delivers no post that was there before. After a restart it goes on from the last post that it saw. One check delivers at most 50 posts, and the mission gets a notice when it skipped some. Missions with the same query on one account share one check. A post that the mission made with its own tool does not start it. Other missions still get it.

### Sign in again, change, disconnect

- When the page says that the sign-in ended, press "Sign in again". The settings and the access of the missions stay. Until then, the tool refuses every call, and the triggers do not check. The agent tells you once.
- A lower level removes the access of the missions to the operations that go. The page asks first. A higher level takes effect after you sign in again.
- Disconnect asks you to type the name of the account. The page names the missions that use it, and can remove the account from them. The agent asks X to revoke its access, then deletes the token and the client secret from the Keychain and the file of the account. If X does not confirm the revoke, remove the access of the app in the settings of your X account, under connected apps.

Each account is a file in `library/integrations/x/` in the root folder. A mission that you share names the X accounts it uses, but never holds one. When you add such a mission, the page asks which X account here takes the place of each one, or none.

`mission-agent secret list` and the Credentials page under Library, Integrations list the Keychain items of each account, with whether a value is present, never a value.

## Missions

A new agent has three missions: the chat mission, the general agent and the mission admin. You get more in three ways:

- Ask in the chat, for example "create a mission that sends me the news each morning". The mission admin writes it, and every change waits for your approval.
- Add one that someone published. Ask the mission admin for it in the chat, or run `mission-agent library add <name> --root ~/agents/ada`. See the [mission library](../mission-library/README.md).
- Add one in the Missions section of the Settings page: from an empty form, from the mission library, or from a file that another agent shared.
- Edit a `missions/<name>/manifest.yaml` file by hand. The harness reads the change and reports an error in the file.

The list shows the system missions first, then your missions by name. A dot before each name shows its status: green for active, amber for frozen, grey for archived. Point at the dot, or move to it with the Tab key, to read the status, the version and the last run. A shield marks a system mission. "+ New" adds a mission.

Each row ends with a menu of three dots. It holds Edit, Share, Transfer, Freeze or Unfreeze, Archive or Restore, and Delete. An archived mission does nothing, and keeps its folder, memory and data until you restore it. Delete asks you to type the name of the mission. The page of a mission shows the same facts in one line under its name, and has the tabs Edit, Access, Edit as text, Share and transfer, and Delete. Edit holds the name, the description, the instructions, the triggers, the model and the effort. Access holds the tools and what the mission may do with them (see [Access](#access)). Edit as text shows the whole manifest.

Each mission has its own folder, `missions/<name>/`, named after the mission. The system missions keep their folders, such as `missions/sys-general/`. When you rename a mission, its folder moves to the new name, its chat command changes, and its conversation, memory and data are kept. If the mission has a run in progress, the folder moves when the run ends. If a folder of the new name exists already, nothing moves, and the Missions section says so. A name is refused when its folder exists, or when it is one of `index`, `readme`, `claude`, `core`, `library`, `manifest`, `memory`, `data` or `skills`.

Share writes a mission to one zip file, `<name>.mission.zip`, that another agent can add. The manifest always goes in. You tick the other parts: the skills, the skills of the library that it uses, the memory, the data and the own tools it uses. The file never holds a secret, the conversation or the logbook. The files in it may add up to 64 MB, such as documents and pictures in the data folder, and the zip file may have 70 MB. Share refuses a mission with more, and says to leave out the data. Transfer does the same, and then deletes the mission here once you confirm that the file is saved.

When you add a mission from a file, the page shows each part of the file with a box, and adds only the parts you tick. An import always adds a new mission. When the name is taken, the page asks for another one. The new mission arrives with every operation off. For each tool, the page shows the access that the file asks for, with a box "Give the access the file asks for", which is not ticked. When you tick it, the mission gets that access, except that an operation that changes something asks instead of running with no approval. Read the memory and skills of a file from someone else first: the model will read them. An own tool in the file is code. The page names it and asks you to type its id before it adds the code. A tool whose id your agent already has is kept as it is. A tool that your agent does not have, and that the file does not hold, stays off for the mission, and the page names it. The skills of the library that the mission uses arrive off too. Tick "Give access" for each one that you want to give. A ticked skill that your agent does not have is added to your library from the file. When your agent has a skill of that name, yours is kept and used, and the page tells you when the two differ. The page still reads the files of earlier versions, such as a `.mission.json` file from version 0.2.7 or earlier.

## Access

Each operation of a tool, such as sending a mail or reading a calendar, has one of three states for each mission:

- Off: the mission cannot use it. This is where every operation starts.
- Ask: each call waits for your approval in the chat.
- Allowed: it runs with no approval.

You edit access in one place: the Access tab of each mission. The tab shows a closed tree of groups: Integrations (by integration, account and product), MCP servers, Tools, Built-in tools and Skills. Each summary line shows how many operations are on.

Inside a tool block, a matrix puts features in rows and levels in columns: Read, Write, Send and Delete. Send covers operations that reach other people, such as a mail, a share, a public post or an answer to an invitation. A cell with operations that disagree shows "Mixed" until you pick one state for all of them. A cell that the account does not offer at its current level is disabled and links to the account page.

Each block keeps three shortcuts: "All reads on" sets read operations to Allowed and others to Off, "All on, changes ask" sets reads to Allowed and changes to Ask, and "All off" turns every operation Off. Below the matrix sits a closed "Each operation" table for per-operation control and Ask notes. For Google Drive, the Folders block sits under the matrix. Under an account's products, any trigger subscriptions of that account are shown read-only. The page warns you before you let a changing operation run with no approval.

Each page in the Library (Google account, X account, MCP server, tool and skill) keeps an Access tab with one card, "Missions with access". It lists every mission that holds operations, folders, trigger subscriptions or the skill, with a "Revoke" button for each mission and "Revoke all" when two or more missions can be revoked. Revoke removes all access of that mission to the item at once, including for runs in progress. Below the list, "Give a mission access" picks a mission and opens its Access tab straight to that item.

A shell command and a change of a mission through the mission admin always ask when they are on. A change of access applies at once, also to the next action of a run in progress. When the model tries an operation that is off, it is told that the mission has no access, and that you can switch it on in the Settings page.

In `manifest.yaml`, the access is in `gates`. `gate:allow` is Allowed, `gate:require_approval` is Ask, and `gate:deny` or no gate is Off. A tool that is not in `tools` is off for every operation. The first line of the file is `format: 2`. The mission admin follows the same rule when it writes a mission: it turns on only the operations the mission needs, lets an operation that only reads run, and makes an operation that changes something ask, unless you tell it otherwise.

## Skills

A skill is a folder with a `SKILL.md` file, and optionally other files, that tells the model how to do one kind of task. The model sees the name and the one-line description of each skill of a run, and reads the rest when it uses the skill. There are two kinds:

- A mission's own skills, in `missions/<name>/skills/<skill name>/`. The mission always has them, and no other mission sees them.
- The skill library, in `library/skills/<skill name>/`. A mission may use a skill of the library only when you switch it on for that mission. Every other skill of the library is off for it.

You manage the library on the page Library, Skills. "+ New" writes a skill from a name, a description and its text. "Add from a file" adds a skill that another agent shared, `<name>.skill.zip`. The page first shows the whole `SKILL.md` and the list of files. Read them: a skill is text that the model follows, and its files may hold scripts. A skill whose name your library has already is refused, and nothing is replaced. A new skill reaches no mission until you switch it on.

You switch a library skill on or off in the Skills group of the Access tab of a mission. That group also lists the mission's own skills, each with a button "Copy to the library". The copy goes to the library under the same name, and no mission gets it until you switch it on. The mission keeps its own copy. On the page of a skill in Library, Skills, the Access tab lists the missions that hold the skill, with Revoke and a link to open a mission's Access tab. You can also ask the mission admin to give a mission a skill of the library. It asks for your approval like any other change, and the request names each skill that changes.

In `manifest.yaml`, the skills of the library are the optional list `skills`, with one name per line:

```yaml
skills:
  - reply-style
```

A change applies from the next run. A skill that you switch off is refused at its next use, also in a run in progress. The chat mission, the mission admin and self-improve have their manifests in the program, so they get no skill of the library.

A skill of the library has at most 200 files and 8 MB, and its `SKILL.md` at most 100 KB. Its front matter holds only `name`, `description`, `license`, `compatibility`, `metadata` and `version`. A skill with another key, such as `hooks`, is not valid, and no mission gets it until you fix it. To delete a skill, type its name. The page removes it from every mission that has it first.

## Memory

Each mission keeps notes in `missions/<name>/memory/`, and one index, `MEMORY.md`, with one line for each note. The model reads the index at the start of each run, and a note when it needs it. Core memory, `core/memory.md`, holds facts that every mission reads. It has at most 50 lines of 200 characters.

The Memory section has four tabs:

- Map shows core memory at the top, with its lines, and one card for each mission with its notes. Each note shows its title, its index line, its size and when it last changed, and links to its page. The view shows how full core memory and each index are.
- What the model sees shows, for one mission, core memory and the index as a run loads them. A line past a limit is marked as not loaded: the model does not see it. The index is loaded up to 200 lines or 25 KB. The notes are files that the model opens when it needs them.
- Search finds a text in core memory and in the notes of every mission. It takes plain text, not a pattern, and it is not case-sensitive. A tick box adds the archived notes. The text has 2 to 200 characters. The result shows at most 100 files and 5 lines of each.
- Edit is where you change the memory.

The Map, What the model sees and Search tabs only read. They write nothing to the record of changes.

In the Edit tab you read and change both. "+ New" adds a note, and the menu of a note holds Edit, Move to another mission, Download, Archive and Delete. A note keeps its index line: when you add, archive, move or delete a note, the page changes its line too. An archived note goes to `archive/memory/<name>/`, where no run can read it. The page refuses a change to the memory of a mission while that mission has a run in progress, because the model may be writing the same files.

## Browse the root folder with a notes app

You can open the root folder as a folder of notes in a Markdown notes app. The folders `missions/` and `core/` hold Markdown files with plain links between them.

- Hide the folders `state` and `backups` in the app. They hold the database, the sessions and copies that the harness makes, and the app has nothing to show there.
- `missions/INDEX.md` lists every mission, with a link to its overview note, its id and its status.
- Each mission folder has an overview note named after the mission, such as `missions/news/news.md`. The harness writes it from `manifest.yaml`. It shows the instructions, the timers, the tools with each operation that is on, the gates, the model and links to the memory. Do not edit it: the harness writes it again when the manifest changes, and at each start.
- You can edit the notes in `memory/` and the files in `data/` freely. The model reads them at the next run. Keep the index line of a note in `MEMORY.md` when you rename the note.
- Rename a mission only in the Settings page. If you rename a mission folder in the app, the harness moves it back to the name in the manifest.

## Check it

```
mission-agent status --root ~/agents/ada
mission-agent dashboard --root ~/agents/ada
```

`status` says whether the harness runs and why it is paused. The dashboard shows the missions, the runs, the cost and the waiting approvals. It changes nothing. Each part links to the section of the Settings page where you change it.

The harness opens the dashboard by itself when it starts, unless a page of the agent is already open. It waits 5 seconds for an open page to ask for data first. It opens nothing before the first setup is done, after a start that an update or a repair made, or when it runs in an SSH session. Turn it off with `open_dashboard_at_start: false`, or for one start with `mission-agent start --no-open`.

A page that you open gets a page session. The session is kept in a cookie and survives a restart of the harness, so an open page goes on by itself after a restart. While the harness does not answer, the page says so and tries again every few seconds. The harness keeps its port from one start to the next, and you can set it in Admin, Computer. A session ends after 30 days without use. To end every session at once, press "End every page session" in Admin, Agent, or run:

```
mission-agent end-page-sessions --root ~/agents/ada
```

Then open a page again with `mission-agent dashboard` or `mission-agent settings`.

One browser shows one dashboard page. When you open a newer one, the older one stops reading data and tries to close.

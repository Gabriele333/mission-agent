# Security

This program runs an agent on your computer. The agent holds your credentials and can act for you. Read this page before you rely on it.

## Report a problem

Report a security problem in private. Do not open a public issue for it.

Use the "Report a vulnerability" button on the Security tab of this repository. It sends the report to the maintainer only.

Say what you did, what happened, and which version you used (`mission-agent --version`). Leave out every secret value. If the report needs one, replace it with a made-up value of the same shape.

This project has one maintainer and no paid support. A report is answered as time allows, and no date is promised for an answer or for a fix.

## Which versions get fixes

Only the newest release. A fix comes as a new release, and you install it with `mission-agent update`.

## What counts as a security problem

Any way around a rule that the design states. For example:

- A run reads or writes a file outside its own mission folder and `core/`.
- An operation of a tool runs for a mission when it is Off for that mission: no gate, a `gate:deny`, or a tool that the mission does not list.
- An operation that is set to Ask runs without your approval. A shell command or a change of a mission runs without your approval, also with a `gate:allow`.
- An operation still runs at the next call of a run in progress after you switched it Off, or after the approval of a call when you switched it Off before it ran.
- A request for approval shows something other than what then runs.
- The value of a credential appears in a prompt, a memory note, the logbook, a log file, a web page or a chat message.
- The local web pages or the local connection answer without the access token or a valid page session, or answer another computer.
- A page session still opens a page after it ended: after 30 days without use, after "End every page session", or after `mission-agent end-page-sessions`.
- A page of another web site, or a page of another agent on the same computer, can use the page session of this agent.
- The install script, the maintenance program or the `update` command runs code that is not from the release it names. This covers the Install button of the dashboard, which starts the maintenance program.
- The Install button, or the progress page of an update, can be used without the access token, or from a tool of the agent.
- A mission added from the mission library does more than its manifest shows.
- A run can use or read a skill of the library that its manifest does not list.
- A tool of a connected MCP server that is not in the list the harness stored can be called.
- A connected MCP server, a model or a page other than the Settings page in your own browser can connect, change or remove a connection.
- The value of a credential of a connected MCP server is written to a file, appears on a command line, or reaches a page, a log or the record of changes.
- A token or the client secret of a Google account is written to a file, or appears in a log, the record of changes, a page or a text that the model reads.
- A model, a mission or a page other than the Settings page in your own browser can connect, change, sign in or disconnect a Google account.
- A sign-in of a Google account finishes without the page session of the Settings page, with a state that this agent did not start for that account, or with a state that was used before or is older than 10 minutes.
- The Gmail tool runs an operation that its account's level does not give, or deletes mail for good.
- The Google Calendar tool runs an operation that its account's level does not give, or tells Google to send mail when the mission did not ask for it.
- The Google Drive tool reads, lists, finds or changes a file outside the folders that the mission has, or gives a mission a level above the level of the folder on the account. This includes a search result, a shortcut that leads outside, and the details of a file outside.
- The answer of the Google Drive tool for a file outside the mission's folders differs in its text from the answer for a file that does not exist.
- The Google Drive tool runs an operation that its account's level does not give, deletes a file for good, or shares a file with "anyone with the link".
- `trigger:drive.changed` gives a mission a file outside the folder of its subscription, or a file of a folder that the mission no longer has.
- The harness sends a request for a Google account to a host other than the five Google hosts that it uses, to a path of `www.googleapis.com` outside `/calendar/v3/`, `/drive/v3/` and `/upload/drive/v3/`, or to a test address other than `http://127.0.0.1:<port>`.
- A token or the client secret of an X account is written to a file, or appears in a log, the record of changes, a page or a text that the model reads.
- A model, a mission or a page other than the Settings page in your own browser can connect, change, sign in or disconnect an X account.
- A sign-in of an X account finishes without the page session of the Settings page, or with a state that this agent did not start for that account, that was used before, or that is older than 10 minutes. A state of an X sign-in finishes a Google sign-in, or the other way round.
- The X posts tool runs an operation that its account's level does not give, deletes a post of another account, or posts without the approval when the operation is set to Ask.
- The harness makes a call to X that costs when the estimate of the month would pass the spending limit of the account, or when the limit is 0. The sign-in's one call to read the user name is the only exception.
- The harness sends a request for an X account to a host other than `api.x.com`, to a path outside `/2/`, or to a test address other than `http://127.0.0.1:<port>`.
- Text that comes from outside, such as a web page, a message or the text of an MCP server, makes the harness itself skip one of these rules.

## What the harness does not protect against

These are limits of the design, not faults to report:

- **Anyone who can use your macOS account.** They can read the root folder, the Keychain and the access token. They can also use a browser in which a page session is open, for up to 30 days after its last use. The harness adds no protection against your own account.
- **What the model decides.** The harness checks every tool call against its rules. It does not judge whether an action that you approved was a good idea. Text from outside can still mislead the model into asking for a bad action. The approval request is your check.
- **A shell command that you approve.** A mission has no shell tool unless its manifest lists one and gives it a gate. A shell command can read or change any file your account can, and the harness cannot check it. Every one waits for your approval.
- **An operation that you set to Allowed.** A `gate:allow` in a manifest lets that operation run with no approval. The harness does not check whether the operation really only reads: the `read` mark of a tool is set by whoever wrote the tool, or by you for an MCP server. A manifest from before version 0.2.10 is converted with `gate:allow` for each operation marked `read`, so the operations that ran with no approval before still do.
- **A skill.** A skill is text that the model reads and follows. A skill that you add, from a file or by hand, can tell the model to use any operation that the mission may use, and its files may hold scripts. The harness checks the front matter of a skill of the library and refuses a key such as `hooks`. It does not check the front matter of a mission's own skills, also when they came with a shared mission. Read a skill before you add it.
- **Your own tools and triggers.** Code in the `library/tools/` and `library/triggers/` folders runs inside the harness with the harness's own access. The harness does not isolate it.
- **A command server that you connect.** An MCP server that runs as a command is a program on your computer. It runs with the access of your own account, and the path rules of the missions do not apply to it. The harness gives it only its own variables and `PATH`, `HOME` and `USER`, but it can read and change every file that you can.
- **An address server that you connect.** An MCP server reached by an address receives what the model sends to its tools. That can include text from your files, your messages and your memory. What it does with it is up to its owner.
- **The text of an MCP server.** The names, descriptions and answers of a server reach the model, and a server can write them to mislead the model. The harness shows them as text and never follows them itself. For an operation set to Ask, the approval request for each call is your check.
- **Mail.** The text of a mail comes from other people and can try to mislead the model. The Gmail tool marks it as data from a mail, and the trigger for new mail does the same in the input of a run. This lowers the risk and does not remove it. Keep `send`, `trash` and the other changes of the mailbox on Ask.
- **Calendar events.** An invitation is text from other people: anyone who knows your address can put an event with any title, description and place in your calendar. The Google Calendar tool and its two triggers mark this text as data from a calendar. This lowers the risk and does not remove it. An event with attendees can make Google send mail from your account, to addresses that the model chose. The tool sends no mail unless the mission asks for it, and the approval request says whether Google will send mail and to whom. Keep `create_event`, `update_event`, `delete_event` and `respond` on Ask.
- **The reach of the Drive access.** Google has no access that covers only some folders of a Drive and also lets an app read and change the files that are already there. The token of an account with Google Drive on reaches every file of that Drive, and the shared drives the account belongs to. The folder limit is kept by this agent, in its own code, on every call. Anyone who can use the token outside the agent, such as someone who can read your Keychain, is not limited by it.
- **Folders that move.** The agent reads the file itself from Google on each call, and keeps the folders above it in memory for 60 seconds. When someone moves a folder out of a folder that a mission has, the mission can still reach it for up to 60 seconds. A move done by the tool itself is seen at once. Also, the time that an answer takes can differ between a file outside the mission's folders and a file that does not exist.
- **Files.** File names and file text can be written by anyone who can write in a folder: a shared folder, or a file that someone shared with you and that you moved in. The Google Drive tool and its trigger mark this text as data from a file. This lowers the risk and does not remove it. `share` gives a person access in Google Drive, outside this agent, until someone removes it there. Keep `share` on Ask, and keep the other changes on Ask unless you trust the mission with the folder.
- **Your Google Cloud project.** The sign-in uses an OAuth client in your own project. Whoever can use that project can see its settings, and the client id is in the file of the account. Google does not treat the client secret of a Desktop app client as a secret, but the harness keeps it in the Keychain. With real-time push, the topic and the subscription in your project receive the ids of new mails, not their text.
- **Posts.** Posts and profiles on X are written by anyone. The X posts tool and its two triggers mark this text as data from X. This lowers the risk and does not remove it. Keep `post`, `reply`, `like` and `repost` on Ask: each is public at once.
- **The cost at X.** The spending limit is an estimate that the agent computes from its own counts and the price table on the page of the account. X sets the prices, may count differently, and bills your developer app. The developer console of X has the real amount. The developer console of X also has a spending limit per billing cycle, which X itself enforces: set it too.
- **Your X developer app.** Whoever can use your X developer account can see the settings of the app and its client id, and can create new secrets for it.
- **Automatic login.** With automatic login, the disk is not encrypted and the session is open to anyone at the computer. The `check` command says so, and the choice is yours.
- **The services that the agent uses.** The Claude Agent SDK, the model, Telegram, Google and every outside system have their own security. Report a problem in one of them to its owner.

## No warranty

The software comes as it is, with no warranty of any kind. See [LICENSE](LICENSE). You decide what the agent may do, and you carry the risk and the cost of what it does.

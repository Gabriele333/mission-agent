# Update

An update replaces the program. Your agent's root folder stays, and your secrets stay in the Keychain.

The harness never updates itself. An update is new code with access to your credentials and tools, so you start it.

## How you learn about a release

Once a day the running harness asks the repository for its release tags. When a newer release exists, it tells you in the chat, once. The check sends nothing about you.

The dashboard shows the same in its Version part: the installed version, the newest release, when it was checked, and the notes of a newer release. "Check for updates" checks now.

## Run the update

There are two ways. Both do the same steps.

On the dashboard, press "Install version X". A progress page opens. It shows each step, what the update printed, and the result. When the update is finished, it links to the dashboard of the new version, and opens it in the same tab after a few seconds.

In a terminal:

```
mission-agent update --root ~/agents/ada
```

The update does these steps:

1. It looks for a newer release, and shows its version and its notes. With `--version`, it installs that release, which must be newer.
2. It asks you to confirm. With `--yes` it does not ask.
3. It gets the release, builds it in `~/.mission-agent/app.installing`, and tests it. The agent keeps running meanwhile. If a step fails, it removes the build and stops. Nothing was changed.
4. It stops the harness, when it runs as the service.
5. It copies the root folder to `backups/update/<old version>-<date>/` inside it. It keeps the last 2 copies.
6. It renames the old program to `~/.mission-agent/app.previous`, and puts the new one in `~/.mission-agent/app`.
7. It starts the harness, and checks that it answers with the new version.
8. If step 6 or 7 fails, it goes back. It renames the old program back, puts the copy of the root folder back when the new harness had started, starts the harness and checks that the old version answers.

If going back fails too, the update says to run `mission-agent repair`. The dashboard's progress page then shows a Repair button. See [Repair](#repair).

Keep the copies private: they hold the memory and the conversations of your missions.

The update refuses in four cases, and changes nothing. The dashboard's button is refused in the same cases, and says why.

- The program is a development copy, not an installed release. Update it with git.
- A harness for the root folder runs in a terminal. Stop it with Ctrl+C first.
- Another agent on this computer runs the same program as a service. Remove that service first, run the update for each agent, and install the services again.
- The installed program fails its own tests. Run `mission-agent repair` first.

Without the service, the update builds and tests the new program, and swaps it in. You then start the harness yourself.

What git and npm printed is in `~/.mission-agent/maintenance.log`.

## From version 0.1.x

Versions 0.1.x have no maintenance program. Their `update` command installs version 0.2.0 or later in the old way. The new harness then writes the maintenance program and the new command at its first start. From then on, `update` and `repair` go to the maintenance program.

## From version 0.2.0

Version 0.2.1 changes how the agent writes to you on Telegram. It no longer uses one thread for each mission. It writes in one chat, and a message from a mission other than the general mission starts with the mission's name. Each mission has its own command, such as `/inbox_curator`, and the bot's menu lists them. See [Telegram](configure.md#telegram).

Nothing in your root folder changes. The threads that the earlier version created stay in Telegram with their messages, and the harness deletes none of them. After the update, the agent sends you one message that explains this. It writes where you last wrote, so you can go on in an old thread or leave it. You can turn off Threaded Mode for the bot in BotFather, but you do not need to.

## From version 0.2.1

Version 0.2.2 makes the chat faster. A new system mission, the chat mission, is your first contact. It answers simple messages itself on a fast model, and hands the others over to the mission that fits. The general mission is now called the general agent, shown as `agent`. Its command `/general` is now `/agent`, and `/chat` goes back to the chat mission. See [Telegram](configure.md#telegram).

Your messages go to the current mission, which a pinned line in Telegram shows. After the update, the current mission is the chat mission. When another mission is current and a message looks like it belongs elsewhere, the agent offers to switch, with two buttons.

Nothing moves on disk. The general agent keeps its id, its folder, its manifest file, its memory and its session. The harness creates the folder `missions/sys-chat/` at the first start. The chat mission's manifest is part of the program and has no file. You do not need to do anything.

## From version 0.2.2

Version 0.2.3 makes the chat faster in two ways.

- On Telegram, a long answer shows while the mission writes it. The final message replaces the preview. A short answer comes in one piece, as before.
- The harness keeps one process started for the chat mission, so its next answer skips the start of a process. This holds one more process in memory, about 250 MB. To turn it off, add `keep_chat_process_ready: false` to `agent.yaml`. See [Configure](configure.md#by-hand).

Nothing in your root folder changes. You do not need to do anything.

## From version 0.2.3

Version 0.2.4 replaces the setup page with the Settings page. It has a side bar with four sections, Missions, Integrations, Cost center and Audit, and a group named Admin with four pages: Agent, Models and limits, Computer and Version. Open it with `mission-agent settings`. The command `mission-agent setup` and the old address `/setup` still work, and lead to the Settings page. The dashboard links each of its parts to the matching section. See [The Settings page](configure.md#the-settings-page).

In the Missions section you can add, edit, freeze, archive, share and transfer a mission. A mission has a new status, `archived`. An archived mission runs nothing and has no command until you restore it.

The harness changes the database at the first start. It adds the model, the trigger and the timing to each new run, and three new tables: the model calls of the scope check, the approval record and the record of changes. A run written before version 0.2.4 has no model, and the Cost center shows it as "model not recorded". The scope check is now counted in the cost per day limit. You do not need to do anything.

To go back to version 0.2.3, use the copy of the root folder that the update made. Version 0.2.3 cannot open the changed database. It stops with "The database has schema version 2, which is newer than this program supports (1)." It also refuses a manifest with `status: archived`. See [Go back to the old version](#go-back-to-the-old-version).

## From version 0.2.4

Version 0.2.5 adds two sections to the Settings page, after Missions: Memory and Tools.

- Memory shows core memory and the notes of each mission. You can add, edit, archive, restore, move, download and delete a note, and clear the memory of a mission. See [Memory](configure.md#memory).
- Tools lists every tool. You can add a tool of your own from a folder or from a shared file. Its code runs inside the agent, with the same access as the agent. See [Own tools](tools.md).

The harness now reads a `tools/` folder in the root folder at each start. An agent without one works as before, and the harness does not create it. What you archive in the Settings page goes to a new `archive/` folder in the root folder.

A shared mission file now has format version 2, which can hold the own tools of the mission. The harness still reads the files of version 1 that 0.2.4 wrote. The database does not change. You do not need to do anything.

To go back to version 0.2.4, use the copy of the root folder that the update made, or keep the root folder as it is. Version 0.2.4 does not read `tools/` or `archive/`. A mission that lists an own tool does not load there, and its error says that the tool does not exist. Version 0.2.4 refuses a shared mission file of version 2.

## From version 0.2.5

Version 0.2.6 lets you connect an MCP server in Integrations, in the Settings page: a program on this computer, or a server at an address. Its tools become tools that a mission can list. Each call asks for your approval until you mark the tool as read. See [MCP servers](configure.md#mcp-servers).

A connection is a file in a new folder, `mcp-servers/`, in the root folder. The harness creates the folder only for the first connection. An agent without it works as before. The database does not change. You do not need to do anything.

To go back to version 0.2.5, use the copy of the root folder that the update made, or keep the root folder as it is. Version 0.2.5 does not read `mcp-servers/`. A mission that lists a connected server, such as `tool:mcp_notes`, does not load there, and its error says that the tool does not exist.

## From version 0.2.6

Version 0.2.7 adds three views to the Memory section of the Settings page: a map of what every mission knows, what the model of a mission sees at the start of a run, and a search. The editor of the memory is now the Edit tab. See [Memory](configure.md#memory).

The dashboard now works as one page that stays open:

- The harness keeps the same port from one start to the next. When that port is taken, it takes a free one.
- A page that you open gets a page session in a cookie. The session survives a restart of the harness, so an open page goes on by itself. While the harness does not answer, the page says so and tries again.
- The harness opens the dashboard when it starts and no page of the agent is open. It opens nothing after the start that the update itself makes. To turn this off, set `open_dashboard_at_start: false` in Admin, Agent, or start with `mission-agent start --no-open`.
- A newer dashboard page in the same browser makes the older one stop.

A dashboard tab of version 0.2.6 that is open during the update cannot reach the new harness. It holds the access token of the old start, and the old kind of cookie. Close it once after the update. The progress page opens the new dashboard.

The database gains only rows in its `state` table: the port, the page sessions as hashes, and the time the dashboard was last opened. Its structure does not change. You do not need to do anything.

To go back to version 0.2.6, use the copy of the root folder that the update made, or keep the root folder as it is. When you saved a setting in Admin after the update, `agent.yaml` holds the key `open_dashboard_at_start`, which version 0.2.6 refuses. Remove that line from `agent.yaml`. Version 0.2.6 ignores the new rows in the `state` table.

## From version 0.2.7

Version 0.2.8 changes the lists of the Settings page. Each row has a dot for its state, and a menu of actions at its end. "+ New" adds a row. The page says Delete instead of Remove. See [Missions](configure.md#missions).

A shared mission is now a zip file, `<name>.mission.zip`, of format version 3. You choose which parts go in: the manifest always, and the skills, the memory, the data and the own tools when you tick them. When you add a mission from a file, you choose which of its parts to add. A shared tool is `<name>.tool.zip`, and the memory of a mission is `<name>.memory.zip`. Version 0.2.8 still reads the `.mission.json` and `.tool.json` files of earlier versions. The database does not change. You do not need to do anything.

To go back to version 0.2.7, use the copy of the root folder that the update made, or keep the root folder as it is. Version 0.2.7 does not read a zip file that version 0.2.8 wrote. Share the mission again from version 0.2.7 if you need it there.

## From version 0.2.8

Version 0.2.9 names the folder of each of your missions after the mission, such as `missions/news/`, instead of its id. The id stays in `manifest.yaml`. The system missions keep their folders, such as `missions/sys-general/`. See [Missions](configure.md#missions).

At the first start, the harness moves each mission folder once, with its manifest, memory, skills and data. It moves the archived notes in `archive/memory/` to the new names too. It renames the folder of each mission's conversation in `state/claude/`, so the conversations are kept. The database does not change. You do not need to do anything.

Each mission folder now holds an overview note named after the mission, such as `missions/news/news.md`, and `missions/INDEX.md` links to each one. The harness writes them from the manifests. See [Browse the root folder with a notes app](configure.md#browse-the-root-folder-with-a-notes-app).

From now on, a rename in the Settings page or through the mission admin moves the folder to the new name. A folder that you rename by hand is moved back to the name in its manifest.

To go back to version 0.2.8, use the copy of the root folder that the update made. Version 0.2.8 loads a mission only from a folder named after its id. Without the copy, rename each `missions/<name>/` back to `missions/<id>/` and each `archive/memory/<name>/` back to `archive/memory/<id>/`, with the harness stopped. The id of each mission is in its `manifest.yaml`. The conversation of a mission is then not found, and its next run starts a new one. Its memory and data stay. Version 0.2.8 ignores the overview notes.

## From version 0.2.9

Version 0.2.10 gives each mission one access rule. Each operation of a tool is Off, Ask or Allowed for each mission, and starts Off. Off means it never runs. Ask means each call waits for your approval. Allowed means it runs with no approval. You set the access on the page of a tool, or in the Access tab of a mission. See [Access](configure.md#access).

Your missions keep the access they had. At the first start, the harness converts each manifest once. It adds `format: 2` as a new first line. For each tool that the mission lists, it adds a gate for each operation that had none: `gate:allow` for an operation that only reads, and `gate:require_approval` for one that changes something. These are the decisions that version 0.2.9 made with no gate, so nothing runs that did not run before. The other lines of the file stay as you wrote them, comments included. The version of the manifest does not increase. The record of changes has one row for each converted manifest, from "The harness". A manifest that does not load is converted once you fix it.

The own tools and the connected MCP servers move into a new folder, `library/`, in the root folder. At the first start, the harness moves `tools/` to `library/tools/` and `mcp-servers/` to `library/mcp-servers/`. When a name exists in both places, the one in the old folder stays where it is, and the harness tells you in its log and in the Settings page. Compare the two, then remove or rename the old one. Nothing is overwritten or deleted. `archive/tools/` stays where it is.

The Settings page has a new group, Library, with the pages Tools, MCP servers and Integrations. The old addresses still open the same pages. The Edit tab of a mission no longer holds the tools and the gates. "Edit as text" still shows them.

A shared mission now has format version 4. A mission that you add from a file arrives with every operation off, unless you tick "Give the access the file asks for" for a tool. The harness still reads the files of earlier versions. The database does not change. You do not need to do anything.

To go back to version 0.2.9, use the copy of the root folder that the update made. Version 0.2.9 refuses a manifest with `format: 2`, so no converted mission loads there. It does not look in `library/`, so it finds no own tool and no MCP server.

## From version 0.2.10

Version 0.2.11 adds the skill library, in `library/skills/` in the root folder, and a new page, Library, Skills, in the Settings page. A mission may use a skill of the library only when you switch it on for that mission. Its manifest then lists the skill in a new optional key, `skills`. See [Skills](configure.md#skills).

The core skills, in `core/skills/`, become skills of the library. Before, every mission got them. At the first start, the harness moves each one to `library/skills/`. When a name exists in both places, the one in `core/skills/` stays where it is, and the harness tells you in its log and on the page Skills. Compare the two, then remove or rename the old one. Nothing is overwritten or deleted.

So that your missions keep the skills they had, the harness adds the name of each skill that moved to the `skills` list of every mission that has a `manifest.yaml`, the general agent included. The other lines of the file stay as you wrote them, comments included. The version of the manifest does not increase. The record of changes has one row for each manifest, from "The harness". A manifest that does not load gets the names once you fix it.

The chat mission, the mission admin and self-improve have their manifests in the program, not in a file. These three missions no longer get the core skills. If one of them needs a skill, ask for it to be added to the program, or use the general agent or a mission of your own.

A skill of the library is now called `library:<name>` in a run. A call of `core:<name>` is refused with a message that says where the skill went. A new mission can no longer be named `library`. A mission that has that name already keeps it.

A shared mission now has format version 5, which can hold the skills of the library that the mission uses. When you add a mission from a file, these skills arrive off, unless you tick "Give access" for each. The harness still reads the files of earlier versions. A skill can also be shared alone, as `<name>.skill.zip`. The database does not change. You do not need to do anything.

To go back to version 0.2.10, use the copy of the root folder that the update made. Version 0.2.10 refuses a manifest with the key `skills`, so without the copy no mission with that key loads there. In that case, with the harness stopped, remove the `skills` list from each `manifest.yaml` and move the skills from `library/skills/` back to `core/skills/`. Every mission then gets every core skill again. Version 0.2.10 does not read a shared file of format version 5.

## From version 0.2.11

Version 0.2.12 adds Google accounts, on the page Library, Integrations, in the Settings page. Each account gives the missions a Gmail tool, `tool:gmail_<account>`, and a trigger for new mail, `trigger:gmail.received`. Nothing is on until you connect an account and give a mission access. See [Connect a Google account](configure.md#connect-a-google-account).

An account is a file in a new folder, `library/integrations/google/`, in the root folder. The harness creates the folder only for the first account. Its tokens are in the Keychain. The trigger keeps its position in the database, in the table that already holds the state of the harness, so the database does not change. The manifests and the shared files do not change either. You do not need to do anything.

The Tools list and the Access tab of a mission have a third kind of tool, Integrations. The dashboard lists the new trigger.

To go back to version 0.2.11, use the copy of the root folder that the update made, or keep the root folder as it is. Version 0.2.11 does not read `library/integrations/`. A mission that lists a Gmail tool or the trigger for new mail does not load there, and its error names the tool or the trigger. Remove them from the manifest, or disconnect the account first in version 0.2.12, which removes them for you. The tokens stay in the Keychain until you delete them with `mission-agent secret delete`.

## From version 0.2.12

Version 0.2.13 adds Google Calendar as the second service of a Google account. Each account can give the missions a Calendar tool, `tool:calendar_<account>`, and two triggers, `trigger:calendar.changed` and `trigger:calendar.starting`. Google Calendar is off for every account after the update, and every operation of its tool starts Off for every mission. See [Connect a Google account](configure.md#connect-a-google-account).

To use it, turn on the Google Calendar API in your Google Cloud project, choose the level of Google Calendar in the tab Edit of the account, save, and press "Sign in again". Google must grant the new access before the tool works.

The file of an account can now hold a level for `calendar`. The trigger `trigger:calendar.changed` keeps its position in the database, in the same table as the trigger for new mail, so the database does not change. The manifests and the shared files do not change either. You do not need to do anything.

A mission no longer starts itself with its own write: a mail that it sent or drafted with its Gmail tool does not start it through `trigger:gmail.received`, and an event that it changed with its Calendar tool does not start it through `trigger:calendar.changed`. Other missions still get them.

`mission-agent secret list` and the Credentials card on the page Integrations now also list the Keychain items of the Google accounts, with whether a value is present. The label of the card Google accounts counts only the accounts that are ready.

To go back to version 0.2.12, use the copy of the root folder that the update made. Without it, first set Google Calendar to Off on the page of each account, which removes the Calendar tool and its triggers from your missions. Version 0.2.12 does not load a mission that lists a Calendar tool or trigger. It also refuses an account file that names `calendar`, even with the level `off`, and the account page of version 0.2.13 writes that level each time you save an account. With the harness stopped, remove the entry `"calendar"` from `services` in each file in `library/integrations/google/`, and the comma before it, so that the file stays valid JSON.

## From version 0.2.13

Version 0.2.14 adds Google Drive as the third service of a Google account. Each account can give the missions a Drive tool, `tool:drive_<account>`, and a trigger, `trigger:drive.changed`. Google Drive is off for every account after the update, and every operation of its tool starts Off for every mission. See [Connect a Google account](configure.md#connect-a-google-account).

To use it, turn on the Google Drive API in your Google Cloud project, choose the level of Google Drive in the tab Edit of the account, save, and press "Sign in again". Then add the folders that missions may use, in the card Folders of Google Drive of the same tab. Google's access reaches the whole Drive. The agent keeps each mission to its folders, in its own code.

A mission gets folders in its Access tab. Its manifest then holds the Drive tool in a new form, with `use` and `folders`:

```yaml
tools:
  - use: tool:drive_work
    folders:
      invoices: read
```

The other tools stay plain ids, and a manifest of version 0.2.13 loads as it is. `format` stays 2. The file of an account can now hold a level for `drive` and a list `driveFolders`. The trigger keeps its position in the database, in the same table as the other triggers, so the database does not change.

A shared mission now has format version 6. Its manifest never holds folders, nor a subscription to `trigger:drive.changed`. A mission with a Drive tool arrives with no folder. The harness still reads the files of versions 3 to 5. You do not need to do anything.

To go back to version 0.2.13, use the copy of the root folder that the update made. Version 0.2.13 refuses a manifest with an entry of the form `use` and `folders`, and does not know the Drive tool or its trigger, so such a mission does not load there. Without the copy, first set Google Drive to Off on the page of each account, which removes the Drive tool, its folders and its trigger from your missions. Then, with the harness stopped, remove the entry `"drive"` from `services` and the list `"driveFolders"` from each file in `library/integrations/google/`, with the comma before each, so that the file stays valid JSON. Version 0.2.13 does not read a shared file of format version 6.

## From version 0.2.14

Version 0.2.15 adds X accounts, for posts only. Each account uses a developer app of your own at X, and gives the missions a tool, `tool:x_posts_<account>`, and two triggers, `trigger:x.mention` and `trigger:x.post`. No X account exists after the update, and every operation of the tool starts Off for every mission. See [Connect an X account](configure.md#connect-an-x-account).

X bills your developer app for each call. Each account has a monthly spending limit, 5.00 dollars by default, and an editable price table. The agent counts what it reads and writes, and refuses a call that would pass the limit.

The database does not change. The counts of the spending limit and the positions of the X triggers are rows of the existing `state` table. The manifests and the shared files do not change: a shared mission names the X accounts it uses, and the import asks which account here takes the place of each one, or none.

The return address of the sign-in is the same for Google and X: the root of the local server. Google accounts work as before, and you do not need to do anything for them.

To go back to version 0.2.14, use the copy of the root folder that the update made. Without it, first disconnect each X account on its page, with "Also remove it from these missions", because version 0.2.14 does not load a mission that lists an X tool or trigger. Version 0.2.14 ignores the folder `library/integrations/x/` and the `x_usage` rows of the database.

## From version 0.2.15

Version 0.2.16 changes how the two pages look. It changes no mission, no tool and no access.

The top bar of each page holds a breadcrumb trail, such as "Dashboard / Settings / Library / Tools". The first item opens the Dashboard. The Dashboard is a grid of cards. The first card shows the agent's logo, name, status and version, with the button "Check for updates". Each other card is a summary, and a click opens its section of the Settings page. The full tables of runs, cost, memory, tools and triggers are in those sections.

In the Settings page, Admin is one item at the bottom of the side bar, and its four pages are tabs. Every address of version 0.2.15 still opens its page. The four pages of the Library show their items as a grid of icons. A click on an icon opens the page of the item, which now holds every action that the row menu had. The dot on an icon is green when the item works and a mission uses it, light grey when nothing uses it, dark grey when it is not configured, amber when it waits, and red when it is broken. Explanations moved behind a small "i" button next to a heading or a field. Errors, warnings and states stay visible.

Admin, Agent has a new card, Appearance. There you choose a logo (a PNG, JPEG or WebP image of at most 2 MB), its shape, and the theme: the same as the system, light, or dark. The update creates nothing. The first change creates the folder `appearance/` in the root folder, with `appearance.json` and the logo file. No key is added to `agent.yaml`, and the database does not change.

To go back to version 0.2.15, install it again. It does not read the folder `appearance/`, so you can leave the folder or delete it.

## From version 0.2.16

Version 0.3.0 changes where access is edited and how it is shown. No mission file changes, and no access changes.

The Access tab of a mission is now the only place where access is edited. It shows a tree: Integrations (by integration, account and product), MCP servers, Tools, Built-in tools and Skills. Each tool shows a matrix of features against the levels Read, Write, Send and Delete, with a closed "Each operation" table below it.

The Access tab of a tool, an MCP server, a Google account, an X account and a skill now lists the missions that hold access and offers Revoke and Revoke all. Below the list it offers a link to open a mission's Access tab directly on that item.

Going back to version 0.2.16 needs no change.

## From version 0.3.0

Version 0.3.1 lets the Settings page use the width of a wide window. On a wide window the content column grows, while reading text and form controls keep their widths.

No file of the root folder changes, and going back to version 0.3.0 needs no change.

## From version 0.3.1

Version 0.3.2 adds the card "Address of the pages" in Admin, Computer. It shows the fixed IP address `127.0.0.1` and lets you set the port of the pages while the agent runs. When the stored port is in use at a start, the agent uses another port for that start only and tells you once, instead of replacing the stored port.

Nothing is converted, an agent keeps the port it already has, and going back to version 0.3.1 needs no change.

## From version 0.3.2

Version 0.3.3 changes the pages under Library, Integrations of the Settings page. Each page has one round "i" button at its title. It opens a guide in a panel at the right side of the window, with the detailed steps, such as how to connect a Google account or an X account. The small info buttons of these pages are gone: their texts are in the guides. The page Library, Tools has a guide "How to write an own tool".

Nothing is converted, and going back to version 0.3.2 needs no change.

## Repair

```
mission-agent repair
```

Repair finds what is wrong with the installed program and fixes it. It asks before each fix. With `--yes`, it fixes without a question. It checks these things in order:

1. Node.js 24 or later, git and npm. It cannot fix these. It says how to get them.
2. An update that stopped half way, for example because the computer lost power. It finishes it or undoes it.
3. Folders that a past run left behind.
4. The program. When it does not work, repair puts back the version in `app.previous` if that one works. Otherwise it gets the installed version again, builds it, tests it, and puts it in place. The broken program is removed only after the new one passes.
5. The `mission-agent` command and its link.
6. The maintenance program, which must have the same version as the program.
7. Each service of the program. It installs it again when it is not loaded or its harness does not answer.
8. The data. When a harness still does not start, repair shows the newest copy of the root folder in `backups/update/` and asks whether to put it back. It asks each time, even with `--yes`. Putting it back replaces what changed since the copy.

It ends with "Everything is in order." or a list of what is still wrong.

When the command itself does not work, run the install script again. It builds a new maintenance program when the installed one does not run. See [Install](install.md).

## Go back to the old version

A new version can change the data when it starts, and no command changes it back. The copy of step 5 is the only way back for the data. The old program is in `~/.mission-agent/app.previous` until the next update.

1. Remove the service: `mission-agent service uninstall --root ~/agents/ada`. Or stop the harness with Ctrl+C.
2. Rename the program folders: `~/.mission-agent/app` to `~/.mission-agent/app.broken`, then `~/.mission-agent/app.previous` to `~/.mission-agent/app`.
3. Replace the content of the root folder with the copy, except its `backups/` folder.
4. Run `mission-agent repair`. It removes `app.broken`, and copies the maintenance program of the old version.
5. Start the harness: `mission-agent service install --root ~/agents/ada`, or `mission-agent start --root ~/agents/ada`.
6. Check it: `mission-agent status --root ~/agents/ada`. It must say that the harness is running, and list your missions with no error.

Without `app.previous`, get the old program with the install script: `./install.sh --version <old version> --reinstall`.

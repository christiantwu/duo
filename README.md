# Duo

A self-hosted personal todo list with a built-in MCP endpoint, so AI agents can read and manage
the same list you use. One small Node process, one SQLite file, no build step, no accounts, no
cloud service. It works offline on a phone, has an Android home-screen widget and a Linux status
bar icon, and every change an agent makes is logged under the agent's name and can be undone.

Built for one person's own list on their own machine. There is no multi-user support and no
sign-in: whoever can reach the address can read and change the list, so put it behind a private
network such as [Tailscale](https://tailscale.com), a VPN or an authenticating proxy.

![The Duo design on a laptop](docs/laptop.png)

## Quick start

Needs **Node 24 or newer** — it stores the list in SQLite through Node's own `node:sqlite`, so
there is no database to install and no build step.

```sh
git clone https://github.com/christiantwu/duo.git
cd duo
npm install --omit=dev     # three small runtime packages: MCP SDK, web-push, zod
node src/server.js
```

Open `http://127.0.0.1:8790/`. Pick a design and you are running.

There is a sample list at `/demo/` that never touches the real one — use it to try things out, and
to point tests and agents at while you experiment.

## What is in a task

A stable ref (`T-12`), title, notes, a category (Work, Personal, or others you add), an urgency
group (Now, Soon, Later, Someday), a status (Inbox, Open, Waiting, Done, Dropped), an owner (you or
an agent), an optional due date and "not before" date, the tasks it waits for, and an activity log
of every change with who made it. Any logged change can be undone from the task's activity list.

Two rules live in the server, so they hold for the app and for agents alike:

- A task stays in the Inbox until it has both a category and an urgency.
- A task due today or overdue shows under Now, whatever level it was given.

### Deleting a finished task

A task is normally kept for good: completing or dropping it moves it to Done, where it stays as a
record of the work. A finished task can also be deleted outright — for a duplicate, a test task or
something that should never have been on the list. Open it from the Done list and press
**Delete…**; the confirm step says what goes with it, including any time logged on it (the weekly
totals drop by the same amount) and any link to another task (that task stays; only the link
goes). The task, its history and its time are erased, and its number is retired, never reused.

- **Only a finished task.** The server refuses a delete on anything still on the list, so nothing
  can disappear from the list by accident. There is no bulk "clear out Done".
- **It needs a connection**, unlike every other change: a delete is never queued on a device, so
  it can never be applied to a task that has changed since. The app says so if you try offline.
- **No agent can delete anything.** There is no delete tool, on either endpoint; erasing is the
  owner's own doing.
- **No Undo.** The only way back is the nightly backup, which keeps 30 days (below).

## Designs

Five interchangeable front ends over the same data, in `public/<name>/`: `duo`, `daylight`,
`board`, `focus` and `ledger`. The home page is a chooser; once one is chosen the home address
opens it, and `/?pick` brings the chooser back. Shared logic is in `public/shared/`.

The app takes its name from `duo`, the design it ships with, which the chooser lists as
**Standard**. The folder and URL stay `duo`, so saved design choices and installed icons keep
working.

<p align="center">
  <img src="docs/phone-focus.png" alt="The Focus tab on a phone" width="300">
  <img src="docs/phone-list.png" alt="The List tab on a phone" width="300">
</p>

`duo` (Standard) is the one that is actively developed: it combines Daylight's layout with the Focus card in
the Focus look, and loads `daylight/style.css` and then its own, so layout changes to Daylight
reach it too. How it behaves, and why:

- **Laptop layout.** From 1000px wide the next-task card is pinned on the left and the tabs change
  only the right-hand pane, so there is no Focus tab there and nothing shifts between tabs.
- **Adding.** The add bar always shows where the new task will go: a category chip and a group
  chip (Now, Soon, Later, Someday or Inbox), both remembered from last time. Enter or + adds it
  there. The Inbox is a deliberate choice, never an accident.
- **Ticking.** A tick is saved at once, but the row stays in place, shown ticked, until you have
  paused for a moment; then ticked rows leave together with one Undo. Tapping a ticked row again
  takes the tick back. The list therefore never moves under your finger.
- **Motion** (`public/duo/motion.js`). Changes are animated with the browser's View Transitions:
  tasks glide to their new place, cards resize without stretching, the tab underline slides.
  Three rules keep it safe: only one animation runs at a time (overlapping ones can stall the
  browser, so a second change joins or ends the first); a tap during an animation ends it and is
  passed on to what is under the finger; and if the list was moving under that finger the tap is
  dropped rather than applied to the wrong task. Browsers without View Transitions, and people
  who ask for reduced motion, get the same changes without animation.
- **Redraws** skip any region whose HTML is unchanged, so background refreshes are free.

Duo has five color schemes (Paper, Daylight, Sage, Ember, Night), chosen under Theme in the ⋯ menu
and kept per device in `localStorage` (`todo.theme`). A scheme is one block of CSS variables in
`public/duo/style.css` plus an entry in `public/duo/theme.js`; the browser checks fail if a
scheme's text contrast drops below readable levels.

`node tools/audit.mjs` measures layout shift between tabs, small tap targets and whether each
action animates; `node tools/icons.mjs` rebuilds the app icons from the logo.

## Layout

| Path | Holds |
|---|---|
| `src/store.js` | Schema and every business rule |
| `public/shared/rules.js` | The same rules as the device applies them while offline (checked against the store) |
| `src/server.js` | HTTP server: static files, JSON API, MCP endpoint, live-update stream |
| `src/mcp.js` | The seven agent tools |
| `src/digest.js` | Morning summary notification, run by the 7:00 timer |
| `src/push.js` | Push notifications: delivery, agent-activity batching, wording |
| `src/timers.js` | Forgotten-timer check: nudge at 90 minutes, stop at 8 hours |
| `src/backup.js` | Nightly backup |
| `src/seed.js` | Sample tasks for `/demo/` |
| `public/` | The five designs and their shared code |
| `deploy/` | systemd user units and `install.sh` |
| `test/` | `npm test` — store, API, MCP, sync, digest, backup and the tray icon |
| `tools/e2e.mjs` | Browser checks of all the designs at phone and laptop sizes |
| `tools/offline.mjs` | Browser checks of working with no connection, in Chrome's and Firefox's engines |
| `android/` | The companion Android app that provides the home-screen widgets |
| `public/linux/todo-tray.py` | The status bar icon for a Linux desktop: one Python file, served for download as it is |
| `tools/tray-smoke.sh` | Runs the tray icon for real in a throwaway container and presses its menu |

## Running it

For development, run it straight from the checkout:

```sh
npm install              # including the dev dependency, Playwright, for the browser checks
PORT=8791 TODO_DATA_DIR=/tmp/todo-dev node src/server.js
npm test                 # unit, API, sync, MCP and tray tests; no browser needed
node tools/e2e.mjs       # all five designs, phone and laptop sizes
node tools/offline.mjs   # working with no connection, in both browser engines
```

To keep it running, `deploy/install.sh` installs the committed `HEAD` into `~/srv/todo` and
restarts a systemd **user** service, so it needs no root and starts with your session. It
deliberately installs a copy rather than running from the checkout, so editing the working tree
never changes what is serving your real list.

```sh
cp deploy/todo.env.example ~/.config/todo/todo.env   # then edit it
./deploy/install.sh
systemctl --user enable --now todo.service todo-backup.timer todo-digest.timer
loginctl enable-linger "$USER"      # so it runs when you are not logged in
systemctl --user status todo.service
journalctl --user -u todo.service -f
```

Uncommitted changes are not deployed, and the previous install is kept in `~/srv/todo.previous`.
`sha256sum -c --quiet ~/srv/todo/installed.sha256` confirms the installed copy is untouched.

### Settings

All optional, all environment variables; the service reads them from
`~/.config/todo/todo.env` (see `deploy/todo.env.example`).

| Variable | Default | Means |
|---|---|---|
| `PORT` | `8790` | Port for the app, the API and `/mcp` |
| `HOST` | `127.0.0.1` | Address to listen on. Leave it on loopback unless something else is providing HTTPS and access control |
| `TODO_DATA_DIR` | `~/.local/share/todo` | The database, backups and logs |
| `TODO_TZ` | system zone | Time zone the list's days are counted in |
| `TODO_PUBLIC_URL` | — | The address devices use. Needed for notification links and the Linux tray download |
| `TODO_ALLOWED_HOSTS` | — | Extra hostnames the server will answer to, besides localhost and `*.ts.net` |
| `TODO_SHORTCUT_PORT` | — | Runs a tiny redirect-only listener on this port, so a bare hostname forwards to `TODO_PUBLIC_URL` |
| `TODO_AGENT_PORT` | — | Runs the agent-only endpoint on this port (below) |
| `TODO_AGENT_CATEGORIES` | all | Comma-separated categories the agent-only endpoint may see |
| `TODO_TAILSCALE` | — | Set to `1` and `install.sh` also publishes the service with `tailscale serve` |

## Data and backups

The list is one SQLite file, `$TODO_DATA_DIR/todo.db`. A timer copies it to
`backups/todo-YYYY-MM-DD.db` at 2:30 each night, checks the copy and keeps 30 days. The backups sit
on the same disk as the list, so they protect against mistakes and corruption, not against losing
the machine; copy them elsewhere if that matters to you.

To restore: stop the service, replace `todo.db` with a backup (remove any `todo.db-wal` and
`todo.db-shm` beside it), start the service.

```sh
systemctl --user stop todo.service
cp ~/.local/share/todo/backups/todo-2026-11-25.db ~/.local/share/todo/todo.db
rm -f ~/.local/share/todo/todo.db-wal ~/.local/share/todo/todo.db-shm
systemctl --user start todo.service
```

## Connecting an agent

The MCP endpoint is `/mcp`. Give each agent its own name in the URL; that name is what appears in
the activity log and on every task it touches.

```sh
# Claude Code
claude mcp add-json -s user todo \
  '{"type":"http","url":"http://127.0.0.1:8790/mcp?agent=claude%20(laptop)"}'
```

```sh
# Codex
codex mcp add todo --url 'http://127.0.0.1:8790/mcp?agent=codex'
```

Use `/demo/mcp` instead of `/mcp` to point an agent at the sample list.

The seven tools are `search_tasks`, `get_task`, `add_task`, `update_task`, `add_comment`,
`next_task` and `track_time`. **There is no delete tool.** How agents are expected to use the
list — one task at a time, record what happened, never mark something done to release what waits
on it — is written for them in [AGENTS.md](AGENTS.md). A short version of it is `INSTRUCTIONS` in
`src/mcp.js`, which every agent receives as the MCP server's instructions when it connects.

### The agent-only endpoint

The main address gives full access: the app, the raw API, settings and the sample list. A
less-trusted agent — one running in a container, or on a machine you do not control — should not
get that. Set `TODO_AGENT_PORT` and the service also listens there with **only** the seven MCP
tools over the real list:

- optionally limited to the categories in `TODO_AGENT_CATEGORIES`. When set (for example `Work`)
  the limit is enforced on the server: a limited agent cannot see, change or create tasks in other
  categories, and unsorted Inbox items with no category are hidden from it;
- no web app, no `/api`, no settings, no sample list, no reset;
- an agent cannot record its work under your name;
- every call, including refused ones, is appended to `$TODO_DATA_DIR/logs/agent-requests.jsonl`.

It listens on loopback. Publish it to the agent's machine deliberately, with whatever your private
network provides, and remember that it still has full write access to the categories you allow it.

## The order of the list

Inside each group the order is yours. Drag a task up or down to put it where you want it (with a
mouse, or on a phone by pressing and holding a task first); a line shows where it will land. Drop
it at a place in another group and it takes that place and that group's level. The ⇅ menu on a
task has **Top of …** and **Bottom of …** for the same thing without dragging.

- **Where things go by themselves.** A new task goes to the bottom of its group. So does a task
  moved to another group from a menu, or dropped on a group as a whole.
- **Due tasks stay on top.** Anything due today or overdue, and anything a due task is waiting
  for, sits together at the top of Now. You can reorder those among themselves, but nothing else
  can be put above them.
- **A due date does not move a task up** inside its group before the day arrives. **⋯ → Sort
  by due date…** puts every group back in date order (earliest due date first, then oldest), for
  the category you are looking at. It asks first, because it replaces the order you dragged.
- **On the Focus tab** the tasks under the card can be dragged the same way. That list runs
  through Now and then Soon without headings, so a Soon task dragged up between two Now tasks
  becomes a Now task (and the app says so); dropped on the card itself, a task goes first.
- **Waiting and Blocked** are not yours to order: they stay in date order.
- **Everything else follows.** The Focus card, the Android widget, the status bar icon and an
  agent's `next_task` all take tasks from the top of the list, so they follow your order.
- **Offline.** Dragging works with no connection, including on tasks added offline, and is sent
  with the other changes later. If the same task was moved in two places, the move that reaches
  the server last wins.

How it is kept: each task has a `position`, a number where lower means higher up; `compareTasks`
in `src/store.js` sorts by group, then due-first, then position. Places are spaced 1024 apart so a
task can go between two others without touching either, and are spread out again when a gap runs
out. `PATCH /api/tasks/:id` takes `move: { after, before }` (the task to sit right below, or right
above), alone or with other fields. Moving a task is not written to its history.

## Tasks that wait for other tasks

A task can wait for one or more other tasks ("blocked by"). The link is stored in `task_links`;
whether a task is blocked is worked out from it every time, never stored, so finishing, reopening
or undoing always gives the right answer.

- **Blocked means off the list.** While anything it waits for is unfinished, a task is left out of
  the urgency groups, the Focus card, `next_task`, the widget and the morning summary. Duo lists
  these under a **Blocked** tab (shown only while something is blocked), each naming what it waits
  for. The other four designs list them with the Waiting tasks.
- **It comes back by itself, and says so.** Finishing the last task it waits for puts it back on
  the list. The app shows it in the "Completed" message, devices with "When a blocked task becomes
  ready" turned on get a notification, and the next morning summary names it under "Newly ready".
- **Dropping is different from finishing.** If the task it waits for is dropped, the plan has
  probably changed, so the waiting task goes back to the Inbox for a look (its urgency is cleared).
  Undoing the drop undoes that as well.
- **A due date beats a dependency.** A blocked task that is due today or overdue is shown under
  Now, marked "Blocked by …", and the unfinished task it is waiting for is pulled into Now too,
  marked "Needed for …", ahead of any start date. A dependency can delay a task but never hide a
  deadline.
- **Loops are refused**, with the path named ("T-9 already waits for T-12 (through T-10)").
- **A task that is not on the list yet.** In the "Wait for which task?" pop-up, type its name
  and choose **+ Add “…” as a new task** (or press Enter when nothing matches). It is added in
  the same category and group, takes this task's place in the list, and this task waits for it.
- **Chains.** Several steps in order, each waiting for the one before: type them in the add bar
  separated by ` > ` ("Sign it > Send it > File it"), or use "Next step" in a task's editor. A due
  date given to a chain belongs to its last step. API: `POST /api/chains`.

In the editor, "Waits for" adds and removes links and "Then" shows what is waiting for this task.
Agents set links with `blocked_by` on `add_task` and `update_task`.

## Time tracking

Each task records the time spent on it as entries with a start and an end. Totals are added up
from the entries, never stored, so correcting an entry corrects every total.

- **Your timer** lives on the server, so it can be started on one device and stopped on another and
  keeps running with the app closed. Only one runs at a time; starting another task stops the first.
  A stretch under five seconds is treated as a mis-tap and dropped. Completing or dropping a task
  stops its timer.
- **In Duo:** Start on the Focus card or in a task's editor; a bar above the add box shows the
  running task, the clock and Stop on every tab; totals appear on each task; the editor's Time
  section lists entries and lets you change a length, delete one, or add minutes by hand;
  ⋯ → Time this week sums the last seven days by day, list and task.
- **Agents** log their own time with the `track_time` tool (kept apart from yours) and can start or
  stop your timer when asked.
- **A forgotten timer** (`src/timers.js`, checked once a minute): a notification after 90 minutes,
  and after 8 hours it is stopped at the 8-hour mark and flagged, with a notice in the app until
  you set the real length. Timer reminders are a per-device notification setting.

Not included: estimates, export, rates or billing. The entries hold what those would need.

## Android home-screen widget

A web app cannot put a widget on an Android home screen, so there is a small companion app in
`android/` whose only job is the widgets. There are two:

- **Task list** (about 4×3, resizable): everything under Now and Soon, to scroll. Each row has a
  circle to tick it done and ▶ to start its timer; tapping the title opens the task in the web app.
  The task being timed stays above the list with its clock and a Stop button.
- **Current task** (4×2): the task being timed with a live clock, or else the next task, with
  Stop, Start and Done.

Both have **+**, which opens a small box to type a task. It understands the app's shortcuts:
`#work` for a category and `!now`, `!soon`, `!later`, `!someday` for an urgency. With both, the
task is filed straight away; otherwise it goes to the Inbox.

- **How it works.** It reads `GET /api/widget` (timer, next task, counts, the Now and Soon list,
  category names). Every tap is first written down on the phone and shown at once, then sent
  through `POST /api/sync`, the same route the web app uses for changes made offline, so each
  change has its own id and is applied exactly once. The clock is Android's own counting clock,
  so it ticks without refreshing. A background job refreshes about every 15 minutes (Android's
  minimum), and every tap refreshes at once.
- **Offline.** If the list cannot be reached, the widgets keep the last known list, the change
  stays in a queue on the phone (`Outbox.java`), and the header says "2 changes saved here, to
  send later". A second background job, set only while something is waiting, runs as soon as
  Android reports a connection and retries with growing gaps until the queue is empty. A task
  added offline is known by a stand-in name (`tmp-<change id>`) that the server resolves, so it
  can be ticked or timed before it has a number. Changes carry the time they were made.
  A change the list refuses is dropped and the header says "Not saved:" with the list's reason.
- **Where the code is.** `Core.java` is the one path every tap takes (`apply` writes it down,
  `sync` sends and fetches). `Actions.java` receives the button presses, `ListService.java`
  supplies the rows, `AddActivity.java` is the add box. The logic with no Android in it
  (`WidgetState`, `Outbox`, `QuickAdd`) is tested with `gradle testReleaseUnitTest`.
- **No libraries.** Plain Java against the Android framework.
- **Building.** No APK is shipped here; you build and sign your own, because it has to be built
  with your own address in it and signed with your own key.

  ```sh
  TODO_URL=https://todo.example.ts.net:8790 android/build.sh
  ```

  That runs the tests, builds, signs and copies the result to `public/downloads/todo-widget.apk`,
  which the server then offers at `/widget/` with install steps. It needs Java 17, Gradle and the
  Android SDK, and a signing key at `~/.config/todo/widget-keystore.jks` with its password in
  `widget-signing.properties` beside it. Keep that key: a build signed with a different one will
  not install over the old one. `android/build.sh --demo` builds a copy that talks to the sample
  list, for emulator testing.
- **Updating.** Bump `versionCode` in `android/app/build.gradle`, build, then download and install
  again on the phone.
- **Checked** in the Android 15 emulator: placing the list widget, tick, ▶, Stop, opening a task,
  quick add, dark mode, and with the network off (tick, add, tick the task just added, start a
  timer; all four sent by themselves within seconds of reconnecting). Note that a widget without
  the `ACCESS_NETWORK_STATE` permission crashes when placed on Android 14 or later, because
  background jobs with a network condition need it.

## Linux status bar icon

`public/linux/todo-tray.py` puts the list in the status bar of a Linux desktop. The icon shows
how long the running timer has run (a label beside it, in minutes); its menu shows the task being
timed or the next task, lists Now and Soon (each task opens onto Start timer, Mark done, Open in
Duo), and has Add a task…, Open Duo, a status line, Refresh and Quit. The install page is
`/linux/`, and the server fills your own address into the file as it serves it.

- **One file, nothing to install with pip.** Python 3 with GTK 3 and the AppIndicator library
  (Ayatana, or the older one), which is the tray-icon standard KDE and most desktops show
  natively. GNOME shows it through its "AppIndicator and KStatusNotifierItem Support" extension
  (already on in Ubuntu). A GNOME-only extension was the alternative; this one was chosen because
  it works everywhere and does not break when GNOME is upgraded.
- **How it works.** It reads `GET /api/widget` and uses the ordinary timer and task routes. It
  stays on the live stream (`/api/events`) and refreshes at every change, so a tick made on the
  phone shows within a second or two; a silence longer than the stream's heartbeat means the
  connection died, and it reconnects with growing gaps. Network work never runs on the desktop's
  own thread. The menu is rebuilt only when it would differ, so an open menu is not snatched away.
- **It needs a connection.** Unlike the app and the Android widget it keeps no queue: out of
  reach, the icon greys, the menu says so, and a menu choice changes nothing and says so in a
  notification.
- **Installing.** `python3 todo-tray.py --install` copies the file to `~/.local/share/todo-tray/`,
  writes `~/.config/autostart/todo-tray.desktop` (start at login) and an applications-menu entry,
  says what the desktop still lacks with the exact command for Debian/Ubuntu, Fedora or Arch,
  and starts it. `--uninstall` removes all of that. `--check` and `--status` diagnose without a
  window. Settings, both optional, in `~/.config/todo-tray/config.json`: `url` and `panel`
  (`"light"` for a light status bar). `TODO_URL` in the environment overrides the address.
- **Which Python.** The desktop libraries belong to the system's Python (`/usr/bin/python3`). The
  `python3` a terminal finds first is often another one (pyenv, uv, conda, a virtual environment)
  that cannot see them. So the installer and `--check` try the running Python and then the
  system's, the start-at-login entry names the one that works by its full path, and running the
  file from the wrong Python hands over to the right one. When neither can load the libraries the
  message quotes what Python said, since "install the package" is no help once it is installed.
- **Structure.** Everything above the line "the desktop part" is plain Python with no window
  code: `Client`, `View` (icon, label, and the menu as plain data), quick-add parsing, the
  installer. The `Tray` class below it only draws what `View` says.
- **Testing.** `npm test` runs `test/tray_test.py` against a real server (what is shown in each
  state, every menu choice, refusals, out of reach, the live stream, installing into a temporary
  folder). `tools/tray-smoke.sh` runs the real program in a throwaway Debian container with a
  virtual display, plays the part of the status bar, and clicks the menu, including typing into
  the Add box; it uses the sample list of the running service and resets it.
  `TRAY_SMOKE_BASE=ubuntu:26.04 tools/tray-smoke.sh` runs it on another system. Checked on
  Debian 13 and Ubuntu 26.04, 28 checks each.

## On the phone

The app installs to the home screen as a PWA and works offline. Checked in Firefox for Android
(161) and Chrome.

- **Install in Firefox:** open the app, then ⋮ → **More** → **Add app to Home screen** → Add to
  home screen. The entry is hidden until More is expanded. The icon opens the app full-screen
  without the address bar. (In Chrome it is ⋮ → Add to Home screen → Install.)
- **Notifications in Firefox** need two permissions: Android's "Allow Firefox to send you
  notifications" and the site prompt (choose Always). If the first was declined, Firefox says so
  and offers "Go to settings".
- Testing Firefox in an emulator: install the official x86_64 APK from
  `archive.mozilla.org/pub/fenix/releases/` and start the emulator with `-gpu swangle_indirect`;
  with `swiftshader_indirect` Firefox locks the display up within a minute or two.

## Working offline

The app works with no connection: it opens, shows the list, and takes changes, which it sends by
itself when the server is back in reach.

**Opening offline**

- **The app's files** are kept on the device by the service worker, `public/sw.js`. The server
  serves that file with a first line listing every app file and a version worked out from their
  contents (`shellBuild` in `src/server.js`). A deploy that changes any file changes the version,
  the browser installs the new worker, and it fetches the new files. The app then says "A newer
  version of the app is ready" with a Reload button, or simply reloads if nobody is looking.
  Files load from the device first, so opening the app never waits for the network.
- **The list** is saved on the device each time it loads (`public/shared/offline.js`, in the
  browser's IndexedDB; the real and sample lists are kept apart). Opening the app shows that copy at
  once, then the server's answer. If the server cannot be reached, a strip at the top says
  "Offline" and how many changes are waiting. A task's history is kept from the last time it was
  opened.
- The home address remembers which design the device last used, so it opens offline too.
- The app notices the server is back by itself (the live-update connection reopening, and a retry
  every 20 seconds while the app is in view).

**Changing things offline**

Adding (also with `>` chains and "waits for"), editing, completing, dropping, reopening, notes,
Undo, starting and stopping the timer and adding time all work. Categories, the design choice,
notification settings, correcting an existing time entry and deleting a finished task need a
connection.

- Each change is kept as **the request the server will be sent**, with an id of its own and the
  time it was made, in a queue in the browser's database (`outbox`). What is on screen is always
  the server's last answer with the queue applied on top (`rebuild` in `public/shared/core.js`).
- To show a change at once, the device applies it with its own copy of the rules,
  `public/shared/rules.js`: the Inbox rule, what is blocked, what finishing a task frees, what a
  due task pulls into Now. `test/rules.test.js` runs the same lists and changes through that file
  and through `src/store.js` and requires identical results, so the two cannot drift apart
  unnoticed. The server remains the judge: it is sent the changes, never the device's results.
- A task added offline shows "Not sent yet" and has no T-number until it is sent. Later changes
  in the queue refer to it by a stand-in name the server resolves (`client_refs`).
- **Sending:** `POST /api/sync` takes the queue in order and answers with what became of each
  change plus the whole list. **Each change is applied exactly once:** the server records every
  change id (`client_ops`), so a batch that is sent twice, or a change whose answer was lost,
  changes nothing the second time. Changes sent one at a time while online carry the same kind of
  id (`x-op-id`), for the same reason.
- **Clashes: the most recent change wins.** A queued change says what the device saw before it
  (`base`). If the task still has that value, the change simply applies. If it was changed
  differently elsewhere, the more recent of the two wins, field by field, going by when each was
  made. Two rules sit above the clock: **completing a task always goes through**, and a task
  completed elsewhere is not un-completed by a device that did not know. Whatever loses is
  written to the task's history with its values ("Changed offline … and set aside") and a
  **Use mine after all** button; the app also says so when it syncs. See `Store.setAside`.
- Offline changes are logged **at the time they were made**, not when they arrived, so history,
  completion times and time totals are right.
- **Timers:** a timer started and stopped offline is sent as one finished stretch with its real
  start and end. One still running when the device reconnects keeps running from when it was
  started. A timer started elsewhere in the meantime is the newer one and wins.
- **Notification buttons:** with no connection, Stop and Done on the timer notification are put
  in the same queue by the service worker and sent the next time the app is open with the server
  in reach. Firefox for Android has no background sync, so nothing is sent while the app is closed.
- A change the server refuses when it is finally sent (say, the task was dropped meanwhile) is
  reported in the strip at the top with the reason, and does not hold up the rest.

`node tools/offline.mjs` checks all of this in both browser engines; `test/sync.test.js` checks
the server's side.

## Notifications

Duo can send push notifications to a device (Firefox or Chrome on Android, or a desktop browser):
⋯ menu, Notifications…, "Turn on for this device". Each device chooses what it gets:

- **Morning summary** at 7:00 (`todo-digest.timer`): what is in Now, by category. Skipped when Now,
  waiting-due and the Inbox are all empty.
- **When a blocked task becomes ready**: a task that was waiting for another one has come back
  onto the list, or what it waited for was dropped and it is back in the Inbox. Several at once
  arrive as one notification.
- **While a timer runs**: a notification that stays until the timer stops, showing the task and how
  long it has run, with Stop and Done buttons that act without opening the app (they need the
  server to be in reach). It makes no sound, replaces itself when the timer moves to another task,
  and is cleared by a short "Timer stopped" message. Also the 90-minute nudge and the 8-hour notice.
- **Agent activity**: when an agent adds, changes, comments on or completes something. Changes are
  gathered until the agent has been quiet for 45 seconds (3 minutes at most), so a burst becomes
  one notification. Your own changes never notify.

How it works: standard Web Push. The browser subscribes through its vendor's push service (Google's
for Chrome); `src/push.js` encrypts each message for that device before sending, so the relay
cannot read it. The server's key pair is created on first start in `~/.config/todo/vapid.json`
(private; if it is deleted, every device has to turn notifications on again). Subscriptions live
in the list's database. `public/sw.js` shows the notification and opens the task when tapped.
Only known push services are accepted as delivery addresses. The server needs outbound internet
access to reach them; the phone needs to reach the server only to *open* a notification, not to
receive one.

`node src/digest.js --dry-run` prints the morning notification without sending it.

## Security

**There is no sign-in.** Anyone who can reach the address can read and change the whole list, and
anything that can reach the agent-only port has write access to the categories you allowed. So:

- Keep `HOST` on loopback and put a private network in front of it. With Tailscale,
  `tailscale serve` gives you HTTPS to your own devices and nothing else; `install.sh` does that
  for you when `TODO_TAILSCALE=1`. **Never** use `tailscale funnel` or otherwise put it on the
  public internet.
- The server refuses requests addressed to hostnames it does not know (`TODO_ALLOWED_HOSTS`), and
  refuses writes that come from another website.
- Keep the data directory and `~/.config/todo` to yourself; they hold the list, the push keys and
  the Android signing key.
- If you run `install.sh`, note that it installs a copy on purpose: the service never runs code
  from a working tree that something else might be able to write to.

## Contributing

It is shared in case it is useful, and because the offline-sync and agent-endpoint parts were
worth writing down. It is one person's own list, so pull requests that add accounts, a database
server or a build step are not the direction. Bug reports, portability fixes, and notes on what
broke on your system are welcome.

`npm test` and `node tools/e2e.mjs` should both pass before a change lands.

## Licence

MIT. See [LICENSE](LICENSE).

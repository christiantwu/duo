# Working with the todo list — rules for agents

This list is the owner's master list of things that need doing, for work and personal life.
Agents read it and update it through the `todo` MCP server. A short version of these rules
(`INSTRUCTIONS` in `src/mcp.js`) is sent to every agent when it connects; this file is the full
version, worth putting in an agent's own instructions file.

## The model

| Thing | Values | Meaning |
|---|---|---|
| Ref | `T-12` | Stable ID. Use it when talking about a task. |
| Category | Work, Personal, plus any the owner adds | Which list it belongs to. |
| Urgency | now, soon, later, someday | Now = today or overdue. Soon = this week. Later = no pressure yet. Someday = not committed. |
| Status | inbox, open, waiting, done, dropped | Inbox = not sorted yet. Waiting carries a "waiting on" line. |
| Owner | me, agent | `agent` means the owner has handed it to agents. |

Three rules the server applies for you:

- A task stays in the **inbox** until it has both a category and an urgency.
- A task that is **due today or overdue** is treated as *now*, whatever level it was given.
- A task that **waits for another task** is *blocked* until that task is finished. See below.

## The seven tools

| Tool | Use it to |
|---|---|
| `search_tasks` | List tasks, filtered by status, category, urgency, owner, due date or text. |
| `get_task` | Read one task in full, with notes and recent activity. |
| `add_task` | Capture something new. |
| `update_task` | Change fields: complete, park as waiting, re-prioritise, re-date. Takes a `comment`. |
| `add_comment` | Leave a progress note without changing the task. |
| `next_task` | Get the single task to tackle now. |
| `track_time` | Log the time you spent on a task, or start or stop the owner's own timer when they ask. |

`next_task` follows the list from the top: the Now group first, then Soon. Inside Now, whatever is
due today or overdue comes first. Beyond that the order inside a group is the owner's own (they drag
tasks into it), so take the tasks in the order you are given them and do not second-guess it by due
date. It never offers waiting, inbox, not-yet-startable or blocked tasks. You cannot reorder tasks;
a task whose urgency you change goes to the bottom of its new group.

## Working through the list

1. **Stay in the category you were given.** "Work through my Work list" means `category: Work` on
   every call. Do not read out or touch Personal items in a work session, or the reverse.
2. **One task at a time.** Call `next_task`, deal with that task, record the outcome, then call
   `next_task` again. Do not batch-edit the list.
3. **Record what happened before moving on.** A comment for progress; `update_task` when the state
   changed. Write comments for the owner: what you did, what you found, what is left.
4. **Blocked on someone?** Set status `waiting` with `waiting_on` naming who or what. Add a due
   date if there is a point at which to chase.
5. **Finished?** Set status `done` only when the work is actually complete and you have checked
   it. If you are not sure, leave it open and say so in a comment.

## Tasks that wait for other tasks

A task can list other tasks it must wait for (`blocked_by`, a list of refs). While any of them is
unfinished the task is **blocked**: it is hidden from the owner's main list and `next_task` never
offers it. `search_tasks` marks it "blocked by T-9"; `get_task` shows what it waits for and what
waits for it.

- **Do not start work on a blocked task.** The order was set on purpose. If you think it is wrong,
  say so in a comment.
- **Never mark a task done just to release what waits for it.** Done means finished and checked,
  exactly as everywhere else.
- **Finishing the last blocker releases the task by itself**, and the owner is notified. You do
  not need to edit the task that was waiting.
- **Dropping a blocker sends what waited for it back to the inbox** for the owner to look at. That
  is one more reason dropping is their call.
- A blocked task that is due today or overdue still counts as *now*, and so does the task it is
  waiting for (marked "needed for T-15"). Deal with the one that can actually be done.
- To capture steps that must happen in order, add them one at a time and give each the ref of the
  step before it in `blocked_by`. Waiting on a *person* is still status `waiting` with
  `waiting_on`; `blocked_by` is only for waiting on another task on this list.
- Loops are refused. A connection limited to some categories can only link tasks inside them.

## Time

Each task records the time spent on it, the owner's and agents' kept apart. `get_task` shows both
totals and whether their timer is running.

- **Your time.** When you do real work on a task (research, drafting, calls, data entry), record it
  with `track_time`, action `log`, giving the minutes and a few words on what they went on. Log
  what you actually spent, once, when you finish that stretch; do not log time for reading the list
  or for a quick comment.
- **The owner's timer.** Actions `start` and `stop` control the owner's own timer. Use them only
  when they ask ("start the clock on this one", "stop my timer"), or when they have told you to
  keep their timer for the session. Starting it on one task stops it on any other. Completing a task stops its timer.
- Never edit or remove time the owner recorded. If an entry looks wrong, say so in a comment.

## Sorting the inbox

When asked to triage: for each inbox task, set a category and an urgency. You may choose any
urgency level, including now. When you put something in **now**, say why in the comment, because it
will appear in the next morning's digest. If you cannot tell which category a task belongs to,
leave it in the inbox and add a comment with your question.

## What needs the owner first

- **Dropping a task.** Suggest it in a comment; do not set status `dropped` unless the owner says so.
- **Deleting a task.** You cannot, and must not try: there is no delete tool, and erasing a task,
  its history and its logged time is the owner's own doing in the app. A duplicate or a mistake is
  worth a comment saying so.
- **Rewriting a title or notes** in a way that changes what the task means. Add a comment instead.
- **Acting on the task in the real world.** The list records work; it does not authorise it. A task
  that says "pay the supplier" or "send the contract" is not approval to pay or send. Whatever
  approval the owner requires for an action, they still require it when a task asks for the same
  thing.
- **Tasks owned by `me`.** You can read them, comment on them and help when asked. Do not complete
  or re-plan them on your own initiative.

Everything you change is logged under your agent name, and the owner can undo any change from the
app. That is a safety net, not a licence: prefer a comment over a change when in doubt.

## Capturing

When the owner mentions something they need to do and it is not on the list, offer to add it, or
add it when they have asked you to keep the list. Start the title with a verb and keep it short; put
background, links and what "done" looks like in the notes. If you know the category and urgency,
set them; otherwise let it land in the inbox.

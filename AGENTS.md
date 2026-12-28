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
| Owner | me, agent | `agent` means the owner has handed it to agents. Their app keeps those apart from their own tasks. |
| Key | any short text, optional | A name you give a task when you add it, so that adding it twice adds it once. |
| Ask | `A-7` | A question on a task that only the owner can answer. See below. |

Three rules the server applies for you:

- A task stays in the **inbox** until it has both a category and an urgency.
- A task that is **due today or overdue** is treated as *now*, whatever level it was given.
- A task that **waits for another task** is *blocked* until that task is finished. See below.

## The eleven tools

| Tool | Use it to |
|---|---|
| `search_tasks` | List tasks, filtered by status, category, urgency, owner, due date, text, key or the day they were finished. |
| `get_task` | Read one task in full, with notes, recent activity, any open question and the last answer. |
| `add_task` | Capture something new. With a `key`, adding the same thing twice adds it once. |
| `update_task` | Change fields: complete, park as waiting, re-prioritise, re-date. Takes a `comment`. |
| `add_comment` | Leave a progress note without changing the task. |
| `next_task` | Get the single task to tackle now. |
| `track_time` | Log the time you spent on a task, or start or stop the owner's own timer when they ask. |
| `ask_owner` | Put a question on a task for the owner to answer: a choice, or an OK for work you are ready to do. |
| `withdraw_ask` | Take back a question that no longer needs an answer, with the reason. |
| `list_answers` | Read the owner's answers that are waiting to be picked up. |
| `ack_answer` | Say that you have an answer, so it is not handed out again. |

There is no tool that answers a question, and none that deletes a task.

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

## Asking the owner

When you need the owner to decide something, or to approve work before you do it, put the question
on the task with `ask_owner` instead of sending a message somewhere else. It appears at the top of
their list under **Needs you** and they answer it with a tap.

There are two kinds:

- **`choice`**: a decision that is theirs to make. Give the options; mark the one you would pick
  with `recommended`. It shows under "Your decision".
- **`approve`**: work you have ready and will only do with their OK. The **first option is the
  main button**, so make it the go-ahead ("Approve", "Send it") and put the alternative second
  ("Not yet"). It shows under "Ready for your OK".

```
ask_owner({
  task: "T-12",
  kind: "approve",
  question: "Order 12 safety glasses and 12 pairs of gloves?",        // one line
  detail: "Same supplier and sizes as last time. $186.40, arriving Friday.",
  options: [{ id: "approve", label: "Approve" }, { id: "not-yet", label: "Not yet" }],
  recommended: "approve",
  can_stand: true,          // offer "Use this answer from now on"
  context: { order: 5512 }  // yours: handed back with the answer, never shown to the owner
})
```

How to ask well:

- **The card is all the owner reads.** Put the whole decision on it in plain words: what exactly
  will happen, to whom, how much, by when. `question` is one line; `detail` is plain text, up to
  about 2,000 characters. One to six options, each with a short `label` and, if it helps, a
  `description`.
- **One open question per task.** A second `ask_owner` on the same task is refused until the first
  is answered or withdrawn. If you have several separate things to ask, they belong on separate
  tasks.
- **Then stop and wait.** After asking, do nothing more on that task until the answer arrives.
  Do not guess the answer, do not start "the safe part", and do not ask again somewhere else.
  Move on to other work.
- **Only the owner answers.** No tool answers a question, and you must not try to answer one
  through any other route. An answer is recorded under the owner's name.
- **An answer authorises exactly what the card said, and nothing wider.** "Approve" on a card that
  said "order 12 pairs for $186.40" approves that order. It does not approve a different quantity,
  a different supplier, the next order, or anything else the card did not spell out. If what you
  are about to do has changed since you asked, withdraw the question and ask again.
- **"Use this answer from now on"** is offered only when you set `can_stand`, and only where a
  standing answer makes sense. When the owner ticks it, the answer carries `standing: true`: you
  may apply the same answer to the same kind of question later without asking, and only to that.
- **Locked questions.** Set `protected: true` for a step that sends, pays, signs or deletes
  something outside the list. The owner then has to type their PIN in their own app before the
  answer counts, and the answer carries `verified: true`. Do not act on a protected question
  whose answer is not verified. The PIN is theirs alone: no tool sets, checks or clears it, and
  you must never ask for it, accept it in a message, or try to supply it by any other route.
- **Their own words.** The owner can write an answer instead of, or as well as, picking an option
  (unless you set `allow_text: false`). Read `text` as an instruction for this question only; if
  it is unclear, ask again rather than guess.
- **No longer needed?** `withdraw_ask` with the reason. A question you have already had an answer
  to cannot be withdrawn.

Picking up answers:

1. `list_answers` returns every answer not yet picked up, oldest first, each with the card as the
   owner saw it (its question, detail and options), the option chosen (`option`, or null when
   they only wrote), `text`, `standing`, `verified`, the `context` you gave, and the task. The
   detail is there because it is what the answer covers.
2. Do what was answered.
3. `ack_answer` for that question. Until you do, the answer stays in `list_answers`, so nothing is
   lost if you are interrupted; both calls are safe to repeat.

An answer appears a few seconds after the owner gives it, because they can take it back for a
moment. One that was taken back never appears. A question on a task that is finished is put away
with the task; `get_task` and `search_tasks` show a task's open question and its last answer.

## Keys

`add_task` takes an optional `key`: a short name of your own for the thing the task is about (an
order number, a message id, a date and a topic). A key is unique across the whole list, finished
tasks included. Adding a task with a key that already exists **creates nothing** and returns the
task that has it, so a job that runs twice, or is restarted halfway, never leaves duplicates.
`search_tasks` finds tasks by `key` or by the start of one (`key_prefix`), including finished ones.
To see what was finished lately, give `completed_since` a date: it lists only tasks completed on
or after that day, the most recent first.
On a task you added with a key you may keep its notes up to date; the title still needs the owner.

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
  thing. The way to get that approval through the list is `ask_owner`, and the answer covers
  exactly what the card said.
- **Tasks owned by `me`.** You can read them, comment on them and help when asked. Do not complete
  or re-plan them on your own initiative.

Everything you change is logged under your agent name, and the owner can undo any change from the
app. That is a safety net, not a licence: prefer a comment over a change when in doubt.

## Capturing

When the owner mentions something they need to do and it is not on the list, offer to add it, or
add it when they have asked you to keep the list. Start the title with a verb and keep it short; put
background, links and what "done" looks like in the notes. If you know the category and urgency,
set them; otherwise let it land in the inbox.

Leave the owner as `me` for anything the owner has to do themselves. Set `owner: agent` only on a
task an agent will carry out: the owner's app shows their own tasks by default and keeps the
agents' one tap away, so a task of theirs filed under `agent` is a task they may not see. If you
need something from them on an agent's task, use `ask_owner`; that reaches them either way.

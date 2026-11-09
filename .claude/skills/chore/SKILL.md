---
name: chore
description: Queue small qa-dashboard chores and dispatch them through a visible Herdr OpenCode agent.
---

# Chore workflow

Use this workflow only for small work on `qa-dashboard` itself. Keep it
separate from work on other repositories.

## Intake and queue

- Require the exact chore request and model from the approved OpenCode handoff.
- Use the fixed profile `opencode`. Use the handoff model exactly. The current
  model is `openai/gpt-6-luna`.
- Do not choose a default or substitute another model.
- Create the folder with `scripts/start-chore.sh <slug>`. The script sets the
  immutable, sortable UTC `created_at` value. Do not overwrite a folder.
- Fill `chores/wip/<slug>/chore.yaml` with the request, `profile: opencode`, and
  the exact handoff model. Keep the chore `queued` until the user asks to process
  the queue.
- Keep chore status separate from helper runtime status.

## Process the queue

- Process only when the user asks to work the queue. Start the oldest queued chore
  by `created_at`; break ties by lowercase slug.
- the user may give one explicit priority override for a named chore. Process that
  chore next and consume the override once. Keep other chores in FIFO order.
  Do not skip queue items without this explicit override.
- Drag and drop reorders queued chores through an append-only queue event. Keep
  `created_at` unchanged.
- Dispatch up to three chores in parallel. Set
  `QA_DASHBOARD_MAX_PARALLEL_CHORES` to `1`, `2`, or `3`; the default is `3`.
  Give each chore its own worktree and each agent one chore. Never share a
  worktree or assign a second open chore to one agent.
- A blocked chore does not use a parallel slot or stop another queued chore.
  Its linked agent stays unavailable. Try to resolve blockers from context
  before asking the user.
- Keep later chores queued when capacity is full. Skip an older blocked chore
  only for the user's explicit one-time priority override.
- Use only these chore statuses and transitions:

  ```yaml
  statuses:
    - queued
    - assigned
    - in_progress
    - needs_review
    - changes_requested
    - reviewed
    - blocked
    - review
    - done
    - cancelled
  transitions:
    queued: [assigned, in_progress, blocked, cancelled]
    assigned: [in_progress, blocked, queued, review, cancelled]
    in_progress: [needs_review, blocked, review, queued, cancelled]
    needs_review: [reviewed, changes_requested, in_progress, blocked, cancelled]
    changes_requested: [needs_review, blocked, cancelled]
    reviewed: [done, blocked, cancelled]
    blocked: [queued, in_progress, needs_review, reviewed, review, cancelled]
    review: [in_progress, done, blocked, cancelled]
    done: []
    cancelled: []
  blocked:
    waiting_on: [task-master, user, host]
  ```

- Set `blocked.waiting_on` when status is `blocked`. Clear it when leaving
  `blocked`. Resolve the blocker before returning the chore to `queued`.
- The helper loop path is `queued > in_progress > needs_review > reviewed >
  done`, with `needs_review > changes_requested > needs_review` when a review
  fails. Review has at most two rounds; a third failed review sets `blocked`
  waiting on the task master. Only the author resubmits. Helpers drive it
  with `scripts/helper-next.mjs <agent-name>`; see `agents/worker.md`.
- Pass `--agent <name>` for `needs_review`, `changes_requested`, and
  `reviewed`, and `--reason` for `changes_requested`. The `needs_review` event
  records the submitter; the `changes_requested` event records the reviewer
  and the round. The script refuses review or merge by the submitter.
- An agent never reviews, approves, or merges work it submitted. This applies
  to chores, asks, and tasks.
- A different helper reviews each submission. Branch worktrees use
  `git diff main...chore/<slug>`; baseline worktrees use their worktree diff.
  `helper-next` prints the diff and check commands. The submitter cannot review
  or merge its own work.
- For branch worktrees, helpers commit with
  `scripts/commit-chore.mjs <slug> --agent <name>`. The script commits only to
  `chore/<slug>` and never pushes. The merge queue sets `done` only after checks
  pass on main. Baseline worktrees keep the old patch-merge flow until the user
  approves the one-time baseline commit.
- Never edit a status field by hand. Use `scripts/set-chore-status.mjs` so each
  allowed status change also appends an event. The script holds a per-chore
  lock (`chores/wip/<slug>/.lock`) across the read, check, write, and event
  append. A claim passes `--expect queued`, so when two helpers claim the
  same chore only the first wins and the second gets a clear error.
- Work moves through the pull loop. A helper runs `helper-next` and does the
  action it prints; the task master does not push work to it. A queued chore
  starts within one watcher cycle, so `queued` is the only signal a chore needs.
- There is no `ack` and no delivery step. Agent state and chore state are
  separate; use this table to read them together:

| Agent state (Herdr) | Chore state | What the pull loop does |
|---|---|---|
| idle, interactive-ready, no open work | queued | start the oldest queued chore (one per seat) |
| working | in_progress | nothing; the helper finishes its own chore |
| working | needs_review | another idle helper reviews it |
| idle, done | reviewed | another helper merges it through the lock |
| idle | changes_requested | the author reworks in the same worktree |
| blocked (waiting on a human) | blocked | nothing until the blocker is answered |
- Herdr worker `done` is only an availability signal. An explicit
  `work_completed` event moves a chore to `review`; never map it directly to
  chore `done`.
- Cancel through the status script. Keep the cancelled folder in `chores/wip`.
- Stop active work through the visible Herdr worker, then return the chore to
  `queued` through the status script. Keep the folder and original timestamp.
- Create each chore worktree with `scripts/create-chore-worktree.mjs <slug>`.
  The worktree is outside the main repo and has a `node_modules` symlink. Its
  JSON output reports `mode: branch` when main has a clean committed baseline.
  Until the user approves the one-time baseline commit, it reports
  `mode: baseline` and copies main's staged working-tree baseline.
- Dispatch through `/helper-agent` with:

  ```yaml
  profile: opencode
  model: <exact model from approved OpenCode handoff>
  worker_briefing_path: .claude/skills/chore/agents/worker.md
  task_contract: <task, scope, tools, and output contract>
  chore_folder_path: <existing chore folder>
  worktree_path: <absolute path from chore.yaml>
  ```

- Helpers in worktrees must use `$QA_DASHBOARD_ROOT/scripts/` for progress
  events. Keep one durable event log in the main repo.
- Branch merges use `scripts/merge-queue.mjs [<slug>] --agent <name>`. It holds
  `chores/.merge.lock`, snapshots main, merges reviewed branches in creation
  order, runs `npm run check` and `npm test`, then removes the worktree and
  branch on success. A conflict or failing check aborts the merge and blocks the
  chore on the task master while keeping the branch. The helper-wake watcher
  runs the queue when reviewed branch chores exist and the lock is free.
- Baseline worktrees use `scripts/merge-chore-worktree.mjs <slug> --agent
  <name>`. It applies a clean patch and keeps the worktree unless removal is
  explicitly requested. Do not push or reset. The dashboard stays on main.
- `scripts/bootstrap-baseline-commit.mjs` previews the files for the one-time
  initial commit. Only the user runs it with `--apply` after reviewing the list.

- Follow `.claude/skills/helper-agent/SKILL.md`. Confirm the agent is visible in
  Herdr's read-only agent listing. Return control without waiting. Review the
  result when it is available.
- If Herdr is unavailable, the model cannot start, or visibility is not
  confirmed, report a blocker to the task master. Do not use an invisible
  helper as a fallback.

## Roles and routing (2026-10-28)

- Two masters: the work manager (tracker writer, intake, managed-work items,
  publish) and the task master (chores, asks, task execution, child merges,
  final PR prep). Rules are in `agents/masters.md` and `agents/task-master.md`.
- Routing: a task enters through the tracker via the work manager. A chore or
  an ask enters through the task master chat only. An ask that grows into work
  goes through `needs_human` kind `promote_ask` to the work manager.
- Helpers follow `agents/worker.md`: scope drift rules, branch freshness,
  friction logging. Task statuses are in `agents/tasks.md`.

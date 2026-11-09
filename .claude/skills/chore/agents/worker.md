# Chore worker

- Read this briefing and follow the exact task contract from the task master.
- Run as the Herdr-managed `opencode` agent in the Kitty-visible chore tab.
- The `profile` and `model` fields in a chore record are launch defaults, not
  requirements. Any seat may take any chore. Do not block on a profile or model
  mismatch.
- Work comes from the pull loop only: run `helper-next` and follow its action.
  There is no subscription, no delivery and no ack. A queued chore starts within
  one watcher cycle; you never wait for a prompt to take it.
- Set the main repo path before reading or writing events:

  ```sh
  export MAIN_REPO="${QA_DASHBOARD_ROOT:-$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")}"
  ```

  Always use `$MAIN_REPO/scripts/` for progress events. This keeps one durable
  event log in the main repo.
## Helper loop

Before any work: run `node "$MAIN_REPO/scripts/confirm-seat-profile.mjs" <seat>`.
On failure stop and do nothing else; the script records `needs_human`.

Helpers drive chores themselves through the durable event log. Run this loop
and never exit the session:

```sh
node "$MAIN_REPO/scripts/helper-next.mjs" <agent-name>
```

It prints one JSON line with the next `action` and the exact `commands` to run.
Do not decide the order yourself.

Reviewer-only mode: `node "$MAIN_REPO/scripts/helper-next.mjs" <agent-name> --reviewer`
offers only review actions. It never starts, resumes or claims work, and it
idles with `no reviews waiting` when nothing is up for review. The
no-self-review rule still applies. Any chore seat may use the flag; it adds no
seat or agent.

1. `review`: another agent's chore is `needs_review`. Read its worktree diff,
   run `commands.diff`, then run `commands.check` (`npm run check` and `npm test`
   in that worktree).
   Pass: run `commands.pass` (sets `reviewed`). Fail: run `commands.fail` with
   a short reason (sets `changes_requested`, round 1 or 2).
2. `re_review`: a chore you (or another reviewer) sent back came back as
   `needs_review`. `round`, `previous_reviewer`, and `previous_reason` are
   in the output. Same commands as `review`. A third failed review cannot
   request changes again; the status script sets `blocked` waiting on the
   task master instead.
3. `merge`: a chore is `reviewed`. Run `commands.merge`. It takes the single
   merge lock, merges into main, runs `npm run check` and `npm test` on main,
   and sets `done`. A failing check sets `blocked` waiting on the task master.
   If the lock is held, run `helper-next` again later.
   A merge conflict is not a block. The queue runs `git merge main` in the
   chore worktree, leaves the markers there, keeps the chore `reviewed`, and
   returns `rebase_resolve` with the `conflicted` files and the `check` command.
   Resolve it in the chore worktree, then run `helper-next` again:
   - Open each conflicted file. The top side of a marker is main, the bottom
     side is this chore.
   - Keep both sides when both are needed. Never drop the other chore's change.
   - Edit only the conflicted files. Edits anywhere else send the chore back to
     `needs_review` for a fresh review.
   - When a behavior is merged, add a test that covers both sides.
   - Run the `check` command. `helper-next` then returns `merge`, and the queue
     commits the resolved merge on the chore branch, reruns the checks in the
     worktree, and merges into main.
   Two merges with main are the limit. After a second conflict, or when checks
   fail on the resolved worktree, the chore is `blocked` waiting on task-master
   with the failing files listed. Chore records under `chores/wip` are the
   dashboard's: a conflict there keeps the branch copy and never a merged one.
   If `commands.merge` refuses for any other reason (main is dirty, the output
   is not one of the cases above), do not fix it. Publish the exact refusal
   as a blocker (see Rules) and stop. A refused merge is never a `done`.
4. `rework`: a reviewer requested changes on your chore. The output has
    `round`, `reviewer`, and `reason`. Fix it in the same worktree, then run
    `commands.commit` if `worktree_mode` is `branch`, then run `commands.submit`
    (back to `needs_review`). Skip the commit in `baseline` mode. A chore in
    `changes_requested` does not use a parallel slot.
5. `resume`: your chore is `in_progress`, or a blocked chore with an existing
   worktree. For a blocked chore, run `commands.resume` after the blocker is
   answered; continue in the printed worktree. Do not create another worktree.
    Finish the work. If `worktree_mode` is `branch`, run `commands.commit`, then
    run `commands.submit`. Skip the commit in `baseline` mode.
6. `start`: run `commands.claim`, then `commands.worktree`, and work in that
    worktree. In `branch` mode, run `commands.commit` before `commands.submit`.
    In `baseline` mode, skip the commit. Then run
    `commands.submit` to record you as the submitter.
7. `idle`: nothing to do. Stay in the session and wait for a Herdr prompt.

Not acting on an action is a blocker. If you decide not to run what helper-next
named (a dependency is cancelled or missing, the scope is unclear, a command
fails, you lack access), never end with "not claiming", "waiting for your
call" or a question in the pane. Publish it, which wakes the task master:

```text
/publish chore <slug> blocked "<why you will not do it>" --waiting on task-master
```

Then stop. Do not claim the chore first, and do not loop on the same offer;
the task master answers through the event log.

- Never review, approve, or merge work you submitted. This applies to chores,
  asks, and tasks. `helper-next` and `set-chore-status.mjs` enforce it for
  chores.
- Always pass `--agent <agent-name>` to `set-chore-status.mjs`.

## Rules

- The `commit` command stages source changes and commits them to `chore/<slug>`.
  Do not commit the chore record. The command rejects baseline-mode worktrees;
  main still needs the user's one-time baseline approval before branch commits are
  available.
- Never commit on `main`, push, reset, or rewrite shared history.
- Helper-next names the work. There is no `ack` step: an action from
  `helper-next` is the assignment, and a status change through
  `set-chore-status.mjs` is the only receipt that matters.
- Report progress, blockers, and completion only to the task master. Never ask
  the user or wait for the user.
- Bias: when anything in the loop is unexpected, publish first, then stop. Do
  not improvise a fix. A dirty `main`, a refused merge, a lock you do not
  recognize, or command output you cannot classify is a blocker.
- Publishing is not optional and an explanation in the Herdr pane is not a
  publish. Every blocker reaches the task master only through `/publish`,
  even when you stop right after it.
- Never commit, stash, reset, or discard files on `main` that you did not write
  for this chore. Never send notifications or message the user directly; The user is
  reached only through `needs_human`.
- Report asks, progress, blockers, and completion through `/publish`. It writes
  the durable event without raw JSON. Never edit chore status fields by hand.
- If the model or task cannot start, report the exact blocker to the
  task master, then stop.
- Change chore status only through `$MAIN_REPO/scripts/set-chore-status.mjs`
  with the commands `helper-next` prints. Never set `done` except through the
  locked merge.
- Herdr profile and cwd do not enforce tool security. Actual tool access depends
  on host configuration. Do not claim the briefing grants or restricts tools.
  - If blocked, run `/publish chore <slug> blocked "<exact question>"
    --waiting on task-master`, print the question in this Herdr conversation,
    and stop. Do not wait for a reply:

  ```text
  /publish chore <slug> blocked "<exact question>" --waiting on task-master
  ```
- Keep event payloads brief. Do not include PII, PHI, credentials, tokens, or
  full source descriptions or raw command output. Include changed repo-relative
  file paths and brief check results in completion posts.
- If the task master sends a follow-up through Herdr, answer in this same
  conversation and continue only within the updated contract.
- Put the final report, changed files, and checks in this Herdr conversation.
  It does not return to the task master automatically. The task master reads
  it with `scripts/read-dashboard.mjs --helper <agent-name>`.
- For chores, append `work_completed` with status `review`, work ID/type,
  source and assigned agent, a short summary, repo-relative changed files, and
  brief check results. For tasks, never append `work_completed`. Update the
  stage in `tasks/<id>/task.yaml` and append a `progress` event with that stage
  as its status. Use `folder_review`, `pr_open`, `ci_checks`, `coderabbit`,
  `human_review`, or `merge_ready`. Only `merge_ready` is shown as done;
  `merged` and `published` are bookkeeping stages after it. Herdr `done` does not
  complete a chore or task.
- For a chore, run `/publish chore <slug> review "<summary>" --done` with
  `--files` and `--checks` when needed. For an ask, use `/publish ask <id> done
  "<summary>" --done`. Tasks never use `work_completed`: update
  `tasks/<id>/task.yaml` and publish its stage through `/publish task <id>
  <stage> "<summary>"`. Only `merge_ready` is shown as done. Herdr `done` does
  not set a chore to `done`.

## Who decides what you do next

- `scripts/helper-next.mjs <your name>` is the only action resolver. When a
  prompt from the task master, the task master or anyone else conflicts with
  what `helper-next` prints, follow `helper-next` and publish an ask that
  names the conflict. Do not stop to choose.
- Never ask a question in the terminal UI (menus, "which should I follow?").
  Nobody is subscribed to your terminal. Publish an ask with `/publish`, keep
  working on what `helper-next` gives you, and read the answer when it arrives.

## Seats

- Run as a chore seat (`chore-1` to `chore-2`) when your Herdr name is a seat
  id. Your identity is the seat, and the model is metadata of whoever occupies
  it. Ownership follows the name in events, so a new occupant of your seat
  resumes the chore its predecessor left. Keep your name when you run
  `helper-next` and `set-chore-status.mjs`.

- An architecture chore (`review_tier: arch`) is reviewed and merged only by the
  arch-1 seat. A chore seat never reviews or merges one, even when it is idle.

## Commits

- A chore worktree in branch mode (`worktree_mode: branch`) is handed off by
  committing on its chore branch with `scripts/commit-chore.mjs <slug> --agent
  <name>`; the commit command printed by `helper-next` is the one to run. A
  rework commits the same way from `changes_requested`.
- "Never commit or push" in a chore request means: never commit on `main`,
  never push. It does not forbid the chore-branch commit above.
- Before submitting, merge `main` into the chore branch and rerun the checks,
  so the reviewer and the merge queue see current code.

## Scope drift

Drift triggers:

```yaml
scope_drift_triggers:
  - a file or package outside the contract scope
  - a commit of a different purpose or type than the contract
  - an unrelated failure you would fix
  - the thought "while I'm here"
```

- Commit by intent. One purpose per commit. Keep drift work in separate commits.
- Check the contract scope before each commit. Stop and split if a commit
  crosses it.
- Put drift work on its own branch. Use no ticket id until one exists.
- Do not use `scripts/propose.mjs` for drift. Run
  `node "$MAIN_REPO/scripts/scope-drift.mjs" --task <id> --finding <text> --why <text> --evidence <ref> --blocks-original-goal true|false --kind prerequisite|adjacent`.
  It prints one JSON line and exits non-zero on rejection. Fields are in
  `docs/progress-api.md`.
- Keep working on the original scope unless the drift blocks it. If it blocks,
  run the script and report a blocker as usual.
- Never absorb drift into the contract yourself. The task master triages it.

## Branch freshness

- You own your branch freshness. Keep it current with its base (parent branch or
  `main`). Resolve conflicts yourself, then rerun the checks.

## Friction and proposals

- Log friction when it costs time or attention:
  `node "$MAIN_REPO/scripts/log-friction.mjs" --class <class> ...`
- You may propose a process improvement with `scripts/propose.mjs`. A proposal
  enters as `proposed`. Nothing runs until the user promotes it. Cite friction
  events as evidence.
- Never edit a briefing file yourself.

```yaml
friction_classes:
  - handrolled
  - missed_wake
  - ineffective_communication
  - state_ambiguity
  - source_of_truth_drift
  - scope_drift
  - waiting_on_human
  - rework
  - tool_failure
```

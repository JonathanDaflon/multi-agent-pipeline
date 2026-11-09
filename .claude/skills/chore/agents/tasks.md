# Task process (tracked work that ends in a PR)

Tasks differ from chores. A chore is local work on this repo that another agent
reviews and the master merges by script. A task is work from an external
tracker that ends in a PR to another repo, so it gets CI and human review.
Other agents do not review tasks.

Folder: `tasks/<id>/task.yaml` (git-ignored). The helper fills it, the master
reviews it, the user approves the outward steps listed in Rules.

## Status vocabulary (one list)

```yaml
task_status:
  - queued        # contract approved; waiting for the task master to dispatch
  - working
  - folder_review
  - approved
  - pr_open
  - ci_checks
  - coderabbit    # optional automated review stage; skip if you do not use one
  - human_review
  - merge_ready   # board: done
  - merged        # board keeps merge_ready done state
  - published     # board keeps merge_ready done state
```

- Tasks never use `work_completed`. Each stage change is a `progress` event with
  that stage as its status. Publish it with `/publish task <id> <stage>
  "<summary>"` and mirror it in `tasks/<id>/task.yaml`.
- Task status is derived from its work units (branch plus PR). The task shows
  the least advanced unit.
- Tracker status is separate. Only the work manager writes it.
  `config/status-map.json` maps each local status to the expected
  `tracker_status` and says whether the move is `auto` or needs `approval`.
- Sync states: `in_sync`, `lagging`, `diverged` (becomes a managed-work item),
  `unmapped`.
- Use only this list in `task.yaml`, events, and the board.

A failing stage moves the task back to `working` with a reason.

## Stages

0. **queued** (work manager). After the user approves `tasks/<id>/contract.md`,
   the work manager runs `/publish task <id> queued "contract approved"`. That
   wakes the task master at max priority. The task master hands a helper only
   the contract; the helper publishes `working` when it starts.
1. **working** (helper). Work on the branches in `workspace`, base
   `origin/main`. The helper fills `task.yaml`: notes, checks, drafted PR title
   and body, proof that tests ran.
2. **folder_review** (master). Checks the folder and PR title format. Gaps go
   back to the helper.
3. **approved** (the user). Approves the folder, the push and the draft PR.
   Nothing is pushed before this.
4. **pr_open**. The helper pushes and opens a draft PR.
5. **ci_checks**. The helper watches `gh pr checks <n>` on a slow poll and
   fixes failures. Report `progress` only on a state change.
6. **coderabbit** (optional). Run your automated reviewer, fix valid findings,
   note dismissed ones in the folder.
7. **human_review**. The master drafts the review-request text in
   `tasks/<id>/review-request.md`. The user posts it. Review comments return
   the task to `working`.
8. **merged**. The user merges (or tells the master to). The master records it.
9. **published**. The work manager previews tracker updates; after the user
   approves, it writes them.

## Rules
- Before any work, a Claude task seat runs `scripts/confirm-seat-profile.mjs <seat>`; on failure it stops.
- The user approves outward steps: push, PR creation, posting text to the
  tracker or chat, writing tracker fields, closing a ticket, merge.
- Tracker moves marked `auto` in `config/status-map.json` run without approval
  and are logged.
- A task helper gets only the approved `tasks/<id>/contract.md`: id, repo,
  branch, paraphrased scope, acceptance checks, test commands, PR metadata.
  Never credentials or personal data.
- Keep assignment and progress events to statuses only.
- Do not restructure the helper's branches or commits.

## Roles for tasks

- Work manager: intake, contract, tracker writes, publish. See `work-manager.md`.
- Task master: helper dispatch, review, merges, final PR prep. See
  `task-master.md`.
- Helpers own their branch freshness. See `worker.md`.

# Chore Git flow

## Before branch worktrees

The main repository may start with uncommitted files. Until the user approves the
one-time baseline commit, worktree creation uses the existing detached
worktree with a staged copy of main's tracked and untracked files. Do not commit
from that worktree.

Preview the files:

```sh
node scripts/bootstrap-baseline-commit.mjs
```

Only the user runs the apply form after reviewing the file list:

```sh
node scripts/bootstrap-baseline-commit.mjs --apply
```

The script requires the current branch to be `main`. It does not push.

## Branch worktrees

After main has a clean committed baseline, `scripts/create-chore-worktree.mjs`
creates `chore/<slug>` from `main` with `git worktree add -b`. It does not copy
or stage a baseline. Its JSON output reports `mode: branch`; the older path
reports `mode: baseline`.

The worker commits staged and unstaged source changes with:

```sh
node scripts/commit-chore.mjs <slug> --agent <name>
```

The script checks that the named agent owns the chore and that the path is a
registered worktree on `chore/<slug>`. It refuses main and never pushes. It uses
a conventional commit subject. Claude agents receive the required
`Co-Authored-By` trailer. The chore record remains outside the source commit.

## Review and merge

`helper-next` assigns a reviewer other than the submitter. The reviewer reads
the printed diff command (`git diff main...chore/<slug>`) and runs the printed
check command in the worktree. Only then can the reviewer set `reviewed`.

The single merge queue in `src/flow/merge-queue.mjs` holds `chores/.merge.lock`
and processes reviewed baseline and branch chores by `created_at`. It snapshots
tracked and untracked non-ignored files and
`chores/events.jsonl` to
`~/.local/state/qa-dashboard/snapshots/<timestamp>.tar.gz`. It retains ten
archives. It then merges with `--no-ff`, runs `npm run check` and `npm test` on
main, marks the chore done, and removes the worktree and branch. Baseline
worktrees apply their patch against the recorded baseline tree and commit only
the changed files and chore record. `scripts/merge-chore-worktree.mjs <slug>`
is the user's wrapper for this queue.

If a merge finds uncommitted source changes on `main`, it leaves the chore
in `reviewed`. It records one `merge_waiting` progress event per chore per hour
with reason `main dirty`, then retries on the next cycle. It does not mark the
chore blocked for a dirty tree.

On a conflict or failed check, it runs `git merge --abort`, marks the chore
blocked with `waiting_on: task-master`, and keeps its branch and worktree. If
main already contains a branch merge, a retry skips the duplicate merge. If the
chore is done but cleanup did not finish, the queue retries worktree and branch
cleanup. It does not push. The helper-wake watcher runs the queue for reviewed
branches and pending cleanup when the merge lock is free.

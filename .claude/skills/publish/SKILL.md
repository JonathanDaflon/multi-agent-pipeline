---
name: publish
description: Publish a task, ask, or chore update to the qa-dashboard event log.
---

# Publish an update

Use `/publish` to report an ask, progress, blocker, or completion. Do not write
raw event JSON or send progress directly to another session.

```text
/publish <task|ask|chore> <id> <status> "<summary>"
  [--title "<ask title>"]
  [--waiting on task-master|user|host]
  [--files <repo-relative path> ...]
  [--checks "<check: result>"]
  [--done]
  [--notify|--no-notify]
```

The command calls `scripts/publish.mjs` in `~/Desktop/qa-dashboard` unless
`QA_DASHBOARD_ROOT` points to another checkout. It resolves the publisher from
`HERDR_PANE_ID`; outside Herdr, set `PUBLISH_AGENT` to a stable agent name.

Examples:

```sh
/publish chore chore-slug blocked "Need the expected branch name" --waiting on task-master
/publish task 86bcnr3er folder_review "Folder ready for master review"
/publish ask chore-slug open "Please confirm the merge order" --title "Merge order"
/publish chore chore-slug review "Checks passed" --done
```

For a summary from a file or pipe, use `-` as the summary argument and send the
text on stdin. The command prints the `event_id` after it writes the event.

Rules:

- A blocked update needs `--waiting-on`.
- Blocked updates and asks wake the master by default. Use `--no-notify` only
  when the update must not wake the master.
- Routine progress and completion do not wake the master.
- Chores complete with `--done` and status `review`.
- Tasks never use `--done` or `work_completed`. Publish task stages as progress:
  `working`, `folder_review`, `pr_open`, `ci_checks`, `coderabbit`,
  `human_review`, `merge_ready`, `merged`, or `published`.
- `merge_ready` is the only task stage shown as done. `merged` and `published`
  stay in that done state.
- Keep summaries brief. Do not include PII, PHI, credentials, tokens, or raw
  command output. Use repo-relative paths for `--files`.
- Publish counts and statuses only. Never include ticket text, chat content,
  or personal data in summaries, titles, checks, or file paths.
- The installer copies this skill only to `~/.claude/skills/publish/`. It never
  copies files into `~/.claude-team` and does not use the network.

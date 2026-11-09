---
description: Publish an ask, progress update, blocker, or completion to qa-dashboard.
---

Publish the user's update with the qa-dashboard `/publish` command. Do not
write raw event JSON. Run:

```sh
node "${QA_DASHBOARD_ROOT:-$HOME/Desktop/qa-dashboard}/scripts/publish.mjs" {{args}}
```

Use `--waiting-on` for blocked progress. Blocked updates and asks wake the
master by default. Use `--no-notify` only when the user requests no wake.
Tasks use stage progress events and never `work_completed`; `merge_ready` is
their done state. Keep summaries brief and safe.

Publish counts and statuses only. Never include ticket text, chat content, or
personal data in summaries, titles, checks, or file paths.

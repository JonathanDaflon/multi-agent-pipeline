---
project:
  purpose: "A local dashboard and chore pipeline for coordinating Herdr-managed coding agents."

writing:
  style: "Simple English"
  rules:
    - "Use short, direct instructions."
    - "Avoid filler and narrative prose."
    - "Use YAML for machine instructions."

scope:
  dashboard_chores: "Small work on this repository, run through the chore pipeline."
  other_work: "Keep work on other repositories separate from dashboard chores."

automation:
  briefing: ".claude/skills/chore/agents/masters.md"
---

## Master profiles

- The default master profile is `opencode`. Set it with
  `./bin/qa-dashboard --master-profile=<profile>` or
  `QA_DASHBOARD_MASTER_PROFILE=<profile>`.
- Profiles live in `config/profiles.json`: launch command, environment,
  cost tier and capabilities. Add or remove profiles there.
- Record the selected profile in agent events. Do not infer a Claude profile
  from `CLAUDE_CONFIG_DIR`. If a Claude helper has no explicit profile, show
  `Claude (profile unknown)`.
- Do not set `ANTHROPIC_API_KEY` for subscription-based Claude profiles. The
  launcher warns if it is present.
- Never copy MCP servers, settings, or credentials between Claude config
  directories.
- Event summaries hold statuses and ids only. Never put credentials, tokens,
  or personal data in events.

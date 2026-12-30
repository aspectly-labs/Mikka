# Acceptance lessons

Runners and checkers append verified lessons here with their source and the
resulting action. A lesson records an observed failure mode; it does not create
a second product rule or redefine the owning test's assertions.

Every active entry carries `since`, `holds-while`, and `why_not_code` metadata
per [HANDBOOK.md](../../docs/engineering/HANDBOOK.md#escalation-ladder-and-living-log-freshness)
and is audited by [`skills-audit`](../../.claude/skills/skills-audit/SKILL.md):
retire entries whose `holds-while` condition no longer holds, and escalate any
second recurrence up `structure > lint > rule > style`.

## 2026-11-20 — PR declaration is narrower than acceptance

- **Source:** [#2888](https://github.com/alexj11324/Mikka/issues/2888).
- **`since`:** `2026-11-20`
- **`holds-while`:** Acceptance evidence includes rendered screenshots and human/checker semantic verification alongside deterministic PR declaration parsers.
- **`why_not_code`:** A deterministic parser can validate required declaration fields and artifact presence, but cannot judge whether a linked screenshot visually matches the exact official build or proves the claimed behavior.

The deterministic checker can establish that a declaration names a runtime,
scripted model, revision, fixtures, and evidence. It cannot establish that the
linked screenshot shows the correct official build or that a report proves
the expected behavior. The independent checker verifies those facts. A draft
status and a missing required artifact remain unaccepted.

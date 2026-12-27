# Deep Review Final Report Template

Output contract for Deep mode. Render all required sections — never collapse a Deep review into an unstructured bullet list. Write in the user's conversation language.

## Rendering Rules

1. **Provenance banner first**: `Method: parallel deep-review (<N> reviewers, <M> verifiers)` OR `⚠️ DEGRADED: single-context (<reason>)`. Never omit.
2. **Apply overrides then consolidation**: Apply every verifier override (`severity_override`, `nature_override`, `exposure_override`, `likelihood_override`, `fix_options_override`), then fold `same_root_as` duplicates into the root entry (upgrading root severity/blocks_release to the highest merged entry, counting once in statistics, appending `**Same root**: id (location, issue_type)`).
3. **Order**: `p0` → `p1` → `p2`; within each bucket, follow `SKILL.md` dimension order. Omit empty severity headings; if zero confirmed findings remain, render `## Findings` with `No confirmed findings.` and still render `## Statistics`.
4. **Scope & Legacy split**:
   - `introduced` findings + `exposed_legacy` (`exposure: "triggered"`, `p0`) render in `## Findings` and count toward PR merge gating.
   - All other `exposed_legacy` findings (bystander at any severity, triggered below P0) render ONLY under `## Hand off to owner` with culprit attribution and issue draft — never fixed inline, never in `Safe to fix now`, never blocking merge.
5. **Low-likelihood & Mikka triage**:
   - Render `**Likelihood**` and `**Blocks release**` on every confirmed finding.
   - `low`-likelihood non-blocking findings (`blocks_release: false`) go to `Follow-ups`, not merge prerequisites.
   - Align with `AGENTS.md` triage (`occurrence 1–10 × impact 1–10`): file issues below `5` unless credible security, auth, tenant-isolation, privacy, credential-exposure, data-loss, or irreversible side-effect risk applies (those always fix).
6. **P2 noise cap**: If confirmed P2 > 6, render the top 6 in full (ranking `low` likelihood last) and collapse the rest as one-liners under `More P2`.
7. **Unverified outputs stay outside severity buckets**:
   - `release_checks` → `## Pre-deploy checklist` (excluded from finding counts; `blocks_deploy: true` marked `⚠️` first).
   - `workflow` → `## Process` (objective facts; excluded from P0/P1/P2 counts).

### PR Mode Merge Verdict Decision Table (Main Agent Fills — Never Delegated)

Render `## Merge verdict` only when reviewing a named PR. First match wins:

| Condition | Verdict |
| --- | --- |
| `isDraft: true` | `do not merge yet` (Draft while findings open; mark Ready only after green fixes, then comment `@Mergifyio queue`) |
| `mergeable: "CONFLICTING"` | `do not merge yet` |
| any required check failed | `do not merge yet` |
| in-scope P0 confirmed > 0 | `fix before merge` |
| in-scope P1 confirmed > 0 | `fix before merge` |
| otherwise (P2 only / out-of-scope / clean) | `good to merge` (enqueue via `@Mergifyio queue` once Ready & green) |

## Pre-Send Self-Check
- [ ] Provenance banner + Scope + Background + Execution (with pruned dimensions) present
- [ ] TL;DR, Findings, and Statistics present
- [ ] Every finding in severity buckets carries: issue type, location, blocks release, likelihood, core problem, evidence, fix cost, fix options, needs test
- [ ] Every `exposed_legacy` (except triggered P0) is exclusively under `Hand off to owner`
- [ ] `release_checks` and `workflow` excluded from P0/P1/P2 totals and merge prerequisites
- [ ] `Merge verdict` included iff PR mode

---

```markdown
# Deep Review Report

**Provenance**: Method: parallel deep-review ({N} reviewers, {M} verifiers{, consolidated})
**Scope**: {branch/PR vs origin/main, X files +Y/-Z}
**Background**: {1–2 sentence core of scope summary}
**Execution**: Reviewed [{dimensions}]; pruned: {dim — reason | none}

## TL;DR
{1–2 sentences: X confirmed (P0 a / P1 b / P2 c), Y must-fix in this PR, Z handed off; top risk; single concrete next action.}

## Merge verdict  <!-- PR mode only -->
- **Verdict**: {good to merge | fix before merge | do not merge yet}
- **Basis**: in-scope P0 {a} / P1 {b} / P2 {c} | CI {pass|fail|pending} | draft {yes|no} | mergeable {ok|conflicting} | handed off {h} | pre-deploy checks {r} ({d} blocking deploy)
- **Prerequisites**: #{n} {summary}  <!-- fix before merge only -->
- **Follow-ups**: #{n} {summary}  <!-- P2s + low-likelihood de-escalations -->

## Findings

### P0 ({n})
#### 1. {summary}
- **Issue type**: {issue_type}
- **Location**: `path/to/file.ts:42`
- **Blocks release**: yes
- **Likelihood**: {high | medium | low — precondition chain}
- **Nature**: legacy surfaced by this change (triggered)  <!-- exposed_legacy only -->
- **Existing implementations**: `path/to/existing.ts:10-40`  <!-- reuse dedup only -->
- **Rule source**: {rule_source}  <!-- when present -->
- **Core problem**: {core_problem}
- **Scenario**: {scenario}
- **Evidence**: {verifier file:line evidence}
- **Fix cost**: {low | medium | high}
- **Fix options**:
  - Option A: ...
- **Needs test**: {yes | no}
- **Same root**: {id} (`file:line`, {issue_type})  <!-- merged only -->

### P1 ({n})
...

### P2 ({n})
...

## Hand off to owner ({n})  <!-- omit when empty -->
- **#{n}** `[{severity}]` `[{likelihood}]` {summary} (`file:line`) — Culprit: `{commit}` (@{author}, {date}) | Nature: {triggered <P0 | bystander} | Issue draft: {title + 1-line impact}

## Pre-deploy checklist ({n})  <!-- release_checks; omit when empty -->
- [ ] {⚠️ }**{item}** — {why}

## Process  <!-- workflow findings; omit when empty -->
- {summary} (`{location}`) — suggested: {fix_options[0]}

## Statistics
- Confirmed: {n} ({k} legacy-surfaced) | False positives: {fp} ({os} over-scrutiny) | Need more context: {nc}
- Must-fix this PR: {in-scope P0+P1} | Blocks release: {br} | Handed off: {h} | Deferred low-likelihood: {l}
- By dimension: {dim: count, ...}

## Safe to fix now ({n})  <!-- introduced + can_auto_fix only; omit when empty -->
- **#{n}** `[{issue_type}]` {summary} (`file:line`)

## Needs your input  <!-- need_more_context only; omit when empty -->
- [ ] {summary} — missing: {missing}
```

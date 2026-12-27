# Step 0 — Scoping & Diff Gathering

Establish the exact diff range, exclude bulk noise, verify size tier, and distill a ≤200-word scope summary before dispatching any reviewer.

## 1. Pick the Exact Diff Target

Check in order:

1. **Named PR** (GitHub PR URL or explicit `PR #123` / `pull request 123`; bare `#123` is ambiguous — ask):
   - Diff: `gh pr diff <num>`
   - Metadata: `gh pr view <num> --json title,body,files,baseRefName,headRefName,mergeable,isDraft,reviewDecision,statusCheckRollup`
   - Enables **PR mode** (`Merge verdict` in the final report).
2. **Named commit or range** (explicit SHA or `<a>..<b>`):
   - `git show <sha>` or `git diff <a>..<b>` — ignore worktree state.
3. **Branch + uncommitted work both exist**:
   - Ask whether to review uncommitted work (`git diff HEAD` + untracked files), committed branch work (`git diff <base>...HEAD`), or both (`git diff $(git merge-base <base> HEAD)` + untracked files).
4. **Uncommitted changes on `main`**:
   - `git diff HEAD` plus untracked files from `git ls-files --others --exclude-standard`.
5. **Clean non-default branch**:
   - `git diff <base>...HEAD`.

## 2. Three-Dot Range Hard Rules (Never Review Other People's Commits)

- Always use **three-dot** `git diff <base>...HEAD` (merge-base → HEAD). Two-dot `origin/main..HEAD` pulls unrelated upstream commits in as reverse diffs.
- Keep `<base>` fresh: run `git fetch origin main` and prefer `origin/main...HEAD` so a stale local `main` never drags in rebased commits.
- Sanity-check with **two-dot** `git log --oneline origin/main..HEAD`: every listed commit must belong to this branch. If foreign commits appear, fix the base ref before reviewing.

## 3. Exclude Bulk Noise & Pick Delivery Size

Exclude lockfiles, snapshots, generated artifacts, and ignored overlay directories from stat and diff commands (unless the user explicitly asks to inspect them):

```bash
git diff origin/main...HEAD --stat -- . \
  ':(exclude)pnpm-lock.yaml' ':(exclude)*.snap' ':(exclude)dist/**' ':(exclude).hosted-ui/**'
```

Classify filtered size (including untracked files in uncommitted scopes):

| Tier | Threshold | How `{changes}` Is Passed to Reviewers |
| --- | --- | --- |
| **Small** | ≤ 200 changed lines AND ≤ 5 files | Inline the full diff (plus fenced contents of untracked files) in `{changes}` |
| **Large** | 201–1,500 lines OR > 5 files | Pass the exact shell fetch command(s) + untracked file paths in `{changes}`; each reviewer fetches it directly |
| **Very large** | > 1,500 non-test changed lines | Split into coherent directory/subsystem batches and review per batch |

## 4. Cross-Repo / Hosted-UI Overlay Awareness

Public `Mikka` overlays private `mikka-hosted-ui` read-only into `.hosted-ui/` during official builds. Keep public `Mikka` diffs strictly scoped to tracked `Mikka` files (`git diff` naturally excludes ignored `.hosted-ui/`). When reviewing a paired cross-repo change (both `Mikka` and a separate `mikka-hosted-ui` checkout/PR), pass both diff commands explicitly, prefix finding locations with the repo name (`mikka-hosted-ui/...`), and keep any private-repo internals out of public PR comments.

## 5. Gather Requirement Background (Stop at First Hit)

1. Current conversation requirements / spec / acceptance criteria.
2. Referenced GitHub issue (`gh issue view <num>`).
3. Current branch PR (`gh pr view --json title,body`).
4. Fallback: `git log origin/main..HEAD --oneline`.

## 6. Emit the ≤200-Word Scope Summary

Condense **changed files + stated requirement/acceptance criteria + declared lifespan (permanent vs temporary)** into ≤200 words. Every reviewer and verifier receives this exact `{scope_summary}` as the primary yardstick for requirement deviation.

# One-button release of main

- Date: 2026-12-01 15:00 UTC
- **Status:** Accepted (Alex, 2026-12-01)
- Source: Alex, 2026-12-01, approved a one-button release: a promoter releases current `main` with the current overlay pin to production and Desktop with one dispatch, while `autoProduction` stays `false`.
- Supersedes in part: [Rebuild main HEAD with the current overlay pin](2026-12-01-1200-rebuild-main-with-current-pin.md) (its point 4: a promoter's rebuild may promote without `autoProduction` when it asks to).
- Current procedure: [build and release contract](../../operations/build-source-of-truth.md#one-button-release).

## Why this record exists

Releasing `main` took four hand steps with copied run ids: rebuild, wait for staging, dispatch `pipeline-promote` with that staging run and commit, then dispatch the Desktop release with that promotion's receipt. Each later step checks that a promoter started it. A workflow cannot do those dispatches for the promoter: a dispatch made with a workflow's token runs as `github-actions[bot]` (or as the App's bot), which every promotion check refuses. The workable design carries the promoter's identity through the chain that already runs by itself.

## Decision

1. **The button.** A promoter dispatches the rebuild (decision 2026-12-01-1200) with `release: production`. The build workflow names that run `Release main to production` (its run name, the API's `display_title`); every other rebuild is `Rebuild main`. Main's own workflow file computes the name from a choice input, so the name is the intent.
2. **Production without the switch, for that run only.** When that rebuild's completion stages `main`, the staging run promotes production as if `autoProduction` were `true`, through every same gate: the staged result of this run, the private policy readable at the operations commit, the production `requiredChecks` on the exact commit, the daemon floor, no downgrade, and the private publisher's re-read of the policy on private `main` before every write. The dispatcher and the re-run actor must be promoters in the committed list and in the private policy. A candidate that is not ready yet is held back exactly like an automatic one, and a promoter can still dispatch `pipeline-promote` for that staging run later.
3. **Automation never asks.** The release bot's rebuild only stages whatever it asked for, and so does Mergify's merge. A push or pull request run is never read as intent, whatever its title.
4. **Desktop follows.** The Desktop release already starts by itself from an automatic production promotion. It also accepts a deployment run whose actor and re-run actor are promoters (today: the owner or the merge queue), checked against the private policy the Desktop workflow reads.
5. **One summary.** The deployment run of a one-button release ends with a read-only job that says what staging and production did, what `/mikka/api/version` serves now, and whether Desktop starts next.

## Consequences

- `autoProduction` remains the pause switch for merges. While it is `false`, only a promoter's explicit request (`pipeline-promote` or `release: production`) promotes.
- The release bot's scheduled rebuild after a pin merge passes no input and only stages.
- Public and private halves land as a pair: the private publisher accepts the same intent before any production write.

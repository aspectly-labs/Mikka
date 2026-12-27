# Rebuild main HEAD with the current overlay pin

- Date: 2026-12-01 12:00 UTC
- **Status:** Superseded in part by [2026-12-01-1500-one-button-release-main](2026-12-01-1500-one-button-release-main.md)
- Source: Alex, 2026-12-01: an overlay pin merge, or a release, must not wait for an unrelated public merge; the one-button release builds current `main` with the current pin.
- Current procedure: [build and release contract](../../operations/build-source-of-truth.md#rebuild-main-with-the-current-overlay-pin).

## Why this record exists

A release manifest's UI overlay is fixed when `cloudflare-api-image.yml` builds it: its `push` run reads the reviewed overlay pin at that moment, and staging admits a candidate only when its overlay equals the current pin. After a pin merge, every existing build of `main` is stale, and the only way to get a new one was another public merge. Re-running a build is not a way out: GitHub deletes an earlier attempt's artifacts when a job is re-run, which would erase the release manifest a serving baseline points to.

## Decision

1. **A rebuild is a dispatch of the same build workflow.** A `workflow_dispatch` of `cloudflare-api-image.yml` on `refs/heads/main` with `overlay_sha` empty builds the commit it was dispatched at (main HEAD) with the reviewed overlay pin, through the same jobs, environment and service checks as a `push` run. It refuses to plan unless that commit is still `main` HEAD. A non-empty `overlay_sha` remains the owner's legacy API image publication and builds no release.
2. **Who may start one.** The committed promoters (`config/release-promoters.json`) and the release bot `mikka-aspectly-labs[bot]` (359292689, the operations GitHub App that opens overlay pin PRs), as actor and re-run actor (`scripts/release/rebuild-provenance.mjs`, `rebuildGateExpression()` in the job `if`).
3. **Accepted as provenance only in that shape.** A producer run counts as a CI build of its commit if it is a trusted `push` run, or a `workflow_dispatch` run of that file on `main`, first attempt only, by one of those identities, with its own release manifest. Anything else (another ref or workflow, a re-run attempt, merge automation, `github-actions[bot]`, any other actor) is refused wherever a build is read: service-artifact reuse, candidate selection, staging, promotion and the private publisher.
4. **What follows is unchanged.** A rebuild's completion starts staging exactly as a merge does (the selector still refuses a superseded commit). A promoter's rebuild then follows the private policy's `autoProduction` like a merge; the release bot's rebuild only stages, like a Mergify merge (automation never promotes by itself), and production waits for a promoter's `pipeline-promote`. Required checks are the commit's own `push` CI checks, as before.

## Consequences

- A dispatched `pipeline-stage` (decision 2026-12-01-0900) takes the newest build of the commit that has a release manifest, so after a rebuild it stages the build with the current pin.
- The private publisher applies the same shape before any write; the two halves land as a pair.

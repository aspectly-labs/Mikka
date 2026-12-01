# A promoter's dispatched staging of main is promotable

- Date: 2026-12-01 09:00 UTC
- **Status:** Accepted (Alex, 2026-12-01)
- Source: Alex, 2026-12-01: production promotion accepts a staging run by what it staged (a main commit and that commit's CI build), not by the event that started it.
- Current procedure: [build and release contract](../../operations/build-source-of-truth.md#promote-while-paused-owner-or-agent).

## Why this record exists

`pipeline-promote` accepted only a merge-triggered (`workflow_run`) staging run that is still the latest staging writer. A staging run therefore existed only after a public `main` merge. Three cases waited for an unrelated merge:

- a `pipeline-stage` dispatched on `main` could never be promoted;
- a staging run that failed before any write (for example while observing existing resources) could not be retried, because re-running it erases the receipt the gate reads;
- a release whose only change was outside this repository had nothing to promote.

## Decision

1. **A dispatched `pipeline-stage` stages what the automatic run would.** With `release_run` empty, the selector takes the successful CI build (a `push` run of `cloudflare-api-image.yml` on `main`) of exactly the commit the dispatch ran at, while that commit is still `main` HEAD. If `main` moved on while the run waited in the deployment queue, the run selects nothing (`superseded`); the newer commit's own run stages it. A non-empty `release_run` stays an emergency replay.
2. **Promotion accepts it like a merge-triggered run.** `pipeline-promote` accepts a named staging run that is either merge-triggered or a `workflow_dispatch` on `main` whose actor and re-run actor are both listed promoters, provided its `pipeline` job deployed and uploaded receipts, every step header in that job's log shows `MIKKA_DEPLOYMENT_PHASE: pipeline-stage` (positive proof of the phase, since `pipeline-rollback` runs the same job), it is not a failure rehearsal, the staged build is the latest successful CI build of exactly the commit the run was dispatched at (`pipeline_promotion_stage_not_main_head` otherwise, so a `release_run` replay of any other build is not promotable), and every other gate holds unchanged: passed, verified, not rolled back, still the current staging writer, exact manifest and producer run, required checks, daemon floor, no downgrade. `stage-all` (a `deploy-application` phase) never runs the `pipeline` job, a `pipeline-rollback` carries a rollback summary, and both are refused.
3. **A pre-write failure is retried by a fresh dispatch.** A staging run that failed at a pre-write step (`artifacts`, `existing-resources`) changed nothing, so it neither blocks nor sets the staging baseline (as before). Dispatching `pipeline-stage` again stages the same commit's build and becomes the promotable writer; re-running the failed run is still refused. A failure after a write still requires recovery before any writer.

## Consequences

- The private publisher re-verifies a dispatched staging run with the same rules before any production write; the two halves land as a pair.
- Merge-triggered staging, the promoter lists and the break-glass phases are unchanged.

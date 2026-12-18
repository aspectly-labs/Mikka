# CI duplicate-work baseline

Tracking: [#2984](https://github.com/aspectly-labs/Mikka/issues/2984).
Scope: the public Mikka repository, not private packaging or production.

## Before

Mergify Jobs, Mikka only, all branches, 2026-12-16 21:00 UTC to
2026-12-17 20:53 UTC: 976 executions, 24 h 37 min aggregate job time. Job
time adds parallel workers; it is not elapsed delivery time.

| Sample | Elapsed | Worker time / step |
| --- | ---: | --- |
| [#4378 queue](https://github.com/aspectly-labs/Mikka/actions/runs/50146167583) | 9m 38s | 77m 40s, 27 executed jobs |
| [#4378 main push](https://github.com/aspectly-labs/Mikka/actions/runs/50148201108) | 9m 56s | 53m 40s, 19 executed jobs, including 8 DB shards |
| [#4381 Desktop smoke](https://github.com/aspectly-labs/Mikka/actions/runs/50152826875) | 5m 16s for the job | 2m 05s backend build, 59s isolated Electron acceptance |
| [Queue Node runtime check](https://github.com/aspectly-labs/Mikka/actions/runs/50138450022) | 6m 51s for the job | Last substantive job in a 15m 32s run |

GitHub Actions REST start/completion timestamps; jobs with no real execution
are excluded, wall time starts at workflow creation. The queue and main runs for
#4378 tested the same source tree, `5dfedb8bfcbf86f4674c0faa1899542dedf9ac2c`.
The 53m 40s includes jobs distinct to main; do not report all of that as savings.
This sample is not a fleet-wide percentile or billing statement.

## Change contract

- Keep the protected pre-merge PostgreSQL 17 matrix and failure semantics.
  Never treat an ordinary PR, a cancelled/incomplete run, or a branch name
  alone as prior verification.
- Reuse only proven matching post-merge work, not the push-only checks or
  the exact-main release eligibility. Missing or different proof runs the
  current selection. Dispatch, nightly, and non-queue paths still work.
- Keep actual Electron smoke, isolated database setup, and runtime checks.
  Reuse a backend build only if its full inputs and producing job are trusted;
  on a miss build it normally. Do not transfer untrusted PR output to main.
- Narrow Node coverage only when the existing trusted selector can prove the
  runtime is unaffected. Unknown inputs keep the full run.

After: compare equivalent queue and main runs on real merges, reporting
separately jobs avoided, aggregate worker time, wall time, and every retained
main-only verdict. Until then, no savings claim.

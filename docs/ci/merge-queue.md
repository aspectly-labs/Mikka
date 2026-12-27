# Mergify merge queue

Use this guide as a PR owner to request a queued merge, inspect its candidate
checks, and recover from a queue failure. Issue and release ownership stay with
you; the queue performs the protected merge after you request it.

## The only way to merge

Alex decided on 2026-11-29 that a PR reaches `main` only through this queue
([2026-11-29-1700](../design/decisions/2026-11-29-1700-merge-only-via-mergify-queue.md)).
[Migration PR #3566](https://github.com/aspectly-labs/Mikka/pull/3566) added
the [queue configuration](../../.mergify.yml); the native GitHub queue and GitHub
auto-merge are no longer merge paths. Never merge with the merge button, the
merge API, `gh pr merge`, auto-merge or an agent's merge tool; the rule binds
people, agents and bots alike. A break-glass merge needs Alex's direct approval
recorded in the PR. [`merge-via-queue.yml`](../../.github/workflows/merge-via-queue.yml)
fails each `main` push whose commit is not the merge commit of a PR merged by
`mergify[bot]`, naming the PR and who merged it.

For ownership, review, screenshots, release windows, and post-merge evidence,
see [development workflow § 5](../dev-workflow.md#5-ownership-and-merging).

## Request a merge

1. Finish review and the applicable acceptance for your latest PR head. Keep
   the PR a draft while findings remain open, then mark it Ready.
2. Confirm that the PR targets `main`, has no conflicts, and passes its required
   checks. Inspect the effective GitHub protections as well as CI; the
   configuration file does not change repository settings.
3. Post `@mergifyio queue` on your PR. This is your explicit merge intent; Ready
   status and priority labels alone do not request a merge. The configuration
   has no automatic enqueue rule.
4. Confirm the queue entry and candidate checks in Mergify's queue report. A
   reaction to your comment acknowledges the request; it does not prove entry
   or merge. Inspect the latest report if the PR leaves the queue.
5. Verify the final merged state and merge SHA in GitHub, then follow the
   existing post-merge release and acceptance process.

To withdraw your request before editing the branch, post `@mergifyio dequeue`
and confirm removal. After you fix the cause and verify the latest head, post
`@mergifyio queue` again. Do not push to a Mergify-generated batch branch.

If you have an authenticated Mergify CLI, inspect a PR and repository queue:

```sh
mergify queue show PR_NUMBER --repository aspectly-labs/Mikka
mergify queue status --repository aspectly-labs/Mikka --branch main
```

Replace `PR_NUMBER` with your PR number. Expect the PR's queue state or last
exit reason, and the repository's batches, waiting PRs, and pause state. Compare
the reported head SHA with your latest PR head before acting on old failures.
An unavailable CLI credential is an access result; use the GitHub queue report.

## Required checks and candidate coverage

The `default` queue rule separates admission from merge verification:

| Check | Queue admission | Combined candidate |
| --- | --- | --- |
| `UI policy (strict)` | Success | Success |
| `Production build and browser interactions` | Not required for entry (fast PR gate still reports for branch protection) | Success |
| `Browser tests (before merge)` | Not required for entry (fast stub still reports for branch protection) | Success |
| `CI OK` | Not required for entry | Success |

These conditions select checks from the GitHub Actions App through the
`@github-actions/` qualifier. GitHub branch protections and rulesets remain
additional constraints; this table is the committed queue policy, not a live
inventory of repository requirements. Never remove an effective required check
to make a candidate pass.

Ordinary PRs targeting `main` run the fast PR-tier gates (`Source checks` and
PR screenshot declaration) and defer heavy duplicate lanes (Core unit shards,
Integration, Daemon, Desktop, Analytics, Workspace governance, PostgreSQL
database shards, candidate acceptance, and Node runtime compatibility) to the
queue. An authenticated Mergify batch runs 100% of that selected coverage on the
combined commit before merging.
The aggregate `CI OK` verifies the selected jobs' actual conclusions. A skipped
job is valid only when trusted selection and its event condition exclude it.
The legacy browser check name remains a compatibility gate, not browser proof.

Candidate recognition requires all three properties: the PR author is
`mergify[bot]`, its head repository is this repository, and its head branch
starts with `mergify/merge-queue/`. A branch name alone grants no draft exemption.
The [candidate event guard](../../scripts/ci/merge-candidate-event.mjs) validates
the candidate's immutable base and head SHAs. Native `merge_group` support stays
available for rollback. See the [workflow reference](../../.github/workflows/README.md)
for job ownership and [incremental CI](incremental.md) for trusted selection.

## Priority and batches

The committed configuration sets the following queue behavior:

- `优先级: High` assigns high priority; `优先级: Low` assigns low priority.
  A PR with neither label receives Mergify's medium priority. If both match,
  the first rule, High, wins. Use one priority label to make intent clear.
- A High PR entering the queue can interrupt a lower-priority batch. The
  interrupted PRs run their checks again afterwards. Reserve High for urgent
  changes that justify restarting those checks.
- `max_parallel_checks: 1` runs one active candidate batch at a time so it gets
  the full public-repo GitHub Actions 20-runner concurrency budget instead of
  multiple speculative batches competing for the same runners.
- `batch_size: {min: 1, max: 8}` adapts candidate batches to the backlog.
  `batch_max_wait_time: 3 min` allows concurrent ready PRs to coalesce into a
  single batch of up to eight PRs before testing; it is not a CI timeout or
  promised merge latency.
- `merge_method: merge` preserves normal merge commits for the original PRs.
  A queue-generated candidate does not authorize owner-created batch or
  integration PRs. Each original PR retains its issue, review, and acceptance.

For the underlying semantics, see Mergify's [queue rules](https://docs.mergify.com/merge-queue/rules/)
and [priority rules](https://docs.mergify.com/merge-queue/priority/).

## Diagnose a blocked candidate

Read the latest queue report and failing job logs before requeueing. Check the
candidate SHA and original PR head so a superseded failure does not direct work
on the wrong revision. Distinguish queue wait, runner wait, and job runtime.

For a missing check, compare the published check name and App with the queue
conditions and effective GitHub protections. For a selected job that failed or
was cancelled, fix the responsible code or workflow through a PR and rerun the
affected checks. For a conflict, withdraw the queue request and resolve it on
the original branch. Requeue only after the latest head satisfies its gates.

## Pause and roll back

The migration owner preserves the pre-cutover GitHub protection/ruleset settings
and queue state with the migration evidence. A source revert alone does not
restore those external settings.

1. Pause Mergify through its dashboard or the authenticated CLI, with a reason
   identifying the incident or release window. Confirm that the queue is paused.
2. Record in-flight PRs, candidates, head SHAs, and their check results before
   changing the queue configuration or repository settings.
3. Restoring the native queue needs Alex's direct approval recorded on the
   incident issue. With it, restore the recorded native GitHub queue
   settings and required checks while Mergify remains paused. Keep protected
   merging enabled throughout the handover; do not run two active merge writers.
4. Restore any necessary source configuration through a reviewed revert PR.
   Retain the native `merge_group` triggers and full candidate gates.
5. Have each PR owner request entry on the restored queue and verify its fresh
   candidate checks and final merge SHA. Resume Mergify only after its own
   configuration, protections, and candidate proof are reconciled.

For the service's pause controls, see [Mergify queue pause](https://docs.mergify.com/merge-queue/pause/).
Record the restored settings and a real queued merge on the migration issue;
neither a green old candidate nor a successful settings write proves rollback.

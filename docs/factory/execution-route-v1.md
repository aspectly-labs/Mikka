# Factory execution route v1 (issue #3081) and execution envelope v1 (issue #3087)

Source of truth: `lib/factory/execution-route.ts` (matrix, resolver, receipt
schema) and `lib/factory/execution-view.ts` (shared activity/execution attempt reader). Epic #3076.
Consumers: Factory dispatch, task detail/activity UI, audit reads.

## Execution route contract v1

Every Factory-bound stage run resolves to exactly one execution route before it
is bound, inside the same dispatch transaction as the run freeze and
`bind_run`. The resolved route is frozen on the attempt at
`factory_attempts.output.executionRoute` as its audit receipt.

Worker routes

| routeId | place | executor | driver |
| --- | --- | --- | --- |
| `cloud.claude_code` | `cloud` | `cf_task_machine` | native Claude Code in the Cloudflare Task Machine |
| `cloud.codex` | `cloud` | `cf_task_machine` | native Codex in the Cloudflare Task Machine |
| `device.claude_code` | `device` | `local_daemon` | native Claude Code on the person's registered device |
| `device.codex` | `device` | `local_daemon` | native Codex on the person's registered device |

The selected Worker supplies one harness. The registered device determines
`place` (`local` maps to `device`, `cloud` to `cloud`). The saved receipt
contains `version: 1`, `routeId`, `place`, `executor`, `harness` and
`provider: null`. Provider credentials are part of the model selection.
They cannot select an executor.

An unrecognized device, unsupported harness, injected executor or provider
causes dispatch to fail with `factoryRouteUnavailable` before binding.
Queue admission verifies ownership, placement, model and credential source.
The resolver only validates the run that was admitted.

Bot and New chat share the Eve Foreman and the Factory Blueprint. Foreman
can answer or clarify there. When the Blueprint calls for a Worker, it
dispatches through the same native execution contract on either surface.

## Canonical execution envelope v1

`GET /api/factory/tasks/[taskId]/execution` returns one projection per task —
the session owner's authorized view only (`factoryHumanWorkspaceResponse`,
same as task detail/activity). It is a read-only projection over the task, its attempts, bound runs, devices,
owner-visible threads, candidates, machines and publication records.

Each stage attempt identifies its task, position, stage, candidate and
bound run. `threadId` is the persistent thread that the owner can open.
A missing or inaccessible run yields a null run and thread identifier.
A previously bound run in that state is marked `runUnavailable`.
The view reads the frozen receipt. A missing or invalid receipt yields
`route: null` and no inferred executor, place or harness.

The view also exposes the recorded model, Agent, device, candidate source
SHA, evidence and pull request links, lifecycle timers and compute seconds
when available. A later Worker edit cannot rewrite an earlier receipt.

## Boundaries

- The `execution` envelope is read-only. The Blueprint owns the stage transitions.
- Harness permission contracts (Claude Code bypass permissions, Codex
  approval `never` + danger-full-access) are unchanged and live in their
  adapters, not in this contract.

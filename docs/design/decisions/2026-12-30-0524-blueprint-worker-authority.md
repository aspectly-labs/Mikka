# The Blueprint controls dispatch and the owner controls the execution account

- **Status:** Accepted
- **Date:** 2026-12-30
- **Scope:** Bot, new and existing threads, schedules, human decisions, queue, claim, device and hosted execution

## Decision

A person can ask the Bot to dispatch work or send a first message in New chat to create a separate thread. Both use the Factory. Eve interprets the request at intake. The Blueprint chooses the path, including a direct answer through handoff, a wait for missing input, or delegation. Answering and asking for clarification require neither a coding worker nor a delivery approval.

The reviewed [core definition](../../../lib/factory/core-blueprint.json) supplies the stages, worker assignments, ordered transitions and gates. The [evaluator](../../../lib/factory/blueprint-engine.ts) consumes facts from the host. The host implements permissions, provider calls and durable effects. The [worker authorization check](../../../lib/factory/blueprint-authority.ts) verifies the definition digest, transition evidence, task, attempt, stage and worker against the current request. A retry resumes only the authorized stage. A new candidate needs its own approval. Missing evidence, a changed definition or a stale decision must stop execution. Clients display the same graph and actual visits. A status label cannot authorize a transition.

## Approval and resumption

A blueprint transition that needs a plan binds to the specific document the person reviewed. The authenticated preview and approval use the same run, session and request epoch. The approved, masked text is stored in `factory_spec_approvals.specification` and sent to implementation, review and repair independently of the activity history. Each accepted condition has a stable ID. See [the plan approval contract](../../factory/flow.md#what-a-plan-approval-covers).

An attempt can be pending after a human retry and before the Bot asks a device to run it. A current Worker preference could otherwise replace the original subscription during that interval. Before binding work, the host compares the new source to the most recent binding in the same task, request epoch and stage. A failed or never-started attempt still owns its choice. A different key or subscription aborts the transaction. A local attempt remains on the admitted device. Changing a default or losing the device never moves the attempt. The initial choice of a different role remains independent.

## Identity at each stage

1. Authenticate on the selected server under the [sign-in decision](2026-12-30-0158-sign-in-before-work.md). The human account, the computer and the inference account have distinct authority.
2. Set the foreman's model separately from the work it delegates. Device Eve can answer without any coding CLI. Each assigned execution worker can use a supported harness, model, account and reasoning effort. An explicit worker route wins at its stage. An inheriting worker takes the admitted task selection. Only the first unbound admission may resolve an eligible default. A task can use a different configured reviewer from its implementer.
3. Store the actual choice with the turn or run. An API key ID identifies a key. A subscription connection identifies its provider account and each consumer has a checked binding. Model name, display label, email, availability and list order cannot substitute for identity. A normal refresh can keep a connection. Replacing the key or manually reconnecting creates a new identity. Keep old selections unavailable until the owner chooses again.
4. Recheck the exact source before use, including queued messages, claims, resumption, recovery and retries. A placement change cannot change the payer. For a preference-based provider failure, other allowed models on the same account and harness may be tried. An explicit model stays pinned. Do not carry a provider session, effort or paid options to a different identity without validating them for the new route.
5. At quota exhaustion pause the affected run. Let the owner retry the original source or deliberately choose a compatible paid source for that run. Recheck ownership, current availability, the model and its requested capabilities inside the continuation transaction. Never charge another key or spend credits just because one is available. Delivery, cancellation and duplicate commands must not start another continuation.
6. Keep a review read-only. Resolve a requested repair from the producer of the current candidate. The last visible response can belong to an independently configured reviewer. Verify both the last response and the candidate against the locked task and request before using the producer's account. A change requires the pending owner selection for that exact submission and a new provider session.
7. Reject a missing or changed native credential at admission, claim and device startup. An ambient CLI login cannot supply it. Show the observed model for the original worker attempt, or the recorded model of the Foreman's response. Leave copied or unverified history without a model label.

A removed or deconfigured device leaves its saved choice unavailable. New chat can start a separate thread with an explicitly chosen server model. The submission must identify the unavailable device from the same account, workspace and Bot. Check the choice again inside admission and refuse it if the Bot changed or a local device is present. This exception cannot apply to a Bot message, an existing thread, a retry that changes the request, or a server model ID copied from an older draft. Keep the Bot setting intact.

## Follow-up after completion

A direct reply finishes at handoff. Inspecting files on the user's behalf requires a Worker with a read-only assignment. Its submitted report completes the answer without a candidate, a pull request or a human approval. Retain both the authorized arrival and the exact completion edges. Never reissue a completed grant.

A requested revision before acceptance stays with the producer under the admitted outcome. After acceptance, a new request for work creates a linked task and thread through [fresh intake](../../../lib/factory/foreman-decision.ts). The same fresh admission applies when crossing between read-only inspection and implementation. Keep prior results and charges, and leave earlier grants and approvals behind. An explanation, a retry or a delayed completion cannot reopen the task. See [native conversations](2026-12-30-1919-native-conversations.md).

## Rationale and evidence

Warp documents [ordered routes](https://docs.warp.dev/factories/blueprints/routes/), [per-worker configuration](https://docs.warp.dev/factories/factory-agents/configuration/) and [credentials for harnesses](https://docs.warp.dev/factories/harnesses/authentication/). Mikka requires explicit account changes to preserve consent, billing and session isolation. An ordered list alone would allow a retry to spend against a different source after a preference change.

Verify by changing a route and checking the worker that actually receives the run, then testing a missing grant, a stale approval and two accounts that expose the same model. Revoke the selected account while work waits. No other account may receive that work. Select a new source explicitly, repeat the request and verify one continuation without the prior provider session.

## Earlier decisions

This updates [Agent profiles](2026-11-15-1630-agent-profile-is-a-role.md) and [one Agent per thread](2026-11-17-1800-one-agent-per-thread.md) for per-stage routing. It updates [model order](2026-11-02-1400-model-order-dispatch.md), [quota policy](2026-11-02-1700-preferred-agent.md) and [Agent preferences](2026-11-05-0400-per-agent-model-lists.md) for account changes. Personal subscription ownership and workspace policy still apply.

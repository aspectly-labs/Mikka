# Desktop RPC output contracts

`lib/desktop-rpc/output-schemas.ts` is the producer-owned freeze for actions that may become client contracts. Validation runs before wire encoding; it is a fail-closed drift detector, not a compatibility layer.

## Additive and breaking changes

- Producer schemas use strict objects so accidental implementation fields cannot leak onto the wire.
- An intentional additive output field is backward compatible only when consumers ignore unknown fields. Ship it as an optional schema field, update the schema digest/version evidence in the same change, and do not make browser consumers strict-reject unknown additive fields.
- Removing or renaming a field, changing its type or meaning, tightening a string/number range, or changing error-code semantics is breaking. It requires a new action name or an explicitly versioned payload plus a version-floor decision before rollout.
- `workspace.switchWorkspace` errors carry both localized `error` text and stable machine `code`. Consumers must branch only on `code`; text is display copy. The frozen taxonomy is access denied, account-switch denial, validation failure, governance denial, and generic workspace-operation failure.

## Payload bounds

A frozen list or nested collection must either have a producer-enforced bound in the implementation or expose cursor pagination. Schema-only `.max()` values without implementation enforcement are invalid contracts. Until that evidence exists, a broad unbounded output is not implementation authorization for a browser SDK consumer.

Current known gaps are the unbounded Project list, Artifact version history, Environment lists, Project-resource Environment lists, and environment editor Project/available-repository collections. Do not treat their present shapes as final consumer contracts until pagination, bounds, or a compatibility migration is implemented and tested.

## Canonical discovery and batching

Workspace discovery is currently the authenticated REST surface `GET /api/workspace/switcher`, not an RPC action. Its producer success output is frozen by `@mikka/protocol/workspace-switcher` and validated fail-closed before wire encoding; error bodies are constructed through the same strict error schema. `currentAccountId` is the authenticated account identity. For hosted-consumer compatibility it is always `accounts[0].id`; additional device accounts follow in provider order. New consumers must branch on `currentAccountId`, not infer identity from array position. That protocol subpath is dependency-light schema source, but it is still not the browser SDK artifact: consumers may not treat direct source import as implementation authorization until the generated artifact/provenance/digest boundary exists.

`issues.createTaskOnly` is an admission/create output, not proof of dispatch or execution. Its success output is exactly `{version: 1, taskId, identifier, dispatch: null}`; `dispatch: null` means no run or coordinator event was started. Retrying the same `requestId` and unchanged payload returns the same durable task receipt. Refusals are typed `ActionFailure` values with a frozen machine `error` taxonomy; optional `params`, `requestId`, and `confirmable` are wire metadata, while localized text is not part of this RPC output. Consumers must treat conflict/changed/outcome-unknown/retry codes as admission outcomes, not as ordinary validation errors.

`agents.getThreadChanges` and `agents.getThreadTurnChanges` share one frozen discriminated read-only diff output surface, not a mutable review operation. `state: "none"` means the current run chain has no usable checkpoint diff or the parsed diff has no files; `state: "tooLarge"` means the checkpoint is unavailable or its gzipped unified diff cannot be decompressed within the producer's 8 MiB text limit; `state: "ready"` carries a non-empty parsed file list in producer diff order. File rows preserve binary status, rename `previousPath`, additions/deletions, ordered line/unchanged blocks, and optional `url`; `url` is present only when a published HTTPS pull-request URL exists and is a link to that pull request's files anchor, not proof that file content is hosted remotely. Consumers must not synthesize missing file content for binary or `tooLarge` cases. This freeze covers shape and compatibility semantics; independent count bounds/cursor policy for parsed diff collections remains part of the open payload-bounds gate.

`agents.getThreadCommands` is an owner-only coding-thread command-catalogue read, not proof that any command can be executed. Its success shape is exactly `{harness, commands, discovering, terminalSlashCommands}`. `commands` reuses the ACP-shaped producer catalogue fields without normalization: host commands win duplicates, runtime discoveries are capped at 500 before merge, and the current fixed coding host catalogue can add at most 9 commands, so the frozen output cap is 509. `terminalSlashCommands` remains capped at the producer's 200-entry runtime catalogue bound. `discovering` only means the active harness has not yet reported a catalogue; it does not mean commands are absent or executable. Authorization failures remain transport `ActionFailure` codes rather than a success payload. This freeze does not authorize browser SDK/chat/runtime implementation.

`desktop.readBatch` is client-visible transport infrastructure, not a domain read. Its outer item envelope is frozen. Output items are positional: exactly one output item is returned for each validated input call, in the same order, with no dropping or reordering. Each item result remains owned by the original action's output schema; consumers must not infer domain shape from the batch envelope itself.

`agents.sendIssueThreadReply` is a human composer admission/control output, not proof that an agent read or completed the message. A success is either ordinary admission `{sent: true, runId, continued}` or a blocked slash-command result `{sent: true, runId, continued: false, blocked}`; `blocked` cannot accompany `continued: true`. `sent: true` is the legacy action-receipt discriminator, not literal delivery proof: when `blocked` is present no ordinary message was sent. `blocked.validCommands` and the durable `command_blocked` system event share the producer-owned 500-command catalog bound. Failures are typed `ActionFailure` values with a frozen machine `error` taxonomy and no localized text contract; this action currently carries no `params` payload. `runId` identifies the accepted current or continuation run; consumers must not infer durable execution, delivery, or task completion from `sent` alone. The separate workspace git/diff actions remain internal desktop surfaces until an explicit browser-SDK-vs-internal classification and generated artifact boundary are accepted.

## Browser artifact ownership

Server source files are not browser artifacts. A browser-safe SDK artifact must be generated or extracted with immutable source SHA, schema digest, provenance, license/SBOM evidence, and negative browser-bundle tests before MikkaUI implementation may consume it.

## Environment output semantics

Environment output schemas are output-only: they validate canonical wire values and must not trim, lowercase, default, or otherwise transform the producer result. Repository keys are already normalized lowercase `v2/...` keys; padded or uppercase values are contract violations, not input to normalize. Environment repository rows require explicit `clone`, `baseBranch`, and `primary` fields on the wire.

For legacy Environment configuration JSON, missing `runtime` means `any`, missing `harness` means `any`, missing `variables` means `{}`, and missing `secretIds`/`repositoryKeys` means `[]`. New writes persist those defaults explicitly, but older rows may omit them.

`project-resources.listProjectResources` exposes `defaultMachineSize` as the raw legacy persisted string-or-null field; new consumers must not treat it as the normalized machine-size contract. `environments.listEnvironments` is the editor view whose `defaultMachineSize` is normalized to the known machine-size enum or null.

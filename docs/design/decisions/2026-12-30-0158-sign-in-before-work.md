# Sign in before using Mikka, including on a personal device

- **Status:** Accepted
- **Date:** 2026-12-30
- **Scope:** Web, desktop, CLI, Factory, Eve and device execution
- **Decision source:** Product owner requirement that every new user sign in before entering the product
- **Extends:** [Factory human approval](2026-11-09-1155-factory-human-session-authentication.md) and [desktop server selection](2026-11-06-2300-desktop-connects-to-self-hosted-servers.md)

## Context

A person can run a harness on a computer they control. Choosing where computation happens must leave the account, workspace membership, and authorization checks intact. The previous Factory decision covered human approval. The same identity requirement begins before first use.

## Decision

1. A new user must explicitly sign in. A returning user may resume a verified, unexpired session. Until the authentication service establishes identity, show only sign-in, account recovery, server selection and the steps necessary to authenticate. Never create an anonymous workspace or silently sign someone in because the computer is local.
2. Require the authenticated owner and the selected workspace before exposing history, configuring a model or harness, pairing a device, opening Bot or New chat, or submitting work. Enforce the same rule on direct links, API and CLI calls. Installing software and starting its authentication service grant no access to work.
3. Keep every account and session bound to its issuing server. A device credential authorizes the enrolled worker to perform previously authorized work. It cannot stand in for a human login or approve, accept or merge on someone's behalf. A provider subscription, API key, or signed-in coding CLI supplies no Mikka identity.
4. On sign-out, expiry or revocation, close the user's views and live subscriptions. Reject further user operations and require sign-in again. A different account must never inherit the previous user's history, drafts, pending decisions or execution permissions. Authentication alone never grants access to another workspace.
5. Apply the existing authorization rules to scheduled jobs and work already admitted by Factory. Reconnecting or signing in must never replay a submission, approval or merge automatically.

## Server and account isolation

A person may sign in to Mikka Cloud or a Mikka server they operate. The selected server alone authenticates the account, owns its configuration and relays commands, messages, progress and results. The enrolled device runs Eve, the selected local model and any delegated coding worker. Device execution needs no second workspace or account. For a self-hosted account no Mikka-operated service may relay traffic or receive telemetry. A failed connection remains on that server and the client offers retry.

Scope account data by the canonical server URL including its base path, the authenticated account and, where applicable, the workspace and device. On switching servers or accounts, close the old session's streams and clear its in-memory state. Start with empty defaults and load settings only from the selected server after login. Never reuse an earlier account's cached configuration while waiting or after a failed load. Never forward credentials across issuers, even if their email addresses or account IDs match. Provider and device secrets remain in the issuing account's protected storage. Clients receive only the configuration and scoped capabilities they need.

A new device registration cannot relocate a previous turn. Resolve the thread's Foreman separately from the machine that runs an assigned Worker. Display only models available to that Foreman. Removing an idle device retires its registration in the same transaction. Keep the selected identity unavailable until its owner explicitly replaces it. Active turns must finish or be stopped first.

## Factory history on a personal device

A local transcript belongs to the device's harness. Mikka shows only Bot conversations, tasks and history that the signed-in account can open in its selected Factory. Joining the same Factory does not grant access to private messages. On sign-out every Mikka window returns to sign-in, discarding its open tabs, drafts and live subscriptions. Closing a window discards that window's temporary tabs. Leave the local harness installation, files and provider login alone. See [native conversations](2026-12-30-1919-native-conversations.md).

## Acceptance

- Sign in to the official service, change a model, sign out and use a self-hosted account with the same account ID. Before the self-hosted configuration arrives, no cloud preferences, keys, tabs or running jobs are visible. Afterward only the self-hosted configuration is active. Disconnect the server and verify zero requests to Mikka Cloud.
- A fresh installation, a signed-out deep link, and a direct unauthenticated request cannot disclose workspace content or launch model or worker activity.
- A signed-in workspace member can use the same two Factory entry points and the same approval rules with device execution.
- A missing, expired, wrong-server or device-only credential cannot authorize a human action. Signing back in returns to an authorized location without resubmitting work.

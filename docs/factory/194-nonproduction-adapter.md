# Factory nonproduction publication adapter (historical)

The earlier local/remote Preview adapter design is retired. There is no local publication flag, provider credential, deployment target or polling service to configure for Factory approval. See [the publication decision](194-vercel-publication-v2.md) and [approval and publication](494-approve-and-publish.md) for current behavior.

For an evaluated built-in skill, only the explicit, current human approval commits activation. Old provider receipts remain readable; reading or reconciling a receipt does not create another deployment. A persisted, previously refused `retry_publication` evidence handoff may still open one fresh approval on the same candidate and request epoch when the original evidence arrives. It neither activates a skill by itself nor restarts an external provider. Remove this compatibility path only after retained outstanding cases and rollback-capable older writers have been accounted for; an empty local test database is not a production inventory.

A verified Skill activation completes that Factory handoff, not the Issue or its GitHub PR. A linked open PR (even at the same candidate SHA), a manually selected Review state, or a pending reply remains visible in its own workflow. Only the normal human merge path or its verified GitHub webhook owns code acceptance.

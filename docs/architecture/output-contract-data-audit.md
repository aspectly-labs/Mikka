# Output-contract data compatibility audit

The desktop RPC output freeze is only safe when existing production rows already satisfy the frozen enums, scalar ranges and JSON container shapes. `scripts/output-contract-audit/project.sql` and `scripts/output-contract-audit/artifact.sql` are read-only aggregate-only audits for that compatibility boundary. They return counts, never row content, secrets or user data.

Run the SQL against the intended database through the approved database access path, save each single JSON result, then validate it fail-closed:

```sh
node scripts/output-contract-audit/check.mjs project project-audit.json
node scripts/output-contract-audit/check.mjs artifact artifact-audit.json
```

The checker accepts either the raw audit object or a one-row Neon/SQL response shaped as `[{"audit": ...}]`. Informational totals may be nonzero; every compatibility violation count must be zero. Unclassified keys fail closed so a schema/query drift cannot silently bypass the audit.

A zero-violation audit proves only current-data compatibility. It does not replace producer-enforced collection bounds, cursor pagination, schema digest/version evidence, browser-safe artifact generation, or migration policy.

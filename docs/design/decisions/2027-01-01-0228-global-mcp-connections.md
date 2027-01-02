# Resolve MCP connections by thread starter and workspace

- **Status:** Accepted
- Source: Alex, 2027-01-01, [Factory handoff](https://github.com/aspectly-labs/Mikka/issues/5177).
- Supersedes the Environment scope in [connection settings](2026-11-20-1852-mcp-connection-settings.md) and [workspace servers](2026-11-27-1705-workspace-mcp-servers-like-capy.md).

Changing a Bot or its Environment must never change the thread's MCP catalogue.
Use the starter's enabled personal connections and the current workspace's enabled connections for which the starter has an account.
Personal keys win collisions. Keep checking active membership, owner, revision, connection mode and tool switches.
A local stdio check still targets a device owned by the person.

## Upgrade

Ship the frontend reader that omits bindings first. Apply the [migration](../../../drizzle/20270101022336_retire_mcp_environment_bindings.sql) before switching the API and Eve readers.
It disables only previously scoped servers, increments their revisions and clears their bindings.
The owner or a workspace member can re-enable the corresponding connection globally with the existing switch.
This preserves credentials and tool switches without silently granting broader access.
Older snapshots recorded the Bot's Environment even for global connections. Discard that metadata on read.
Existing grants for unrestricted servers stay valid. A changed revision blocks the old grant even after re-enabling a server.

The old binding route returns 404. Scoped imports and workspace edits fail validation.
Rollback keeps the empty legacy table and nullable column readable. Database constraints block writes that would recreate a binding.

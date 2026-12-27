import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { factory194Fixture } from "../../tests/helpers/factory194";
import { recordMonitorFailure, recoverMonitorIncidents } from "./monitor-incidents";
import { assertE2eTarget } from "../../tests/helpers/e2e-target.mjs";

const db = process.env.E2E_DATABASE_URL;
if (!db && process.env.REQUIRE_DB === "1") throw new Error("Monitor incidents require isolated PostgreSQL");
test("concurrent failures and authorized recovery share the production incident ledger", { skip: !db, timeout: 120000 }, async () => {
  assertE2eTarget(db);
  const f = await factory194Fixture(db!);
  try {
    for (const file of ["20261029044005_factory_195_monitor.sql", "20261031060510_monitor_followup_issues.sql"]) {
      await f.pool.query(await readFile(new URL(`../../drizzle/${file}`, import.meta.url), "utf8"));
    }
    const { task } = await f.prepare();
    const scope = { ownerId: f.actor.userId, workspaceKey: "workspace", checkKey: "c".repeat(64) };
    const input = { ...scope, issueId: task.issueId, taskId: task.id, candidateId: task.candidateId!, fingerprint: "f".repeat(64) };
    async function transact<T>(fn: (tx: PoolClient) => Promise<T>) {
      const tx = await f.pool.connect();
      try {
        await tx.query("BEGIN");
        const result = await fn(tx);
        await tx.query("COMMIT");
        return result;
      } catch (error) {
        await tx.query("ROLLBACK");
        throw error;
      } finally { tx.release(); }
    }
    const fail = () => transact(tx => recordMonitorFailure(tx, input));
    const failures = await Promise.all(Array.from({ length: 10 }, fail));
    assert.equal(new Set(failures.map(row => row.id)).size, 1);
    assert.deepEqual(failures.map(row => row.occurrences).sort((a, b) => a - b), Array.from({ length: 10 }, (_, i) => i + 1));
    const second = await transact(tx => recordMonitorFailure(tx, { ...input, fingerprint: "a".repeat(64) }));
    await assert.rejects(transact(tx => recordMonitorFailure(tx, { ...input, checkKey: "d".repeat(64) })), /IncidentConflict/);
    const observationId = randomUUID();
    const status = async (id = second.id) => (await f.pool.query('SELECT status, "recoveredObservationId" FROM factory_monitor_incidents WHERE id=$1', [id])).rows[0];
    await assert.rejects(transact(tx => recoverMonitorIncidents(tx, async () => false, scope, observationId)), /factoryNotFound/);
    assert.deepEqual(await transact(tx => recoverMonitorIncidents(tx, async () => true, { ...scope, ownerId: "other" }, observationId)), []);
    assert.equal((await status()).status, "open");
    const recovered = await transact(tx => recoverMonitorIncidents(tx, async (user, issue) => user === scope.ownerId && issue === task.issueId, scope, observationId));
    assert.deepEqual(recovered, [task.issueId]);
    assert.deepEqual(await status(), { status: "recovered", recoveredObservationId: observationId });
    const regression = await fail();
    assert.equal(regression.id, failures[0].id);
    assert.equal(regression.occurrences, 11);
    assert.deepEqual(await status(regression.id), { status: "open", recoveredObservationId: null });
    assert.equal((await status()).status, "recovered");
  } finally { await f.close(); }
});

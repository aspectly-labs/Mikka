import assert from 'node:assert/strict';
import test from 'node:test';
import { recordFactoryDispatchFailure } from './dispatch-recovery';

const now = Date.parse('2026-10-30T07:00:00Z');
const queued = {
  status: 'queued', dId: 'd', enabled: true, harness: 'codex',
  lastSeenAt: new Date(now - 1_000), sessionOpenedAt: new Date(now - 3_600_000) as Date | null, sessionClosedAt: null as Date | null,
  harnesses: [{ harness: 'codex', installed: true }],
};

function record(over: Partial<typeof queued> = {}) {
  const tx = { query: async () => ({ rows: [{ ...queued, ...over }], rowCount: 0 }) };
  return recordFactoryDispatchFailure(tx as never, 'owner', 'run');
}

test('dispatch follows the enabled switch and open session, without a heartbeat window', async () => {
  assert.equal(await record({ lastSeenAt: new Date(now - 3_600_000) }), null);
  assert.equal(await record({ sessionClosedAt: new Date(now - 1_000) }), 'deviceOffline');
  assert.equal(await record({ sessionOpenedAt: null }), 'deviceOffline');
  assert.equal(await record({ enabled: false }), 'deviceDisabled');
});

test('queued failure reasons prioritize disabled, then offline, then harness', async () => {
  assert.equal(await record({ enabled: false, sessionOpenedAt: null, harnesses: [] }), 'deviceDisabled');
  assert.equal(await record({ sessionOpenedAt: null, harnesses: [] }), 'deviceOffline');
  assert.equal(await record({ harness: 'claude_code' }), 'harnessUnavailable');
  assert.equal(await record({ harnesses: [{ harness: 'codex', installed: false }] }), 'harnessUnavailable');
});

test('a device with an open session writes no dispatch failure', async () => {
  let queries = 0;
  const tx = { query: async (sql: string) => {
    queries++;
    assert.match(sql, /^SELECT /, 'an online device must not produce a failure write');
    return { rows: [queued] };
  } };
  assert.equal(await recordFactoryDispatchFailure(tx as never, 'owner', 'run'), null);
  assert.equal(queries, 1);
});

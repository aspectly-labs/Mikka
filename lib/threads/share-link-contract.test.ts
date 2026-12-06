import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertSafeShareSnapshot,
  createThreadShareLink,
  getThreadShareLinkStatus,
  MAX_SHARE_LINK_TTL_MS,
  resolveThreadShareLink,
  revokeThreadShareLink,
  type ShareLinkActor,
} from './share-link-contract';

const NOW = 1_765_000_000_000;
const RAW_TOKEN = 'shr_live_token_0123456789abcdef';
const WS_A = 'ws_alpha_01';
const WS_B = 'ws_beta_02';

const ownerActor: ShareLinkActor = {
  userId: 'user_alice',
  workspaceId: WS_A,
  role: 'member',
  membershipActive: true,
};

const adminActor: ShareLinkActor = {
  userId: 'user_bob',
  workspaceId: WS_A,
  role: 'admin',
  membershipActive: true,
};

const viewerActor: ShareLinkActor = {
  userId: 'user_viewer',
  workspaceId: WS_A,
  role: 'viewer',
  membershipActive: true,
};

const crossWsActor: ShareLinkActor = {
  userId: 'user_alice',
  workspaceId: WS_B,
  role: 'owner',
  membershipActive: true,
};

test('createThreadShareLink strips runId/projectId/credentials, redacts secrets, and resolves read-only', () => {
  const created = createThreadShareLink({
    shareId: 'share_001',
    rawToken: RAW_TOKEN,
    actor: ownerActor,
    audience: 'public_link',
    ttlMs: 3_600_000,
    nowMs: NOW,
    thread: {
      threadId: 'thr_work_100',
      workspaceId: WS_A,
      ownerUserId: 'user_alice',
      kind: 'work',
      title: 'Deploy notes with Bearer superSecretToken123456',
      runId: 'run_internal_999',
      rootRunId: 'run_root_888',
      projectId: 'proj_retired_777',
      personalMcpToken: 'mcp_secret_xyz',
      messages: [
        {
          messageId: 'msg_1',
          role: 'user',
          content: 'Key is sk-test1234567890abcdef and ghp_abcdefghijklmnop1234',
          createdAtMs: NOW - 10_000,
          runId: 'run_msg_leak',
          apiKey: 'secret_inline',
        },
      ],
      attachments: [
        {
          attachmentId: 'att_1',
          label: 'report.md',
          mimeType: 'text/markdown',
          accessToken: 'tok_leak',
        },
      ],
    },
  });

  assert.equal(created.ok, true);
  if (!created.ok) return;

  const record = created.value;
  assert.equal(record.accessMode, 'read_only');
  assert.notEqual(record.tokenHashSha256, RAW_TOKEN);
  assert.equal(record.snapshot.canWrite, false);
  assert.equal(record.snapshot.requiresApprovalPrompt, false);
  assert.equal(record.snapshot.title, 'Deploy notes with [REDACTED]');
  assert.equal(record.snapshot.messages[0]?.content, 'Key is [REDACTED] and [REDACTED]');
  assert.equal('runId' in (record.snapshot as Record<string, unknown>), false);
  assert.equal('projectId' in (record.snapshot as Record<string, unknown>), false);
  assert.equal('workspaceId' in (record.snapshot as Record<string, unknown>), false);
  assertSafeShareSnapshot(record.snapshot);

  const resolved = resolveThreadShareLink({
    record,
    rawToken: RAW_TOKEN,
    nowMs: NOW + 1_000,
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.value.threadId, 'thr_work_100');
  }

  // Wrong token fails closed.
  const wrongToken = resolveThreadShareLink({
    record,
    rawToken: 'shr_wrong_token_0123456789abcdef',
    nowMs: NOW + 1_000,
  });
  assert.equal(wrongToken.ok, false);
  if (!wrongToken.ok) {
    assert.equal(wrongToken.code, 'SHARE_TOKEN_MISMATCH');
  }
});

test('enforces expiration, idempotent revocation, and workspace_members boundary', () => {
  const created = createThreadShareLink({
    shareId: 'share_002',
    rawToken: RAW_TOKEN,
    actor: ownerActor,
    audience: 'workspace_members',
    ttlMs: 120_000,
    nowMs: NOW,
    thread: {
      threadId: 'thr_work_200',
      workspaceId: WS_A,
      ownerUserId: 'user_alice',
      kind: 'work',
      title: 'Team design review',
      messages: [],
      attachments: [],
    },
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const record = created.value;

  // Cross-workspace viewer is rejected on workspace_members link.
  const wrongWs = resolveThreadShareLink({
    record,
    rawToken: RAW_TOKEN,
    viewerWorkspaceId: WS_B,
    nowMs: NOW + 5_000,
  });
  assert.equal(wrongWs.ok, false);
  if (!wrongWs.ok) {
    assert.equal(wrongWs.code, 'CROSS_WORKSPACE_ACCESS_DENIED');
  }

  // Same-workspace viewer succeeds before expiry.
  const sameWs = resolveThreadShareLink({
    record,
    rawToken: RAW_TOKEN,
    viewerWorkspaceId: WS_A,
    nowMs: NOW + 5_000,
  });
  assert.equal(sameWs.ok, true);

  // Expired after TTL.
  assert.equal(getThreadShareLinkStatus(record, NOW + 120_000), 'expired');
  const expired = resolveThreadShareLink({
    record,
    rawToken: RAW_TOKEN,
    viewerWorkspaceId: WS_A,
    nowMs: NOW + 120_000,
  });
  assert.equal(expired.ok, false);
  if (!expired.ok) {
    assert.equal(expired.code, 'SHARE_LINK_EXPIRED');
  }

  // Cross-workspace revoke fails closed.
  const badRevoke = revokeThreadShareLink({
    record,
    actor: crossWsActor,
    nowMs: NOW + 10_000,
  });
  assert.equal(badRevoke.ok, false);
  if (!badRevoke.ok) {
    assert.equal(badRevoke.code, 'CROSS_WORKSPACE_ACCESS_DENIED');
  }

  // Admin revoke succeeds and blocks resolution even before expiry.
  const revoked = revokeThreadShareLink({
    record,
    actor: adminActor,
    nowMs: NOW + 10_000,
  });
  assert.equal(revoked.ok, true);
  if (!revoked.ok) return;

  assert.equal(getThreadShareLinkStatus(revoked.value, NOW + 15_000), 'revoked');
  const afterRevoke = resolveThreadShareLink({
    record: revoked.value,
    rawToken: RAW_TOKEN,
    viewerWorkspaceId: WS_A,
    nowMs: NOW + 15_000,
  });
  assert.equal(afterRevoke.ok, false);
  if (!afterRevoke.ok) {
    assert.equal(afterRevoke.code, 'SHARE_LINK_REVOKED');
  }
});

test('fails closed on bot_home sharing, viewer creation, invalid TTL, and snapshot leak checks', () => {
  const botHomeShare = createThreadShareLink({
    shareId: 'share_003',
    rawToken: RAW_TOKEN,
    actor: ownerActor,
    audience: 'public_link',
    nowMs: NOW,
    thread: {
      threadId: 'thr_home_01',
      workspaceId: WS_A,
      ownerUserId: 'user_alice',
      kind: 'bot_home',
      title: 'Private home',
      messages: [],
      attachments: [],
    },
  });
  assert.equal(botHomeShare.ok, false);
  if (!botHomeShare.ok) {
    assert.equal(botHomeShare.code, 'BOT_HOME_SHARE_FORBIDDEN');
  }

  const viewerShare = createThreadShareLink({
    shareId: 'share_004',
    rawToken: RAW_TOKEN,
    actor: viewerActor,
    audience: 'public_link',
    nowMs: NOW,
    thread: {
      threadId: 'thr_work_300',
      workspaceId: WS_A,
      ownerUserId: 'user_alice',
      kind: 'work',
      title: 'Work thread',
      messages: [],
      attachments: [],
    },
  });
  assert.equal(viewerShare.ok, false);
  if (!viewerShare.ok) {
    assert.equal(viewerShare.code, 'INSUFFICIENT_SHARE_PERMISSION');
  }

  const oversizedTtl = createThreadShareLink({
    shareId: 'share_005',
    rawToken: RAW_TOKEN,
    actor: ownerActor,
    audience: 'public_link',
    ttlMs: MAX_SHARE_LINK_TTL_MS + 1,
    nowMs: NOW,
    thread: {
      threadId: 'thr_work_300',
      workspaceId: WS_A,
      ownerUserId: 'user_alice',
      kind: 'work',
      title: 'Work thread',
      messages: [],
      attachments: [],
    },
  });
  assert.equal(oversizedTtl.ok, false);
  if (!oversizedTtl.ok) {
    assert.equal(oversizedTtl.code, 'INVALID_EXPIRY_TTL');
  }

  assert.throws(
    () => assertSafeShareSnapshot({ threadId: 'thr_1', nested: { rootRunId: 'run_1' } }),
    /Forbidden share snapshot field leaked/,
  );
  assert.throws(
    () => assertSafeShareSnapshot({ threadId: 'thr_1', personalApiKey: 'sk-123' }),
    /Forbidden share snapshot field leaked/,
  );
});

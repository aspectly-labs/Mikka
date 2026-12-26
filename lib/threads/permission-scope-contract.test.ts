import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertNoScopeLeakage,
  evaluateThreadPermissionScope,
  resolveThreadCredentialScope,
  type ThreadActorContext,
  type ThreadResourceContext,
} from './permission-scope-contract';

const WS_A = 'ws_alpha_001';
const WS_B = 'ws_beta_002';

const ownerActor: ThreadActorContext = {
  userId: 'user_alice',
  workspaceId: WS_A,
  role: 'owner',
  membershipActive: true,
};

const adminActor: ThreadActorContext = {
  userId: 'user_bob',
  workspaceId: WS_A,
  role: 'admin',
  membershipActive: true,
};

const memberActor: ThreadActorContext = {
  userId: 'user_carol',
  workspaceId: WS_A,
  role: 'member',
  membershipActive: true,
};

const viewerActor: ThreadActorContext = {
  userId: 'user_dave',
  workspaceId: WS_A,
  role: 'viewer',
  membershipActive: true,
};

const otherWorkspaceOwner: ThreadActorContext = {
  userId: 'user_alice',
  workspaceId: WS_B,
  role: 'owner',
  membershipActive: true,
};

const botHomeThread: ThreadResourceContext = {
  threadId: 'thr_home_carol',
  workspaceId: WS_A,
  ownerUserId: 'user_carol',
  kind: 'bot_home',
  isCoordinatorThread: false,
  participantUserIds: [],
  archived: false,
};

const workspaceWorkThread: ThreadResourceContext = {
  threadId: 'thr_work_01',
  workspaceId: WS_A,
  ownerUserId: 'user_carol',
  kind: 'work',
  visibility: 'workspace_members',
  isCoordinatorThread: false,
  participantUserIds: [],
  archived: false,
};

const coordinatorWorkThread: ThreadResourceContext = {
  threadId: 'thr_coord_01',
  workspaceId: WS_A,
  ownerUserId: 'user_carol',
  kind: 'work',
  visibility: 'workspace_members',
  isCoordinatorThread: true,
  participantUserIds: [],
  archived: false,
};

const groupThread: ThreadResourceContext = {
  threadId: 'thr_group_01',
  workspaceId: WS_A,
  ownerUserId: 'user_carol',
  kind: 'group',
  visibility: 'explicit_participants',
  isCoordinatorThread: false,
  participantUserIds: ['user_bob'],
  archived: false,
};

test('bot_home threads are strictly private to their owner, even against workspace owners and admins', () => {
  const ownerRead = evaluateThreadPermissionScope({
    actor: ownerActor,
    thread: botHomeThread,
    action: 'read_thread',
  });
  assert.equal(ownerRead.allowed, false);
  assert.equal(ownerRead.reason, 'BOT_HOME_OWNER_ONLY');
  assert.equal(ownerRead.credentialScope, 'none');
  assert.equal(ownerRead.canInspectPersonalCredentials, false);
  assert.equal(ownerRead.requiresApprovalPrompt, false);

  const adminWrite = evaluateThreadPermissionScope({
    actor: adminActor,
    thread: botHomeThread,
    action: 'post_message',
  });
  assert.equal(adminWrite.allowed, false);
  assert.equal(adminWrite.reason, 'BOT_HOME_OWNER_ONLY');

  const selfRead = evaluateThreadPermissionScope({
    actor: memberActor,
    thread: botHomeThread,
    action: 'read_thread',
  });
  assert.equal(selfRead.allowed, true);
  assert.equal(selfRead.reason, null);
  assert.equal(selfRead.credentialScope, 'owner_personal_and_workspace');

  const selfPost = evaluateThreadPermissionScope({
    actor: memberActor,
    thread: botHomeThread,
    action: 'post_message',
  });
  assert.equal(selfPost.allowed, true);
  assertNoScopeLeakage(selfPost);
});

test('workspace RBAC enforces team member, viewer, group participant, and Coordinator scopes', () => {
  // Member can read and post in workspace work thread, and archive/export their own thread.
  const memberPost = evaluateThreadPermissionScope({
    actor: memberActor,
    thread: workspaceWorkThread,
    action: 'post_message',
  });
  assert.equal(memberPost.allowed, true);

  // Viewer can read workspace work thread, but cannot post or export.
  const viewerRead = evaluateThreadPermissionScope({
    actor: viewerActor,
    thread: workspaceWorkThread,
    action: 'read_thread',
  });
  assert.equal(viewerRead.allowed, true);

  const viewerPost = evaluateThreadPermissionScope({
    actor: viewerActor,
    thread: workspaceWorkThread,
    action: 'post_message',
  });
  assert.equal(viewerPost.allowed, false);
  assert.equal(viewerPost.reason, 'VIEWER_READ_ONLY');

  // Group thread restricts access to explicit participants + owner.
  const nonParticipantRead = evaluateThreadPermissionScope({
    actor: ownerActor,
    thread: groupThread,
    action: 'read_thread',
  });
  assert.equal(nonParticipantRead.allowed, false);
  assert.equal(nonParticipantRead.reason, 'NOT_A_THREAD_PARTICIPANT');

  const participantPost = evaluateThreadPermissionScope({
    actor: adminActor,
    thread: groupThread,
    action: 'post_message',
  });
  assert.equal(participantPost.allowed, true);
  assert.equal(participantPost.credentialScope, 'thread_execution_inherited_opaque');
  assert.equal(participantPost.canInspectPersonalCredentials, false);

  // Coordinator scope management and Coordinator thread deletion require workspace admin/owner.
  const memberManageCoord = evaluateThreadPermissionScope({
    actor: memberActor,
    thread: coordinatorWorkThread,
    action: 'manage_coordinator_scope',
  });
  assert.equal(memberManageCoord.allowed, false);
  assert.equal(memberManageCoord.reason, 'COORDINATOR_ADMIN_REQUIRED');

  const memberDeleteCoord = evaluateThreadPermissionScope({
    actor: memberActor,
    thread: coordinatorWorkThread,
    action: 'delete_thread',
  });
  assert.equal(memberDeleteCoord.allowed, false);
  assert.equal(memberDeleteCoord.reason, 'COORDINATOR_ADMIN_REQUIRED');

  const adminManageCoord = evaluateThreadPermissionScope({
    actor: adminActor,
    thread: coordinatorWorkThread,
    action: 'manage_coordinator_scope',
  });
  assert.equal(adminManageCoord.allowed, true);

  const adminDeleteCoord = evaluateThreadPermissionScope({
    actor: adminActor,
    thread: coordinatorWorkThread,
    action: 'delete_thread',
  });
  assert.equal(adminDeleteCoord.allowed, true);
});

test('fails closed on cross-workspace access, inactive membership, invalid inputs, and credential/runId leakage', () => {
  const crossWorkspace = evaluateThreadPermissionScope({
    actor: otherWorkspaceOwner,
    thread: workspaceWorkThread,
    action: 'read_thread',
  });
  assert.equal(crossWorkspace.allowed, false);
  assert.equal(crossWorkspace.reason, 'CROSS_WORKSPACE_ACCESS_DENIED');
  assert.equal(crossWorkspace.credentialScope, 'none');

  const inactive = evaluateThreadPermissionScope({
    actor: { ...memberActor, membershipActive: false },
    thread: workspaceWorkThread,
    action: 'read_thread',
  });
  assert.equal(inactive.allowed, false);
  assert.equal(inactive.reason, 'INACTIVE_WORKSPACE_MEMBERSHIP');

  const malformed = evaluateThreadPermissionScope({
    actor: { userId: '', workspaceId: WS_A, role: 'member' },
    thread: workspaceWorkThread,
    action: 'read_thread',
  });
  assert.equal(malformed.allowed, false);
  assert.equal(malformed.reason, 'INVALID_SCOPE_CONTEXT');

  // Team switch off -> workspace_only even for thread owner.
  const workspaceOnlyScope = resolveThreadCredentialScope(memberActor, workspaceWorkThread, {
    allowPersonalSubscriptionsAndKeys: false,
  });
  assert.equal(workspaceOnlyScope, 'workspace_only');

  // Strict leak guard catches internal runId / projectId / personal credentials.
  assert.throws(
    () => assertNoScopeLeakage({ threadId: 'thr_1', nested: { runId: 'run_123' } }),
    /Forbidden scope field leaked/,
  );
  assert.throws(
    () => assertNoScopeLeakage({ threadId: 'thr_1', personalMcpToken: 'tok_secret' }),
    /Forbidden scope field leaked/,
  );
  assert.throws(
    () => assertNoScopeLeakage({ threadId: 'thr_1', projectId: 'proj_legacy' }),
    /Forbidden scope field leaked/,
  );
});

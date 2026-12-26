import { z } from 'zod';

/**
 * Pure Thread / Workspace RBAC read-write permission scope contract.
 *
 * Enforces:
 * 1. Strict workspace boundary isolation (fail-closed on cross-workspace access).
 * 2. `bot_home` threads are strictly private to their owner (`ownerUserId`).
 * 3. Coordinator scope rules (workspace admin/owner vs member vs viewer).
 * 4. Personal MCP & model credential isolation (ADRs 2026-11-27-1700 & 2026-11-27-1740):
 *    personal credentials serve only threads started by their owner and are never
 *    readable or transferable to other workspace members.
 * 5. Binary allow/deny only (ADR 2026-11-27-1615: zero secondary permission approval states).
 * 6. Zero exposure of internal execution IDs (`runId`/`rootRunId`) or retired `projectId`.
 */

export const WORKSPACE_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export const THREAD_SCOPE_KINDS = ['bot_home', 'work', 'group'] as const;
export type ThreadScopeKind = (typeof THREAD_SCOPE_KINDS)[number];

export const THREAD_VISIBILITIES = ['private_owner', 'workspace_members', 'explicit_participants'] as const;
export type ThreadVisibility = (typeof THREAD_VISIBILITIES)[number];

export const THREAD_SCOPE_ACTIONS = [
  'read_thread',
  'post_message',
  'edit_thread_metadata',
  'archive_thread',
  'delete_thread',
  'export_thread',
  'manage_coordinator_scope',
] as const;
export type ThreadScopeAction = (typeof THREAD_SCOPE_ACTIONS)[number];

export const PERMISSION_DENY_REASONS = [
  'INVALID_SCOPE_CONTEXT',
  'CROSS_WORKSPACE_ACCESS_DENIED',
  'INACTIVE_WORKSPACE_MEMBERSHIP',
  'BOT_HOME_OWNER_ONLY',
  'NOT_A_THREAD_PARTICIPANT',
  'VIEWER_READ_ONLY',
  'INSUFFICIENT_ROLE_FOR_ACTION',
  'COORDINATOR_ADMIN_REQUIRED',
  'FORBIDDEN_PERSONAL_CREDENTIAL_ACCESS',
] as const;
export type PermissionDenyReason = (typeof PERMISSION_DENY_REASONS)[number];

export const PERSONAL_CREDENTIAL_SCOPES = [
  'owner_personal_and_workspace',
  'workspace_only',
  'thread_execution_inherited_opaque',
  'none',
] as const;
export type PersonalCredentialScope = (typeof PERSONAL_CREDENTIAL_SCOPES)[number];

export const FORBIDDEN_SCOPE_LEAK_KEYS = [
  'runId',
  'rootRunId',
  'executionRunId',
  'projectId',
  'apiKey',
  'personalApiKey',
  'workspaceApiKey',
  'accessToken',
  'refreshToken',
  'sessionToken',
  'mcpToken',
  'personalMcpToken',
  'secret',
  'clientSecret',
  'password',
  'authorization',
  'cookie',
] as const;

const FORBIDDEN_SCOPE_LEAK_KEY_SET = new Set<string>(
  FORBIDDEN_SCOPE_LEAK_KEYS.map((key) => key.toLowerCase()),
);

const nonEmptyIdSchema = z.string().trim().min(1);

export const threadActorContextSchema = z
  .object({
    userId: nonEmptyIdSchema,
    workspaceId: nonEmptyIdSchema,
    role: z.enum(WORKSPACE_ROLES),
    membershipActive: z.boolean().default(true),
  })
  .strict();

export type ThreadActorContext = z.infer<typeof threadActorContextSchema>;

export const threadResourceContextSchema = z
  .object({
    threadId: nonEmptyIdSchema,
    workspaceId: nonEmptyIdSchema,
    ownerUserId: nonEmptyIdSchema,
    kind: z.enum(THREAD_SCOPE_KINDS),
    visibility: z.enum(THREAD_VISIBILITIES).optional(),
    isCoordinatorThread: z.boolean().default(false),
    participantUserIds: z.array(nonEmptyIdSchema).default([]),
    archived: z.boolean().default(false),
  })
  .strict();

export type ThreadResourceContext = z.infer<typeof threadResourceContextSchema>;

export const workspaceCredentialPolicySchema = z
  .object({
    allowPersonalSubscriptionsAndKeys: z.boolean(),
  })
  .strict();

export type WorkspaceCredentialPolicy = z.infer<typeof workspaceCredentialPolicySchema>;

export const threadPermissionDecisionSchema = z
  .object({
    allowed: z.boolean(),
    action: z.enum(THREAD_SCOPE_ACTIONS),
    threadId: z.string(),
    workspaceId: z.string(),
    reason: z.enum(PERMISSION_DENY_REASONS).nullable(),
    requiresApprovalPrompt: z.literal(false),
    credentialScope: z.enum(PERSONAL_CREDENTIAL_SCOPES),
    canInspectPersonalCredentials: z.literal(false),
  })
  .strict();

export type ThreadPermissionDecision = z.infer<typeof threadPermissionDecisionSchema>;

function buildDecision(params: {
  allowed: boolean;
  action: ThreadScopeAction;
  threadId: string;
  workspaceId: string;
  reason: PermissionDenyReason | null;
  credentialScope: PersonalCredentialScope;
}): ThreadPermissionDecision {
  return threadPermissionDecisionSchema.parse({
    allowed: params.allowed,
    action: params.action,
    threadId: params.threadId,
    workspaceId: params.workspaceId,
    reason: params.reason,
    requiresApprovalPrompt: false,
    credentialScope: params.credentialScope,
    canInspectPersonalCredentials: false,
  });
}

function isWorkspaceAdmin(role: WorkspaceRole): boolean {
  return role === 'owner' || role === 'admin';
}

function resolveEffectiveVisibility(thread: ThreadResourceContext): ThreadVisibility {
  if (thread.kind === 'bot_home') {
    return 'private_owner';
  }
  if (thread.visibility) {
    return thread.visibility;
  }
  return thread.kind === 'group' ? 'explicit_participants' : 'workspace_members';
}

function hasThreadReadAccess(actor: ThreadActorContext, thread: ThreadResourceContext): {
  ok: boolean;
  reason: PermissionDenyReason | null;
} {
  const isOwner = actor.userId === thread.ownerUserId;

  if (thread.kind === 'bot_home') {
    return isOwner
      ? { ok: true, reason: null }
      : { ok: false, reason: 'BOT_HOME_OWNER_ONLY' };
  }

  const visibility = resolveEffectiveVisibility(thread);
  if (visibility === 'private_owner') {
    return isOwner
      ? { ok: true, reason: null }
      : { ok: false, reason: 'NOT_A_THREAD_PARTICIPANT' };
  }

  if (visibility === 'explicit_participants') {
    if (isOwner || thread.participantUserIds.includes(actor.userId)) {
      return { ok: true, reason: null };
    }
    return { ok: false, reason: 'NOT_A_THREAD_PARTICIPANT' };
  }

  return { ok: true, reason: null };
}

/**
 * Resolves which credential pool serves execution inside a thread without ever
 * exposing personal credential material to other workspace members.
 */
export function resolveThreadCredentialScope(
  actor: ThreadActorContext,
  thread: ThreadResourceContext,
  policy: WorkspaceCredentialPolicy = { allowPersonalSubscriptionsAndKeys: true },
): PersonalCredentialScope {
  if (actor.workspaceId !== thread.workspaceId || !actor.membershipActive) {
    return 'none';
  }

  const isThreadOwner = actor.userId === thread.ownerUserId;
  if (thread.kind === 'bot_home' && !isThreadOwner) {
    return 'none';
  }

  if (isThreadOwner) {
    return policy.allowPersonalSubscriptionsAndKeys
      ? 'owner_personal_and_workspace'
      : 'workspace_only';
  }

  // Per ADR 2026-11-27-1700 / 2026-11-27-1740: teammates messaging a thread
  // started by another member may use the thread's opaque runtime context,
  // never inspect or transfer the starter's personal credentials.
  const readCheck = hasThreadReadAccess(actor, thread);
  if (!readCheck.ok) {
    return 'none';
  }

  return policy.allowPersonalSubscriptionsAndKeys
    ? 'thread_execution_inherited_opaque'
    : 'workspace_only';
}

/**
 * Evaluates whether `actor` may perform `action` on `thread`.
 * Always fails closed on malformed inputs, cross-workspace access, inactive
 * memberships, or non-owner `bot_home` access.
 */
export function evaluateThreadPermissionScope(input: {
  actor: unknown;
  thread: unknown;
  action: ThreadScopeAction;
  workspaceCredentialPolicy?: WorkspaceCredentialPolicy;
}): ThreadPermissionDecision {
  const parsedActor = threadActorContextSchema.safeParse(input.actor);
  const parsedThread = threadResourceContextSchema.safeParse(input.thread);
  const parsedAction = z.enum(THREAD_SCOPE_ACTIONS).safeParse(input.action);

  const fallbackAction: ThreadScopeAction = parsedAction.success
    ? parsedAction.data
    : 'read_thread';

  if (!parsedActor.success || !parsedThread.success || !parsedAction.success) {
    return buildDecision({
      allowed: false,
      action: fallbackAction,
      threadId: parsedThread.success ? parsedThread.data.threadId : '',
      workspaceId: parsedThread.success ? parsedThread.data.workspaceId : '',
      reason: 'INVALID_SCOPE_CONTEXT',
      credentialScope: 'none',
    });
  }

  const actor = parsedActor.data;
  const thread = parsedThread.data;
  const action = parsedAction.data;
  const policy = input.workspaceCredentialPolicy
    ? workspaceCredentialPolicySchema.parse(input.workspaceCredentialPolicy)
    : { allowPersonalSubscriptionsAndKeys: true };

  if (actor.workspaceId !== thread.workspaceId) {
    return buildDecision({
      allowed: false,
      action,
      threadId: thread.threadId,
      workspaceId: thread.workspaceId,
      reason: 'CROSS_WORKSPACE_ACCESS_DENIED',
      credentialScope: 'none',
    });
  }

  if (!actor.membershipActive) {
    return buildDecision({
      allowed: false,
      action,
      threadId: thread.threadId,
      workspaceId: thread.workspaceId,
      reason: 'INACTIVE_WORKSPACE_MEMBERSHIP',
      credentialScope: 'none',
    });
  }

  const readCheck = hasThreadReadAccess(actor, thread);
  if (!readCheck.ok) {
    return buildDecision({
      allowed: false,
      action,
      threadId: thread.threadId,
      workspaceId: thread.workspaceId,
      reason: readCheck.reason,
      credentialScope: 'none',
    });
  }

  const credentialScope = resolveThreadCredentialScope(actor, thread, policy);
  const isOwner = actor.userId === thread.ownerUserId;
  const admin = isWorkspaceAdmin(actor.role);

  switch (action) {
    case 'read_thread':
      return buildDecision({
        allowed: true,
        action,
        threadId: thread.threadId,
        workspaceId: thread.workspaceId,
        reason: null,
        credentialScope,
      });

    case 'post_message':
      if (actor.role === 'viewer') {
        return buildDecision({
          allowed: false,
          action,
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          reason: 'VIEWER_READ_ONLY',
          credentialScope: 'none',
        });
      }
      return buildDecision({
        allowed: true,
        action,
        threadId: thread.threadId,
        workspaceId: thread.workspaceId,
        reason: null,
        credentialScope,
      });

    case 'edit_thread_metadata':
    case 'archive_thread':
    case 'export_thread':
      if (actor.role === 'viewer') {
        return buildDecision({
          allowed: false,
          action,
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          reason: 'VIEWER_READ_ONLY',
          credentialScope: 'none',
        });
      }
      if (thread.kind === 'bot_home') {
        // Already guaranteed `isOwner` by `hasThreadReadAccess`.
        return buildDecision({
          allowed: true,
          action,
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          reason: null,
          credentialScope,
        });
      }
      if (isOwner || admin) {
        return buildDecision({
          allowed: true,
          action,
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          reason: null,
          credentialScope,
        });
      }
      return buildDecision({
        allowed: false,
        action,
        threadId: thread.threadId,
        workspaceId: thread.workspaceId,
        reason: 'INSUFFICIENT_ROLE_FOR_ACTION',
        credentialScope: 'none',
      });

    case 'delete_thread':
      if (actor.role === 'viewer') {
        return buildDecision({
          allowed: false,
          action,
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          reason: 'VIEWER_READ_ONLY',
          credentialScope: 'none',
        });
      }
      if (thread.isCoordinatorThread && !admin) {
        return buildDecision({
          allowed: false,
          action,
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          reason: 'COORDINATOR_ADMIN_REQUIRED',
          credentialScope: 'none',
        });
      }
      if (isOwner || admin) {
        return buildDecision({
          allowed: true,
          action,
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          reason: null,
          credentialScope,
        });
      }
      return buildDecision({
        allowed: false,
        action,
        threadId: thread.threadId,
        workspaceId: thread.workspaceId,
        reason: 'INSUFFICIENT_ROLE_FOR_ACTION',
        credentialScope: 'none',
      });

    case 'manage_coordinator_scope':
      if (thread.kind === 'bot_home') {
        return buildDecision({
          allowed: false,
          action,
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          reason: 'COORDINATOR_ADMIN_REQUIRED',
          credentialScope: 'none',
        });
      }
      if (!admin) {
        return buildDecision({
          allowed: false,
          action,
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          reason: 'COORDINATOR_ADMIN_REQUIRED',
          credentialScope: 'none',
        });
      }
      return buildDecision({
        allowed: true,
        action,
        threadId: thread.threadId,
        workspaceId: thread.workspaceId,
        reason: null,
        credentialScope,
      });
  }
}

/**
 * Recursively asserts that an authorization response or scoped thread DTO
 * contains zero forbidden internal IDs (`runId`/`rootRunId`/`projectId`) or
 * personal credential fields. Fails closed by throwing on any violation.
 */
export function assertNoScopeLeakage(payload: unknown, path = '$'): void {
  if (payload === null || typeof payload !== 'object') {
    return;
  }

  if (Array.isArray(payload)) {
    for (let index = 0; index < payload.length; index += 1) {
      assertNoScopeLeakage(payload[index], `${path}[${index}]`);
    }
    return;
  }

  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (FORBIDDEN_SCOPE_LEAK_KEY_SET.has(key.toLowerCase())) {
      throw new Error(`Forbidden scope field leaked at ${path}.${key}`);
    }
    assertNoScopeLeakage(value, `${path}.${key}`);
  }
}

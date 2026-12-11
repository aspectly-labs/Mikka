import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * Pure Thread read-only share link contract.
 *
 * Enforces:
 * 1. Read-only access (`accessMode: 'read_only'`, `canWrite: false`, zero approval prompts).
 * 2. Strict `threadId` keying — strips and forbids internal `runId`/`rootRunId`/`projectId`
 *    and personal credential fields.
 * 3. `bot_home` threads can never be shared (fail-closed).
 * 4. Token hash storage only (SHA-256 + constant-time verification; raw token never persisted).
 * 5. Bounded expiration TTL + idempotent revocation + workspace boundary enforcement.
 */

export const SHARE_LINK_AUDIENCES = ['public_link', 'workspace_members'] as const;
export type ShareLinkAudience = (typeof SHARE_LINK_AUDIENCES)[number];

export const SHARE_LINK_STATUSES = ['active', 'revoked', 'expired'] as const;
export type ShareLinkStatus = (typeof SHARE_LINK_STATUSES)[number];

export const SHARE_LINK_ERROR_CODES = [
  'INVALID_SHARE_INPUT',
  'BOT_HOME_SHARE_FORBIDDEN',
  'CROSS_WORKSPACE_ACCESS_DENIED',
  'INSUFFICIENT_SHARE_PERMISSION',
  'INVALID_EXPIRY_TTL',
  'SHARE_TOKEN_MISMATCH',
  'SHARE_LINK_REVOKED',
  'SHARE_LINK_EXPIRED',
] as const;
export type ShareLinkErrorCode = (typeof SHARE_LINK_ERROR_CODES)[number];

export const MIN_SHARE_LINK_TTL_MS = 60 * 1000; // 1 minute
export const MAX_SHARE_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_SHARE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export const FORBIDDEN_SHARE_SNAPSHOT_KEYS = [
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
  'rawToken',
] as const;

const FORBIDDEN_SHARE_KEY_SET = new Set<string>(
  FORBIDDEN_SHARE_SNAPSHOT_KEYS.map((key) => key.toLowerCase()),
);

const SECRET_TEXT_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret)\s*[:=]\s*[^\s,;]+/gi,
];

const nonEmptyString = z.string().trim().min(1);

export const shareLinkActorSchema = z
  .object({
    userId: nonEmptyString,
    workspaceId: nonEmptyString,
    role: z.enum(['owner', 'admin', 'member', 'viewer']),
    membershipActive: z.boolean().default(true),
  })
  .strict();

export type ShareLinkActor = z.infer<typeof shareLinkActorSchema>;

export const shareableThreadInputSchema = z
  .object({
    threadId: nonEmptyString,
    workspaceId: nonEmptyString,
    ownerUserId: nonEmptyString,
    kind: z.enum(['bot_home', 'work', 'group']),
    title: z.string().trim().max(240),
    messages: z
      .array(
        z
          .object({
            messageId: nonEmptyString,
            role: z.enum(['user', 'assistant', 'system']),
            content: z.string(),
            createdAtMs: z.number().int().nonnegative(),
          })
          .passthrough(),
      )
      .default([]),
    attachments: z
      .array(
        z
          .object({
            attachmentId: nonEmptyString,
            label: nonEmptyString,
            mimeType: nonEmptyString,
          })
          .passthrough(),
      )
      .default([]),
  })
  .passthrough();

export type ShareableThreadInput = z.infer<typeof shareableThreadInputSchema>;

export const threadShareMessageSnapshotSchema = z
  .object({
    messageId: nonEmptyString,
    role: z.enum(['user', 'assistant', 'system']),
    content: z.string(),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();

export const threadShareAttachmentSnapshotSchema = z
  .object({
    attachmentId: nonEmptyString,
    label: nonEmptyString,
    mimeType: nonEmptyString,
  })
  .strict();

export const threadShareSnapshotSchema = z
  .object({
    threadId: nonEmptyString,
    title: z.string(),
    accessMode: z.literal('read_only'),
    canWrite: z.literal(false),
    requiresApprovalPrompt: z.literal(false),
    audience: z.enum(SHARE_LINK_AUDIENCES),
    capturedAtMs: z.number().int().nonnegative(),
    messages: z.array(threadShareMessageSnapshotSchema),
    attachments: z.array(threadShareAttachmentSnapshotSchema),
  })
  .strict();

export type ThreadShareSnapshot = z.infer<typeof threadShareSnapshotSchema>;

export const threadShareLinkRecordSchema = z
  .object({
    shareId: nonEmptyString,
    threadId: nonEmptyString,
    workspaceId: nonEmptyString,
    createdByUserId: nonEmptyString,
    tokenHashSha256: z.string().regex(/^[a-f0-9]{64}$/),
    audience: z.enum(SHARE_LINK_AUDIENCES),
    accessMode: z.literal('read_only'),
    createdAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().positive(),
    revokedAtMs: z.number().int().nonnegative().nullable(),
    revokedByUserId: nonEmptyString.nullable(),
    snapshot: threadShareSnapshotSchema,
  })
  .strict();

export type ThreadShareLinkRecord = z.infer<typeof threadShareLinkRecordSchema>;

export type ShareLinkResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ShareLinkErrorCode; message: string };

export function hashShareToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function verifyShareTokenHash(rawToken: string, expectedHex: string): boolean {
  if (!rawToken || expectedHex.length !== 64) {
    return false;
  }
  const actualBuf = Buffer.from(hashShareToken(rawToken), 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function redactShareText(text: string): string {
  let sanitized = text;
  for (const pattern of SECRET_TEXT_PATTERNS) {
    sanitized = sanitized.replace(pattern, '[REDACTED]');
  }
  return sanitized;
}

export function assertSafeShareSnapshot(payload: unknown, path = '$'): void {
  if (payload === null || typeof payload !== 'object') {
    return;
  }
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i += 1) {
      assertSafeShareSnapshot(payload[i], `${path}[${i}]`);
    }
    return;
  }
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (FORBIDDEN_SHARE_KEY_SET.has(key.toLowerCase())) {
      throw new Error(`Forbidden share snapshot field leaked at ${path}.${key}`);
    }
    assertSafeShareSnapshot(value, `${path}.${key}`);
  }
}

export function getThreadShareLinkStatus(
  record: ThreadShareLinkRecord,
  nowMs: number,
): ShareLinkStatus {
  if (record.revokedAtMs !== null) {
    return 'revoked';
  }
  if (nowMs >= record.expiresAtMs) {
    return 'expired';
  }
  return 'active';
}

function canManageThreadShare(actor: ShareLinkActor, ownerUserId: string): boolean {
  if (!actor.membershipActive || actor.role === 'viewer') {
    return false;
  }
  return actor.userId === ownerUserId || actor.role === 'owner' || actor.role === 'admin';
}

/**
 * Creates a sanitized, read-only Thread share link record.
 * Strips all unknown/internal fields (such as `runId`, `rootRunId`, `projectId`,
 * or personal credentials) from the captured snapshot and stores only the SHA-256
 * hash of `rawToken`.
 */
export function createThreadShareLink(input: {
  shareId: string;
  rawToken: string;
  actor: unknown;
  thread: unknown;
  audience: ShareLinkAudience;
  ttlMs?: number;
  nowMs: number;
}): ShareLinkResult<ThreadShareLinkRecord> {
  const parsedActor = shareLinkActorSchema.safeParse(input.actor);
  const parsedThread = shareableThreadInputSchema.safeParse(input.thread);
  const parsedAudience = z.enum(SHARE_LINK_AUDIENCES).safeParse(input.audience);

  if (
    !parsedActor.success ||
    !parsedThread.success ||
    !parsedAudience.success ||
    !input.shareId?.trim() ||
    !input.rawToken ||
    input.rawToken.trim().length < 16 ||
    !Number.isInteger(input.nowMs) ||
    input.nowMs < 0
  ) {
    return {
      ok: false,
      code: 'INVALID_SHARE_INPUT',
      message: 'Malformed share link creation input.',
    };
  }

  const actor = parsedActor.data;
  const thread = parsedThread.data;

  if (actor.workspaceId !== thread.workspaceId) {
    return {
      ok: false,
      code: 'CROSS_WORKSPACE_ACCESS_DENIED',
      message: 'Cannot create a share link across workspace boundaries.',
    };
  }

  if (thread.kind === 'bot_home') {
    return {
      ok: false,
      code: 'BOT_HOME_SHARE_FORBIDDEN',
      message: 'Private bot_home threads cannot be shared via link.',
    };
  }

  if (!canManageThreadShare(actor, thread.ownerUserId)) {
    return {
      ok: false,
      code: 'INSUFFICIENT_SHARE_PERMISSION',
      message: 'Actor lacks permission to share this thread.',
    };
  }

  const ttlMs = input.ttlMs ?? DEFAULT_SHARE_LINK_TTL_MS;
  if (!Number.isInteger(ttlMs) || ttlMs < MIN_SHARE_LINK_TTL_MS || ttlMs > MAX_SHARE_LINK_TTL_MS) {
    return {
      ok: false,
      code: 'INVALID_EXPIRY_TTL',
      message: 'Share link TTL must be between 1 minute and 30 days.',
    };
  }

  const snapshot: ThreadShareSnapshot = threadShareSnapshotSchema.parse({
    threadId: thread.threadId,
    title: redactShareText(thread.title),
    accessMode: 'read_only',
    canWrite: false,
    requiresApprovalPrompt: false,
    audience: parsedAudience.data,
    capturedAtMs: input.nowMs,
    messages: thread.messages.map((msg) => ({
      messageId: msg.messageId,
      role: msg.role,
      content: redactShareText(msg.content),
      createdAtMs: msg.createdAtMs,
    })),
    attachments: thread.attachments.map((att) => ({
      attachmentId: att.attachmentId,
      label: redactShareText(att.label),
      mimeType: att.mimeType,
    })),
  });

  assertSafeShareSnapshot(snapshot);

  const record: ThreadShareLinkRecord = threadShareLinkRecordSchema.parse({
    shareId: input.shareId.trim(),
    threadId: thread.threadId,
    workspaceId: thread.workspaceId,
    createdByUserId: actor.userId,
    tokenHashSha256: hashShareToken(input.rawToken),
    audience: parsedAudience.data,
    accessMode: 'read_only',
    createdAtMs: input.nowMs,
    expiresAtMs: input.nowMs + ttlMs,
    revokedAtMs: null,
    revokedByUserId: null,
    snapshot,
  });

  return { ok: true, value: record };
}

/**
 * Revokes an existing share link record idempotently.
 * Fails closed on cross-workspace or unauthorized revokers.
 */
export function revokeThreadShareLink(input: {
  record: ThreadShareLinkRecord;
  actor: unknown;
  nowMs: number;
}): ShareLinkResult<ThreadShareLinkRecord> {
  const parsedActor = shareLinkActorSchema.safeParse(input.actor);
  if (!parsedActor.success || !Number.isInteger(input.nowMs) || input.nowMs < 0) {
    return {
      ok: false,
      code: 'INVALID_SHARE_INPUT',
      message: 'Malformed revoke input.',
    };
  }

  const actor = parsedActor.data;
  if (actor.workspaceId !== input.record.workspaceId) {
    return {
      ok: false,
      code: 'CROSS_WORKSPACE_ACCESS_DENIED',
      message: 'Cannot revoke a share link belonging to another workspace.',
    };
  }

  if (!canManageThreadShare(actor, input.record.createdByUserId)) {
    return {
      ok: false,
      code: 'INSUFFICIENT_SHARE_PERMISSION',
      message: 'Actor lacks permission to revoke this share link.',
    };
  }

  if (input.record.revokedAtMs !== null) {
    return { ok: true, value: input.record };
  }

  return {
    ok: true,
    value: threadShareLinkRecordSchema.parse({
      ...input.record,
      revokedAtMs: input.nowMs,
      revokedByUserId: actor.userId,
    }),
  };
}

/**
 * Resolves a share link for a viewer.
 * Fails closed on token mismatch, revocation, expiry, or cross-workspace access
 * for `workspace_members`-scoped links.
 */
export function resolveThreadShareLink(input: {
  record: ThreadShareLinkRecord;
  rawToken: string;
  viewerWorkspaceId?: string | null;
  nowMs: number;
}): ShareLinkResult<ThreadShareSnapshot> {
  if (!verifyShareTokenHash(input.rawToken, input.record.tokenHashSha256)) {
    return {
      ok: false,
      code: 'SHARE_TOKEN_MISMATCH',
      message: 'Share link token is invalid.',
    };
  }

  const status = getThreadShareLinkStatus(input.record, input.nowMs);
  if (status === 'revoked') {
    return {
      ok: false,
      code: 'SHARE_LINK_REVOKED',
      message: 'Share link has been revoked.',
    };
  }
  if (status === 'expired') {
    return {
      ok: false,
      code: 'SHARE_LINK_EXPIRED',
      message: 'Share link has expired.',
    };
  }

  if (
    input.record.audience === 'workspace_members' &&
    (!input.viewerWorkspaceId || input.viewerWorkspaceId !== input.record.workspaceId)
  ) {
    return {
      ok: false,
      code: 'CROSS_WORKSPACE_ACCESS_DENIED',
      message: 'Viewer workspace does not match share link workspace.',
    };
  }

  assertSafeShareSnapshot(input.record.snapshot);
  return { ok: true, value: input.record.snapshot };
}

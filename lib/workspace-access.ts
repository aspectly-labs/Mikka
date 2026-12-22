import { tokenWorkspace } from '@/lib/tokens/principal'
import { getLocale } from '@/lib/intl/i18n-server'
import 'server-only'
import { cookies } from '@/lib/server-runtime/headers'
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/lib/db'
import { users } from '@/lib/db/schema'
import { z } from 'zod'
// From lib/issue-access, not lib/acting-user directly: that module's
// `requireUser` resolves the session lazily, so importing this file does not
// statically pull lib/session.ts (and the request headers it reads) into every reader.
// issue-access reaches this module only through `await import()`, so the two
// files are not a static cycle.
import { requireUser } from '@/lib/issue-access'
import * as workspaceDatabase from '@/lib/workspace-db'
import { actingContext } from '@/lib/activity-actor'
import { readPendingWorkspaceChoices } from '@/lib/desktop-rpc/workspace-choices'
import { desktopHumanSessionId } from '@/lib/desktop-rpc/session'
import { workspaces, workspaceMembers, workspaceInvitations } from '@/lib/db/workspace-schema'
import { organizationEntitlements, organizations, organizationWorkspaces } from '@/lib/db/governance-schema'
import { workspaceEntitlements } from '@/lib/db/team-entitlements-schema'
import { deploymentMode } from '@/lib/governance/edition'
import { resolveEntitlements, type WorkspaceCapabilities } from '@/lib/governance/policy'
import { getRuntimeConfig } from '@/lib/runtime-config'
import { renameGeneratedWorkspace, type WorkspaceLocale } from '@/lib/workspace-name'
import { ensurePersonalWorkspace } from '@/lib/personal-workspace'
import type { ListLiveRead } from '@/lib/live/list-read'
import { ownerLiveScope } from '@/lib/live/owner-scope'
import { filterEnterpriseWorkspaceLinks, requireEnterpriseWorkspace } from '@/lib/enterprise/access'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { getEdition, type MikkaEdition } from '@/lib/edition'
import { isServerAdmin } from '@/lib/server-admin'
import { currentRequestScope } from '@/apps/api/src/context'
import { workspaceSelection } from '@/lib/workspace-selection'

const { workspaceDb, workspacePool } = workspaceDatabase
// Private to this exact scalar projection, membership predicate and ordering.
const workspaceChoicesFamily = {}

function workspaceLocale(value: string): WorkspaceLocale {
  return value === 'en' ? 'en' : 'zh-CN'
}

import { WorkspaceError } from '@/lib/workspace-error'
export { WorkspaceError }

export type WorkspaceTransaction = Parameters<Parameters<typeof workspaceDb.transaction>[0]>[0]
type AuthenticatedUser = Awaited<ReturnType<typeof requireUser>>
export type WorkspaceContextOptions = { existingOnly: true }

/** `lock` is 'share' for a read that already holds the workspace share lock: upgrading it to exclusive deadlocks two concurrent readers. */
export async function requireWorkspace(tx: WorkspaceTransaction, workspaceId: string, userId: string, admin = false, principal?: EnterprisePrincipal, lock: 'update' | 'share' = 'update') {
  z.uuid().parse(workspaceId)
  const [row] = await tx.select({ workspace: workspaces, membership: workspaceMembers }).from(workspaces)
    .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(and(eq(workspaces.id, workspaceId), eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active')))
    .for(lock).limit(1)
  if (!row || (admin && row.membership.role !== 'admin')) throw new WorkspaceError('workspaceAccessDenied')
  await requireEnterpriseWorkspace(userId, workspaceId, principal, tx)
  return row
}

export async function loadWorkspaceContext(requestedId?: string, authenticatedUser?: AuthenticatedUser, options?: WorkspaceContextOptions) {
  if (requestedId) z.uuid().parse(requestedId)
  const selection = workspaceSelection(currentRequestScope()?.headers)
  if (selection.present && !selection.workspaceId) throw new WorkspaceError('workspaceAccessDenied')
  const [user, locale] = await Promise.all([authenticatedUser ?? requireUser(), getLocale().then(workspaceLocale)])
  const patWorkspace = (user as typeof user & { [tokenWorkspace]?: string })[tokenWorkspace]
  if (patWorkspace && (requestedId && requestedId !== patWorkspace || selection.workspaceId && selection.workspaceId !== patWorkspace)) throw new WorkspaceError('workspaceAccessDenied')
  // An explicit business target keeps its existing access check. A supplied
  // transport selection is exact: inaccessible choices never fall back home.
  const { organizationId, factorAt, ...context } = await readWorkspaceContext(
    user.id, user.email, user.name, user.image ?? null, patWorkspace ?? requestedId ?? selection.workspaceId ?? '',
    locale, user, options?.existingOnly === true,
  )
  if (selection.present && !context.choices.some(choice => choice.id === selection.workspaceId)) throw new WorkspaceError('workspaceAccessDenied')
  if (!(await filterEnterpriseWorkspaceLinks(user, [{ id: context.workspace.id, organizationId, factorAt }])).length) throw new WorkspaceError('workspaceAccessDenied')
  return patWorkspace ? { ...context, choices: context.choices.filter(choice => choice.id === patWorkspace) } : context
}

// Membership and organization linkage share one fresh read. Only equivalent
// Native callers queued before that SELECT starts may share its observation;
// every later call reads again, even while the earlier result is still pending.
// Enterprise policy and principal checks remain independent for every caller.
// Keep the extra MFA field within the workspace-choice wire budget.
const choiceWorkspace = alias(workspaces, 'w')
const choiceMember = alias(workspaceMembers, 'm')
const choiceOrganization = alias(organizationWorkspaces, 'o')

async function readWorkspaceContext(
  userId: string, email: string, name: string, image: string | null, requestedId: string, locale: WorkspaceLocale,
  reader: AuthenticatedUser, existingOnly: boolean,
) {
  const user = { id: userId, email, name, image }
  const cookieStore = await cookies()
  const readChoices = () => readPendingWorkspaceChoices({
    family: workspaceChoicesFamily, database: workspacePool, request: currentRequestScope(),
    // Missing executor/transaction introspection is not evidence of a safe pool read.
    transaction: typeof workspaceDatabase.workspaceTransactionKey !== 'function' || workspaceDatabase.workspaceTransactionKey() !== null,
    identity: { userId, nativeSessionId: desktopHumanSessionId(), requestedId,
      tokenWorkspaceId: reader[tokenWorkspace], principal: reader[enterprisePrincipal], acting: actingContext.getStore() },
  }, () => workspaceDb.select({ id: choiceWorkspace.id, name: choiceWorkspace.name, kind: choiceWorkspace.kind, role: choiceMember.role, factorAt: sql`${choiceWorkspace.twoFactorRequiredAt}`.mapWith(choiceWorkspace.twoFactorRequiredAt).as('mfa'), organizationId: sql`${choiceOrganization.organizationId}`.mapWith(choiceOrganization.organizationId).as('o') }).from(choiceWorkspace)
    .innerJoin(choiceMember, eq(choiceMember.workspaceId, choiceWorkspace.id))
    .leftJoin(choiceOrganization, eq(choiceOrganization.workspaceId, choiceWorkspace.id))
    .where(and(eq(choiceMember.userId, user.id), eq(choiceMember.status, 'active'),
      or(eq(choiceWorkspace.kind, 'team'), eq(choiceWorkspace.userId, user.id)))).orderBy(asc(choiceWorkspace.createdAt)))

  let choices = await readChoices()
  // The ordinary workspace context also repairs onboarding for people whose first
  // workspace was a team. Existing-only callers authorize without doing maintenance.
  if (!existingOnly && !choices.some(choice => choice.kind === 'personal')) {
    await ensurePersonalWorkspace(user, locale)
    choices = await readChoices()
  }
  const personal = choices.find(choice => choice.kind === 'personal')

  const savedId = cookieStore.get('mikka-workspace')?.value
  // A cookie-less client starts in its own workspace, even if it joined a team first.
  const workspaceId = requestedId || (choices.find(item => item.id === savedId)?.id ?? personal?.id ?? choices[0]?.id)
  let selected = choices.find(item => item.id === workspaceId)
  if (!existingOnly && selected) {
    const nextName = renameGeneratedWorkspace(selected.name, locale, user.name)
    if (nextName) {
      const [owned] = await workspaceDb.select({ userId: workspaces.userId }).from(workspaces).where(eq(workspaces.id, selected.id)).limit(1)
      if (owned?.userId === user.id) {
        const name = nextName.slice(0, 120)
        await workspaceDb.update(workspaces).set({ name }).where(and(eq(workspaces.id, selected.id), eq(workspaces.userId, user.id)))
        choices = choices.map(item => item.id === selected?.id ? { ...item, name } : item)
        selected = choices.find(item => item.id === workspaceId)
      }
    }
  }
  if (!selected) throw new WorkspaceError('workspaceAccessDenied')
  return {
    organizationId: selected.organizationId, factorAt: selected.factorAt,
    workspace: { id: selected.id, name: selected.name, kind: selected.kind },
    choices: choices.map(({ id, name, kind }) => ({ id, name, kind })),
    currentUserId: user.id,
    role: selected.role,
    currentUser: { name: user.name, email: user.email, image: user.image ?? null },
  }
}

export async function loadWorkspaceEntitlements(workspaceId: string, fallbackKind: 'personal' | 'team' = 'personal') {
  const mode = deploymentMode()
  const capabilityOverrides = getRuntimeConfig('planEntitlementOverrides')
  try {
    const [grants] = await workspaceDb
      .select({
        kind: workspaces.kind,
        local: workspaceEntitlements,
        organization: organizationEntitlements,
      })
      .from(workspaces)
      .leftJoin(workspaceEntitlements, eq(workspaceEntitlements.workspaceId, workspaces.id))
      .leftJoin(organizationWorkspaces, eq(organizationWorkspaces.workspaceId, workspaces.id))
      .leftJoin(organizations, and(eq(organizations.id, organizationWorkspaces.organizationId), isNull(organizations.archivedAt)))
      .leftJoin(organizationEntitlements, eq(organizationEntitlements.organizationId, organizations.id))
      .where(eq(workspaces.id, workspaceId))
      .limit(1)
    return resolveEntitlements({
      mode,
      kind: grants?.kind ?? fallbackKind,
      grants: [grants?.local, grants?.organization],
      capabilityOverrides,
    })
  } catch (error) {
    const err = error && typeof error === 'object' ? (error as { code?: unknown; cause?: unknown }) : null
    const cause = err?.cause && typeof err.cause === 'object' ? (err.cause as { code?: unknown }) : null
    const pgCode = (typeof err?.code === 'string' && err.code)
      || (typeof cause?.code === 'string' && cause.code)
      || undefined
    // Fail closed to base plan capabilities only when entitlement tables are
    // absent (PostgreSQL undefined_table SQLSTATE 42P01).
    if (pgCode === '42P01') {
      return resolveEntitlements({ mode, kind: fallbackKind, capabilityOverrides })
    }
    throw error
  }
}

export async function loadWorkspaceSettings(requestedId?: string, authenticatedUser?: AuthenticatedUser) {
  const observedAt = Date.now()
  const context = await loadWorkspaceContext(requestedId, authenticatedUser)
  const workspaceId = context.workspace.id
  const [members, invitations, capabilities] = await Promise.all([
    workspaceDb.select({ userId: workspaceMembers.userId, name: workspaceMembers.name, email: workspaceMembers.email, role: workspaceMembers.role, status: workspaceMembers.status, createdAt: workspaceMembers.createdAt })
      .from(workspaceMembers).where(eq(workspaceMembers.workspaceId, workspaceId)).orderBy(asc(workspaceMembers.createdAt)),
    context.role === 'admin'
      ? workspaceDb.select({ id: workspaceInvitations.id, email: workspaceInvitations.email, role: workspaceInvitations.role, status: workspaceInvitations.status, createdAt: workspaceInvitations.createdAt, expiresAt: workspaceInvitations.expiresAt })
        .from(workspaceInvitations).where(and(eq(workspaceInvitations.workspaceId, workspaceId), eq(workspaceInvitations.status, 'pending'))).orderBy(asc(workspaceInvitations.createdAt))
      : [],
    loadWorkspaceEntitlements(workspaceId, context.workspace.kind).then(entitlements => entitlements.capabilities),
  ])
  // Auth profiles are only queried for members already authorized by the selected workspace.
  const profiles = members.length ? await db.select({ id: users.id, image: users.image }).from(users)
    .where(inArray(users.id, members.map(member => member.userId))) : []
  const images = new Map(profiles.map(profile => [profile.id, profile.image]))
  images.set(context.currentUserId, context.currentUser.image)
  const nextExpiry = invitations.map(invite => invite.expiresAt.getTime()).filter(at => at > observedAt).sort((a, b) => a - b)[0]
  const home = await ownerLiveScope(workspacePool, context.currentUserId)
  const live: { live?: ListLiveRead & { homeWorkspaceId: string | null } } = { live: { ownerId: context.currentUserId, workspaceId, homeWorkspaceId: home?.workspaceId ?? null,
    ...(nextExpiry === undefined ? {} : { deadline: { at: new Date(nextExpiry).toISOString(), afterMs: nextExpiry - observedAt } }),
  } }
  // Optional on the wire for clients that still connect to a pre-edition server.
  const deployment: { edition?: MikkaEdition; serverAdmin?: boolean; capabilities?: WorkspaceCapabilities } = {
    edition: getEdition(),
    serverAdmin: isServerAdmin(context.currentUserId),
    capabilities,
  }
  return {
    ...context,
    ...live,
    ...deployment,
    members: members.map(member => ({ ...member, image: images.get(member.userId) ?? null, createdAt: member.createdAt.toISOString() })),
    invitations: invitations.map(invite => ({ ...invite, createdAt: invite.createdAt.toISOString(), expiresAt: invite.expiresAt.toISOString() })),
  }
}

export type WorkspaceSettings = Awaited<ReturnType<typeof loadWorkspaceSettings>>

import 'server-only'
import { actAs } from '@/lib/acting-user'
import { AgentProfileError } from './agent-profile-definition'
import { FactoryError } from './contract'
import { withFactoryMembership, withFactoryWorkspace } from './workspace-reader'

type FactoryUser = Exclude<Parameters<typeof actAs>[0], string>

async function factoryResponse(userId: string, work: () => Promise<Response>, admit: typeof withFactoryWorkspace): Promise<Response> {
  try {
    return await admit(userId, work)
  } catch (error) {
    // A retry or a question answer can dispatch the next Blueprint worker.
    if (error instanceof AgentProfileError &&
        (error.code === 'workerSetupRequired' || error.code === 'executionReviewDeviceMismatch')) {
      return Response.json({ error: error.code }, { status: error.status, headers: { 'Cache-Control': 'private, no-store' } })
    }
    if (error instanceof FactoryError && error.code === 'factoryNotFound') {
      return Response.json({ error: 'factoryNotFound' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } })
    }
    throw error
  }
}

/** Preserve the full session/PAT principal. Admission owns Workspace and
 * Project resource leases before any Factory application transaction. */
export function factoryHumanWorkspaceResponse(user: FactoryUser | null | undefined, work: () => Promise<Response>): Promise<Response> {
  return user ? actAs(user, () => factoryResponse(user.id, work, withFactoryWorkspace)) : work()
}

/** Profile CRUD and availability keep the same current tenant/principal checks
 * without granting or serializing Project execution. */
export function factoryHumanMembershipResponse(user: FactoryUser | null | undefined, work: () => Promise<Response>): Promise<Response> {
  return user ? actAs(user, () => factoryResponse(user.id, work, withFactoryMembership)) : work()
}

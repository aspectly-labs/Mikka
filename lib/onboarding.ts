import 'server-only'
import { eq } from 'drizzle-orm'
import { ActionFailureError } from './action-error'
import { db } from './db'
import { userOnboarding } from './db/schema'
import { getSession } from './session'

export async function onboardingDone(userId: string) {
  const [row] = await db.select({ userId: userOnboarding.userId }).from(userOnboarding).where(eq(userOnboarding.userId, userId)).limit(1)
  return Boolean(row)
}

async function sessionUserId() {
  const session = await getSession()
  if (!session?.user) throw new ActionFailureError('authRequired')
  return session.user.id
}

/** Bootstrap reports the first completion until the signed-in person resets it. */
export async function completeOnboarding() {
  await db.insert(userOnboarding).values({ userId: await sessionUserId() }).onConflictDoNothing()
}

export async function resetOnboarding() {
  await db.delete(userOnboarding).where(eq(userOnboarding.userId, await sessionUserId()))
}

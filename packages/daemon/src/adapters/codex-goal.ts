import { z } from 'zod'

const nativeGoal = z.object({
  threadId: z.string(),
  objective: z.string(),
  status: z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']),
  tokensUsed: z.number().int().nonnegative(),
  timeUsedSeconds: z.number().int().nonnegative(),
})

export function readCodexGoal(value: unknown, threadId: string, objective: string) {
  const result = nativeGoal.safeParse(value)
  if (!result.success || result.data.threadId !== threadId || result.data.objective !== objective) return null
  const { status, tokensUsed, timeUsedSeconds } = result.data
  return { status, tokensUsed, timeUsedSeconds }
}

export type CodexGoalProgress = NonNullable<ReturnType<typeof readCodexGoal>>

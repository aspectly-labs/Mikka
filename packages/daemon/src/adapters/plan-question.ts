import { randomUUID } from 'node:crypto'
import { runQuestion, type RunQuestion } from '@mikka/protocol/run'
import { z } from 'zod'
import type { EventQueue } from '../agents/child'
import type { ExitEvent } from './types'

const text = z.string().trim().min(1).max(4_000)
const choices = z.array(z.object({ label: text, description: z.string().trim().max(4_000) }))
const claude = z.object({
  questions: z.array(z.object({ question: text, multiSelect: z.boolean(), options: choices.min(2).max(4) })).min(1).max(4),
})
const codex = z.object({
  threadId: z.string(),
  turnId: z.string(),
  questions: z.array(z.object({ question: text, isSecret: z.literal(false).optional(), options: choices.max(20).nullish() })).min(1).max(3),
})

export function codexPlanQuestion(input: unknown, threadId: string, turnId: string) {
  const parsed = codex.safeParse(input)
  if (parsed.success && parsed.data.threadId === threadId && parsed.data.turnId === turnId) return project(parsed.data.questions)
}

export function claudePlanQuestion(input: unknown) {
  const parsed = claude.safeParse(input)
  if (parsed.success) return project(parsed.data.questions)
}

// Only a single-choice question can offer buttons. Preserve all choices in free text otherwise.
function project(questions: { question: string; options?: z.infer<typeof choices> | null; multiSelect?: boolean }[]) {
  const [first] = questions
  const single = questions.length === 1 && !first.multiSelect
  const describe = (question: typeof first) => question.options?.map(({ label, description }) =>
    description ? `${label} — ${description}` : label).join('\n') ?? ''
  const result = runQuestion.safeParse({
    questionId: randomUUID(), kind: 'decision',
    question: single ? first.question : questions.map(q => [q.question, describe(q)].filter(Boolean).join('\n')).join('\n\n'),
    ...(single ? { context: describe(first), options: [...new Set(first.options?.map(option => option.label))] } : {}),
  })
  if (result.success) return result.data
}

export function planQuestionExit(question: RunQuestion, canAsk: boolean | undefined, queue: EventQueue): Omit<ExitEvent, 'type'> {
  if (canAsk) return { outcome: 'succeeded', stopReason: 'asked_human', report: { question, openQuestions: [question.question] } }
  // A runner without durable answers can still offer a read-only follow-up.
  const id = question.questionId
  queue.chunk({ type: 'text-start', id })
  queue.chunk({ type: 'text-delta', id, delta: [question.question, question.context, '`/plan …`'].filter(Boolean).join('\n\n') })
  queue.chunk({ type: 'text-end', id })
  return { outcome: 'succeeded', stopReason: 'plan_finished' }
}

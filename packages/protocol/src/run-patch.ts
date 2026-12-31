import { z } from "zod"
import { runStopReason } from "./run"

/** Each adapter holds its SDK callback. The device link carries the original
 * method, request key and parameters, including option previews and headers. */
const sdkKey = z.string().min(1)
const sdkText = z.string().min(1)
const sdkOption = z.looseObject({ label: sdkText, description: z.string() })
const uniqueKeys = (keys: string[]) => new Set(keys).size === keys.length
const codexInput = z.literal("item/tool/requestUserInput")
const claudeInput = z.literal("AskUserQuestion")

export const nativeQuestion = z.discriminatedUnion("method", [
  z.object({
    method: codexInput, requestId: sdkKey,
    params: z.looseObject({
      threadId: sdkKey, turnId: sdkKey, itemId: sdkKey, isBlocking: z.boolean(),
      questions: z.array(z.looseObject({
        id: sdkKey, header: z.string().optional(), question: sdkText, isOther: z.boolean().optional(),
        isSecret: z.literal(false).optional(), options: z.array(sdkOption).nullish(),
      })).min(1).refine(fields => uniqueKeys(fields.map(field => field.id))),
    }),
  }),
  z.object({
    method: claudeInput, requestId: sdkKey,
    params: z.looseObject({
      questions: z.array(z.looseObject({
        header: z.string().optional(), question: sdkText, multiSelect: z.boolean(),
        options: z.array(sdkOption.extend({ preview: z.string().optional() })).min(2).max(4),
      })).min(1).max(4).refine(fields => uniqueKeys(fields.map(field => field.question))),
    }),
  }),
])
export type NativeQuestion = z.infer<typeof nativeQuestion>

export const nativeAnswer = z.discriminatedUnion("method", [
  z.object({ method: codexInput, requestId: sdkKey, answers: z.record(sdkKey, z.object({ answers: z.array(sdkText).min(1) })) }),
  z.object({ method: claudeInput, requestId: sdkKey, answers: z.record(sdkText, sdkText) }),
])
export type NativeAnswer = z.infer<typeof nativeAnswer>

/** Codex keys its answers by id. Claude Code keys them by the original question. */
export function answersNativeQuestion(request: NativeQuestion, answer: NativeAnswer): boolean {
  if (request.requestId !== answer.requestId || request.method !== answer.method) return false
  const keys = request.method === "AskUserQuestion" ? request.params.questions.map(q => q.question) : request.params.questions.map(q => q.id)
  return keys.length === Object.keys(answer.answers).length && keys.every(key => Object.hasOwn(answer.answers, key))
}

/** The daemon sends live state here. Final state belongs to POST /v1/runs/:runId/complete. */
export const runPatchSchema = z.object({
  inputRequest: nativeQuestion.optional(),
  inputResolved: sdkKey.optional(),
  state: z.enum([
    "queued",
    "preparing",
    "running",
    "waiting_input",
    "finishing",
    "succeeded",
    "stopped",
    "failed",
    "cancelled",
  ]),
  sessionId: z.string().max(500).nullable().optional(),
  worktree: z.string().max(4_000).nullable().optional(),
  error: z.string().max(10_000).nullable().optional(),
  /** An observation-only patch never transitions the run state. */
  observedModel: z.string().trim().min(1).max(500).optional(),
  /** Set on every terminal state. */
  stopReason: runStopReason.optional(),
}).refine(patch => !(patch.inputRequest || patch.inputResolved) ||
  (!(patch.inputRequest && patch.inputResolved) && (patch.state === 'running' || patch.state === 'waiting_input') && !!patch.sessionId && patch.observedModel === undefined),
  { message: "Native input needs a live session", path: ["inputRequest"] })
  .refine(patch => patch.observedModel === undefined || Boolean(patch.sessionId && patch.state === "running"),
  { message: "A model observation requires the running session", path: ["observedModel"] })
export type RunPatch = z.infer<typeof runPatchSchema>

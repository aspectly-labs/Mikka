import type { LanguageModel } from 'ai'
import type { AuthResult } from 'eve/channels/auth'
import { z } from 'zod'
import { parseJsonResult } from '../primitives/json'

const subscriptionRegistration = z.object({
  source: z.string(), event: z.string(),
  input: z.record(z.string(), z.union([z.string(), z.number()])),
  ttlMs: z.null(),
})
export const subscriptionCommandSchema = z.object({
  rootRunId: z.uuid(),
  generation: z.uuid(),
  commandId: z.uuid(),
  calls: z.array(z.object({ name: z.literal('eve__subscribe'), input: subscriptionRegistration })).min(1).max(24),
})
export type SubscriptionCommand = z.infer<typeof subscriptionCommandSchema>

export function subscriptionCommand(auth: AuthResult | null | undefined) {
  if (auth?.authenticator !== 'mikka') return null
  const command = auth.attributes.subscriptionCommand
  if (typeof command !== 'string') return null
  const decoded = parseJsonResult(command)
  if (!decoded.ok) return null
  const parsed = subscriptionCommandSchema.safeParse(decoded.value)
  return parsed.success ? parsed.data : null
}

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>
type Generation = Awaited<ReturnType<Model['doGenerate']>>
type StreamPart = Awaited<ReturnType<Model['doStream']>>['stream'] extends ReadableStream<infer Part> ? Part : never

/** Implements only the model transport for a private, host-authenticated Eve
 * turn. Eve itself executes and settles each of its built-in subscription tools. */
export function subscriptionCommandModel(command: SubscriptionCommand): Model {
  const generate = (options: Parameters<Model['doGenerate']>[0]): Generation => {
    const results = options.prompt.flatMap(message => message.role === 'tool' ? message.content : [])
    const output: unknown[] = []
    const usage = {
      inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    }
    for (const [index, requested] of command.calls.entries()) {
      const toolCallId = `subscription-${command.commandId}-${index}`
      const result = results.find(part => part.type === 'tool-result' && part.toolCallId === toolCallId)
      if (!result || result.type !== 'tool-result') {
        if (!options.tools?.some(tool => tool.type === 'function' && tool.name === requested.name)) {
          throw new Error('eveSubscriptionToolUnavailable')
        }
        return { content: [{ type: 'tool-call', toolCallId, toolName: requested.name, input: JSON.stringify(requested.input) }],
          finishReason: { unified: 'tool-calls', raw: undefined }, usage, warnings: [] }
      }
      const value = result.output
      if (value.type === 'json') output.push(value.value)
      else if (value.type === 'text') {
        try { output.push(JSON.parse(value.value)) }
        catch { output.push(null) }
      } else output.push(null)
    }
    return { content: [{ type: 'text', text: JSON.stringify(output) }],
      finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] }
  }
  return {
    specificationVersion: 'v4', provider: 'mikka.subscription', modelId: 'subscription-command', supportedUrls: {},
    doGenerate: async options => generate(options),
    async doStream(options) {
      const result = generate(options)
      return { stream: new ReadableStream<StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: result.warnings })
          for (const part of result.content) {
            if (part.type === 'tool-call') controller.enqueue(part)
            if (part.type === 'text') {
              controller.enqueue({ type: 'text-start', id: 'receipt' })
              controller.enqueue({ type: 'text-delta', id: 'receipt', delta: part.text })
              controller.enqueue({ type: 'text-end', id: 'receipt' })
            }
          }
          controller.enqueue({ type: 'finish', finishReason: result.finishReason, usage: result.usage })
          controller.close()
        },
      }) }
    },
  }
}

import chineseMessages from '@/messages/zh-CN.json'
import englishMessages from '@/messages/en.json'
import { chatFailure, failureMessageKey, type ChatFailure } from '@/lib/chat-failure'

/** Telegram uses the web refusal text for actionable failures. */
export function failureLine(error: string | null | undefined, locale: 'zh-CN' | 'en' = 'zh-CN'): string | null {
  if (!error) return null
  const failure = chatFailure({ working: false, error })
  return failure && (failure.kind !== 'failed' || failure.cloudCode || failure.reason === 'modelRequired') ? lineFor(failure, locale) : null
}

function lineFor(failure: ChatFailure, locale: 'zh-CN' | 'en'): string {
  const messages = locale === 'en' ? englishMessages : chineseMessages
  const message = failureMessageKey(failure)
  const scope: Record<string, unknown> = message.namespace === 'RunErrors' ? messages.RunErrors : message.namespace === 'Billing.refusal' ? messages.Billing.refusal : messages.Coordinator
  const text = message.key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], scope)
  if (typeof text !== 'string') throw new Error(`missing message ${message.namespace}.${message.key}`)
  return text
}

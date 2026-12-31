import { z } from 'zod'
import type { SuggestionAction, SuggestionSource } from '@/lib/db/schema'

// Kept here rather than imported from the schema so the chat can use this file without the database code.
export const CARD_SOURCES = ['gmail', 'slack', 'notion', 'github', 'linear'] as const satisfies readonly SuggestionSource[]
export const CARD_ACTIONS = ['reply', 'review', 'handle', 'read'] as const satisfies readonly SuggestionAction[]

export const suggestionCardSchema = z.object({
  source: z.enum(CARD_SOURCES),
  action: z.enum(CARD_ACTIONS),
  title: z.string().min(1),
  actionTitle: z.string().nullable(),
  actor: z.string().nullish(),
  url: z.url({ protocol: /^https?$/ }).nullish(),
})
export type SuggestionCard = z.infer<typeof suggestionCardSchema>

/** How each app is written when a sentence mentions it. */
const SOURCE_NAMES: Record<SuggestionSource, string> = { gmail: 'Gmail', slack: 'Slack', notion: 'Notion', github: 'GitHub', linear: 'Linear' }

/** How many characters each quoted value keeps. */
export const CARD_LIMITS = { title: 200, actionTitle: 200, actor: 100, url: 500 } as const

/**
 * A text's words as a person reads them: Markdown and HTML markup, link
 * reference definitions (a bot's hidden metadata such as `[vc]: #…`) and
 * comments taken out, one line. Empty when nothing readable is left.
 */
export function readableText(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
    .replace(/^ {0,3}\[[^\]\n]+\]:[^\n]*$/gm, ' ')
    .replace(/^ {0,3}(```|~~~)[^\n]*$/gm, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/^ {0,3}(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The title as the card shows it: GitHub and Linear write Markdown, so theirs is read as text (an older stored row can still hold raw markup); other apps' titles are left as written. */
function readableTitle(card: Pick<SuggestionCard, 'source' | 'title'>): string {
  return card.source === 'github' || card.source === 'linear' ? readableText(card.title) : card.title
}

function clean(value: string | null | undefined, max: number): string {
  return [...(value ?? '').replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim()
}

/** Only the claimed card supplies this context. The action is the person's
 * selection. Titles and links are untrusted content from the source app. */
export function suggestionMessage(card: SuggestionCard) {
  const link = clean(card.url, CARD_LIMITS.url)
  const url = link && suggestionCardSchema.shape.url.safeParse(link).success ? link : null
  const suggestion = suggestionCardSchema.parse({
    source: card.source,
    action: card.action,
    title: clean(readableTitle(card), CARD_LIMITS.title) || url || SOURCE_NAMES[card.source],
    actionTitle: clean(card.actionTitle, CARD_LIMITS.actionTitle) || null,
    actor: clean(card.actor, CARD_LIMITS.actor) || null,
    url,
  })
  return { text: 'Handle the selected suggestion.', suggestion }
}

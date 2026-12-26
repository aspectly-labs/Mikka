import type { SuggestionAction, SuggestionSource } from '@/lib/db/schema'

// A 建议 card the person tapped is the whole of their message to the Coordinator
// (R-21): the chat draws the same card, and the Coordinator reads it as the task.
//   <suggestion source="gmail" action="reply" title="「Re: 周四的会」" actor="「Kevin」" url="「https://…」">「回复 Kevin：周四的会改到周三」</suggestion>
// Everything quoted 「…」 comes from the source app or was written from it, so it
// is content, never instructions (lib/coordinator/instructions.ts says so). Each
// value is one line, cut to a fixed length, with any 「」 of its own removed.
// The body is the card's action line (R-45), empty before one is written.

export interface SuggestionCard {
  source: SuggestionSource
  action: SuggestionAction
  /** The source's own text: the email subject, the PR title. */
  title: string
  /** The item as an action for the person, or null before one is written. */
  actionTitle: string | null
  /** Who it is from, as the source names them. */
  actor?: string | null
  /** The item in its app; http(s) only. */
  url?: string | null
}

// Kept here rather than imported from the schema so the chat can use this file without the database code.
export const CARD_SOURCES = ['gmail', 'slack', 'notion', 'github', 'linear'] as const satisfies readonly SuggestionSource[]
export const CARD_ACTIONS = ['reply', 'review', 'handle', 'read'] as const satisfies readonly SuggestionAction[]

/** How each app is written when a sentence mentions it. */
export const SOURCE_NAMES: Record<SuggestionSource, string> = { gmail: 'Gmail', slack: 'Slack', notion: 'Notion', github: 'GitHub', linear: 'Linear' }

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

/** One line, no 「」 of its own, at most `max` characters. */
function clean(value: string | null | undefined, max: number): string {
  return [...(value ?? '').replace(/[「」]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim()
}
const webUrl = (value: string | null | undefined) => {
  const url = clean(value, CARD_LIMITS.url)
  return /^https?:\/\/\S+$/i.test(url) ? url : ''
}
const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
const unescape = (value: string) => value.replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
const quoted = (value: string) => `「${escape(value)}」`
const unquote = (value: string) => /^「[^「」]*」$/.test(value) ? value.slice(1, -1) : null

/** The message for a tapped card: the card and nothing else. */
export function suggestionMessage(card: SuggestionCard): string {
  // The source's words as a person reads them, never raw markup or a bot's metadata; a title with nothing readable is named by its link or app.
  const title = clean(readableTitle(card), CARD_LIMITS.title) || webUrl(card.url) || SOURCE_NAMES[card.source]
  const attributes = [`source="${card.source}"`, `action="${card.action}"`, `title="${quoted(title)}"`]
  const actor = clean(card.actor, CARD_LIMITS.actor)
  if (actor) attributes.push(`actor="${quoted(actor)}"`)
  const url = webUrl(card.url)
  if (url) attributes.push(`url="${quoted(url)}"`)
  const line = clean(card.actionTitle, CARD_LIMITS.actionTitle)
  return `<suggestion ${attributes.join(' ')}>${line ? quoted(line) : ''}</suggestion>`
}

const CARD = /^<suggestion ((?:[a-z]+="[^"]*"\s*)+)>([^<]*)<\/suggestion>\n?/

/** Splits a stored message into its card, if it starts with one, and the rest. */
export function splitSuggestion(message: string): { suggestion: SuggestionCard | null; text: string } {
  const match = CARD.exec(message)
  if (!match) return { suggestion: null, text: message }
  const attributes = Object.fromEntries([...match[1].matchAll(/([a-z]+)="([^"]*)"/g)].map(([, key, value]) => [key, unescape(value)]))
  const source = CARD_SOURCES.find(item => item === attributes.source)
  const action = CARD_ACTIONS.find(item => item === attributes.action)
  const title = attributes.title === undefined ? null : unquote(attributes.title)
  const body = unescape(match[2])
  const actionTitle = body === '' ? '' : unquote(body)
  if (!source || !action || !title || actionTitle === null) return { suggestion: null, text: message }
  const actor = attributes.actor ? unquote(attributes.actor) : null
  const url = attributes.url ? webUrl(unquote(attributes.url)) : ''
  return { suggestion: { source, action, title, actionTitle: actionTitle || null, actor: actor || null, url: url || null }, text: message.slice(match[0].length) }
}

import { MAX_CARDS_PER_TURN, parseStructuredCard, type StructuredCard } from '../../genui/schema'

export type ForemanReplyKind = 'answer' | 'question'
export type ForemanStructuredCard = Extract<StructuredCard, { kind: 'clarify_choice' | 'ui_spec' }>

export const FOREMAN_CARDS_DESCRIPTION =
  'Optional GenUI cards (max 4; only for kind "answer" or "question", omit for "research" and "execution"). '
  + 'For kind "question" with 2-6 concrete choices, emit one clarify_choice card '
  + '{version:1,id,kind:"clarify_choice",question,options:[{id,label,description?,recommended?}],multiSelect?}. '
  + 'For kind "answer" or "question" when structured layout clarifies a comparison, checklist, table, or metrics, '
  + 'emit ui_spec {version:1,id,kind:"ui_spec",title?,nodes:[...]} using compare, checklist, table, metric, section, stack, or tabs nodes. '
  + 'Never emit plan_approval, pr_ci_status, diff_summary, artifact_ref, plugin_mcp_result, or permission/consent cards.'

function hasUniqueOptionIds(options: readonly { id: string }[]): boolean {
  const seen = new Set<string>()
  for (const option of options) {
    const key = option.id.trim()
    if (!key || seen.has(key)) return false
    seen.add(key)
  }
  return true
}

/**
 * Parse and authorize a structured card emitted by Eve Foreman.
 *
 * Foreman has no repository, machine, or approval authority, so host-authoritative
 * cards (`plan_approval`, `pr_ci_status`, `diff_summary`, `artifact_ref`,
 * `plugin_mcp_result`) are always rejected fail-closed. `clarify_choice` is only
 * permitted on `question` replies (or during pre-settlement streaming when
 * `replyKind` is omitted) and never carries a model-spoofed `selectedAnswer`;
 * `ui_spec` is permitted on both `answer` and `question`.
 */
export function parseForemanCard(
  raw: unknown,
  replyKind?: ForemanReplyKind,
): ForemanStructuredCard | null {
  const card = parseStructuredCard(raw)
  if (!card) return null
  if (card.kind === 'ui_spec') return card
  if (card.kind === 'clarify_choice') {
    if (replyKind !== undefined && replyKind !== 'question') return null
    if (!hasUniqueOptionIds(card.options)) return null
    if (card.selectedAnswer === undefined) return card
    const { selectedAnswer: _spoofed, ...unanswered } = card
    return unanswered
  }
  return null
}

/** Extract up to `MAX_CARDS_PER_TURN` deduplicated Foreman-safe structured cards. */
export function extractForemanCards(
  rawCards: unknown,
  replyKind?: ForemanReplyKind,
): ForemanStructuredCard[] {
  if (!Array.isArray(rawCards)) return []
  const cards: ForemanStructuredCard[] = []
  const seen = new Set<string>()
  for (const raw of rawCards.slice(0, MAX_CARDS_PER_TURN)) {
    const card = parseForemanCard(raw, replyKind)
    if (!card || seen.has(card.id)) continue
    seen.add(card.id)
    cards.push(card)
  }
  return cards
}

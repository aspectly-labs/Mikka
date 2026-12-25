/**
 * Unified Shared Conversation / Thread / Subagent Protocol Primitive.
 *
 * Aligns Mikka's four conversation surfaces — Bot DM (`bot:<id>`), Group Chat (`group:<id>`),
 * Task Thread (`thread:<id>`), and Read-Only Subagent (`subagent:<id>`) — into ONE canonical
 * typed contract modeled after OpenAI Codex's `app-server-ts` (`Thread / Turn / ThreadItem /
 * CollabAgentState`) and Orca's settled subagent view.
 */

export {
  assertConversationId,
  botConversationId,
  computeDurationMs,
  formatConversationId,
  fromLegacyAdapterThreadId,
  groupConversationId,
  isActiveConversationStatus,
  isConversationId,
  isConversationIdOfKind,
  isConversationKind,
  isTerminalConversationStatus,
  isValidConversationRawId,
  isWorkingConversationStatus,
  isoFromUnixSeconds,
  MIKKA_CONVERSATION_KINDS,
  MIKKA_CONVERSATION_PREFIXES,
  MIKKA_CONVERSATION_STATUSES,
  MIKKA_SUBAGENT_STATUSES,
  MIKKA_TURN_STATUSES,
  normalizeConversationStatus,
  normalizeIsoTimestamp,
  normalizeSubagentStatus,
  parseConversationId,
  subagentConversationId,
  threadConversationId,
  type ConversationStatusInput,
  type MikkaBotConversationId,
  type MikkaConversationId,
  type MikkaConversationKind,
  type MikkaConversationRef,
  type MikkaConversationStatus,
  type MikkaGroupConversationId,
  type MikkaSubagentConversationId,
  type MikkaSubagentStatus,
  type MikkaThreadConversationId,
  type MikkaTurnStatus,
  type TimestampInput,
} from './conversation-protocol-ids'

export {
  assertConversationShellInvariants,
  buildConversationShellCollection,
  filterShellsByKind,
  isReadOnlyConversation,
  isSubagentShell,
  type MikkaBotConversationShell,
  type MikkaConversationShell,
  type MikkaConversationShellBase,
  type MikkaConversationShellCollection,
  type MikkaGroupConversationShell,
  type MikkaSubagentConversationShell,
  type MikkaThreadConversationShell,
} from './conversation-protocol-shells'

export {
  groupItemsIntoTurns,
  MIKKA_PROTOCOL_ITEM_TYPES,
  MIKKA_TOOL_KINDS,
  MIKKA_TOOL_STATUSES,
  type GroupItemsIntoTurnsOptions,
  type MikkaApprovalItem,
  type MikkaApprovalSource,
  type MikkaApprovalStatus,
  type MikkaMessageItem,
  type MikkaMessageRole,
  type MikkaNoticeKind,
  type MikkaNoticeLevel,
  type MikkaProtocolItem,
  type MikkaProtocolItemBase,
  type MikkaProtocolItemType,
  type MikkaProtocolTurn,
  type MikkaProtocolTurnError,
  type MikkaQuestionItem,
  type MikkaQuestionOption,
  type MikkaQuestionPrompt,
  type MikkaQuestionStatus,
  type MikkaSpeaker,
  type MikkaStatusNoticeItem,
  type MikkaSubagentSummaryItem,
  type MikkaToolItem,
  type MikkaToolKind,
  type MikkaToolStatus,
} from './conversation-protocol-items'

export {
  assertHistoryPageInvariants,
  mergeHistoryPages,
  normalizeApprovalItem,
  normalizeHistoryCursor,
  normalizeHistoryPage,
  normalizeQuestionItem,
  type ApprovalItemInput,
  type MikkaHistoryPage,
  type NormalizeHistoryPageInput,
  type QuestionItemInput,
  type QuestionPromptInput,
  type RawHistoryCursor,
} from './conversation-protocol-pagination'

export {
  normalizeBotHistoryPage,
  normalizeBotShell,
  type BotChatItemInput,
  type BotChatToolInput,
  type BotHistoryInput,
  type BotShellInput,
} from './conversation-protocol-bot'

export {
  normalizeGroupHistoryPage,
  normalizeGroupShell,
  type GroupExchangeInput,
  type GroupHistoryInput,
  type GroupMemberInput,
  type GroupMessageInput,
  type GroupShellInput,
} from './conversation-protocol-group'

export {
  normalizeSubagentHistoryPage,
  normalizeThreadHistoryPage,
  normalizeThreadShell,
  type ThreadHistoryInput,
  type ThreadRowInput,
  type ThreadShellInput,
  type ThreadStepInput,
} from './conversation-protocol-thread'

export {
  normalizeSubagentShell,
  normalizeSubagentSummaryItem,
  type SubagentFactsInput,
  type SubagentShellInput,
} from './conversation-protocol-subagent'

import { normalizeBotShell, type BotShellInput } from './conversation-protocol-bot'
import { normalizeGroupShell, type GroupShellInput } from './conversation-protocol-group'
import type {
  MikkaBotConversationShell,
  MikkaConversationShell,
  MikkaGroupConversationShell,
  MikkaSubagentConversationShell,
  MikkaThreadConversationShell,
} from './conversation-protocol-shells'
import { normalizeSubagentShell, type SubagentShellInput } from './conversation-protocol-subagent'
import { normalizeThreadShell, type ThreadShellInput } from './conversation-protocol-thread'

export type PolymorphicShellInput =
  | ({ readonly kind: 'bot' } & BotShellInput)
  | ({ readonly kind: 'group' } & GroupShellInput)
  | ({ readonly kind: 'thread' } & ThreadShellInput)
  | ({ readonly kind: 'subagent' } & SubagentShellInput)

export function normalizeConversationShell(
  input: { readonly kind: 'bot' } & BotShellInput,
): MikkaBotConversationShell
export function normalizeConversationShell(
  input: { readonly kind: 'group' } & GroupShellInput,
): MikkaGroupConversationShell
export function normalizeConversationShell(
  input: { readonly kind: 'thread' } & ThreadShellInput,
): MikkaThreadConversationShell
export function normalizeConversationShell(
  input: { readonly kind: 'subagent' } & SubagentShellInput,
): MikkaSubagentConversationShell
export function normalizeConversationShell(input: PolymorphicShellInput): MikkaConversationShell
export function normalizeConversationShell(input: PolymorphicShellInput): MikkaConversationShell {
  switch (input.kind) {
    case 'bot':
      return normalizeBotShell(input)
    case 'group':
      return normalizeGroupShell(input)
    case 'thread':
      return normalizeThreadShell(input)
    case 'subagent':
      return normalizeSubagentShell(input)
  }
}

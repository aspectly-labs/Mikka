export const COMPUTER_EVENT_PAGE_SIZE = 100
export type ComputerEventPage = { events: { id: string; data: unknown }[]; cursor: string; hasMore: boolean }

/** PostgreSQL bigint cursors stay strings, including beyond JS's safe integer range. */
export function computerEventCursor(value: unknown): string | null {
  return typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= BigInt('9223372036854775807') ? value : null
}

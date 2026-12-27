export const SEND_KEYS = ['enter', 'modEnter'] as const
export type SendKey = (typeof SEND_KEYS)[number]

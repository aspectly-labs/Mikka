import { z } from 'zod'
import { botViewSchema, computerStateSchema, viewerGrantSchema } from '@mikka/protocol/computer'
import { computerRequest as call } from '@/lib/computer/request'
import { ComputerRequestError } from './request-error'
import { mockComputer } from './mock'
import type { ComputerEvent, ComputerState, ViewerGrant, ViewerMode } from './types'
import { getPublicComputerMock } from '@/lib/env/public'

/** Explicit demo mode; real Bot IDs use the authenticated E2B routes by default. */
export const computerMock = getPublicComputerMock() === '1'
/** The component library's demo bots (ids start with "demo-") always play the mock. */
export const isMockedComputer = (botId: string) => computerMock || botId.startsWith('demo-')

export { ComputerRequestError }

const botPath = (botId: string, rest = '') => `/api/bots/${encodeURIComponent(botId)}/computer${rest}`

export type ComputerRead = ComputerState & { requestedAt: number }

export const computerApi = {
  bots: () => call<unknown>('/api/bots').then(value => z.array(botViewSchema).parse(value)),
  state: async (botId: string): Promise<ComputerRead> => {
    const requestedAt = performance.now()
    const state = isMockedComputer(botId) ? await mockComputer.state(botId) : computerStateSchema.parse(await call<ComputerState>(botPath(botId)))
    // Keep the request start with the cached result, so network and remount
    // time cannot restart a server-observed expiry.
    return { ...state, requestedAt }
  },
  wake: (botId: string) => isMockedComputer(botId) ? mockComputer.wake(botId) : call<null>(botPath(botId, '/wake'), { method: 'POST' }),
  viewer: (botId: string, mode: ViewerMode) => isMockedComputer(botId) ? mockComputer.viewer(botId, mode) : call<ViewerGrant>(botPath(botId, '/viewer'), { method: 'POST', json: { mode } }).then(value => viewerGrantSchema.parse(value)),
  takeover: (botId: string, userId: string) => isMockedComputer(botId) ? mockComputer.takeover(botId, userId) : call<ViewerGrant>(botPath(botId, '/takeover'), { method: 'POST' }).then(value => viewerGrantSchema.parse(value)),
  handback: (botId: string) => isMockedComputer(botId) ? mockComputer.handback(botId) : call<null>(botPath(botId, '/handback'), { method: 'POST' }),
}

/**
 * Workspace-wide computer pushes. Only the mock sends them: GET /api/computer/events
 * carries sub-agent updates, never computer.* events, so a real bot's computer is
 * refreshed by the shared LiveChannels invalidations and observed expiry deadlines.
 * Opening the subagent stream here would deliver no computer state.
 */
export function subscribeComputerEvents(listener: (event: ComputerEvent) => void, mocked = computerMock): () => void {
  if (mocked) return mockComputer.subscribe(listener)
  return () => {}
}

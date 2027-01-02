import { safeErrorSummary } from './primitives/cleanup'

/**
 * Unsent drafts and scoped browsing state belong to the authenticated person
 * (drafts and prompt history in localStorage, the rest in the window's session). A successful logout clears them without removing browser preferences.
 */
const CHAT_DRAFT_PREFIX = 'mikka:draft:'
const VIEW_STATE_PREFIX = 'mikka:view:'

export function clearChatDrafts() {
  // Drafts and prompt history are kept in localStorage so they survive a closed window; logout removes them too.
  for (const storage of [() => sessionStorage, () => localStorage]) {
    try {
      const store = storage()
      for (const key of Object.keys(store)) {
        if (key.startsWith(CHAT_DRAFT_PREFIX) || key.startsWith(VIEW_STATE_PREFIX)) store.removeItem(key)
      }
    } catch (error) {
      console.warn('[chat-drafts] storage unavailable', safeErrorSummary(error))
    }
  }
}

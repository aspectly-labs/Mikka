import { capturePendingReadDispatch } from '@/lib/swr/read-observer'
import { isBatchReadAction } from '@/lib/desktop-rpc/read-batch-contract'
import { callRemoteAction } from '@/lib/client-runtime/rpc'
import { isSnapshotReadAction } from '@/lib/client-runtime/snapshot-reads'
import { localeOf } from './location'
import { enqueueRead } from './read-batch'

export { callRemoteAction, DesktopTransportError } from '@/lib/client-runtime/rpc'
export { resetReadBatchScope } from './read-batch'

const nativeTransport = { endpoint: '/api/desktop/rpc', credentials: 'omit', header: 'x-mikka-desktop-protocol' } as const
const workspaceSelector = () => new URLSearchParams(window.location.search).get('workspace')

/** The renderer has no auth headers. Electron's scheme handler supplies them in
 * main, so even a compromised page cannot read or export its session credential. */
export function callAction<T = unknown>(action: string, args: unknown[], isCurrent?: () => boolean): Promise<T> {
  if (!isBatchReadAction(action)) return callRemoteAction(action, args, { ...nativeTransport, isCurrent })
  const onDispatch = isSnapshotReadAction(action) ? capturePendingReadDispatch() : undefined
  return enqueueRead(action, args, {
    locale: localeOf(window.location.pathname), workspace: workspaceSelector(), currentWorkspace: workspaceSelector, isCurrent,
    ...(onDispatch ? { onDispatch } : {}),
  }, (action, args, context) => callRemoteAction(action, args, { ...nativeTransport, ...context }))
}

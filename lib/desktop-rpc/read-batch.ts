import { channel } from 'node:diagnostics_channel'
import { ActionFailureError } from '../action-error'
import { WorkspaceError } from '../workspace-error'
import { withRpcActionLog } from '../request-log'
import { invokeDesktopAction, type DesktopActions } from './handler'
import type { ReadBatchItem } from './read-batch-contract'
import { withReadBatchContext } from './read-batch-context'
import type { ParsedReadBatch } from './schema-primitives'

const actionErrors = channel('mikka.request.error')

export function createReadBatch(registry: () => DesktopActions) {
  return async (calls: ParsedReadBatch): Promise<ReadBatchItem[]> => {
    const actions = registry()
    const prepared = calls.map(call => {
      if (!Object.hasOwn(actions, call.action)) throw new TypeError('desktop_rpc_request_invalid')
      return { name: call.action, action: actions[call.action], args: call.args as never[] }
    })
    return withReadBatchContext(async () => {
      let authFailure: ActionFailureError | undefined
      const items = await Promise.all(prepared.map(({ name, action, args }) => withRpcActionLog<ReadBatchItem>(name, async () => {
        try {
          const result = await invokeDesktopAction(action, args)
          // Cached-list actions preserve expected failures as ActionResult.
          // A revoked identity must still reach Main as the ordinary HTTP 401.
          if (result && typeof result === 'object' && 'error' in result && result.error === 'authRequired') throw new ActionFailureError('authRequired')
          return { ok: true, result }
        } catch (error) {
          actionErrors.publish(error)
          if (error instanceof ActionFailureError) {
            if (error.code === 'authRequired') authFailure ??= error
            return { ok: false, status: error.code === 'authRequired' ? 401 : 400, error: { code: error.code } }
          }
          if (error instanceof WorkspaceError) return { ok: false, status: 403, error: { code: 'workspaceAccessDenied' } }
          return { ok: false, status: 500, error: { code: 'desktop_rpc_failed' } }
        }
      }, item => item.ok ? 200 : item.status)))
      // All item work and diagnostics settle before the request's identity and
      // batch-only memo are released, including when a reader rejects auth.
      if (authFailure) throw authFailure
      return items
    }, prepared.map(item => item.name))
  }
}

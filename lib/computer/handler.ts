import { RouteResponse } from '@/lib/server-runtime/server'
import { z } from 'zod'
import { viewerRequestSchema } from '@mikka/protocol/computer'
import { ComputerError, type ComputerStore } from './store'
import { ActionFailureError } from '@/lib/action-error'
import { PaidResourceError } from '../abuse/policy'
import { toMikkaErrorContract } from '../primitives/error-contract'
import { routeError } from '../primitives/define-route'
import { E2BKeyError, publicE2BErrorCode } from '@/lib/secrets/flag'

type Actor = { userId: string; workspaceId: string }

export function computerUnavailable(error: unknown, lookup?: 'session' | 'workspace') {
  if (lookup === 'session') throw error
  return RouteResponse.json({ error: 'Cloud computer is unavailable' }, { status: 503, headers: { 'Cache-Control': 'private, no-store' } })
}

export function createComputerHandler(store: Pick<ComputerStore, 'state' | 'operate'>, wakeWorker?: (actor: Actor, botId: string) => Promise<void>) {
  return async function computerRoute(actor: Actor, request: Request, botId: string, action?: 'wake' | 'viewer' | 'takeover' | 'handback') {
    const response = (body: unknown, status = 200) => RouteResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
    try {
      if (request.method !== 'GET' && request.headers.get('origin') !== new URL(request.url).origin) return response({ error: 'Invalid origin' }, 403)
      z.uuid().parse(botId)
      if (!action) return response(await store.state(actor, botId))
      const mode = action === 'viewer' ? viewerRequestSchema.parse(await request.json()).mode : 'view'
      let result
      try {
        result = await store.operate(actor, botId, action, mode)
      } catch (error) {
        if (action === 'wake' && error instanceof ComputerError && error.status === 409 && error.message === 'Computer provisioning in progress') return response(null, 202)
        throw error
      }
      // Provision after operate commits: worker provisioning takes its own
      // machine lease and must not wait on the desktop transaction's row lock.
      if (action === 'wake' && wakeWorker) await wakeWorker(actor, botId)
      return response(result, action === 'wake' ? 202 : 200)
    } catch (error) {
      if (error instanceof ActionFailureError) return response({ error: error.code }, 403)
      if (error instanceof PaidResourceError) return routeError(toMikkaErrorContract(error))
      if (error instanceof E2BKeyError) return response({ error: publicE2BErrorCode(error.code) }, 503)
      if (error instanceof ComputerError) return response({ error: error.message }, error.status)
      if (error instanceof z.ZodError || error instanceof SyntaxError) return response({ error: 'Invalid request' }, 400)
      // Provider errors may contain request URLs or headers. Never serialize them: the log
      // gets a fixed code (or the error's class name) and the sandbox id, the response neither.
      console.error(JSON.stringify({ event: 'cloud_computer_failed', action: action ?? null, botId, ...failure(error) }))
      return computerUnavailable(error)
    }
  }
}

function failure(error: unknown) {
  const { code, sandboxId, name } = (error && typeof error === 'object' ? error : {}) as { code?: unknown; sandboxId?: unknown; name?: unknown }
  return {
    code: typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code) ? code : typeof name === 'string' && /^\w{1,64}$/.test(name) ? name : 'unknown',
    ...(typeof sandboxId === 'string' && /^[a-z0-9]{1,64}$/.test(sandboxId) ? { sandboxId } : {}),
  }
}

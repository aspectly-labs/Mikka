import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { actionErrorStatus } from '@/lib/action-status'
// semantic-lint-allow: no-direct-tenant-sql — module import path, not SQL
import { ARTIFACT_MAX_BYTES } from '@/lib/artifacts/limits'
// semantic-lint-allow: no-direct-tenant-sql — module import path, not SQL
import { artifactSaveVersionPayload } from '@/lib/artifacts/share-input'
// semantic-lint-allow: no-direct-tenant-sql — module import path, not SQL
import { saveArtifactVersion } from '@/lib/artifacts/store'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { defineRoute } from '@/lib/primitives/define-route'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { artifactOutsideToken } from '@/lib/tokens/scope'
import { loadWorkspaceContext } from '@/lib/workspace-access'

const NO_STORE = { 'Cache-Control': 'private, no-store' }
// Keep raw JSON body bounded cleanly above ARTIFACT_MAX_BYTES.markdown so
// oversized user edits return 413 instead of buffering unbounded payloads.
const MAX_BODY_BYTES = ARTIFACT_MAX_BYTES.markdown + 128 * 1024

const json = (body: unknown, status: number) => Response.json(body, { status, headers: NO_STORE })

async function readBoundedJson(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 | 415 }> {
  const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') return { ok: false, status: 415 }
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { ok: false, status: 413 }
  if (!request.body) return { ok: false, status: 400 }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > MAX_BODY_BYTES) {
        await reader.cancel()
        return { ok: false, status: 413 }
      }
      chunks.push(next.value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) }
  } catch {
    return { ok: false, status: 400 }
  }
}

/**
 * `POST /api/artifacts/<artifactId>/versions`: saves an authenticated workspace
 * user's inline edit to an owned native Markdown artifact as a new immutable
 * version (`latestVersion + 1`). Enforces the same tenant/token/editability
 * and optimistic concurrency guarantees as the server action and Desktop RPC.
 */
export const POST = defineRoute<'mobile-or-session', 'none', { artifactId: string }>(
  {
    // semantic-lint-allow: no-direct-tenant-sql — route template literal, not SQL
    route: '/api/artifacts/[artifactId]/versions',
    auth: 'mobile-or-session',
    origin: 'native-mobile-allowed',
    workspace: 'none',
    write: true,
    freshSession: true,
  },
  async ({ request, user, params }) => {
    const id = z.uuid().safeParse(params.artifactId)
    if (!id.success) return json({ error: 'artifactNotFound' }, 404)
    if (await artifactOutsideToken(user, id.data)) return json({ error: 'artifactNotFound' }, 404)

    const body = await readBoundedJson(request)
    if (!body.ok) {
      return json({ error: body.status === 413 ? 'artifactContentTooLarge' : 'validationGeneric' }, body.status)
    }
    const parsed = artifactSaveVersionPayload.safeParse(body.value)
    if (!parsed.success) return json({ error: 'validationGeneric' }, 400)

    const context = await loadWorkspaceContext(undefined, user)
    const authorName = user.name?.trim() || user.email?.trim() || 'User'
    try {
      const saved = await saveArtifactVersion(
        {
          id: user.id,
          authorName,
          [tokenWorkspace]: context.workspace.id,
          [enterprisePrincipal]: user[enterprisePrincipal],
        },
        id.data,
        parsed.data,
      )
      if ('error' in saved) {
        if (saved.error === 'version_conflict') {
          return json({
            error: 'artifactVersionConflict',
            code: 'version_conflict',
            ...(saved.currentVersion === undefined
              ? {}
              : { currentVersion: saved.currentVersion, params: { currentVersion: saved.currentVersion } }),
          }, 409)
        }
        if (saved.error === 'not_found') return json({ error: 'artifactNotFound' }, 404)
        if (saved.error === 'not_editable') return json({ error: 'artifactNotEditable' }, 422)
        if (saved.error === 'too_large') return json({ error: 'artifactContentTooLarge' }, 413)
        return json({ error: 'artifactContentEmpty' }, 400)
      }
      return json(saved, 201)
    } catch (error) {
      if (error instanceof ActionFailureError) {
        const status = error.code === 'workspaceAccessDenied' ? 403 : actionErrorStatus(error.code)
        return json({ error: error.code, ...(error.params ? { params: error.params } : {}) }, status)
      }
      throw error
    }
  },
)

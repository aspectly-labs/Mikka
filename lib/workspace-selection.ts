import { z } from 'zod'

/** A request preference, never an identity or a credential's tenant grant. */
export const WORKSPACE_SELECTION_HEADER = 'x-mikka-workspace-id'

export function selectedWorkspaceId(value: unknown): string | null {
  const parsed = z.uuid().safeParse(value)
  return parsed.success ? parsed.data.toLowerCase() : null
}

/** Missing is optional. Duplicate or malformed input must fail route validation. */
export function workspaceIdQuery(input: { request: Request } | URLSearchParams): string | undefined | null {
  const query = 'request' in input ? new URL(input.request.url).searchParams : input
  const ids = query.getAll('workspaceId')
  if (!ids.length) return undefined
  return ids.length === 1 ? selectedWorkspaceId(ids[0]) : null
}

export function workspaceSelection(headers?: Pick<Headers, 'get'>) {
  const value = headers?.get(WORKSPACE_SELECTION_HEADER)
  return value === null || value === undefined
    ? { present: false as const, workspaceId: null }
    : { present: true as const, workspaceId: selectedWorkspaceId(value) }
}

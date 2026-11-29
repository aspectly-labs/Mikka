/** Workspace error codes shared by browser response validators and server owners. */
export const WORKSPACE_ERROR_CODES = [
  'workspace_not_found', 'workspace_machine_unavailable', 'workspace_checkout_unavailable',
  'workspace_path_unavailable', 'workspace_version_conflict', 'workspace_limit_exceeded',
  'workspace_request_expired', 'workspace_unsupported', 'workspace_invalid_request',
] as const
export type WorkspaceErrorCode = typeof WORKSPACE_ERROR_CODES[number]

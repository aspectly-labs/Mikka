/** Internal scope marker on PAT-authenticated API users; never serialized. */
export const tokenWorkspace = Symbol('personal-access-token-workspace')

/** Credential revision established by the token store, carried only inside the server. */
export const tokenRevision = Symbol('personal-access-token-revision')

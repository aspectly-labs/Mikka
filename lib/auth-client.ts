'use client'
import { createAuthClient } from 'better-auth/client'
import { multiSessionClient } from 'better-auth/client/plugins'
import { withBasePath } from '@/lib/base-path'

// Only site cookie sessions can reserve their identities before a remote login.
export const cloudAuthClient = createAuthClient({
  baseURL: window.location.origin,
  basePath: withBasePath('/api/auth'),
  plugins: [multiSessionClient()],
})

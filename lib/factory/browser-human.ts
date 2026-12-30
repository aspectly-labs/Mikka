import { humanSessionHeaders } from '@/lib/desktop-rpc/handler'

/** Retain the full verified principal for workspace and enterprise admission. */
export async function factoryBrowserSession<T extends { user: { id: string }; session: { id: string } }>(
  request: Request,
  getSession: (headers: Headers) => Promise<T | null>,
): Promise<T | null> {
  const headers = humanSessionHeaders(request)
  return headers ? getSession(headers) : null
}

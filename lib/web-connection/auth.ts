import { withBasePath } from '@/lib/base-path'

export function webAuthSignInPath(flow: { state: string; callback: string }): string {
  const query = new URLSearchParams({ web: '1', web_state: flow.state, web_callback: flow.callback })
  return withBasePath(`/sign-in?${query}`)
}

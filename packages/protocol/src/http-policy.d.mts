export const baseSecurityHeaders: {
  readonly 'x-content-type-options': 'nosniff'
  readonly 'referrer-policy': 'strict-origin-when-cross-origin'
  readonly 'strict-transport-security': 'max-age=63072000'
  readonly 'x-frame-options': 'SAMEORIGIN'
  readonly 'permissions-policy': 'camera=(), microphone=(self), geolocation=()'
}

export function isMachinePath(pathname: string): boolean
export function isPagePath(pathname: string): boolean
export function securityHeaders(pathname: string, current?: HeadersInit): Headers
export function applySecurityHeaders(request: Request, response: Response): Response
export function trailingSlashRedirect(request: Request): Response | undefined

export type HttpPolicyEnvironment = {
  production?: boolean
  legacyHost?: string
  origin?: string
  edition?: string
}

export type HttpPolicyDependencies = {
  parseMediaType: (accept: string, supported: string[]) => string | undefined
  parseLanguages: (acceptLanguage: string) => string[]
  matchLocales: (requested: string[], available: string[], defaultLocale: string) => string
  environment?: () => HttpPolicyEnvironment
}

export type LocalizedPage = {
  locale: 'en' | 'zh-CN'
  redirect?: Response
  cookies?: string[]
}

export type HttpPolicy = {
  prefersServerHtml(request: Request): boolean
  pageRedirect(request: Request, options?: HttpPolicyEnvironment): Response | undefined
  localizePage(request: Request): LocalizedPage
  pageResponse(request: Request, render: () => string | Promise<string>, options?: HttpPolicyEnvironment): Promise<Response>
}

export function createHttpPolicy(dependencies: HttpPolicyDependencies): HttpPolicy

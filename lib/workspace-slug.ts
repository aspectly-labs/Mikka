export const WORKSPACE_SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]{1,62}[a-z0-9])$/

/**
 * Top-level path segments reserved for system, auth, infra, app, and locale routes
 * so a workspace URL (`<origin>/<slug>`) can never shadow a built-in route.
 */
const RESERVED_WORKSPACE_SLUGS: ReadonlySet<string> = new Set([
  // System, API & infrastructure
  'api', 'v1', 'trpc', 'w', 'a', 'mikka', 'assets', '_next', '.well-known',
  'static', 'public', 'health', 'status', 'metrics', 'admin', 'system',
  'internal', 'cloud', 'webhooks', 'webhook', 'mcp', 'rpc', 'ws', 'live',
  'cdn', 'files', 'uploads', 'downloads',
  // Auth & account
  'auth', 'login', 'logout', 'signin', 'sign-in', 'signup', 'sign-up',
  'register', 'oauth', 'sso', 'callback', 'device', 'devices',
  'forgot-password', 'reset-password', 'verify-email', 'account', 'profile',
  'session', 'sessions',
  // App & product routes
  'settings', 'dashboard', 'invite', 'organization-invite', 'join',
  'workspaces', 'workspace', 'teams', 'team', 'projects', 'project',
  'issues', 'issue', 'tasks', 'task', 'threads', 'thread', 'bots', 'bot', // semantic-lint-allow: no-direct-tenant-sql — URL path segments reserved against workspace slugs, not SQL
  'agents', 'agent', 'artifacts', 'artifact', 'automations', 'automation', // semantic-lint-allow: no-direct-tenant-sql — URL path segments reserved against workspace slugs, not SQL
  'plugins', 'plugin', 'memory', 'suggestions', 'billing', 'pricing',
  'preview', 'onboarding', 'home', 'app', 'new', 'search', 'help', 'docs',
  'support', 'about', 'blog', 'terms', 'privacy', 'security', 'legal',
  'contact', 'enterprise', 'download', 'desktop', 'mobile', 'cli',
  // Locales (including legacy prefixes)
  'en', 'en-us', 'en-gb', 'zh', 'zh-cn', 'zh-tw', 'zh-hk',
  'ja', 'ko', 'fr', 'de', 'es', 'pt',
])

export function isReservedWorkspaceSlug(slug: string): boolean {
  return RESERVED_WORKSPACE_SLUGS.has(slug.trim().toLowerCase())
}

export function isValidWorkspaceSlug(slug: string): boolean {
  return WORKSPACE_SLUG_PATTERN.test(slug) && !isReservedWorkspaceSlug(slug)
}

/** Extract a workspace slug from a single-segment app pathname (`/<slug>`), or null for reserved/invalid paths. */
export function extractWorkspaceSlug(pathname: string): string | null {
  const slug = pathname.slice(1)
  return pathname.startsWith('/') && isValidWorkspaceSlug(slug) ? slug : null
}

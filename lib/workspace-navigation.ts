type WorkspaceSection = 'coordinator' | 'all-issues' | 'plugins' | 'automations' | 'artifacts'

interface WorkspaceTarget {
  section?: WorkspaceSection
  bot?: string | null
  issue?: string | null
  thread?: string | null
  artifact?: string | null
  automation?: string
}

/** Server links start at the app root. Callers add their own base path and origin. */
export function workspaceLink(place: WorkspaceTarget, workspaceId?: string): string {
  const params = new URLSearchParams()
  const { section, bot, issue, thread, artifact } = place
  if (section && section !== 'coordinator') params.set('section', section)
  else if (bot) params.set('bot', bot)
  else if (section === 'coordinator' && issue) params.set('section', section)
  if (issue) params.set('issue', issue)
  if (thread) params.set('thread', thread)
  if (artifact) params.set('artifact', artifact)
  if (place.automation) params.set('automation', place.automation)
  if (workspaceId !== undefined) params.set('workspace', workspaceId)
  return params.size ? `/?${params}` : '/'
}

export function workspaceSectionLink(section: WorkspaceSection, workspaceId: string): string {
  return workspaceLink({ section }, workspaceId)
}

/** Base API path for a validated artifact ID or the router's parameter template. */
export function artifactPath(artifactId: string): string {
  return `/api/artifacts/${artifactId}`
}

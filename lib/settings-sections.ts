// Registered section IDs for desktop sign-in returns and the generated settings table.
const SETTINGS_SECTIONS = [
  { id: 'preferences', group: 'personal', title: 'General' },
  { id: 'appearance', group: 'personal', title: 'Appearance' },
  { id: 'account', group: 'personal', title: 'Profile' },
  { id: 'security', group: 'personal', title: 'Security' },
  { id: 'notifications', group: 'personal', title: 'Notifications' },
  { id: 'shortcuts', group: 'personal', title: 'Shortcuts' },
  { id: 'privacy', group: 'personal', title: 'Data and privacy' },
  { id: 'logins', group: 'personal', title: 'Secrets and logins' },
  { id: 'models', group: 'compute', title: 'Models and subscriptions' },
  { id: 'environments', group: 'compute', title: 'Cloud environments' },
  { id: 'computers', group: 'compute', title: 'Devices' },
  { id: 'secrets', group: 'compute', title: 'Secrets & Credentials' },
  { id: 'integrations', group: 'compute', title: 'Integrations' },
  { id: 'connections', group: 'compute', title: 'Connectors and MCP' },
  { id: 'mcp', group: 'compute', title: 'Custom MCP' },
  { id: 'developer', group: 'compute', title: 'API' },
  { id: 'instructions', group: 'agent', title: 'Instructions' },
  { id: 'team-skills', group: 'agent', title: 'Skills' },
  { id: 'threads', group: 'agent', title: 'Threads' },
  { id: 'git', group: 'agent', title: 'Git and pull requests' },
  { id: 'agent-configs', group: 'agent', title: 'Agent configurations' },
  { id: 'memory', group: 'agent', title: 'Memory' },
  { id: 'review-repositories', group: 'review', title: 'Review repositories', withheld: true },
  { id: 'review-config', group: 'review', title: 'Review config', withheld: true },
  { id: 'general', group: 'workspace', title: 'Workspace general' },
  { id: 'identity', group: 'workspace', title: 'Identity and access' },
  { id: 'issue-states', group: 'workspace', title: 'Task states' },
  { id: 'members', group: 'workspace', title: 'Members' },
  { id: 'teams', group: 'workspace', title: 'Teams' },
  { id: 'permissions', group: 'workspace', title: 'Team permissions' },
  { id: 'billing', group: 'workspace', title: 'Billing' },
  { id: 'usage', group: 'workspace', title: 'Usage' },
  { id: 'activity', group: 'workspace', title: 'Activity' },
  { id: 'audit', group: 'workspace', title: 'Audit log' },
  { id: 'organization', group: 'workspace', title: 'Organization' },
  { id: 'cloud', group: 'workspace', title: 'Mikka Cloud' },
  { id: 'referrals', group: 'personal', title: 'Referrals', withheld: true },
  { id: 'experiments', group: 'personal', title: 'Experiments', withheld: true },
  { id: 'cloud-credentials', group: 'personal', title: 'Cloud credentials', withheld: true },
]

const known = new Set([
  ...SETTINGS_SECTIONS.filter(section => !section.withheld).map(section => section.id),
  // Older desktop sign-in links still use these section ids.
  'profile', 'devices', 'workspace', 'bots',
])

export function isSettingsSectionParam(section: string): boolean {
  return known.has(section)
}

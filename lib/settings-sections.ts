// Registered section IDs for desktop sign-in returns and the generated settings table.
export const SETTINGS_SECTIONS = {
  preferences: { group: 'personal', title: 'General' },
  appearance: { group: 'personal', title: 'Appearance' },
  account: { group: 'personal', title: 'Profile' },
  security: { group: 'personal', title: 'Security' },
  notifications: { group: 'personal', title: 'Notifications' },
  shortcuts: { group: 'personal', title: 'Shortcuts' },
  privacy: { group: 'personal', title: 'Data and privacy' },
  logins: { group: 'personal', title: 'Secrets and logins' },
  models: { group: 'compute', title: 'Models and subscriptions' },
  environments: { group: 'compute', title: 'Cloud environments' },
  computers: { group: 'compute', title: 'Devices' },
  secrets: { group: 'compute', title: 'Secrets & Credentials' },
  integrations: { group: 'compute', title: 'Integrations' },
  connections: { group: 'compute', title: 'Connectors and MCP' },
  mcp: { group: 'compute', title: 'Custom MCP' },
  developer: { group: 'compute', title: 'API' },
  instructions: { group: 'agent', title: 'Instructions' },
  'team-skills': { group: 'agent', title: 'Skills' },
  bots: { group: 'agent', title: 'Bot management' },
  'skills-mcp': { group: 'agent', title: 'Skills and MCP' },
  threads: { group: 'agent', title: 'Threads' },
  git: { group: 'agent', title: 'Git and pull requests' },
  'agent-configs': { group: 'agent', title: 'Agent configurations' },
  memory: { group: 'agent', title: 'Memory' },
  'review-repositories': { group: 'review', title: 'Review repositories', withheld: true },
  'review-config': { group: 'review', title: 'Review config', withheld: true },
  general: { group: 'workspace', title: 'Workspace general' },
  identity: { group: 'workspace', title: 'Identity and access' },
  'issue-states': { group: 'workspace', title: 'Task states' },
  members: { group: 'workspace', title: 'Members' },
  teams: { group: 'workspace', title: 'Teams' },
  permissions: { group: 'workspace', title: 'Team permissions' },
  billing: { group: 'workspace', title: 'Billing' },
  usage: { group: 'workspace', title: 'Usage' },
  activity: { group: 'workspace', title: 'Activity' },
  audit: { group: 'workspace', title: 'Audit log' },
  organization: { group: 'workspace', title: 'Organization' },
  cloud: { group: 'workspace', title: 'Mikka Cloud' },
  referrals: { group: 'personal', title: 'Referrals', withheld: true },
  experiments: { group: 'personal', title: 'Experiments', withheld: true },
  'cloud-credentials': { group: 'personal', title: 'Cloud credentials', withheld: true },
}

const known = new Set([
  ...Object.entries(SETTINGS_SECTIONS).filter(([, value]) => !('withheld' in value)).map(([id]) => id),
  'profile', 'devices', 'workspace',
])

export function isSettingsSectionParam(section: string): boolean {
  return known.has(section)
}

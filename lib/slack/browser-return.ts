export const SLACK_SETTINGS_RETURN_COOKIE = 'mikka-slack-settings-return'

export function isSlackSettingsSection(value: string | null): value is 'connections' | 'integrations' {
  return value === 'connections' || value === 'integrations'
}

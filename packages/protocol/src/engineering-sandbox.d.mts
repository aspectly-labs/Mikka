export const AUDIENCE: 'mikka-engineering-sandbox'
export const REPOSITORY: 'alexj11324/Mikka'
export const DEADLINE_MS: 600000
export const EVE_DEADLINE_MS: 900000
export const RECEIPT_MS: 604800000
export const sourceSuites: {
  'factory-handoff': string[]
  'startup-timing': string[]
}
export const jobs: {
  'factory-handoff': string[]
  'startup-timing': string[]
  'postgres-policy': string[]
}
export function githubRun(claims: Record<string, unknown>, repository: string, repositoryId: string): string | null
export function validJob(input: unknown): boolean

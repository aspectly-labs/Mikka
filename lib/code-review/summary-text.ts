export type ReviewLineSummary = {
  pr: { number: number; state: string; url?: string } | null
  files: number | null; additions: number | null; deletions: number | null
  checks: { failed: number; passed?: number; pending?: number } | null; running: boolean
}

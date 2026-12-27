type Code = 'storageFull' | 'dailyQuotaExceeded'
type Detail = { usedBytes: number; limitBytes: number } | { used24hBytes: number; dailyLimitBytes: number }

export class WorkspaceStorageError extends Error {
  readonly code: Code
  readonly detail: Detail

  constructor(code: Code, detail: Detail) {
    super(code)
    this.code = code
    this.detail = detail
  }

  get status() { return this.code === 'storageFull' ? 413 : 429 }
}

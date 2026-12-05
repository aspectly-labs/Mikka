export class DesktopTransportError extends Error {
  readonly status?: number
  constructor(readonly code: string, options?: ErrorOptions & { status?: number }) {
    super(code, options)
    this.name = 'DesktopTransportError'
    this.status = options?.status
  }
}

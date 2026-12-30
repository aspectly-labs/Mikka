/** A request owns one lifetime, registered before output. Callbacks start
 * only at the transport's actual response-disposal boundary. */
export class AfterQueue {
  private tasks: Array<() => unknown> = []
  private finishing?: Promise<void>
  private active = 0
  private closed = false
  private resolve!: () => void
  readonly lifetime = new Promise<void>(resolve => { this.resolve = resolve })
  constructor(private readonly report: (error: unknown) => void = error => {
    console.error('api_after_failed', { name: error instanceof Error ? error.name : 'UnknownError' })
  }) {}
  add(task: () => unknown): void {
    if (this.closed) throw new Error('API_RESPONSE_LIFETIME_ENDED')
    if (this.finishing) this.start(task)
    else this.tasks.push(task)
  }
  finish(): Promise<void> {
    if (!this.finishing) {
      this.finishing = this.lifetime
      // Next's paused PQueue starts independent callbacks concurrently. A slow
      // recording cleanup must not delay coordinator wakes or outcome judges.
      for (const task of this.tasks) this.start(task)
      this.tasks = []
      if (!this.active) this.close()
    }
    return this.finishing
  }
  private start(task: () => unknown): void {
    this.active++
    const done = () => { if (--this.active === 0) this.close() }
    void Promise.resolve().then(task).then(done, error => { this.reportError(error); done() })
  }
  private close(): void { this.closed = true; this.resolve() }
  private reportError(error: unknown): void {
    try { this.report(error) }
    catch { console.error('api_after_report_failed') }
  }
}

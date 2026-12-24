import { ComputerError } from '@/lib/computer/store'

/** A caller-owned compatible park must yield to an exact live worker lease. */
export class PausedPredecessorMaintenance extends ComputerError {
  constructor(readonly predecessorRunId: string, readonly retryAt: number) {
    super(409, 'Only an idle unclaimed thread can pause; an active run keeps its lease')
  }
}

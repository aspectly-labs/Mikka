import type { PoolClient } from 'pg';
import { FactoryError } from './contract';
import { readFactoryHistoryCandidates, type FactoryHistoryPlacement } from './history-link';
import type { createFactoryStore } from './store';

type HistoryReadInputs = Parameters<typeof readFactoryHistoryCandidates>;
type FactoryHistoryStore = Pick<ReturnType<typeof createFactoryStore>, 'readTask'>;

// The canonical reader may need separate issue and source checks per task.
// Preserve the whole old page without links rather than picking a partial batch.
const MAX_HISTORY_TASK_READS = 12;

/** The caller holds the verified human's canonical Factory Workspace boundary
 * and its APP read snapshot. A missing Task does not authorize another pair. */
export async function readAuthorizedFactoryHistoryLinks(
  tx: PoolClient,
  store: FactoryHistoryStore,
  scope: HistoryReadInputs[1],
  items: HistoryReadInputs[2],
): Promise<Record<string, FactoryHistoryPlacement>> {
  const candidates = await readFactoryHistoryCandidates(tx,scope,items);
  const taskIds = [...new Set(candidates.map(candidate => candidate.factoryTaskId))];
  if (taskIds.length > MAX_HISTORY_TASK_READS) return {};
  const admitted = new Set<string>();
  for (const taskId of taskIds) {
    try {
      const task = await store.readTask(tx,scope.userId,taskId);
      if (task.id === taskId && task.userId === scope.userId && task.workspaceId === scope.workspaceId && task.botId === scope.botId)
        admitted.add(taskId);
    } catch (error) {
      if (!(error instanceof FactoryError) || error.code !== 'factoryNotFound') throw error;
    }
  }
  const links: Record<string, FactoryHistoryPlacement> = {};
  for (const {messageId,factoryTaskId,threadId} of candidates)
    if (admitted.has(factoryTaskId)) links[messageId] = {factoryTaskId,threadId};
  return links;
}

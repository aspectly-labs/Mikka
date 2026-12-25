import 'server-only';
import { auth } from '@/lib/api-auth';
import { actAs } from '@/lib/acting-user';
import type { ChatView } from '@/lib/coordinator/store';
import { pool } from '@/lib/db';
import { taskReaderScope } from '@/lib/task-workspace';
import { currentRequestScope } from '@/apps/api/src/context';
import { factoryBrowserSession } from './browser-human';
import { FactoryError } from './contract';
import type { FactoryHistoryPlacement } from './history-link';
import { readAuthorizedFactoryHistoryLinks } from './history-link-authorization';
import { factoryHumanStore } from './server';
import { factoryWorkspaceReader, withFactoryWorkspace } from './workspace-reader';

export type FactoryHistoryPage = ChatView & { factoryHistoryLinks?: Record<string, FactoryHistoryPlacement> };

type OriginalHistory = { userId: string; sessionId: string; botId: string; workspaceId: string };

/** Only the one-shot Bot history action calls this for its authorized old page.
 * Links are optional response metadata, not part of the cached transcript. */
export async function decorateFactoryHistory(page: ChatView, original: OriginalHistory): Promise<FactoryHistoryPage> {
  const request = currentRequestScope()?.request;
  if (!request || !page.items.length) return page;
  try {
    const session = await factoryBrowserSession(request, headers => auth.api.getSession({ headers, query: { disableCookieCache: true } }));
    if (!session || session.user.id !== original.userId || session.session.id !== original.sessionId) return page;
    return await actAs(session.user, () => withFactoryWorkspace(original.userId, async () => {
      if (taskReaderScope(await factoryWorkspaceReader(original.userId)).workspaceId !== original.workspaceId) return page;
      const tx = await pool.connect();
      try {
        // The Factory proof and its canonical Task reads share this APP snapshot;
        // the already-authorized Bot history was its own read.
        await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        const links = await readAuthorizedFactoryHistoryLinks(tx,factoryHumanStore,original,page.items);
        await tx.query('COMMIT');
        return Object.keys(links).length ? {...page,factoryHistoryLinks:links} : page;
      } catch (error) {
        await tx.query('ROLLBACK');
        throw error;
      } finally { tx.release(); }
    }));
  } catch (error) {
    if (error instanceof FactoryError && error.code === 'factoryNotFound') return page;
    throw error;
  }
}

import 'server-only'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import * as schema from '@/lib/db/workspace-schema'
import type { RequestBudget } from '@/lib/request-budget'
import { readBoundedWorkspace } from '@/lib/workspace-read-budget'

type DirectoryDatabase = Pick<NodePgDatabase<typeof schema>, 'select'>

/** Own only the organizations GET checkout. Reads elsewhere keep their own transaction semantics. */
export function readOrganizationDirectory<T>(budget: RequestBudget, read: (db: DirectoryDatabase) => Promise<T>): Promise<T> {
  return readBoundedWorkspace(budget, client => read(drizzle(client, { schema })))
}

import { sql } from 'drizzle-orm'

/** Human collaboration notes never enter execution prompts, copies or agent reads. */
export function executableThreadMessageSql(alias: 'm' | 'run_messages' = 'run_messages') {
  return `NOT ${alias}."collaborationNote"`
}

export const executableThreadMessage = sql.raw(executableThreadMessageSql())

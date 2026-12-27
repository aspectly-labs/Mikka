/** Any Task-owned thread (primary, side, or fork), excluding independent Factory
 * checkers and group chats. Used by billing/budget label lookups that cover all
 * user-visible threads on a Task. */
export function taskThreadRunPredicate(alias: 'r' | 'newer') {
  return `${alias}.kind<>'group_chat'
    AND NOT EXISTS (SELECT 1 FROM factory_attempts fa WHERE fa."runId"=${alias}.id AND fa.stage IN ('review','verify','monitor'))`
}

/** Primary Task thread predicate: excludes independent `fork` sibling threads
 * so forking never displaces the Task's primary execution or review authority.
 * Keep the deferred coding_review_new_run trigger in sync with this predicate:
 * a Factory attempt binds its run after INSERT, within the same transaction.
 * The caller still supplies its own owner/tenant checks and latest ordering. */
export function primaryTaskThreadRunPredicate(alias: 'r' | 'newer') {
  return `${taskThreadRunPredicate(alias)}
    AND ${alias}."threadRelation" IS DISTINCT FROM 'fork'`
}

/** Direct and batched current Task reads share the Run alias `r`.
 * Independent sibling threads (`side`, `fork`) never displace the Task's primary thread. */
export const currentTaskThreadRunSql = `${primaryTaskThreadRunPredicate('r')}
  AND r."threadRelation" IS DISTINCT FROM 'side' AND r."deletedAt" IS NULL`

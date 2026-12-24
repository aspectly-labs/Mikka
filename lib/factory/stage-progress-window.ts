/** One progress clock for the Factory watchdog and an unstarted cloud handoff. */
export const factoryProgressAtSql = `GREATEST(t."updatedAt",a."createdAt",a."finishedAt",c."createdAt",cp."updatedAt",
  (SELECT max(ch."createdAt") FROM run_chunks ch WHERE ch."runId"=r.id AND ch.chunk->>'type'='tool_output'))`

export function factoryStageProgressDeadline(stage: string, progressAt: Date) {
  return progressAt.getTime() + (stage === 'execute' ? 45 : 20) * 60_000
}

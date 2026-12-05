import { createReadStream } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'

const goalFrame = z.union([
  z.object({ type: z.literal('attachment'), attachment: z.object({ type: z.literal('goal_status'), met: z.boolean() }) }),
  z.object({ type: z.literal('system'), subtype: z.literal('local_command'), content: z.string() }),
])

/** Claude persists the Goal in its own session before running the Stop hook. */
export async function hasActiveClaudeGoal(configDir: string, sessionId: string): Promise<boolean> {
  if (!z.uuid().safeParse(sessionId).success) return false
  const projectsDir = join(configDir, 'projects')
  const projects = await readdir(projectsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const files = await Promise.all(projects.filter(project => project.isDirectory()).map(async project => {
    const path = join(projectsDir, project.name, sessionId + '.jsonl')
    const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    return file?.isFile() ? { path, modified: file.mtimeMs } : null
  }))
  const latest = files.filter(file => file !== null).sort((a, b) => b.modified - a.modified)[0]
  if (!latest) return false
  const lines = createInterface({ input: createReadStream(latest.path), crlfDelay: Infinity })
  let active = false
  for await (const line of lines) {
    let entry: unknown
    try { entry = JSON.parse(line) } catch { continue }
    const frame = goalFrame.safeParse(entry)
    if (!frame.success) continue
    if (frame.data.type === 'attachment') active = !frame.data.attachment.met
    else if (frame.data.content.startsWith('<local-command-stdout>Goal cleared:') ||
      frame.data.content === '<local-command-stdout>No goal set</local-command-stdout>') active = false
  }
  return active
}

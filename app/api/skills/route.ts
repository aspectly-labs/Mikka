import { createHash } from 'node:crypto'
import type { z } from 'zod'
import { skillMarkdown } from '@mikka/protocol/skill'
import type { ApiSession } from '@/lib/api-auth'
import { pluginActor } from '@/lib/plugins/actor'
import { createSkillSchema, deletePluginSchema, updateSkillSchema } from '@/lib/plugins/contracts'
import { pluginResponse } from '@/lib/plugins/http'
import { personalPlugins } from '@/lib/plugins/runtime'
import { fetchSkillSource } from '@/lib/plugins/skill-source'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

type CreateSkillBody = z.infer<typeof createSkillSchema>
type UpdateSkillBody = z.infer<typeof updateSkillSchema>
type DeleteSkillBody = z.infer<typeof deletePluginSchema>

async function handleGET(request: Request, session: ApiSession, requestId: string) {
  const ids = new URL(request.url).searchParams.getAll('id')
  let skillId: string | null = null
  if (ids.length) {
    const input = deletePluginSchema.safeParse({ id: ids[0] })
    if (ids.length !== 1 || !input.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'id' })
    }
    skillId = input.data.id
  }
  return pluginResponse(async () => {
    const userId = await pluginActor(request, {}, session)
    if (skillId !== null) {
      return { skill: await personalPlugins.getSkill(userId, skillId) }
    }
    const skills = await personalPlugins.listSkills(userId)
    return { skills, count: skills.length, scope: 'personal' }
  })
}

async function handlePOST(request: Request, session: ApiSession, input: CreateSkillBody) {
  return pluginResponse(async () => {
    const userId = await pluginActor(request, {}, session)
    if ('source' in input) {
      const existing = (await personalPlugins.listSkills(userId)).find(skill => skill.source.toLowerCase() === input.source.toLowerCase() && skill.slug === input.slug)
      return { skill: existing ?? await personalPlugins.installSkill(userId, await fetchSkillSource(input)) }
    }
    const body = skillMarkdown({ name: input.name, instructions: input.instructions })
    const sha256 = createHash('sha256').update(body, 'utf8').digest('hex')
    return {
      skill: await personalPlugins.installSkill(userId, {
        name: input.name,
        source: 'local/manual',
        slug: input.slug,
        sourceKind: 'self-improvement',
        sourceRevision: sha256,
        sourcePath: 'SKILL.md',
        body,
        sha256,
      }),
    }
  }, 201)
}

async function handlePATCH(request: Request, session: ApiSession, input: UpdateSkillBody) {
  return pluginResponse(async () => {
    const userId = await pluginActor(request, {}, session)
    if (input.name === undefined && input.instructions === undefined && input.enabled !== undefined) {
      return { skill: await personalPlugins.updateSkill(userId, input.id, input.enabled) }
    }
    return { skill: await personalPlugins.editSkill(userId, input.id, input) }
  })
}

async function handleDELETE(request: Request, session: ApiSession, input: DeleteSkillBody) {
  return pluginResponse(async () => {
    const userId = await pluginActor(request, {}, session)
    await personalPlugins.deleteSkill(userId, input.id)
    return { deleted: true }
  })
}

export const GET = defineRoute<'session', 'none'>(
  { route: '/api/skills', auth: 'session', origin: 'any', workspace: 'none' },
  async ({ request, session, requestId }) => handleGET(request, session, requestId),
)

export const POST = defineRoute<'session', 'none', Record<string, string>, unknown, CreateSkillBody>(
  {
    route: '/api/skills',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    write: true,
    maxBodyBytes: 16_000,
    bodySchema: createSkillSchema,
  },
  async ({ request, session, body }) => handlePOST(request, session, body),
)

export const PATCH = defineRoute<'session', 'none', Record<string, string>, unknown, UpdateSkillBody, 'optional'>(
  {
    route: '/api/skills',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    write: true,
    idempotency: 'optional',
    maxBodyBytes: 16_000,
    bodySchema: updateSkillSchema,
  },
  async ({ request, session, body }) => handlePATCH(request, session, body),
)

export const DELETE = defineRoute<'session', 'none', Record<string, string>, unknown, DeleteSkillBody>(
  {
    route: '/api/skills',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    write: true,
    maxBodyBytes: 16_000,
    bodySchema: deletePluginSchema,
  },
  async ({ request, session, body }) => handleDELETE(request, session, body),
)

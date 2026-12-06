import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  bindBotToAgentProfilePreset,
  detachBotAgentProfilePreset,
  findForbiddenProfileRoutingKeys,
  type BotProfileSubject,
} from './bot-profile-binding-contract'

const STANDARD_BOT: BotProfileSubject = {
  botId: 'bot-eng-1',
  workspaceId: 'ws-1',
  kind: 'standard',
  environmentId: 'env-repo-main',
  baseInstructions: 'Follow repository engineering standards.',
}

const COORDINATOR_BOT: BotProfileSubject = {
  botId: 'bot-coordinator',
  workspaceId: 'ws-1',
  kind: 'coordinator',
  environmentId: null,
  baseInstructions: 'Triage incoming requests.',
}

const VALID_PRESET = {
  name: 'Backend Reviewer',
  description: 'Focuses on API and schema safety.',
  roles: ['reviewer'],
  enabled: true,
  instructions: 'Check tenant isolation and migration safety.',
  skills: ['official:code-review', 'repository:db-migrations'],
}

const CUSTOM_PROFILE_ID = '11111111-1111-4111-8111-111111111111'

describe('bot-profile-binding-contract', () => {
  it('binds standard and coordinator Bots to canonical routing-free presets without altering environmentId', () => {
    const standardResult = bindBotToAgentProfilePreset(STANDARD_BOT, {
      profileId: CUSTOM_PROFILE_ID,
      workspaceId: 'ws-1',
      version: 2,
      digest: 'sha256:abc123',
      preset: VALID_PRESET,
    })
    assert.equal(standardResult.ok, true)
    if (!standardResult.ok) return
    assert.equal(standardResult.environmentId, 'env-repo-main')
    assert.equal(standardResult.environmentOverridden, false)
    assert.equal(standardResult.routingFieldsPresent, false)
    assert.equal(
      standardResult.effectiveInstructions,
      'Follow repository engineering standards.\n\nCheck tenant isolation and migration safety.',
    )
    assert.deepEqual(standardResult.effectiveSkills, [
      'official:code-review',
      'repository:db-migrations',
    ])

    const coordinatorResult = bindBotToAgentProfilePreset(COORDINATOR_BOT, {
      profileId: 'default',
      version: 1,
      digest: 'sha256:builtin',
      preset: VALID_PRESET,
    })
    assert.equal(coordinatorResult.ok, true)
    if (!coordinatorResult.ok) return
    assert.equal(coordinatorResult.environmentId, null)
    assert.equal(coordinatorResult.environmentOverridden, false)

    const detached = detachBotAgentProfilePreset(STANDARD_BOT)
    assert.equal(detached.ok, true)
    if (!detached.ok) return
    assert.equal(detached.profileId, null)
    assert.equal(detached.environmentId, 'env-repo-main')
    assert.deepEqual(detached.effectiveSkills, [])
  })

  it('rejects any preset attempting to override environmentId or smuggle routing, legacy Project, or approval fields', () => {
    const forbiddenPayloads: Array<{ label: string; extra: Record<string, unknown>; expectedKey: string }> = [
      { label: 'environmentId override', extra: { environmentId: 'env-other' }, expectedKey: 'environmentId' },
      { label: 'legacy projectId', extra: { projectId: 'proj-legacy' }, expectedKey: 'projectId' },
      { label: 'model routing', extra: { model: { mode: 'fixed' } }, expectedKey: 'model' },
      { label: 'harness routing', extra: { harness: 'codex' }, expectedKey: 'harness' },
      { label: 'effort routing', extra: { effort: 'high' }, expectedKey: 'effort' },
      { label: 'machine routing', extra: { machineId: 'dev-1' }, expectedKey: 'machineId' },
      { label: 'approval policy', extra: { approvalPolicy: 'ask' }, expectedKey: 'approvalPolicy' },
      { label: 'internal runId', extra: { runId: 'run-123' }, expectedKey: 'runId' },
    ]

    for (const tc of forbiddenPayloads) {
      const payload = { ...VALID_PRESET, ...tc.extra }
      assert.ok(
        findForbiddenProfileRoutingKeys(payload).includes(tc.expectedKey),
        `expected detector to flag ${tc.label}`,
      )
      const result = bindBotToAgentProfilePreset(STANDARD_BOT, {
        profileId: CUSTOM_PROFILE_ID,
        workspaceId: 'ws-1',
        version: 1,
        digest: 'sha256:bad',
        preset: payload,
      })
      assert.equal(result.ok, false, `expected rejection for ${tc.label}`)
      if (!result.ok) {
        assert.equal(result.code, 'PROFILE_FORBIDDEN_ROUTING_FIELDS')
        assert.ok(result.forbiddenKeys?.includes(tc.expectedKey))
      }
    }
  })

  it('fails closed on cross-workspace, archived, disabled, invalid reference, or broken Bot Environment invariants', () => {
    const cases: Array<{
      label: string
      bot: BotProfileSubject
      candidate: Parameters<typeof bindBotToAgentProfilePreset>[1]
      expectedCode: string
    }> = [
      {
        label: 'cross-workspace profile',
        bot: STANDARD_BOT,
        candidate: {
          profileId: CUSTOM_PROFILE_ID,
          workspaceId: 'ws-other',
          version: 1,
          digest: 'sha256:x',
          preset: VALID_PRESET,
        },
        expectedCode: 'PROFILE_CROSS_WORKSPACE',
      },
      {
        label: 'archived profile',
        bot: STANDARD_BOT,
        candidate: {
          profileId: CUSTOM_PROFILE_ID,
          workspaceId: 'ws-1',
          version: 1,
          digest: 'sha256:x',
          archivedAt: '2026-12-06T00:00:00Z',
          preset: VALID_PRESET,
        },
        expectedCode: 'PROFILE_ARCHIVED',
      },
      {
        label: 'disabled profile',
        bot: STANDARD_BOT,
        candidate: {
          profileId: CUSTOM_PROFILE_ID,
          workspaceId: 'ws-1',
          version: 1,
          digest: 'sha256:x',
          preset: { ...VALID_PRESET, enabled: false },
        },
        expectedCode: 'PROFILE_DISABLED',
      },
      {
        label: 'archived bot',
        bot: { ...STANDARD_BOT, archivedAt: '2026-12-06T00:00:00Z' },
        candidate: {
          profileId: 'default',
          version: 1,
          digest: 'sha256:x',
          preset: VALID_PRESET,
        },
        expectedCode: 'BOT_ARCHIVED',
      },
      {
        label: 'standard bot missing environmentId',
        bot: { ...STANDARD_BOT, environmentId: null },
        candidate: {
          profileId: 'default',
          version: 1,
          digest: 'sha256:x',
          preset: VALID_PRESET,
        },
        expectedCode: 'BOT_ENVIRONMENT_INVARIANT_VIOLATION',
      },
      {
        label: 'coordinator bot with non-null environmentId',
        bot: { ...COORDINATOR_BOT, environmentId: 'env-illegal' },
        candidate: {
          profileId: 'default',
          version: 1,
          digest: 'sha256:x',
          preset: VALID_PRESET,
        },
        expectedCode: 'BOT_ENVIRONMENT_INVARIANT_VIOLATION',
      },
      {
        label: 'invalid profile reference',
        bot: STANDARD_BOT,
        candidate: {
          profileId: 'not-a-uuid',
          workspaceId: 'ws-1',
          version: 1,
          digest: 'sha256:x',
          preset: VALID_PRESET,
        },
        expectedCode: 'INVALID_PROFILE_REFERENCE',
      },
    ]

    for (const tc of cases) {
      const result = bindBotToAgentProfilePreset(tc.bot, tc.candidate)
      assert.equal(result.ok, false, `expected failure for ${tc.label}`)
      if (!result.ok) {
        assert.equal(result.code, tc.expectedCode, `wrong error code for ${tc.label}`)
      }
    }
  })
})

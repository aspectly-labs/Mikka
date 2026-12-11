import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import { ActionFailureError } from '@/lib/action-error'
import {
  assertBotEnvironmentCreateBinding,
  assertBotEnvironmentUpdateBinding,
  evaluateBotEnvironmentCreateBinding,
  evaluateBotEnvironmentUpdateBinding,
} from './bot-environment-binding'

const ENV_A = '11111111-1111-4111-8111-111111111111'
const ENV_B = '22222222-2222-4222-8222-222222222222'

describe('bot-environment-binding', () => {
  it('enforces 1:1 non-null Environment for standard Bots and null for Coordinator on create', () => {
    assert.deepEqual(
      evaluateBotEnvironmentCreateBinding({
        isCoordinator: false,
        explicitEnvironmentId: ENV_A,
        resolvedEnvironmentId: ENV_A,
      }),
      { ok: true, environmentId: ENV_A },
    )
    assert.deepEqual(
      evaluateBotEnvironmentCreateBinding({
        isCoordinator: false,
        explicitEnvironmentId: undefined,
        resolvedEnvironmentId: ENV_A,
      }),
      { ok: true, environmentId: ENV_A },
    )
    assert.deepEqual(
      evaluateBotEnvironmentCreateBinding({
        isCoordinator: true,
        explicitEnvironmentId: undefined,
        resolvedEnvironmentId: null,
      }),
      { ok: true, environmentId: null },
    )

    // Standard Bot with explicit null or missing resolved Environment fails closed.
    assert.deepEqual(
      evaluateBotEnvironmentCreateBinding({
        isCoordinator: false,
        explicitEnvironmentId: null,
        resolvedEnvironmentId: ENV_A,
      }),
      { ok: false, reason: 'standard_bot_requires_environment' },
    )
    assert.deepEqual(
      evaluateBotEnvironmentCreateBinding({
        isCoordinator: false,
        explicitEnvironmentId: undefined,
        resolvedEnvironmentId: null,
      }),
      { ok: false, reason: 'standard_bot_requires_environment' },
    )

    // Coordinator Bot with non-null Environment fails closed.
    assert.deepEqual(
      evaluateBotEnvironmentCreateBinding({
        isCoordinator: true,
        explicitEnvironmentId: ENV_A,
        resolvedEnvironmentId: null,
      }),
      { ok: false, reason: 'coordinator_environment_must_be_null' },
    )
    assert.deepEqual(
      evaluateBotEnvironmentCreateBinding({
        isCoordinator: true,
        explicitEnvironmentId: undefined,
        resolvedEnvironmentId: ENV_A,
      }),
      { ok: false, reason: 'coordinator_environment_must_be_null' },
    )
  })

  it('enforces immutable 1:1 binding on update while permitting legacy backfill, idempotent re-save, and Coordinator null', () => {
    // Unchanged when environmentId is omitted.
    assert.deepEqual(
      evaluateBotEnvironmentUpdateBinding({
        isCoordinator: false,
        currentEnvironmentId: ENV_A,
        requestedEnvironmentId: undefined,
      }),
      { ok: true, changed: false, nextEnvironmentId: ENV_A },
    )

    // Legacy unbound standard Bot (null -> envA) and idempotent re-save (envA -> envA) are allowed.
    assert.deepEqual(
      evaluateBotEnvironmentUpdateBinding({
        isCoordinator: false,
        currentEnvironmentId: null,
        requestedEnvironmentId: ENV_A,
      }),
      { ok: true, changed: true, nextEnvironmentId: ENV_A },
    )
    assert.deepEqual(
      evaluateBotEnvironmentUpdateBinding({
        isCoordinator: false,
        currentEnvironmentId: ENV_A,
        requestedEnvironmentId: ENV_A,
      }),
      { ok: true, changed: false, nextEnvironmentId: ENV_A },
    )

    // Rebinding an already-bound standard Bot (envA -> envB) or detaching (envA -> null) fails closed.
    assert.deepEqual(
      evaluateBotEnvironmentUpdateBinding({
        isCoordinator: false,
        currentEnvironmentId: ENV_A,
        requestedEnvironmentId: ENV_B,
      }),
      { ok: false, reason: 'bot_environment_immutable_once_bound' },
    )
    assert.deepEqual(
      evaluateBotEnvironmentUpdateBinding({
        isCoordinator: false,
        currentEnvironmentId: ENV_A,
        requestedEnvironmentId: null,
      }),
      { ok: false, reason: 'standard_bot_requires_environment' },
    )

    // Coordinator: null is allowed; any non-null Environment fails closed.
    assert.deepEqual(
      evaluateBotEnvironmentUpdateBinding({
        isCoordinator: true,
        currentEnvironmentId: null,
        requestedEnvironmentId: null,
      }),
      { ok: true, changed: false, nextEnvironmentId: null },
    )
    assert.deepEqual(
      evaluateBotEnvironmentUpdateBinding({
        isCoordinator: true,
        currentEnvironmentId: null,
        requestedEnvironmentId: ENV_A,
      }),
      { ok: false, reason: 'coordinator_environment_must_be_null' },
    )
  })

  it('throws ActionFailureError(botEnvironmentUnavailable) with structured cause on violations', () => {
    assert.throws(
      () =>
        assertBotEnvironmentCreateBinding({
          isCoordinator: false,
          explicitEnvironmentId: null,
          resolvedEnvironmentId: null,
        }),
      (err: unknown) =>
        err instanceof ActionFailureError &&
        err.code === 'botEnvironmentUnavailable' &&
        err.cause instanceof Error &&
        err.cause.message === 'standard_bot_requires_environment',
    )

    assert.throws(
      () =>
        assertBotEnvironmentUpdateBinding({
          isCoordinator: true,
          currentEnvironmentId: null,
          requestedEnvironmentId: ENV_A,
        }),
      (err: unknown) =>
        err instanceof ActionFailureError &&
        err.code === 'botEnvironmentUnavailable' &&
        err.cause instanceof Error &&
        err.cause.message === 'coordinator_environment_must_be_null',
    )

    assert.throws(
      () =>
        assertBotEnvironmentUpdateBinding({
          isCoordinator: false,
          currentEnvironmentId: ENV_A,
          requestedEnvironmentId: ENV_B,
        }),
      (err: unknown) =>
        err instanceof ActionFailureError &&
        err.code === 'botEnvironmentUnavailable' &&
        err.cause instanceof Error &&
        err.cause.message === 'bot_environment_immutable_once_bound',
    )
  })

  it('is wired into production Bot create and update service layers', () => {
    const createSrc = readFileSync(resolve(process.cwd(), 'lib/bot-create.ts'), 'utf8')
    const updateSrc = readFileSync(resolve(process.cwd(), 'lib/bot-update.ts'), 'utf8')

    assert.match(createSrc, /assertBotEnvironmentCreateBinding/)
    assert.match(updateSrc, /assertBotEnvironmentUpdateBinding/)
    assert.match(updateSrc, /isCoordinatorBot/)
  })
})

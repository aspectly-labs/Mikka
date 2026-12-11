import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  advancesParentTaskOnEnd,
  extractRunEnvironmentId,
  notifiesParentThreadOnEnd,
  validateSubagentLink,
} from './contract'
import { linkSubagentRun, SubagentLinkError } from '../subagent-run-read'

const PARENT = '00000000-0000-4000-8000-000000000001'
const CHILD = '00000000-0000-4000-8000-000000000002'
const OTHER = '00000000-0000-4000-8000-000000000003'
const WS_A = '00000000-0000-4000-8000-000000000010'
const WS_B = '00000000-0000-4000-8000-000000000020'
const ENV_A = '00000000-0000-4000-8000-000000000100'
const ENV_B = '00000000-0000-4000-8000-000000000200'

type SubagentLinkFacts = Parameters<typeof validateSubagentLink>[0]

function baseFacts(overrides: Partial<SubagentLinkFacts> = {}): SubagentLinkFacts {
  return {
    parentRunId: PARENT,
    childRunId: CHILD,
    parentWorkspaceId: WS_A,
    childWorkspaceId: WS_A,
    parentEnvironmentId: ENV_A,
    childEnvironmentId: ENV_A,
    childParentRunId: null,
    parentReplacedBy: null,
    cycle: false,
    ...overrides,
  }
}

describe('Subagent canonical semantics contract', () => {
  it('notifies parent thread on end for side and subagent without advancing parent task', () => {
    assert.equal(notifiesParentThreadOnEnd('subagent', PARENT), true)
    assert.equal(notifiesParentThreadOnEnd('side', PARENT), true)
    assert.equal(notifiesParentThreadOnEnd('subagent', null), false)
    assert.equal(notifiesParentThreadOnEnd('fork', PARENT), false)
    assert.equal(notifiesParentThreadOnEnd(null, PARENT), false)
    assert.equal(advancesParentTaskOnEnd('subagent'), false)
    assert.equal(advancesParentTaskOnEnd('side'), false)
    assert.equal(advancesParentTaskOnEnd('fork'), true)
    assert.equal(advancesParentTaskOnEnd(null), true)
  })

  it('normalizes and extracts run environment IDs consistently', () => {
    assert.equal(extractRunEnvironmentId({ projectExecution: { environment: { id: `  ${ENV_A.toUpperCase()}  ` } } }), ENV_A)
    assert.equal(extractRunEnvironmentId({ projectExecution: { environment: { id: '   ' } } }), null)
    assert.equal(extractRunEnvironmentId({ projectExecution: {} }), null)
    assert.equal(extractRunEnvironmentId(null), null)
  })

  it('allows valid same-workspace, same-environment subagent link (including both null env and idempotent relink)', () => {
    assert.deepEqual(validateSubagentLink(baseFacts()), { ok: true })
    assert.deepEqual(validateSubagentLink(baseFacts({ childEnvironmentId: ENV_A.toUpperCase() })), { ok: true })
    assert.deepEqual(validateSubagentLink(baseFacts({ parentEnvironmentId: null, childEnvironmentId: null })), { ok: true })
    assert.deepEqual(validateSubagentLink(baseFacts({ childParentRunId: PARENT })), { ok: true })
  })

  it('rejects cross-environment subagent link (same-environment inheritance invariant)', () => {
    assert.deepEqual(
      validateSubagentLink(baseFacts({ childEnvironmentId: ENV_B })),
      { ok: false, code: 'subagentEnvironmentMismatch' },
    )
    assert.deepEqual(
      validateSubagentLink(baseFacts({ childEnvironmentId: null })),
      { ok: false, code: 'subagentEnvironmentMismatch' },
    )
    assert.deepEqual(
      validateSubagentLink(baseFacts({ parentEnvironmentId: null, childEnvironmentId: ENV_A })),
      { ok: false, code: 'subagentEnvironmentMismatch' },
    )
  })

  it('rejects self-link, cross-workspace, replacing parent thread, fixed parent, and cycle', () => {
    assert.deepEqual(validateSubagentLink(baseFacts({ childRunId: PARENT })), { ok: false, code: 'subagentParentMismatch' })
    assert.deepEqual(validateSubagentLink(baseFacts({ childWorkspaceId: WS_B })), { ok: false, code: 'subagentParentMismatch' })
    assert.deepEqual(validateSubagentLink(baseFacts({ parentReplacedBy: CHILD })), { ok: false, code: 'subagentParentMismatch' })
    assert.deepEqual(validateSubagentLink(baseFacts({ childParentRunId: OTHER })), { ok: false, code: 'subagentParentFixed' })
    assert.deepEqual(validateSubagentLink(baseFacts({ cycle: true })), { ok: false, code: 'subagentParentCycle' })
  })

  it('wires validateSubagentLink into linkSubagentRun and rejects cross-environment links before UPDATE', async () => {
    let queries = 0
    const fakeDb = {
      async query() {
        queries++
        if (queries === 1) {
          return {
            rows: [{
              childWorkspace: WS_A,
              parentWorkspace: WS_A,
              childParent: null,
              cycle: false,
            }],
          }
        }
        throw new Error('UPDATE must not run when environment mismatches')
      },
    }
    await assert.rejects(
      () => linkSubagentRun(fakeDb, 'owner-1', {
        parentRunId: PARENT,
        childRunId: CHILD,
        brief: 'Check',
        parentEnvironmentId: ENV_A,
        childEnvironmentId: ENV_B,
      }),
      (error: unknown) => error instanceof SubagentLinkError && error.code === 'subagentEnvironmentMismatch',
    )
    assert.equal(queries, 1)
  })
})

import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import type { QuestionWake } from '../../lib/factory/questions/schema'
import type { createFactoryStore } from '../../lib/factory/store'

type Actor = { userId: string; workspaceId: string }

/** Keep the real launch and receipt code. Stop at the Workflow SDK. */
export function isolateQuestionWakes(t: TestContext, store?: () => ReturnType<typeof createFactoryStore>) {
  const statuses = new Map<string, string>()
  const submit = t.mock.fn(async (_actor: Actor, _runId: string, _wake: QuestionWake): Promise<string> =>
    assert.fail('unexpected question handoff'))
  if (store) t.mock.module(new URL('../../lib/factory/runtime.ts', import.meta.url).href, {
    namedExports: { factoryRuntimeForBot: () => ({ store: store() }) },
  })
  function factoryCloudStageHandoff() { assert.fail('a local test cannot start a cloud workflow') }
  t.mock.module(new URL('../../workflows/factory-stage/workflow.ts', import.meta.url).href, {
    namedExports: { factoryCloudStageHandoff },
  })
  t.mock.module('workflow/api', { namedExports: {
    getRun: (id: string) => ({ status: statuses.get(id) ?? 'completed' }),
    start: async (workflow: unknown, args: [Actor, null, string, false, QuestionWake]) => {
      assert.equal(workflow, factoryCloudStageHandoff)
      const [actor, previous, id, provider, wake] = args
      assert.equal(previous, null)
      assert.equal(provider, false)
      return { runId: await submit(actor, id, wake) }
    },
  } })
  return { submit, statuses }
}

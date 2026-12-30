import { chmodSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { RunInputBlock } from '@mikka/protocol'
import { ClaudeAdapter } from '../src/adapters/claude'
import { CodexAdapter } from '../src/adapters/codex'
import type { AgentSession } from '../src/adapters/types'
import { spawnCli } from '../src/agents/child'
import { ToolApprovalGate } from '../src/agents/tool-approval'
import { buildChildEnv } from '../src/env'
import { createLogger } from '../src/log'
import { cleanupTempDirs, makeRepo, tempDir } from './helpers'

afterEach(cleanupTempDirs)

async function finish(session: AgentSession) {
  for await (const event of session.events()) {
    if (event.type === 'exit') return expect(event.outcome).toBe('succeeded')
  }
  throw new Error('No exit event')
}

async function fixture(harness: string) {
  const stateDir = tempDir()
  const binary = resolve(import.meta.dirname, `fakes/fake-${harness}-commands.mjs`)
  chmodSync(binary, 0o755)
  const logFile = join(stateDir, 'frames.jsonl')
  const adapter = harness === 'codex' ? new CodexAdapter({ stateDir, binary, spawnCli })
    : new ClaudeAdapter({ stateDir, binary })
  const base = {
    cwd: await makeRepo(),
    env: { ...buildChildEnv({ host: { PATH: process.env.PATH, HOME: stateDir } }),
      [harness === 'codex' ? 'FAKE_CODEX_LOG_FILE' : 'FAKE_CLAUDE_LOG_FILE']: logFile },
    log: createLogger({ level: 'silent' }),
  }
  const frames = () => readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { adapter, base, frames }
}

it.each(['codex', 'claude'])('%s sends one ordered user turn, then only the exact delta on native resume', async harness => {
  const { adapter, base, frames } = await fixture(harness)
  const inputContext: RunInputBlock[] = [
    { kind: 'message', text: '/compact historical text' },
    { kind: 'instructions', text: 'User constraints remain at user level' },
    { kind: 'plan', text: 'x'.repeat(102_000) + '末尾' },
  ]
  const prompt = '  First request\n\n---\n\nInclude this too.  '
  const followUp = 'One more change\n\n---\n\nPreserve the last requirement.'
  const followUpContext: RunInputBlock[] = [{ kind: 'evidence', text: '/compact quoted reference' }]
  const session = await adapter.start({
    ...base, inputContext, prompt, runId: 'initial', toolApproval: new ToolApprovalGate('initial', { isLive: () => true }),
  })
  await finish(session)
  const next = await adapter.start({
    ...base, inputContext, prompt, runId: 'follow-up', toolApproval: new ToolApprovalGate('follow-up', { isLive: () => true }),
    continueSession: { sessionId: session.sessionId!, runId: 'initial', message: followUp, inputContext: followUpContext },
    requireSessionResume: true,
  })
  await finish(next)
  const sent = frames()
  const expected = [[...inputContext.map(block => block.text), prompt], [followUpContext[0]!.text, followUp]]
  if (harness === 'codex') {
    const turns = sent.filter(frame => frame.method === 'turn/start').map(frame => frame.params.input)
    expect(turns).toEqual(expected.map(turn => turn.map(text => ({ type: 'text', text, text_elements: [] }))))
    const setup = sent.filter(frame => frame.method === 'thread/start' || frame.method === 'thread/resume')
    expect(JSON.stringify(setup)).not.toContain(inputContext[1].text)
    expect(JSON.stringify(setup)).not.toContain(followUpContext[0].text)
  } else {
    expect(sent.map(frame => frame.message)).toEqual(expected.map(turn => ({
      role: 'user', content: turn.map(text => ({ type: 'text', text })),
    })))
    expect(sent.map(frame => frame.client_composed)).toEqual([true, true])
  }
})

it('Codex stops when thread/resume fails without opening a thread or replaying the brief', async () => {
  const { adapter, base, frames } = await fixture('codex')
  const runId = 'missing-thread'
  await expect(adapter.start({
    ...base, runId, prompt: 'Do not replay', toolApproval: new ToolApprovalGate(runId, { isLive: () => true }),
    env: { ...base.env, FAKE_CODEX_REFUSE_THREAD_RESUME: '1' },
    continueSession: { runId: 'prior', sessionId: 'gone', message: 'Delta' },
  })).rejects.toThrow()
  expect(frames().filter(frame => frame.method.startsWith('thread/') || frame.method === 'turn/start')
    .map(frame => frame.method)).toEqual(['thread/resume'])
})

it.each(['codex', 'claude'])('%s sends one active interjection as distinct literal user blocks', async harness => {
  const { adapter, base, frames } = await fixture(harness)
  const session = await adapter.start({
    ...base, prompt: 'KEEP_OPEN', runId: 'live', toolApproval: new ToolApprovalGate('live', { isLive: () => true }),
  })
  const text = '  /compact\n\nPreserve $audit-ui and the trailing whitespace.  '
  const inputContext: RunInputBlock[] = [{ kind: 'evidence', text: 'Message source' }, { kind: 'evidence', text: '/review reference' }]
  await session.send(text, { inputContext, mode: harness === 'codex' ? 'steer' : undefined })
  if (harness === 'claude') {
    // The fixture holds the first turn open. Stop once the second frame is read.
    for await (const event of session.events())
      if (event.type === 'chunk' && event.chunk.type === 'text-delta' && event.chunk.delta.includes('Echo(')) await session.cancel()
  } else await finish(session)
  const sent = frames()
  const texts = [inputContext[0]!.text, inputContext[1]!.text, text]
  if (harness === 'codex') {
    const turns = sent.filter(frame => frame.method === 'turn/start' || frame.method === 'turn/steer')
    expect(turns.map(frame => frame.method)).toEqual(['turn/start', 'turn/steer'])
    expect(turns[1].params).toEqual({
      threadId: session.sessionId, expectedTurnId: 'turn-1', input: texts.map(text => ({ type: 'text', text, text_elements: [] })),
    })
  } else {
    expect(sent).toHaveLength(2)
    expect(sent[1].client_composed).toBe(true)
    expect(sent[1].message).toEqual({ role: 'user', content: texts.map(text => ({ type: 'text', text })) })
  }
})

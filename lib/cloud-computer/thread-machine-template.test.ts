import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

test('cloud E2B allocation refuses a bare official template before credentials or provider I/O', async t => {
  const saved = process.env.MIKKA_EDITION
  process.env.MIKKA_EDITION = 'cloud'
  t.after(() => { if (saved === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = saved })
  const { threadMachineProvider } = await import('./thread-machines')
  await assert.rejects(
    threadMachineProvider.create('codex', randomUUID(), { workspaceId: randomUUID(), runId: randomUUID() }, 'fixture-owner'),
    /Verified cloud template required/,
  )
})

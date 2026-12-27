import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ClaudeAdapter } from '../src/adapters/claude'
import { CodexAdapter } from '../src/adapters/codex'
import { NoSandbox } from '../src/agents/sandbox'
import { ToolApprovalGate } from '../src/agents/tool-approval'
import { createLogger } from '../src/log'
import { gatewayCredential, makeRepo, tempDir } from './helpers'

it.each(['codex','claude_code'] as const)('refuses an already-stale %s assignment before filesystem, credential or CLI startup', async harness => {
  const stateDir=tempDir('mikka-stale-admission-')
  const gate=new ToolApprovalGate('stale-run',{isLive:()=>false})
  const ensureBinary = vi.fn(async () => join(stateDir, 'must-not-start'))
  const host = { stateDir, sandbox: new NoSandbox(), ensureBinary }
  const credential = gatewayCredential(harness === 'codex' ? 'openai' : 'anthropic')
  const adapter=harness==='codex' ? new CodexAdapter(host) : new ClaudeAdapter(host)
  await expect(adapter.start({modelCredential: credential, runId:gate.runId,cwd:await makeRepo(),prompt:'No provider or CLI invocation',env:{PATH:process.env.PATH??''},log:createLogger({level:'silent'}),toolApproval:gate})).rejects.toThrow('Run tool approval unavailable')
  expect(ensureBinary).not.toHaveBeenCalled()
  expect(existsSync(join(stateDir,'runs',gate.runId))).toBe(false)
  expect(gate.revoked).toBe(true)
})

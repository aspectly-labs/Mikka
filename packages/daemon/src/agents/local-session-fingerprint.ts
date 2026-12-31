// Launch-setting fingerprinting and Codex mailbox receipt propagation for reusable local sessions.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentAdapter, StartOptions } from '../adapters/types'
import { readJson, writeJsonAtomic } from '../fs-util'
import { assertSafeId } from '../ids'

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) out[key] = canonicalize(entry)
    }
    return out
  }
  return value
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

export function launchSettings(harness: AgentAdapter['harness'], options: StartOptions) {
  const { localCli, modelCredential, subscriptionBinding, machineEnvironment, apps, mailbox,
    github, githubEnvironment, skillReceipt, skills, mcp, planTask, codexGoal, factoryCheck,
    taskSecretEnv, taskEnv, continueSession, mcpHttpObservationUrl } = options
  // These require an explicit end-of-run contract, per-run timing collector, or
  // unproxied per-run gh wrapper; keep their native resume path.
  if ((github && !githubEnvironment?.GH_CONFIG_DIR && !machineEnvironment) ||
    planTask || codexGoal || factoryCheck || options.kind === 'acceptance' ||
    continueSession?.followUpControl?.kind === 'plan' ||
    mcpHttpObservationUrl || options.env.CLOUD_STARTUP_TIMING === '1') return
  const { MIKKA_RUN_ID: _run, ...env } = options.env
  const { cwd, model, effort, serviceTier, kind, standaloneThread, policy, policyHash,
    networkAllow, nativeInput, profileSkills, repositorySkills } = options
  // SessionGateway swaps the per-run upstream bearer/API key between turns
  // while keeping the CLI's loopback base URL stable; fingerprint protocol +
  // upstream baseUrl (never the per-run key) so Credits, API Keys and
  // Subscriptions reuse one live native process.
  const credentialTarget = modelCredential
    ? (modelCredential.kind === 'provider'
      ? { kind: 'provider' as const, protocol: modelCredential.protocol, baseUrl: modelCredential.baseUrl }
      : { kind: 'api_key' as const, keyHash: fingerprint(modelCredential.key) })
    : null
  return {
    harness,
    localCli: Boolean(localCli),
    machineEnvironment: Boolean(machineEnvironment),
    env,
    cwd,
    model,
    effort,
    serviceTier,
    kind,
    standaloneThread,
    policy,
    policyHash,
    networkAllow,
    nativeInput,
    profileSkills,
    repositorySkills,
    catalogue: mcp?.decisionCatalogue,
    credentialTarget,
    subscriptionBinding: subscriptionBinding ?? null,
    skillsHash: skills?.length ? fingerprint(skills) : null,
    skillReceiptHash: skillReceipt ? fingerprint(skillReceipt) : null,
    taskSecretEnvHash: taskSecretEnv && Object.keys(taskSecretEnv).length > 0 ? fingerprint(taskSecretEnv) : null,
    taskEnvHash: taskEnv && Object.keys(taskEnv).length > 0 ? fingerprint(taskEnv) : null,
    mailboxTools: mailbox ? mailbox.tools.map(tool => tool.name) : null,
    appsHash: apps ? fingerprint({
      apps: apps.apps.length ? { token: apps.token, entries: apps.apps } : null,
      servers: apps.servers ?? [],
    }) : null,
    hasGithubEnv: Boolean(githubEnvironment?.GH_CONFIG_DIR || (machineEnvironment && github)),
    repo: github && [github.repository, github.branch, github.subscribePr, github.draft, github.issueId],
  }
}

export function propagateCodexMailboxReceipt(stateDir: string, priorRunId: string, nextRunId: string, sessionId: string) {
  const dir = join(stateDir, 'codex-mailbox')
  const priorFile = join(dir, `${assertSafeId('run id', priorRunId)}.json`)
  if (!existsSync(priorFile)) return
  const receipt = readJson(priorFile) as { version?: unknown; threadId?: unknown } | undefined
  if (!receipt || receipt.version !== 1 || receipt.threadId !== sessionId) return
  const nextFile = join(dir, `${assertSafeId('run id', nextRunId)}.json`)
  writeJsonAtomic(nextFile, { ...receipt, runId: nextRunId })
}

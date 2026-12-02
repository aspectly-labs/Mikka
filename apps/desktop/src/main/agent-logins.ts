// Reads how this computer's official local coding-agent CLIs are installed and
// signed in. Fixed commands and arguments only, no renderer input; only status,
// transport kind, executable name, and optional plan leave main — never a
// credential, token, file path, or account id.
//
// For Google Antigravity (`agy`), this ONLY probes binary availability via the
// unmodified official CLI (`agy --version`). Mikka never reads, extracts,
// copies, or proxies Google/AGY OAuth tokens.

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { AgentLogin, AgentLogins, LocalAgentId, LocalAgentProbe, LocalAgentStatusKind, LocalAgentTransport } from '@mikka/protocol/bridge'

const TIMEOUT_MS = 5_000
const MAX_OUTPUT = 65_536

interface Probe { missing: boolean; stdout: string; stderr: string }

/** GUI apps start with a short PATH; add where these CLIs usually install. */
export function agentSearchPath(current = process.env.PATH ?? '', platform = process.platform, home = homedir()): string {
  const extra = platform === 'win32'
    ? []
    : [join(home, '.local', 'bin'), join(home, '.claude', 'local'), join(home, '.opencode', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  return [...new Set([...current.split(delimiter), ...extra])].filter(Boolean).join(delimiter)
}

function run(command: string, args: string[], path: string): Promise<Probe> {
  return new Promise(resolve => {
    execFile(command, args, {
      env: { ...process.env, PATH: path, NO_COLOR: '1' }, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT,
      windowsHide: true, shell: process.platform === 'win32',
    }, (error, stdout, stderr) => {
      const code = (error as NodeJS.ErrnoException | null)?.code
      const missing = code === 'ENOENT' || (process.platform === 'win32' && String(stderr).includes('is not recognized'))
      resolve({ missing, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

const PLAN = /^[A-Za-z0-9 ._-]{1,60}$/

/** `claude auth status --json`: { loggedIn, authMethod, subscriptionType }. */
export function parseClaudeStatus(probe: Probe): AgentLogin {
  if (probe.missing) return { login: 'missing', plan: null }
  try {
    const value = JSON.parse(probe.stdout.trim()) as { loggedIn?: unknown; authMethod?: unknown; subscriptionType?: unknown }
    if (typeof value.loggedIn !== 'boolean') return { login: 'unknown', plan: null }
    if (!value.loggedIn) return { login: 'signed-out', plan: null }
    if (value.authMethod === 'claude.ai' || value.authMethod === 'oauth_token') {
      const plan = typeof value.subscriptionType === 'string' && PLAN.test(value.subscriptionType) ? value.subscriptionType : null
      return { login: 'subscription', plan }
    }
    return { login: 'api-key', plan: null }
  } catch { return { login: 'unknown', plan: null } }
}

/** `codex login status` prints a sentence; it names no plan. */
export function parseCodexStatus(probe: Probe): AgentLogin {
  if (probe.missing) return { login: 'missing', plan: null }
  const text = `${probe.stdout}\n${probe.stderr}`
  if (text.includes('Logged in using ChatGPT')) return { login: 'subscription', plan: null }
  if (/api key/i.test(text)) return { login: 'api-key', plan: null }
  if (text.includes('Not logged in')) return { login: 'signed-out', plan: null }
  return { login: 'unknown', plan: null }
}

function loginToLocalStatus(login: AgentLogin['login']): LocalAgentStatusKind {
  if (login === 'subscription' || login === 'api-key') return 'ready'
  if (login === 'signed-out') return 'signed-out'
  if (login === 'missing') return 'missing'
  return 'installed'
}

/** Read-only presence check for an official CLI that manages its own login state. */
export function parseCliPresence(
  id: LocalAgentId,
  transport: LocalAgentTransport,
  candidates: readonly { command: string; probe: Probe }[],
): LocalAgentProbe {
  for (const candidate of candidates) {
    if (!candidate.probe.missing) {
      return { id, status: 'installed', transport, command: candidate.command, plan: null }
    }
  }
  return { id, status: 'missing', transport, command: null, plan: null }
}

const PRESENCE_SPECS: readonly {
  id: LocalAgentId
  transport: LocalAgentTransport
  commands: readonly string[]
}[] = [
  // Antigravity (`agy`): read-only `--version` presence check only; never reads Google tokens.
  { id: 'antigravity', transport: 'stream-json', commands: ['agy'] },
  // Two distinct xAI harnesses: Grok CLI (`grok agent stdio`) and Grok Build (formerly Cursor: `agent` / `cursor-agent`).
  { id: 'grok', transport: 'acp', commands: ['grok'] },
  { id: 'grok_build', transport: 'acp', commands: ['agent', 'cursor-agent'] },
  { id: 'opencode', transport: 'acp', commands: ['opencode'] },
  { id: 'github_copilot', transport: 'rpc', commands: ['copilot'] },
  { id: 'qwen_code', transport: 'acp', commands: ['qwen'] },
  { id: 'devin', transport: 'acp', commands: ['devin'] },
  { id: 'cline', transport: 'acp', commands: ['cline'] },
  { id: 'kiro_cli', transport: 'acp', commands: ['kiro-cli'] },
  { id: 'auggie', transport: 'acp', commands: ['auggie'] },
  { id: 'hermes', transport: 'acp', commands: ['hermes'] },
  { id: 'openclaw', transport: 'acp', commands: ['openclaw'] },
  { id: 'fx', transport: 'acp', commands: ['fx'] },
  { id: 'dsh', transport: 'acp', commands: ['dsh'] },
  { id: 'amp', transport: 'stream-json', commands: ['amp'] },
  { id: 'qoder_cli', transport: 'stream-json', commands: ['qodercli'] },
  { id: 'zcode', transport: 'stream-json', commands: ['zcode'] },
  { id: 'droid', transport: 'rpc', commands: ['droid'] },
  { id: 'omp', transport: 'rpc', commands: ['omp'] },
  { id: 'muse_code', transport: 'rpc', commands: ['muse'] },
]

export async function agentLogins(): Promise<AgentLogins> {
  const path = agentSearchPath()
  const [claude, codex, ...presenceResults] = await Promise.all([
    run('claude', ['auth', 'status', '--json'], path),
    run('codex', ['login', 'status'], path),
    ...PRESENCE_SPECS.map(async spec => {
      const probes = await Promise.all(spec.commands.map(async command => ({
        command,
        probe: await run(command, ['--version'], path),
      })))
      return parseCliPresence(spec.id, spec.transport, probes)
    }),
  ])
  const claudeCode = parseClaudeStatus(claude)
  const codexLogin = parseCodexStatus(codex)
  const localAgents: LocalAgentProbe[] = [
    {
      id: 'claude_code',
      status: loginToLocalStatus(claudeCode.login),
      transport: 'sdk',
      command: claudeCode.login === 'missing' ? null : 'claude',
      plan: claudeCode.plan,
    },
    {
      id: 'codex',
      status: loginToLocalStatus(codexLogin.login),
      transport: 'rpc',
      command: codexLogin.login === 'missing' ? null : 'codex',
      plan: codexLogin.plan,
    },
    ...presenceResults,
  ]
  return { claudeCode, codex: codexLogin, localAgents }
}

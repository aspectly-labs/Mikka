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
function parseClaudeStatus(probe: Probe): AgentLogin {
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
function parseCodexStatus(probe: Probe): AgentLogin {
  if (probe.missing) return { login: 'missing', plan: null }
  const text = `${probe.stdout}\n${probe.stderr}`
  if (text.includes('Logged in using ChatGPT')) return { login: 'subscription', plan: null }
  if (/api key/i.test(text)) return { login: 'api-key', plan: null }
  if (text.includes('Not logged in')) return { login: 'signed-out', plan: null }
  return { login: 'unknown', plan: null }
}

function localLogin(id: LocalAgentId, transport: LocalAgentTransport, command: string, { login, plan }: AgentLogin): LocalAgentProbe {
  const status: LocalAgentStatusKind = login === 'subscription' || login === 'api-key' ? 'ready'
    : login === 'unknown' ? 'installed' : login
  return { id, status, transport, command: login === 'missing' ? null : command, plan }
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
  // GUI apps start with a short PATH. Add where these CLIs usually install.
  const home = homedir()
  const extra = process.platform === 'win32'
    ? []
    : [join(home, '.local', 'bin'), join(home, '.claude', 'local'), join(home, '.opencode', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  const path = [...new Set([...(process.env.PATH ?? '').split(delimiter), ...extra])].filter(Boolean).join(delimiter)
  const [claude, codex, ...presenceResults] = await Promise.all([
    run('claude', ['auth', 'status', '--json'], path),
    run('codex', ['login', 'status'], path),
    ...PRESENCE_SPECS.map(async ({ id, transport, commands }): Promise<LocalAgentProbe> => {
      const available = await Promise.all(commands.map(async command => {
        const probe = await run(command, ['--version'], path)
        return probe.missing ? null : command
      }))
      const command = available.find(name => name !== null) ?? null
      return { id, status: command === null ? 'missing' : 'installed', transport, command, plan: null }
    }),
  ])
  const claudeCode = parseClaudeStatus(claude)
  const codexLogin = parseCodexStatus(codex)
  const localAgents = [
    localLogin('claude_code', 'sdk', 'claude', claudeCode),
    localLogin('codex', 'rpc', 'codex', codexLogin),
    ...presenceResults,
  ]
  return { claudeCode, codex: codexLogin, localAgents }
}

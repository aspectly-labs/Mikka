import { basenameOf, nonEmptyString, truncateEnd } from './mobile-tool-values'

export type CodexCommandAction =
  | { type: 'read'; command: string; name?: string; path?: string }
  | { type: 'listFiles'; command: string; path?: string }
  | { type: 'search'; command: string; query?: string; path?: string }
  | { type: 'unknown'; command: string }

const MAX_COMMAND_CHARS = 2000

const SHELL_NAMES = new Set([
  'bash', 'shell', 'execute', 'exec_command', 'execute_command', 'local_shell', 'run_command', 'terminal', 'command', 'computer_shell',
])
const READ_SHELL_CMDS = new Set(['cat', 'head', 'tail', 'nl', 'bat', 'less', 'more', 'wc', 'sed', 'awk'])
const LIST_SHELL_CMDS = new Set(['ls', 'tree', 'eza', 'exa', 'll', 'la', 'find'])
const SEARCH_SHELL_CMDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd'])
const SAFE_PIPE_FILTERS = new Set([
  'head', 'tail', 'sort', 'uniq', 'wc', 'cut', 'tr', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'nl', 'cat', 'column', 'less', 'more', 'jq',
])
const FIND_MUTATING_FLAGS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fls'])
const SEARCH_VALUE_FLAGS = new Set([
  '-e', '-f', '-g', '--glob', '-t', '--type', '-T', '--type-not', '-C', '-A', '-B', '-m', '--max-count', '--max-depth', '--include', '--exclude', '--exclude-dir',
])

export function isShellToolName(lower: string): boolean {
  return SHELL_NAMES.has(lower) || /(?:^|_)(?:shell|bash|exec|terminal|run_command)(?:$|_)/.test(lower)
}

export function extractRawShellCommand(args: Record<string, unknown>, fallbackCommand?: string, allowScript = true): string | undefined {
  const keys = allowScript ? (['command', 'cmd', 'script'] as const) : (['command', 'cmd'] as const)
  for (const key of keys) {
    const raw = args[key]
    if (typeof raw === 'string' && raw.trim()) return raw
  }
  return fallbackCommand?.trim() ? fallbackCommand : undefined
}

export function extractCwd(args: Record<string, unknown>, fallbackCwd?: string): string | undefined {
  return nonEmptyString(args.cwd ?? args.workdir ?? args.working_directory ?? args.dir ?? fallbackCwd, 400, false)
}

/** Strips outer shell invocation wrappers such as `/bin/zsh -lc '...'` without redacting content. */
function unwrapShellCommandInternal(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const wrapper = /^(?:\/usr\/bin\/env\s+)?(?:(?:\/[^\s/]+)*\/)?(?:ba|z|da|a|k)?sh\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c\s+([\s\S]+)$/.exec(trimmed)
  if (!wrapper) return truncateEnd(trimmed, MAX_COMMAND_CHARS)
  const payload = wrapper[1].trim()
  if (payload.length >= 2 && payload.startsWith("'") && payload.endsWith("'")) {
    const inner = payload.slice(1, -1)
    if (!inner.replace(/'\\''/g, '').includes("'")) {
      return truncateEnd(inner.replace(/'\\''/g, "'").trim(), MAX_COMMAND_CHARS)
    }
  }
  if (payload.length >= 2 && payload.startsWith('"') && payload.endsWith('"')) {
    const inner = payload.slice(1, -1)
    if (!inner.replace(/\\./g, '').includes('"')) {
      return truncateEnd(inner.replace(/\\(["\\$`])/g, '$1').trim(), MAX_COMMAND_CHARS)
    }
  }
  return truncateEnd(payload, MAX_COMMAND_CHARS)
}

/** Shared quote/escape scanner for shell tokenization, splitting, and redirection checks. */
function scanShell(
  input: string,
  visit: (ch: string, index: number, quoted: boolean, escaped: boolean) => number | void,
  opts: { emitQuoteDelimiters?: boolean; lineContinuation?: boolean } = {},
): void {
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (escaped) {
      visit(ch, i, quote !== null, true)
      escaped = false
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        if (opts.emitQuoteDelimiters) visit(ch, i, true, false)
        quote = null
      } else {
        visit(ch, i, true, false)
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        if (opts.emitQuoteDelimiters) visit(ch, i, true, false)
        quote = null
      } else if (ch === '\\') {
        if (opts.emitQuoteDelimiters) visit(ch, i, true, false)
        escaped = true
      } else {
        visit(ch, i, true, false)
      }
      continue
    }
    if (ch === '\\') {
      if (opts.lineContinuation && input[i + 1] === '\n') {
        i++
        continue
      }
      if (opts.lineContinuation && input[i + 1] === '\r' && input[i + 2] === '\n') {
        i += 2
        continue
      }
      if (opts.emitQuoteDelimiters) visit(ch, i, false, false)
      escaped = true
      continue
    }
    if (ch === "'" || ch === '"') {
      if (opts.emitQuoteDelimiters) visit(ch, i, false, false)
      quote = ch
      continue
    }
    const advance = visit(ch, i, false, false)
    if (typeof advance === 'number') i += advance
  }
}

/** Splits a shell command string into top-level tokens respecting quotes and escapes. */
function tokenizeShell(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  scanShell(command, (ch, _i, quoted, escaped) => {
    if (!quoted && !escaped && /\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      return
    }
    current += ch
  })
  if (current) tokens.push(current)
  return tokens
}

/** Splits on top-level operators (`&&`, `||`, `;`, unquoted newlines, or `|`) outside quotes. */
function splitShellTopLevel(command: string, mode: 'chain' | 'pipe'): string[] {
  const parts: string[] = []
  let current = ''
  const flush = () => {
    if (current.trim()) parts.push(current.trim())
    current = ''
  }
  scanShell(command, (ch, i, quoted, escaped) => {
    if (!quoted && !escaped) {
      const next = command[i + 1]
      if (mode === 'chain') {
        if (ch === ';') {
          flush()
          return
        }
        if (ch === '\n' || ch === '\r') {
          const trimmed = current.trimEnd()
          // Shells continue a pipeline or logical chain across an unquoted newline after `|`, `&&`, or `||`.
          if (trimmed.endsWith('|') || trimmed.endsWith('&&')) {
            current += ' '
            return
          }
          flush()
          return
        }
        if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
          flush()
          return 1
        }
      } else if (ch === '|' && next !== '|' && command[i - 1] !== '|') {
        flush()
        return
      }
    }
    current += ch
  }, { emitQuoteDelimiters: true, lineContinuation: true })
  flush()
  return parts
}

/** True when a command segment contains a file-writing redirection outside quotes (ignoring `2>&1` and `2>/dev/null`). */
function hasWriteRedirect(segment: string): boolean {
  let stripped = ''
  scanShell(segment, (ch, _i, quoted, escaped) => {
    if (!quoted && !escaped) stripped += ch
  })
  const withoutSafeStderr = stripped.replace(/\b2>&1\b/g, '').replace(/\b2>\s*\/dev\/null\b/g, '')
  return /(?:>>?|&>|<>)/.test(withoutSafeStderr)
}

function stripEnvAssignments(tokens: string[]): string[] {
  let index = 0
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index++
  return tokens.slice(index)
}

function extractCommandArgs(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
): { positionals: string[]; flagValues: Map<string, string> } {
  const positionals: string[] = []
  const flagValues = new Map<string, string>()
  let afterDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (afterDoubleDash) {
      positionals.push(token)
      continue
    }
    if (token === '--') {
      afterDoubleDash = true
      continue
    }
    if (token.startsWith('-') && token.length > 1) {
      const eqIdx = token.indexOf('=')
      if (eqIdx > 0) {
        flagValues.set(token.slice(0, eqIdx), token.slice(eqIdx + 1))
        continue
      }
      if (valueFlags.has(token) && i + 1 < args.length) {
        flagValues.set(token, args[++i])
      }
      continue
    }
    positionals.push(token)
  }
  return { positionals, flagValues }
}

function readAction(stage: string, path: string | undefined, safePipeTail: boolean) {
  const name = path ? basenameOf(path) : undefined
  return {
    action: { type: 'read' as const, command: stage, ...(name ? { name } : {}), ...(path ? { path } : {}) },
    safePipeTail,
  }
}

function listAction(stage: string, path: string | undefined) {
  return {
    action: { type: 'listFiles' as const, command: stage, ...(path ? { path } : {}) },
    safePipeTail: false,
  }
}

function searchAction(stage: string, query: string | undefined, path: string | undefined, safePipeTail: boolean) {
  return {
    action: { type: 'search' as const, command: stage, ...(query ? { query } : {}), ...(path ? { path } : {}) },
    safePipeTail,
  }
}

function classifySingleStage(stage: string): { action: CodexCommandAction; safePipeTail: boolean; cdDir?: string } {
  const tokens = stripEnvAssignments(tokenizeShell(stage))
  const unknown = (safePipeTail = false, cdDir?: string) => ({
    action: { type: 'unknown' as const, command: stage },
    safePipeTail,
    ...(cdDir ? { cdDir } : {}),
  })
  if (!tokens.length || hasWriteRedirect(stage)) return unknown()
  const cmd = basenameOf(tokens[0]).toLowerCase()
  const rest = tokens.slice(1)

  if (cmd === 'cd') {
    const dir = rest.find(t => !t.startsWith('-'))
    return unknown(false, dir)
  }

  if (cmd === 'git') {
    const sub = rest[0]?.toLowerCase()
    if (sub === 'ls-files') {
      const { positionals } = extractCommandArgs(rest.slice(1), new Set(['-x', '--exclude']))
      return listAction(stage, positionals[0])
    }
    if (sub === 'grep') {
      const { positionals, flagValues } = extractCommandArgs(rest.slice(1), new Set(['-e', '-C', '-A', '-B', '-m', '--max-depth', '-f']))
      const query = flagValues.get('-e') ?? positionals[0]
      const path = flagValues.has('-e') ? positionals[0] : positionals[1]
      return searchAction(stage, query, path, false)
    }
    return unknown()
  }

  if (cmd === 'sed') {
    if (rest.some(flag => /^-[^-]*i/.test(flag) || flag === '--in-place' || flag.startsWith('--in-place='))) {
      return unknown()
    }
    const { positionals, flagValues } = extractCommandArgs(rest, new Set(['-e', '-f']))
    const path = flagValues.has('-e') || flagValues.has('-f') ? positionals[0] : positionals[1]
    return readAction(stage, path, true)
  }

  if (cmd === 'awk') {
    if (rest.some(flag => flag === '-i' || flag.startsWith('-i'))) {
      return unknown()
    }
    const { positionals, flagValues } = extractCommandArgs(rest, new Set(['-F', '-v', '-f']))
    const path = flagValues.has('-f') ? positionals[0] : positionals[1]
    return readAction(stage, path, true)
  }

  if (READ_SHELL_CMDS.has(cmd)) {
    const { positionals } = extractCommandArgs(rest, new Set(['-n', '-c', '-b', '-w', '-s', '-l', '--lines', '--bytes']))
    return readAction(stage, positionals[0], SAFE_PIPE_FILTERS.has(cmd))
  }

  if (cmd === 'find') {
    if (rest.some(flag => FIND_MUTATING_FLAGS.has(flag))) {
      return unknown()
    }
    const path = rest.find(t => !t.startsWith('-') && t !== '!' && t !== '(' && t !== ')')
    return listAction(stage, path)
  }

  if (LIST_SHELL_CMDS.has(cmd)) {
    const { positionals } = extractCommandArgs(rest, new Set(['-L', '-I', '-P', '-T', '--ignore']))
    return listAction(stage, positionals[0])
  }

  if (cmd === 'rg' && rest.includes('--files')) {
    const { positionals } = extractCommandArgs(rest, new Set(['-g', '--glob', '-t', '--type', '-T', '--type-not', '--max-depth', '-d']))
    return listAction(stage, positionals[0])
  }

  if (cmd === 'fd') {
    const { positionals } = extractCommandArgs(rest, new Set(['-e', '--extension', '-t', '--type', '-d', '--max-depth', '-E', '--exclude', '-c', '--color']))
    if (positionals.length === 0) return listAction(stage, undefined)
    const [query, path] = positionals
    return searchAction(stage, query, path, false)
  }

  if (SEARCH_SHELL_CMDS.has(cmd)) {
    const { positionals, flagValues } = extractCommandArgs(rest, SEARCH_VALUE_FLAGS)
    const query = flagValues.get('-e') ?? positionals[0]
    const path = flagValues.has('-e') ? positionals[0] : positionals[1]
    return searchAction(stage, query, path, SAFE_PIPE_FILTERS.has(cmd))
  }

  return unknown(SAFE_PIPE_FILTERS.has(cmd))
}

/** Classifies a shell command into Codex `CommandAction[]` and determines if it is pure exploration (`read`/`search`/`listFiles`) or `exec`. */
export function classifyShellCommand(rawCommand: string): {
  kind: 'read' | 'search' | 'listFiles' | 'exec'
  command: string
  commandActions: CodexCommandAction[]
  inferredCwd?: string
  path?: string
  query?: string
} {
  const command = unwrapShellCommandInternal(rawCommand)
  if (!command) return { kind: 'exec', command: '', commandActions: [] }

  const segments = splitShellTopLevel(command, 'chain')
  const actions: CodexCommandAction[] = []
  let inferredCwd: string | undefined

  for (const segment of segments) {
    const pipeStages = splitShellTopLevel(segment, 'pipe')
    if (!pipeStages.length) continue
    const first = classifySingleStage(pipeStages[0])
    if (pipeStages.length === 1 && first.cdDir && segments.length > 1) {
      inferredCwd = first.cdDir
      continue
    }
    if (pipeStages.length === 1) {
      actions.push(first.action)
      continue
    }
    // Pipeline: only exploration if stage 0 is exploration AND every downstream stage is a safe read-only filter.
    const tails = pipeStages.slice(1).map(classifySingleStage)
    const allSafeTails = tails.every(stage => stage.safePipeTail)
    if (first.action.type !== 'unknown' && allSafeTails) {
      const searchTail = tails.find(stage => stage.action.type === 'search')
      if (searchTail && searchTail.action.type === 'search') {
        actions.push({
          type: 'search',
          command: segment,
          ...(searchTail.action.query ? { query: searchTail.action.query } : {}),
          ...('path' in first.action && first.action.path ? { path: first.action.path } : {}),
        })
      } else {
        actions.push({ ...first.action, command: segment })
      }
    } else {
      actions.push({ type: 'unknown', command: segment })
    }
  }

  if (!actions.length) actions.push({ type: 'unknown', command })
  const isPureExploration = actions.every(action => action.type !== 'unknown')
  const firstAction = actions[0]
  const kind: 'read' | 'search' | 'listFiles' | 'exec' = isPureExploration && firstAction.type !== 'unknown'
    ? firstAction.type
    : 'exec'
  const path = firstAction && 'path' in firstAction ? firstAction.path : undefined
  const query = firstAction && firstAction.type === 'search' ? firstAction.query : undefined

  return {
    kind,
    command,
    commandActions: actions,
    ...(inferredCwd ? { inferredCwd } : {}),
    ...(path ? { path } : {}),
    ...(query ? { query } : {}),
  }
}

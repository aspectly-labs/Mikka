export type LegacyValue =
  | string
  | number
  | boolean
  | null
  | LegacyValue[]
  | { [key: string]: LegacyValue }
  | LegacyComponent

export interface LegacyComponent {
  kind: 'component'
  name: string
  props: Record<string, LegacyValue>
  args: LegacyValue[]
}

/** Known historical OpenUI component positional signatures (for safe text extraction). */
const SIGNATURES: Record<string, readonly string[]> = {
  Stack: ['children', 'direction', 'gap', 'align', 'justify', 'wrap'],
  BeResponse: ['children'],
  Card: ['children', 'variant', 'direction', 'gap', 'align', 'justify'],
  TextContent: ['text', 'size'],
  InlineText: ['parts'],
  BeCard: ['title', 'children', 'description'],
  BeCardGrid: ['children'],
  BeImageCard: ['title', 'query', 'description', 'tags', 'prompt'],
  BeImage: ['query', 'alt', 'caption'],
  BeQuestions: ['context', 'questions'],
  BeApproval: ['title', 'description', 'context'],
  BeFollowUps: ['items'],
  BeButton: ['label', 'prompt', 'variant'],
  BeStat: ['label', 'value', 'unit', 'precision'],
  BeAlert: ['title', 'description', 'variant'],
  BeTodoList: ['title', 'items', 'mode'],
  BeTable: ['columns', 'rows'],
  BeTabs: ['items'],
  BeCollapsible: ['title', 'children', 'defaultOpen'],
  BeCodeBlock: ['code', 'language', 'title', 'highlightLines'],
  CodeBlock: ['language', 'code'],
  BeFileTree: ['paths'],
  BeFileDiff: ['path', 'diff', 'language'],
  BeCitations: ['items'],
  AgentIcon: ['name', 'label'],
  Tag: ['text', 'icon', 'size', 'variant'],
  Steps: ['children'],
  StepsItem: ['title', 'details'],
  Separator: ['orientation'],
  TaskChip: ['id'],
  RunChip: ['id'],
  SourceChip: ['url', 'label'],
  ComputerCard: ['botId', 'runId', 'task', 'status', 'botName', 'threadName'],
  BarChart: ['labels', 'series', 'horizontal', 'unit'],
  LineChart: ['labels', 'series', 'unit'],
  AreaChart: ['labels', 'series', 'unit'],
  DonutChart: ['items', 'unit', 'totalLabel'],
  RadialChart: ['label', 'value', 'max', 'unit'],
  Form: ['name', 'buttons', 'fields'],
  FormControl: ['label', 'input', 'hint'],
  Buttons: ['buttons'],
  Button: ['label', 'action', 'variant'],
  EditableTable: ['name', 'columns', 'rows'],
  // Retired historical component names from early replies.
  ShadcnCard: ['title', 'children', 'description'],
  ShadcnBadge: ['text', 'variant'],
  ShadcnAlert: ['title', 'description', 'variant'],
  ShadcnAccordion: ['items', 'multiple'],
  ShadcnTabs: ['items'],
  ShadcnTable: ['columns', 'rows'],
  ShadcnButton: ['label', 'prompt', 'variant'],
  ShadcnProgress: ['label', 'value'],
  ReuiBadge: ['text', 'variant'],
  ReuiAlert: ['title', 'description', 'variant'],
  ReuiFrame: ['title', 'children', 'description'],
  BeBadge: ['text', 'status'],
  BeTimeline: ['events'],
}

export const KNOWN_COMPONENTS = new Set(Object.keys(SIGNATURES))

const COMPONENT_LIST_PATTERN = [...KNOWN_COMPONENTS].join('|')
const ROOT_ASSIGNMENT = new RegExp(`(?:^|\\n)[ \\t]*root[ \\t]*=[ \\t]*(?:${COMPONENT_LIST_PATTERN})[ \\t]*\\(`)
const TOP_LEVEL_CALL = new RegExp(`^\\s*(?:${COMPONENT_LIST_PATTERN})\\s*\\(\\s*[^\\s)]`)
const EXPLICIT_OPENUI_FENCE_LANGS = new Set(['openui', 'openui-lang', 'openui_lang'])
const PLAIN_FENCE_LANGS = new Set(['', 'text', 'txt', 'plaintext'])

export const isComponent = (value: LegacyValue | undefined): value is LegacyComponent =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value) && (value as LegacyComponent).kind === 'component')

export const str = (value: LegacyValue | undefined): string => typeof value === 'string' ? value : ''
export const arr = (value: LegacyValue | undefined): LegacyValue[] => Array.isArray(value) ? value : []
export const obj = (value: LegacyValue | undefined): Record<string, LegacyValue> =>
  value && typeof value === 'object' && !Array.isArray(value) && !isComponent(value) ? value as Record<string, LegacyValue> : {}

export function withoutFences(source: string): string {
  return source.replace(/(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g, '$1')
}

function unfenceWholeReply(text: string): { lang: string; body: string } | null {
  const trimmed = text.trim()
  const open = /^(```|~~~)([^\n]*)\n/.exec(trimmed)
  if (!open) return null
  const marker = open[1]!
  const lang = open[2]!.trim().toLowerCase()
  const rest = trimmed.slice(open[0].length).trimEnd()
  if (!rest.endsWith(marker)) return null
  const inner = rest.slice(0, -marker.length)
  if (/(^|\n)[ \t]*(```|~~~)/.test(inner)) return null
  return { lang, body: inner.replace(/\n$/, '') }
}

function normalizeEscapes(source: string): string {
  return source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?/g, token => {
    if (!token.startsWith('"')) return token
    let result = '"'
    for (let index = 1; index < token.length; index++) {
      const character = token[index]!
      if (character === '\\') {
        const next = token[index + 1]
        if (next === undefined) {
          result += character
        } else if (/^["\\/bfnrt]$/.test(next) || (next === 'u' && /^[\da-f]{4}/i.test(token.slice(index + 2)))) {
          result += character + next
          index++
        } else {
          result += '\\\\'
        }
      } else if (character.charCodeAt(0) < 32) {
        result += JSON.stringify(character).slice(1, -1)
      } else {
        result += character
      }
    }
    return result
  })
}

function splitRootAssignment(body: string): { prose: string; source: string } | null {
  const match = /(^|\n)[ \t]*root[ \t]*=/.exec(body)
  if (!match) return null
  const at = match.index + match[1]!.length
  return { prose: body.slice(0, at).trim(), source: normalizeEscapes(body.slice(at)) }
}

export function splitLegacySource(text: string): { prose: string; source: string; parsed?: LegacyValue | null } | null {
  const unfenced = unfenceWholeReply(text)
  if (unfenced !== null) {
    const explicitOpenUI = EXPLICIT_OPENUI_FENCE_LANGS.has(unfenced.lang)
    // A real-language code fence (e.g. ```python, ```ts) is ordinary Markdown code, never historical OpenUI.
    // Bare and plain-text fences are still checked for a complete, recognized OpenUI program.
    if (!PLAIN_FENCE_LANGS.has(unfenced.lang) && !explicitOpenUI) return null
    const body = unfenced.body
    let extracted: { prose: string; source: string } | null = null
    if (ROOT_ASSIGNMENT.test(body)) {
      extracted = splitRootAssignment(body)
    } else if (TOP_LEVEL_CALL.test(body)) {
      extracted = { prose: '', source: normalizeEscapes(`root = ${body.trimStart()}`) }
    } else if (explicitOpenUI && /(?:^|\n)[ \t]*root[ \t]*=[ \t]*[A-Z]\w*[ \t]*\(/.test(body)) {
      extracted = splitRootAssignment(body)
    }
    if (!extracted) return null
    const parsed = parseProgram(extracted.source)
    if (!explicitOpenUI && (!parsed || (isComponent(parsed) && !KNOWN_COMPONENTS.has(parsed.name)))) {
      return null
    }
    return { ...extracted, parsed }
  }

  const uncode = withoutFences(text)
  if (ROOT_ASSIGNMENT.test(uncode)) {
    const match = /(^|\n)[ \t]*root[ \t]*=/.exec(text)
    if (!match) return null
    const at = match.index + match[1]!.length
    const before = text.slice(0, at)
    if ((before.match(/(^|\n)[ \t]*(```|~~~)/g) ?? []).length % 2) return null
    return { prose: before.trim(), source: normalizeEscapes(text.slice(at)) }
  }
  if (TOP_LEVEL_CALL.test(text)) {
    return { prose: '', source: normalizeEscapes(`root = ${text.trimStart()}`) }
  }
  return null
}

class Reader {
  i = 0
  constructor(readonly text: string) {}

  space() {
    while (this.i < this.text.length) {
      const c = this.text[this.i]
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') this.i++
      else if (c === '/' && this.text[this.i + 1] === '/') {
        while (this.i < this.text.length && this.text[this.i] !== '\n') this.i++
      } else break
    }
  }

  peek() { this.space(); return this.text[this.i] }

  expect(c: string) {
    if (this.peek() !== c) throw new Error(`expected ${c} at ${this.i}`)
    this.i++
  }

  identifier(): string | null {
    this.space()
    const match = /^[A-Za-z_$][\w$]*/.exec(this.text.slice(this.i))
    if (!match) return null
    this.i += match[0].length
    return match[0]
  }

  string(): string {
    const quote = this.text[this.i++]
    let out = ''
    while (this.i < this.text.length) {
      const c = this.text[this.i++]!
      if (c === quote) return out
      if (c !== '\\') { out += c; continue }
      const e = this.text[this.i++]
      if (e === 'n') out += '\n'
      else if (e === 't') out += '\t'
      else if (e === 'r') out += '\r'
      else if (e === 'u') {
        const hex = this.text.slice(this.i, this.i + 4)
        out += /^[\da-f]{4}$/i.test(hex) ? String.fromCharCode(parseInt(hex, 16)) : `\\u${hex}`
        this.i += 4
      } else if (e !== undefined) out += e
    }
    throw new Error('unterminated string')
  }

  list(close: string): LegacyValue[] {
    const items: LegacyValue[] = []
    while (this.peek() !== close) {
      if (this.i >= this.text.length) throw new Error(`expected ${close}`)
      items.push(this.value())
      if (this.peek() === ',') this.i++
    }
    this.i++
    return items
  }

  value(): LegacyValue {
    const c = this.peek()
    if (c === '"' || c === "'") return this.string()
    if (c === '[') { this.i++; return this.list(']') }
    if (c === '{') {
      this.i++
      const object: Record<string, LegacyValue> = {}
      while (this.peek() !== '}') {
        if (this.i >= this.text.length) throw new Error('expected }')
        const at = this.peek()
        const key = at === '"' || at === "'" ? this.string() : this.identifier()
        if (key === null) throw new Error(`expected key at ${this.i}`)
        this.expect(':')
        object[key] = this.value()
        if (this.peek() === ',') this.i++
      }
      this.i++
      return object
    }
    const number = /^-?\d+(\.\d+)?/.exec(this.text.slice(this.i))
    if (number) { this.i += number[0].length; return Number(number[0]) }
    if (c === '@') {
      this.i++
      const directive = this.identifier()
      if (directive === null) throw new Error(`expected directive after @ at ${this.i}`)
      if (this.peek() === '(') {
        this.i++
        this.list(')')
      }
      return { kind: 'component', name: '$action', props: {}, args: [] }
    }
    const name = this.identifier()
    if (name === null) throw new Error(`unexpected ${c ?? 'end'} at ${this.i}`)
    if (name === 'true' || name === 'false') return name === 'true'
    if (name === 'null' || name === 'undefined') return null
    if (this.peek() === '(') {
      this.i++
      const args = this.list(')')
      const names = Object.hasOwn(SIGNATURES, name) ? SIGNATURES[name]! : []
      const props: Record<string, LegacyValue> = {}
      args.forEach((arg, index) => { if (names[index]) props[names[index]!] = arg })
      return { kind: 'component', name, props, args }
    }
    return { kind: 'component', name: '$ref', props: { name }, args: [] }
  }
}

function resolve(value: LegacyValue, statements: Map<string, LegacyValue>, visiting = new Set<string>(), depth = 0): LegacyValue {
  if (depth > 24 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => resolve(item, statements, visiting, depth + 1))
  if (isComponent(value)) {
    if (value.name === '$ref') {
      const refName = String(value.props.name ?? '')
      if (visiting.has(refName)) throw new Error('Cyclic saved content')
      const target = statements.get(refName)
      if (target === undefined) throw new Error(`Unresolved reference: ${refName}`)
      visiting.add(refName)
      try {
        return resolve(target, statements, visiting, depth + 1)
      } finally {
        visiting.delete(refName)
      }
    }
    const props: Record<string, LegacyValue> = {}
    for (const [key, prop] of Object.entries(value.props)) props[key] = resolve(prop, statements, visiting, depth + 1)
    return { ...value, props, args: value.args.map(arg => resolve(arg, statements, visiting, depth + 1)) }
  }
  const object: Record<string, LegacyValue> = {}
  for (const [key, item] of Object.entries(value)) object[key] = resolve(item, statements, visiting, depth + 1)
  return object
}

export function parseProgram(source: string): LegacyValue | null {
  try {
    const reader = new Reader(source)
    const statements = new Map<string, LegacyValue>()
    while (reader.peek() !== undefined) {
      const name = reader.identifier()
      if (!name) return null
      reader.expect('=')
      statements.set(name, reader.value())
      if (reader.peek() === ';') reader.i++
    }
    const root = statements.get('root')
    if (root === undefined) return null
    return resolve(root, statements)
  } catch {
    // boundary-fallback: invalid historical OpenUI DSL syntax degrades to null for safe plain/source fallback
    return null
  }
}

import {
  arr,
  isComponent,
  obj,
  str,
  type LegacyComponent,
  type LegacyValue,
} from './legacy-chat-content-parser'

interface RenderOptions {
  omitCharts: boolean
  rawChipIds: boolean
  markdownBlocks: boolean
}

const CHARTS = new Set(['BarChart', 'LineChart', 'AreaChart', 'DonutChart', 'RadialChart'])
const IGNORED_COMPONENTS = new Set(['Action', 'Buttons', '$action', 'Separator'])
const OMITTED_KEYS = new Set([
  'action', 'prompt', 'context', 'variant', 'className', 'size', 'botId', 'runId', 'id',
  'precision', 'query', 'icon', 'direction', 'gap', 'align', 'justify', 'wrap', 'multiple',
  'allowCustom', 'defaultOpen', 'orientation', 'horizontal', 'highlightLines', 'mode', 'status', 'name',
])

const PROP_WALK_ORDER = new Map<string, readonly string[]>([
  ['Stack', ['children']],
  ['BeResponse', ['children']],
  ['Card', ['children']],
  ['BeCardGrid', ['children']],
  ['Steps', ['children']],
  ['TextContent', ['text']],
  ['BeCard', ['title', 'description', 'children']],
  ['ShadcnCard', ['title', 'description', 'children']],
  ['ReuiFrame', ['title', 'description', 'children']],
  ['BeAlert', ['title', 'description']],
  ['ShadcnAlert', ['title', 'description']],
  ['ReuiAlert', ['title', 'description']],
  ['BeApproval', ['title', 'description']],
  ['BeButton', ['label']],
  ['ShadcnButton', ['label']],
  ['Button', ['label']],
  ['BeImageCard', ['title', 'description']],
  ['BeImage', ['caption']],
  ['Form', ['fields']],
  ['FormControl', ['label', 'input', 'hint']],
  ['BeCollapsible', ['title', 'children']],
  ['StepsItem', ['title', 'details']],
  ['ComputerCard', ['task', 'botName', 'threadName']],
  ['Tag', ['text']],
  ['ShadcnBadge', ['text']],
  ['ReuiBadge', ['text']],
  ['BeBadge', ['text']],
  ['AgentIcon', ['label']],
])

const fence = (code: string) =>
  '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map(match => match[0].length + 1)))

function inlineMarkdown(value: LegacyValue | undefined, rawChipIds: boolean): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => inlineMarkdown(item, rawChipIds)).join('')
  if (!isComponent(value)) return ''
  if (value.name === 'TaskChip') {
    const id = str(value.props.id)
    return id ? (rawChipIds ? id : `[[issue:${id}]]`) : ''
  }
  if (value.name === 'RunChip') {
    const id = str(value.props.id)
    return id ? (rawChipIds ? id : `[[run:${id}]]`) : ''
  }
  if (value.name === 'SourceChip') {
    const url = str(value.props.url)
    return url ? `[${str(value.props.label) || url}](${url})` : ''
  }
  if (value.name === 'InlineText') return inlineMarkdown(value.props.parts, rawChipIds)
  return ''
}

function formatMarkdownTable(headers: LegacyValue[], rows: LegacyValue[][], options: RenderOptions): string {
  const cellText = (cell: LegacyValue) => renderNode(cell, options).join(' ').replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const rowLine = (cells: LegacyValue[]) => `| ${cells.map(cellText).join(' | ')} |`
  return [rowLine(headers), rowLine(headers.map(() => '---')), ...rows.map(rowLine)].join('\n')
}

function renderEditableTable(
  node: LegacyComponent,
  options: RenderOptions,
  lines: string[],
  push: (text: string) => void,
  walk: (value: LegacyValue | undefined) => void,
) {
  const rawCols = arr(node.props.columns)
  const rawRows = arr(node.props.rows)
  const headers = rawCols
    .map(col => typeof col === 'string' ? col : (str(obj(col).header) || str(obj(col).label) || str(obj(col).key)))
    .filter(Boolean)
  const optionLabels = rawCols.map(col => {
    const map = new Map<string, string>()
    for (const option of arr(obj(col).options)) {
      const entry = obj(option)
      const value = str(entry.value)
      const label = str(entry.label)
      if (value && label) map.set(value, label)
    }
    return map
  })
  const mapCell = (cell: LegacyValue, index: number): LegacyValue => {
    if (typeof cell === 'string') return optionLabels[index]?.get(cell) ?? cell
    if (typeof cell === 'number') return String(cell)
    return cell
  }
  const rowArrays = rawRows
    .map(row => (Array.isArray(row) ? row : arr(obj(row).values)).map(mapCell))
    .filter(row => row.length > 0)
  if (options.markdownBlocks && headers.length) {
    lines.push(formatMarkdownTable(headers, rowArrays, options))
  } else {
    headers.forEach(push)
    rowArrays.forEach(walk)
  }
}

function renderListComponent(
  node: LegacyComponent,
  lines: string[],
  walk: (value: LegacyValue | undefined) => void,
): boolean {
  switch (node.name) {
    case 'BeQuestions':
      for (const question of arr(node.props.questions)) {
        const entry = obj(question)
        walk(entry.title)
        walk(entry.description)
        for (const option of arr(entry.options)) {
          const opt = obj(option)
          const label = str(opt.label)
          const description = str(opt.description)
          if (label) lines.push(description ? `- ${label} — ${description}` : `- ${label}`)
        }
      }
      return true
    case 'BeFollowUps':
      for (const item of arr(node.props.items)) {
        const label = str(obj(item).label)
        if (label) lines.push(`- ${label}`)
      }
      return true
    case 'BeTodoList':
      walk(node.props.title)
      for (const item of arr(node.props.items)) {
        const entry = obj(item)
        const title = str(entry.title)
        const detail = str(entry.detail)
        if (title) lines.push(detail ? `- ${title} — ${detail}` : `- ${title}`)
      }
      return true
    case 'BeTabs':
    case 'ShadcnTabs':
    case 'ShadcnAccordion':
      for (const item of arr(node.props.items)) {
        const entry = obj(item)
        walk(entry.title)
        walk(entry.content)
        walk(entry.children)
      }
      return true
    case 'BeFileTree':
      for (const path of arr(node.props.paths)) {
        const value = str(path)
        if (value) lines.push(`- ${value}`)
      }
      return true
    case 'BeCitations':
      for (const item of arr(node.props.items)) {
        const entry = obj(item)
        const title = str(entry.title)
        const url = str(entry.url)
        if (url) lines.push(`- [${title || url}](${url})`)
        else if (title) lines.push(`- ${title}`)
      }
      return true
    default:
      return false
  }
}

function renderComponent(
  node: LegacyComponent,
  options: RenderOptions,
  lines: string[],
  push: (text: string) => void,
  walk: (value: LegacyValue | undefined) => void,
) {
  if (options.omitCharts && CHARTS.has(node.name)) return
  if (IGNORED_COMPONENTS.has(node.name)) return

  const walkedProps = PROP_WALK_ORDER.get(node.name)
  if (walkedProps) {
    for (const key of walkedProps) walk(node.props[key])
    return
  }
  if (renderListComponent(node, lines, walk)) return

  switch (node.name) {
    case 'InlineText':
      push(inlineMarkdown(node.props.parts, options.rawChipIds))
      return
    case 'TaskChip':
    case 'RunChip':
    case 'SourceChip':
      push(inlineMarkdown(node, options.rawChipIds))
      return
    case 'BeStat': {
      const label = str(node.props.label)
      const val = node.props.value
      const unit = str(node.props.unit)
      const formatted = [label, val !== undefined && val !== null ? `${val}${unit ? ` ${unit}` : ''}` : ''].filter(Boolean).join(': ')
      if (formatted) lines.push(formatted)
      return
    }
    case 'BeCodeBlock':
    case 'CodeBlock': {
      const title = str(node.props.title)
      const code = str(node.props.code)
      if (title) push(title)
      if (!code) return
      if (options.markdownBlocks) {
        const lang = str(node.props.language)
        const marker = fence(code)
        lines.push(`${marker}${lang}\n${code}\n${marker}`)
      } else {
        push(code.split('\n').find(line => line.trim()) ?? '')
      }
      return
    }
    case 'EditableTable':
      renderEditableTable(node, options, lines, push, walk)
      return
    case 'BeFileDiff': {
      const path = str(node.props.path)
      const diff = str(node.props.diff)
      if (path) push(path)
      if (diff && options.markdownBlocks) {
        const marker = fence(diff)
        lines.push(`${marker}diff\n${diff}\n${marker}`)
      }
      return
    }
    case 'BeTable':
    case 'ShadcnTable': {
      const cols = arr(node.props.columns)
      const rows = arr(node.props.rows)
      if (options.markdownBlocks && cols.length) {
        lines.push(formatMarkdownTable(cols, rows.filter(Array.isArray), options))
      } else {
        cols.forEach(walk)
        rows.forEach(walk)
      }
      return
    }
    default:
      for (const arg of node.args) {
        if (typeof arg === 'string' && (/^(https?:|#)/.test(arg) || /^[0-9a-f-]{36}$/i.test(arg) || /^[a-z][a-z-]*$/.test(arg))) continue
        walk(arg)
      }
  }
}

export function renderNode(value: LegacyValue | undefined, options: RenderOptions): string[] {
  const lines: string[] = []
  const push = (text: string) => { const trimmed = text.trim(); if (trimmed) lines.push(trimmed) }

  const walk = (node: LegacyValue | undefined) => {
    if (typeof node === 'string') { push(node); return }
    if (typeof node === 'number') { if (options.markdownBlocks) push(String(node)); return }
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node === null || node === undefined || typeof node !== 'object') return

    if (!isComponent(node)) {
      if (options.markdownBlocks) {
        for (const [key, item] of Object.entries(node)) {
          if (OMITTED_KEYS.has(key) || /^on[A-Z]/.test(key)) continue
          walk(item)
        }
      } else {
        for (const key of ['title', 'label', 'text', 'content', 'detail', 'details', 'description', 'children']) walk(obj(node)[key])
      }
      return
    }

    renderComponent(node, options, lines, push, walk)
  }

  walk(value)
  return lines
}

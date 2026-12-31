import { z } from 'zod'
import { parseMcpAppDescriptor, type McpAppDescriptor } from './mcp-app'

/** Layer 1 StructuredCard & UiSpecNode bounds matching Mikka-frontend/packages/client/src/genui.ts. */
export const MAX_UI_SPEC_DEPTH = 4
export const MAX_UI_SPEC_NODES = 60
export const MAX_TABLE_COLUMNS = 12
export const MAX_TABLE_ROWS = 50
export const MAX_CARDS_PER_TURN = 4

export type SemanticCardTone = 'neutral' | 'working' | 'attention' | 'success' | 'destructive'

export type UiSpecStackNode = { id: string; type: 'stack'; direction: 'vertical' | 'horizontal'; gap?: 'sm' | 'md'; children: UiSpecNode[] }
export type UiSpecSectionNode = { id: string; type: 'section'; title: string; collapsible?: boolean; defaultOpen?: boolean; children: UiSpecNode[] }
export type UiSpecMetricNode = { id: string; type: 'metric'; label: string; value: string; delta?: string; tone?: SemanticCardTone; progress?: number }
export type UiSpecCompareNode = { id: string; type: 'compare'; items: { id: string; title: string; badge?: string; tone?: SemanticCardTone; points: { label: string; value: string }[] }[] }
export type UiSpecTableNode = { id: string; type: 'table'; title: string; columns: string[]; rows: string[][] }
export type UiSpecChecklistNode = { id: string; type: 'checklist'; items: { id: string; label: string; detail?: string; status: 'pending' | 'in_progress' | 'done' | 'blocked'; checkable?: boolean }[] }
export type UiSpecDiffNode = { id: string; type: 'diff'; path: string; patch: string; status?: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' }
export type UiSpecTabsNode = { id: string; type: 'tabs'; defaultTab?: string; items: { id: string; label: string; badge?: number; children: UiSpecNode[] }[] }

export type UiSpecNode =
  | UiSpecStackNode
  | UiSpecSectionNode
  | UiSpecMetricNode
  | UiSpecCompareNode
  | UiSpecTableNode
  | UiSpecChecklistNode
  | UiSpecDiffNode
  | UiSpecTabsNode

const nonEmpty = z.string().max(4000).refine(value => value.trim().length > 0, 'Must be non-empty')
const nonNegInt = z.number().int().nonnegative()
const toneSchema = z.enum(['neutral', 'working', 'attention', 'success', 'destructive'])
const GITHUB_PR_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/

export const isSafeGitHubPullUrl = (raw: string): boolean => GITHUB_PR_RE.test(raw.trim())

export const uiSpecNodeSchema: z.ZodType<UiSpecNode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({
      id: nonEmpty,
      type: z.literal('stack'),
      direction: z.enum(['vertical', 'horizontal']),
      gap: z.enum(['sm', 'md']).optional(),
      children: z.array(uiSpecNodeSchema),
    }),
    z.object({
      id: nonEmpty,
      type: z.literal('section'),
      title: nonEmpty,
      collapsible: z.boolean().optional(),
      defaultOpen: z.boolean().optional(),
      children: z.array(uiSpecNodeSchema),
    }),
    z.object({
      id: nonEmpty,
      type: z.literal('metric'),
      label: nonEmpty,
      value: nonEmpty,
      delta: z.string().max(400).optional(),
      tone: toneSchema.optional(),
      progress: z.number().min(0).max(100).optional(),
    }),
    z.object({
      id: nonEmpty,
      type: z.literal('compare'),
      items: z.array(z.object({
        id: nonEmpty,
        title: nonEmpty,
        badge: z.string().max(120).optional(),
        tone: toneSchema.optional(),
        points: z.array(z.object({ label: nonEmpty, value: z.string().max(2000) })).max(20),
      })).min(1).max(8),
    }),
    z.object({
      id: nonEmpty,
      type: z.literal('table'),
      title: nonEmpty,
      columns: z.array(nonEmpty).min(1).max(MAX_TABLE_COLUMNS),
      rows: z.array(z.array(z.string().max(2000)).max(MAX_TABLE_COLUMNS)).max(MAX_TABLE_ROWS),
    }),
    z.object({
      id: nonEmpty,
      type: z.literal('checklist'),
      items: z.array(z.object({
        id: nonEmpty,
        label: nonEmpty,
        detail: z.string().max(2000).optional(),
        status: z.enum(['pending', 'in_progress', 'done', 'blocked']),
        checkable: z.boolean().optional(),
      })).min(1).max(40),
    }),
    z.object({
      id: nonEmpty,
      type: z.literal('diff'),
      path: nonEmpty,
      patch: z.string().max(64_000),
      status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']).optional(),
    }),
    z.object({
      id: nonEmpty,
      type: z.literal('tabs'),
      defaultTab: nonEmpty.optional(),
      items: z.array(z.object({
        id: nonEmpty,
        label: nonEmpty,
        badge: nonNegInt.optional(),
        children: z.array(uiSpecNodeSchema),
      })).min(1).max(12),
    }),
  ]),
)

function hasUniqueIds(items: readonly { id: string }[]): boolean {
  const seen = new Set<string>()
  for (const item of items) {
    const key = item.id.trim()
    if (!key || seen.has(key)) return false
    seen.add(key)
  }
  return true
}

function measureSpecNodes(nodes: readonly UiSpecNode[], depth: number): number {
  if (!hasUniqueIds(nodes) || depth > MAX_UI_SPEC_DEPTH) return MAX_UI_SPEC_NODES + 1
  let count = 0
  for (const node of nodes) {
    if (++count > MAX_UI_SPEC_NODES) return count
    if ((node.type === 'compare' || node.type === 'checklist' || node.type === 'tabs') && !hasUniqueIds(node.items)) {
      return MAX_UI_SPEC_NODES + 1
    }
    const lists = node.type === 'stack' || node.type === 'section'
      ? [node.children]
      : node.type === 'tabs'
        ? node.items.map(item => item.children)
        : []
    for (const children of lists) {
      if (!children.length) continue
      count += measureSpecNodes(children, depth + 1)
      if (count > MAX_UI_SPEC_NODES) return count
    }
  }
  return count
}

export const isWithinUiSpecBounds = (nodes: readonly UiSpecNode[]): boolean =>
  measureSpecNodes(nodes, 1) <= MAX_UI_SPEC_NODES

export const uiSpecListSchema = z.array(uiSpecNodeSchema).min(1).refine(isWithinUiSpecBounds, 'UI spec exceeds bounds or has duplicate IDs')

const base = {
  version: z.literal(1),
  id: nonEmpty,
  fallbackMarkdown: z.string().max(32_000).optional(),
}

// Note: Intentionally omits any Allow/Ask/Deny permission or consent approval card kind (ADR 2026-11-27-1615/1720).
const planApprovalSchema = z.object({
  ...base,
  kind: z.literal('plan_approval'),
  title: nonEmpty,
  summary: z.string().max(8000).optional(),
  sections: z.array(z.object({ heading: nonEmpty, body: z.string().max(8000) })).max(16).optional(),
  criteria: z.array(nonEmpty).max(24).optional(),
  digest: z.string().max(256).optional(),
  status: z.enum(['pending', 'approved', 'changes_requested', 'superseded']).optional(),
})

const clarifyChoiceSchema = z.object({
  ...base,
  kind: z.literal('clarify_choice'),
  question: nonEmpty,
  options: z.array(z.object({
    id: nonEmpty,
    label: nonEmpty,
    description: z.string().max(1000).optional(),
    recommended: z.boolean().optional(),
  })).min(1).max(12),
  selectedAnswer: z.union([z.string().max(4000), z.array(z.string().max(4000)).max(12)]).optional(),
  multiSelect: z.boolean().optional(),
})

const diffSummarySchema = z.object({
  ...base,
  kind: z.literal('diff_summary'),
  turnRunId: nonEmpty,
  fileCount: nonNegInt,
  files: z.array(nonEmpty).max(50),
  additions: nonNegInt.optional(),
  deletions: nonNegInt.optional(),
  state: z.enum(['ready', 'reported', 'tooLarge']),
})

const prCiStatusSchema = z.object({
  ...base,
  kind: z.literal('pr_ci_status'),
  title: z.string().max(400).optional(),
  url: z.string().refine(isSafeGitHubPullUrl, 'Must be a valid GitHub PR HTTPS URL'),
  state: z.enum(['open', 'draft', 'merged', 'closed']),
  branch: z.string().max(256).optional(),
  additions: nonNegInt.optional(),
  deletions: nonNegInt.optional(),
  checks: z.object({ passed: nonNegInt, failed: nonNegInt, pending: nonNegInt, skipped: nonNegInt }).optional(),
})

const artifactRefSchema = z.object({
  ...base,
  kind: z.literal('artifact_ref'),
  artifactId: nonEmpty,
  title: nonEmpty,
  artifactKind: nonEmpty,
  artifactVersion: z.number().int().positive().optional(),
})

const pluginMcpResultSchema = z.object({
  ...base,
  kind: z.literal('plugin_mcp_result'),
  toolName: nonEmpty,
  summary: z.string().max(4000),
  status: z.enum(['completed', 'error', 'running']),
  structuredSpec: uiSpecListSchema.optional(),
  mcpApp: z.unknown().optional(),
})

const uiSpecCardSchema = z.object({
  ...base,
  kind: z.literal('ui_spec'),
  title: z.string().max(400).optional(),
  nodes: uiSpecListSchema,
})

export const structuredCardSchema = z.discriminatedUnion('kind', [
  planApprovalSchema,
  clarifyChoiceSchema,
  diffSummarySchema,
  prCiStatusSchema,
  artifactRefSchema,
  pluginMcpResultSchema,
  uiSpecCardSchema,
])

export type PlanApprovalCard = z.infer<typeof planApprovalSchema>
export type ClarifyChoiceCard = z.infer<typeof clarifyChoiceSchema>
export type DiffSummaryCard = z.infer<typeof diffSummarySchema>
export type PrCiStatusCard = z.infer<typeof prCiStatusSchema>
export type ArtifactRefCard = z.infer<typeof artifactRefSchema>
export type PluginMcpResultCard = Omit<z.infer<typeof pluginMcpResultSchema>, 'mcpApp'> & { mcpApp?: McpAppDescriptor }
export type UiSpecCard = z.infer<typeof uiSpecCardSchema>
export type StructuredCard =
  | PlanApprovalCard
  | ClarifyChoiceCard
  | DiffSummaryCard
  | PrCiStatusCard
  | ArtifactRefCard
  | PluginMcpResultCard
  | UiSpecCard

export function parseStructuredCard(raw: unknown): StructuredCard | null {
  const parsed = structuredCardSchema.safeParse(raw)
  if (!parsed.success) return null
  const card = parsed.data
  if (card.kind !== 'plugin_mcp_result') return { ...card, id: card.id.trim() }
  const mcpApp = card.mcpApp === undefined ? undefined : parseMcpAppDescriptor(card.mcpApp)
  if (card.mcpApp !== undefined && !mcpApp) return null
  return { ...card, id: card.id.trim(), mcpApp: mcpApp ?? undefined }
}

const escapeMdCell = (value: string) => value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')

function safeDiffFence(patch: string): string {
  const runs = patch.match(/`+/g)
  const longest = runs ? Math.max(...runs.map(r => r.length)) : 0
  return '`'.repeat(Math.max(3, longest + 1))
}

function serializeNodesToMarkdown(nodes: readonly UiSpecNode[]): string[] {
  const lines: string[] = []
  for (const node of nodes) {
    if (node.type === 'stack') lines.push(...serializeNodesToMarkdown(node.children))
    else if (node.type === 'section') lines.push(`### ${node.title}`, ...serializeNodesToMarkdown(node.children))
    else if (node.type === 'metric') {
      const delta = node.delta ? ` (${node.delta})` : ''
      const progress = node.progress !== undefined ? ` [${node.progress}%]` : ''
      lines.push(`- **${node.label}**: ${node.value}${delta}${progress}`)
    } else if (node.type === 'compare') {
      for (const item of node.items) {
        lines.push(`#### ${item.title}${item.badge ? ` (${item.badge})` : ''}`)
        for (const pt of item.points) lines.push(`- **${pt.label}**: ${pt.value}`)
      }
    } else if (node.type === 'table') {
      lines.push(
        `#### ${node.title}`,
        `| ${node.columns.map(escapeMdCell).join(' | ')} |`,
        `| ${node.columns.map(() => '---').join(' | ')} |`,
        ...node.rows.map(row => `| ${node.columns.map((_, i) => escapeMdCell(row[i] ?? '')).join(' | ')} |`),
      )
    } else if (node.type === 'checklist') {
      for (const item of node.items) {
        const box = item.status === 'done' ? '[x]' : '[ ]'
        lines.push(`- ${box} ${item.label}${item.detail ? ` — ${item.detail}` : ''}`)
      }
    } else if (node.type === 'diff') {
      const fence = safeDiffFence(node.patch)
      lines.push(`#### ${node.path}`, `${fence}diff`, node.patch, fence)
    } else if (node.type === 'tabs') {
      for (const tab of node.items) lines.push(`### ${tab.label}`, ...serializeNodesToMarkdown(tab.children))
    }
  }
  return lines
}

export function serializeCardToMarkdown(card: StructuredCard): string {
  if (card.fallbackMarkdown?.trim()) return card.fallbackMarkdown.trim()
  switch (card.kind) {
    case 'plan_approval':
      return [
        `### ${card.title}`,
        card.summary,
        ...(card.sections?.map(s => `#### ${s.heading}\n${s.body}`) ?? []),
        ...(card.criteria?.map(c => `- ${c}`) ?? []),
      ].filter(Boolean).join('\n\n')
    case 'clarify_choice':
      return [`### ${card.question}`, ...card.options.map(o => `- ${o.label}${o.description ? `: ${o.description}` : ''}`)].join('\n')
    case 'diff_summary':
      return [`### Changes (${card.fileCount})`, ...card.files.map(f => `- \`${f}\``)].join('\n')
    case 'pr_ci_status': {
      const checks = card.checks ? ` · ${card.checks.passed} passed, ${card.checks.failed} failed, ${card.checks.pending} pending` : ''
      return `[${card.title || card.url}](${card.url}) (${card.state}${checks})`
    }
    case 'artifact_ref':
      return `**${card.title}** (${card.artifactKind}${card.artifactVersion ? ` v${card.artifactVersion}` : ''})`
    case 'plugin_mcp_result':
      return [`**${card.toolName}**: ${card.summary}`, ...(card.structuredSpec ? serializeNodesToMarkdown(card.structuredSpec) : [])].filter(Boolean).join('\n\n')
    case 'ui_spec':
      return [card.title ? `### ${card.title}` : '', ...serializeNodesToMarkdown(card.nodes)].filter(Boolean).join('\n')
  }
}

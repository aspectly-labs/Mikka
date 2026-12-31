import { randomUUID } from 'node:crypto'
import { tool } from 'ai'
import { z } from 'zod'
import { MAX_PREVIEW_BYTES } from './mcp-app'
import { buildChartSvg, fencedPreviewMarkdown, sanitizeHtmlWidget, sanitizeSvgWidget } from './sanitize'
import { MAX_TABLE_COLUMNS, MAX_TABLE_ROWS, parseStructuredCard, serializeCardToMarkdown, type StructuredCard, type UiSpecNode } from './schema'

const nonEmpty = z.string().trim().min(1).max(4000)
const tone = z.enum(['neutral', 'working', 'attention', 'success', 'destructive'])

/** Non-recursive JSON-Schema-friendly input for Eve's `render_ui` tool. */
const renderUiInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('card'),
    card: z.record(z.string(), z.unknown()).describe('Canonical Mikka v1 StructuredCard (plan_approval, clarify_choice, diff_summary, pr_ci_status, artifact_ref, plugin_mcp_result, ui_spec).'),
  }),
  z.strictObject({
    kind: z.literal('choice'),
    id: nonEmpty.optional(),
    question: nonEmpty,
    multiSelect: z.boolean().optional(),
    options: z.array(z.strictObject({
      id: nonEmpty,
      label: nonEmpty,
      description: z.string().max(1000).optional(),
      recommended: z.boolean().optional(),
    })).min(1).max(12),
  }),
  z.strictObject({
    kind: z.literal('form'),
    id: nonEmpty.optional(),
    title: nonEmpty,
    fields: z.array(z.strictObject({
      name: nonEmpty,
      label: nonEmpty,
      value: z.string().max(1000).optional(),
      required: z.boolean().optional(),
      detail: z.string().max(500).optional(),
    })).min(1).max(20),
  }),
  z.strictObject({
    kind: z.literal('table'),
    id: nonEmpty.optional(),
    title: nonEmpty,
    columns: z.array(nonEmpty).min(1).max(MAX_TABLE_COLUMNS),
    rows: z.array(z.array(z.string().max(2000)).max(MAX_TABLE_COLUMNS)).max(MAX_TABLE_ROWS),
  }),
  z.strictObject({
    kind: z.literal('metric'),
    id: nonEmpty.optional(),
    title: nonEmpty.optional(),
    metrics: z.array(z.strictObject({
      id: nonEmpty.optional(),
      label: nonEmpty,
      value: nonEmpty,
      delta: z.string().max(400).optional(),
      tone: tone.optional(),
      progress: z.number().min(0).max(100).optional(),
    })).min(1).max(12),
  }),
  z.strictObject({
    kind: z.literal('checklist'),
    id: nonEmpty.optional(),
    title: nonEmpty.optional(),
    items: z.array(z.strictObject({
      id: nonEmpty,
      label: nonEmpty,
      detail: z.string().max(2000).optional(),
      status: z.enum(['pending', 'in_progress', 'done', 'blocked']),
      checkable: z.boolean().optional(),
    })).min(1).max(40),
  }),
  z.strictObject({
    kind: z.literal('diff'),
    id: nonEmpty.optional(),
    title: nonEmpty.optional(),
    path: nonEmpty,
    patch: z.string().max(64_000),
    status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']).optional(),
  }),
  z.strictObject({
    kind: z.literal('chart'),
    id: nonEmpty.optional(),
    title: nonEmpty,
    chartType: z.enum(['bar', 'line']).default('bar'),
    unit: z.string().max(24).optional(),
    points: z.array(z.strictObject({
      label: nonEmpty,
      value: z.number().finite(),
    })).min(1).max(24),
  }),
  z.strictObject({
    kind: z.literal('preview'),
    format: z.enum(['html', 'svg']),
    title: nonEmpty.optional(),
    source: z.string().min(1).max(MAX_PREVIEW_BYTES),
    interactive: z.boolean().optional(),
  }),
])

type RenderUiInput = z.infer<typeof renderUiInputSchema>

type RenderUiOutput =
  | {
      ok: true
      kind: 'mikka.ui.v1'
      card?: StructuredCard
      preview?: { format: 'html' | 'svg'; title?: string; source: string; byteLength: number; csp?: string; interactive?: boolean }
      fallbackMarkdown: string
    }
  | { ok: false; error: string }

function cardResponse(card: StructuredCard | null): RenderUiOutput {
  if (!card) return { ok: false, error: 'invalidUiCard' }
  const fallbackMarkdown = serializeCardToMarkdown(card)
  return { ok: true, kind: 'mikka.ui.v1', card: { ...card, fallbackMarkdown }, fallbackMarkdown }
}

function buildShorthandCard(input: Exclude<RenderUiInput, { kind: 'card' | 'preview' | 'chart' }>, fallbackId: string): StructuredCard | null {
  const id = input.id?.trim() || fallbackId
  if (input.kind === 'choice') {
    return parseStructuredCard({ version: 1, id, kind: 'clarify_choice', question: input.question, options: input.options, multiSelect: input.multiSelect })
  }
  if (input.kind === 'form') {
    const node: UiSpecNode = {
      id: `${id}:fields`,
      type: 'table',
      title: input.title,
      columns: ['Field', 'Value', 'Required', 'Notes'],
      rows: input.fields.map(field => [field.label, field.value ?? '', field.required ? 'Yes' : 'Optional', field.detail ?? '']),
    }
    return parseStructuredCard({ version: 1, id, kind: 'ui_spec', title: input.title, nodes: [node] })
  }
  if (input.kind === 'table') {
    return parseStructuredCard({ version: 1, id, kind: 'ui_spec', title: input.title, nodes: [{ id: `${id}:table`, type: 'table', title: input.title, columns: input.columns, rows: input.rows }] })
  }
  if (input.kind === 'metric') {
    const nodes: UiSpecNode[] = input.metrics.map((m, idx) => ({
      id: m.id?.trim() || `${id}:m${idx}`,
      type: 'metric',
      label: m.label,
      value: m.value,
      ...(m.delta !== undefined ? { delta: m.delta } : {}),
      ...(m.tone !== undefined ? { tone: m.tone } : {}),
      ...(m.progress !== undefined ? { progress: m.progress } : {}),
    }))
    return parseStructuredCard({ version: 1, id, kind: 'ui_spec', title: input.title, nodes })
  }
  if (input.kind === 'checklist') {
    return parseStructuredCard({ version: 1, id, kind: 'ui_spec', title: input.title, nodes: [{ id: `${id}:checklist`, type: 'checklist', items: input.items }] })
  }
  return parseStructuredCard({ version: 1, id, kind: 'ui_spec', title: input.title ?? input.path, nodes: [{ id: `${id}:diff`, type: 'diff', path: input.path, patch: input.patch, status: input.status }] })
}

/** Validate and normalize a `render_ui` invocation into Mikka-frontend's exact Layer 1/2 wire contract. */
function executeRenderUi(rawInput: unknown, callId?: string): RenderUiOutput {
  const parsed = renderUiInputSchema.safeParse(rawInput)
  if (!parsed.success) return { ok: false, error: 'invalidUiInput' }
  const input = parsed.data
  const defaultId = callId?.trim() || `ui-${randomUUID()}`

  if (input.kind === 'card') {
    return cardResponse(parseStructuredCard({ version: 1, id: defaultId, ...input.card }))
  }

  if (input.kind === 'preview') {
    if (input.format === 'svg') {
      const result = sanitizeSvgWidget(input.source)
      if (!result.ok) return { ok: false, error: result.reason === 'too_large' ? 'uiPreviewTooLarge' : 'invalidUiSvg' }
      return {
        ok: true,
        kind: 'mikka.ui.v1',
        preview: { format: 'svg', ...(input.title ? { title: input.title } : {}), source: result.svg, byteLength: result.byteLength },
        fallbackMarkdown: fencedPreviewMarkdown('svg', result.svg),
      }
    }
    const result = sanitizeHtmlWidget(input.source, { interactive: input.interactive })
    if (!result.ok) return { ok: false, error: result.reason === 'too_large' ? 'uiPreviewTooLarge' : 'invalidUiHtml' }
    return {
      ok: true,
      kind: 'mikka.ui.v1',
      preview: {
        format: 'html',
        ...(input.title ? { title: input.title } : {}),
        source: result.html,
        byteLength: result.byteLength,
        csp: result.csp,
        interactive: result.interactive,
      },
      fallbackMarkdown: fencedPreviewMarkdown('html', result.html),
    }
  }

  if (input.kind === 'chart') {
    const id = input.id?.trim() || defaultId
    const svgResult = sanitizeSvgWidget(buildChartSvg({ title: input.title, chartType: input.chartType, points: input.points, unit: input.unit }))
    if (!svgResult.ok) return { ok: false, error: 'invalidUiChart' }
    const tableCard = parseStructuredCard({
      version: 1,
      id,
      kind: 'ui_spec',
      title: input.title,
      nodes: [{
        id: `${id}:data`,
        type: 'table',
        title: input.title,
        columns: ['Label', input.unit ? `Value (${input.unit})` : 'Value'],
        rows: input.points.map(pt => [pt.label, String(pt.value)]),
      }],
    })
    if (!tableCard) return { ok: false, error: 'invalidUiChart' }
    const markdown = `${fencedPreviewMarkdown('svg', svgResult.svg)}\n\n${serializeCardToMarkdown(tableCard)}`
    return {
      ok: true,
      kind: 'mikka.ui.v1',
      card: { ...tableCard, fallbackMarkdown: markdown },
      preview: { format: 'svg', title: input.title, source: svgResult.svg, byteLength: svgResult.byteLength },
      fallbackMarkdown: markdown,
    }
  }

  return cardResponse(buildShorthandCard(input, defaultId))
}

/** Provider-universal object-root schema (OpenAI/Anthropic/Gemini require root `type: "object"`). */
const renderUiToolSchema = z.object({
  kind: z.enum(['card', 'choice', 'form', 'table', 'metric', 'checklist', 'diff', 'chart', 'preview'])
    .describe('UI payload kind. Provide the fields matching the chosen kind.'),
  id: nonEmpty.optional(),
  title: nonEmpty.optional(),
  card: z.record(z.string(), z.unknown()).optional().describe('For kind="card": canonical Mikka v1 StructuredCard.'),
  question: nonEmpty.optional().describe('For kind="choice": question prompt.'),
  multiSelect: z.boolean().optional(),
  options: z.array(z.object({ id: nonEmpty, label: nonEmpty, description: z.string().max(1000).optional(), recommended: z.boolean().optional() })).min(1).max(12).optional(),
  fields: z.array(z.object({ name: nonEmpty, label: nonEmpty, value: z.string().max(1000).optional(), required: z.boolean().optional(), detail: z.string().max(500).optional() })).min(1).max(20).optional(),
  columns: z.array(nonEmpty).min(1).max(MAX_TABLE_COLUMNS).optional(),
  rows: z.array(z.array(z.string().max(2000)).max(MAX_TABLE_COLUMNS)).max(MAX_TABLE_ROWS).optional(),
  metrics: z.array(z.object({ id: nonEmpty.optional(), label: nonEmpty, value: nonEmpty, delta: z.string().max(400).optional(), tone: tone.optional(), progress: z.number().min(0).max(100).optional() })).min(1).max(12).optional(),
  items: z.array(z.object({ id: nonEmpty, label: nonEmpty, detail: z.string().max(2000).optional(), status: z.enum(['pending', 'in_progress', 'done', 'blocked']), checkable: z.boolean().optional() })).min(1).max(40).optional(),
  path: nonEmpty.optional(),
  patch: z.string().max(64_000).optional(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']).optional(),
  chartType: z.enum(['bar', 'line']).optional(),
  unit: z.string().max(24).optional(),
  points: z.array(z.object({ label: nonEmpty, value: z.number().finite() })).min(1).max(24).optional(),
  format: z.enum(['html', 'svg']).optional(),
  source: z.string().min(1).max(MAX_PREVIEW_BYTES).optional(),
  interactive: z.boolean().optional(),
})

export function createRenderUiTool() {
  return tool({
    description: 'Emit a validated structured UI card (choice, form, table, metric, chart, checklist, diff, or canonical ui_spec) or a sandboxed HTML/SVG preview widget. Layer 1 cards auto-render from mikka.ui.v1; for Layer 2 previews, include the returned fallbackMarkdown fenced block in your reply. Never use for permission or consent prompts.',
    inputSchema: renderUiToolSchema,
    execute: (input, ctx) => executeRenderUi(input, ctx.toolCallId),
  })
}

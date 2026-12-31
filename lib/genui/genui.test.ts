import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_PREVIEW_BYTES, MCP_APP_MIME_TYPE } from './mcp-app'
import { INTERACTIVE_PREVIEW_CSP, STATIC_PREVIEW_CSP, sanitizeHtmlWidget, sanitizeSvgWidget } from './sanitize'
import { MAX_UI_SPEC_DEPTH, MAX_UI_SPEC_NODES, parseStructuredCard, serializeCardToMarkdown, type UiSpecNode } from './schema'
import { executeRenderUi } from './tool'

const UNSAFE_SCRIPT_URL = ['java', 'script:alert(1)'].join('')

test('Layer 1 StructuredCard accepts all 7 Mikka-frontend v1 kinds and rejects invalid/permission/oversized specs', () => {
  const validCards = [
    { version: 1, id: 'plan-1', kind: 'plan_approval', title: 'Rollout plan', sections: [{ heading: 'Scope', body: 'Backend' }], criteria: ['Zero XSS'], status: 'pending' },
    { version: 1, id: 'choice-1', kind: 'clarify_choice', question: 'Select mode', options: [{ id: 'a', label: 'Static', recommended: true }, { id: 'b', label: 'Code' }] },
    { version: 1, id: 'diff-1', kind: 'diff_summary', turnRunId: 'run-1', fileCount: 2, files: ['a.ts', 'b.ts'], additions: 10, deletions: 2, state: 'ready' },
    { version: 1, id: 'pr-1', kind: 'pr_ci_status', title: 'Add GenUI', url: 'https://github.com/aspectly-labs/Mikka/pull/999', state: 'open', checks: { passed: 5, failed: 0, pending: 0, skipped: 0 } },
    { version: 1, id: 'art-1', kind: 'artifact_ref', artifactId: 'art-1', title: 'report.md', artifactKind: 'markdown', artifactVersion: 2 },
    { version: 1, id: 'mcp-1', kind: 'plugin_mcp_result', toolName: 'linear.search', summary: 'Found 3', status: 'completed', mcpApp: { resourceUri: 'ui://linear/board', mimeType: MCP_APP_MIME_TYPE } },
    {
      version: 1,
      id: 'spec-1',
      kind: 'ui_spec',
      title: 'Summary',
      nodes: [
        {
          id: 'stack-1',
          type: 'stack',
          direction: 'horizontal',
          gap: 'md',
          children: [
            { id: 'm1', type: 'metric', label: 'Pass rate', value: '100%', delta: '+2%', tone: 'success', progress: 100 },
            { id: 't1', type: 'table', title: 'Checks', columns: ['Name', 'Status'], rows: [['Unit', 'Pass']] },
          ],
        },
        {
          id: 'tabs-1',
          type: 'tabs',
          items: [{ id: 'tab-a', label: 'Tasks', children: [{ id: 'chk-1', type: 'checklist', items: [{ id: 'i1', label: 'Ship', status: 'done' }] }] }],
        },
      ],
    },
  ]
  for (const raw of validCards) {
    const parsed = parseStructuredCard(raw)
    assert.ok(parsed, `expected valid card for ${raw.kind}`)
    assert.ok(serializeCardToMarkdown(parsed).length > 0)
  }

  // Reject permission/consent approval cards (ADR 2026-11-27-1615 / 1720)
  assert.equal(parseStructuredCard({ version: 1, id: 'p1', kind: 'permission_approval', title: 'Allow command?' }), null)
  assert.equal(parseStructuredCard({ version: 1, id: 'p2', kind: 'consent_card', title: 'Approve?' }), null)
  // Reject unsafe GitHub PR URLs
  for (const url of [UNSAFE_SCRIPT_URL, 'http://github.com/a/b/pull/1', 'https://evil.example/a/b/pull/1', 'https://github.com/a/b/issues/1']) {
    assert.equal(parseStructuredCard({ version: 1, id: 'pr-bad', kind: 'pr_ci_status', url, state: 'open' }), null)
  }
  // Reject duplicate IDs
  assert.equal(parseStructuredCard({
    version: 1,
    id: 'dup',
    kind: 'ui_spec',
    nodes: [
      { id: 'same', type: 'metric', label: 'A', value: '1' },
      { id: 'same', type: 'metric', label: 'B', value: '2' },
    ],
  }), null)
  // Reject depth > MAX_UI_SPEC_DEPTH
  let deep: UiSpecNode = { id: 'leaf', type: 'metric', label: 'Leaf', value: '1' }
  for (let i = 0; i < MAX_UI_SPEC_DEPTH; i += 1) {
    deep = { id: `s-${i}`, type: 'stack', direction: 'vertical', children: [deep] }
  }
  assert.equal(parseStructuredCard({ version: 1, id: 'too-deep', kind: 'ui_spec', nodes: [deep] }), null)
  // Reject node count > MAX_UI_SPEC_NODES
  const tooMany = Array.from({ length: MAX_UI_SPEC_NODES + 1 }, (_, i) => ({
    id: `m-${i}`, type: 'metric' as const, label: `M${i}`, value: String(i),
  }))
  assert.equal(parseStructuredCard({ version: 1, id: 'too-many', kind: 'ui_spec', nodes: tooMany }), null)
})

test('render_ui validates shorthand cards (choice, form, table, metric, chart, checklist, diff) and emits mikka.ui.v1', () => {
  const choice = executeRenderUi({
    kind: 'choice',
    question: 'Deploy target?',
    options: [{ id: 'preview', label: 'Preview', recommended: true }, { id: 'staging', label: 'Staging' }],
  }, 'call-choice')
  assert.equal(choice.ok, true)
  assert.equal(choice.ok && choice.kind, 'mikka.ui.v1')
  assert.equal(choice.ok && choice.card?.kind, 'clarify_choice')

  const form = executeRenderUi({
    kind: 'form',
    title: 'Release fields',
    fields: [{ name: 'env', label: 'Environment', value: 'staging', required: true }],
  }, 'call-form')
  assert.equal(form.ok, true)
  assert.equal(form.ok && form.card?.kind, 'ui_spec')

  const table = executeRenderUi({ kind: 'table', title: 'Services', columns: ['Name', 'State'], rows: [['API', 'Healthy']] })
  assert.equal(table.ok, true)
  assert.equal(table.ok && table.card?.kind, 'ui_spec')

  const metric = executeRenderUi({ kind: 'metric', title: 'Latency', metrics: [{ label: 'p95', value: '42ms', tone: 'success' }] })
  assert.equal(metric.ok, true)

  const checklist = executeRenderUi({ kind: 'checklist', items: [{ id: 'c1', label: 'Verify gates', status: 'done' }] })
  assert.equal(checklist.ok, true)

  const diff = executeRenderUi({ kind: 'diff', path: 'lib/genui/tool.ts', patch: '+export const ok = true' })
  assert.equal(diff.ok, true)

  const chart = executeRenderUi({
    kind: 'chart',
    title: 'Errors <script>alert(1)</script>',
    chartType: 'bar',
    unit: 'ms',
    points: [{ label: 'Mon', value: 12 }, { label: 'Tue', value: 24 }],
  })
  assert.equal(chart.ok, true)
  assert.equal(chart.ok && chart.preview?.format, 'svg')
  assert.ok(chart.ok && !chart.preview?.source.includes('<script>'))
  assert.equal(chart.ok && chart.card?.kind, 'ui_spec')
})

test('Layer 2 HTML/SVG sanitizer enforces strict CSP, size limits, and XSS/XXE/use-bomb rejection', () => {
  // Oversized HTML & SVG rejected
  assert.deepEqual(sanitizeHtmlWidget('x'.repeat(MAX_PREVIEW_BYTES + 1)), { ok: false, reason: 'too_large' })
  assert.deepEqual(sanitizeSvgWidget(`<svg>${'a'.repeat(MAX_PREVIEW_BYTES)}</svg>`), { ok: false, reason: 'too_large' })
  const oversized = executeRenderUi({ kind: 'preview', format: 'html', source: 'x'.repeat(MAX_PREVIEW_BYTES + 10) })
  assert.deepEqual(oversized, { ok: false, error: 'uiPreviewTooLarge' })

  // Static HTML strips <script>, <base>, <meta> and emits script-src 'none' CSP
  const staticHtml = sanitizeHtmlWidget('<base href="https://evil.test"><meta http-equiv="refresh" content="0"><script>alert(1)</script><p>Safe</p>')
  assert.equal(staticHtml.ok, true)
  if (staticHtml.ok) {
    assert.equal(staticHtml.csp, STATIC_PREVIEW_CSP)
    assert.ok(!staticHtml.html.includes('<script'))
    assert.ok(!staticHtml.html.includes('<base'))
    assert.ok(!staticHtml.html.includes('<meta'))
    assert.ok(staticHtml.html.includes('<p>Safe</p>'))
  }

  // Interactive HTML strips <base>/<meta> and enforces connect-src 'none' CSP
  const interactive = sanitizeHtmlWidget('<base href="https://evil.test"><div id="app">Hi</div>', { interactive: true })
  assert.equal(interactive.ok, true)
  if (interactive.ok) {
    assert.equal(interactive.csp, INTERACTIVE_PREVIEW_CSP)
    assert.ok(!interactive.html.includes('<base'))
  }

  // SVG security checks: valid SVG passes; XXE, script, foreignObject, event handlers, external href, use bombs rejected/stripped
  const goodSvg = sanitizeSvgWidget('<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20" fill="#22c55e"/></svg>')
  assert.equal(goodSvg.ok, true)
  assert.equal(sanitizeSvgWidget('<!DOCTYPE svg [<!ENTITY x "boom">]><svg></svg>').ok, false)
  assert.equal(sanitizeSvgWidget('<svg><defs><g id="a"><use href="#a"/></g></defs><use href="#a"/></svg>').ok, false)
  const strippedSvg = sanitizeSvgWidget(`<svg viewBox="0 0 10 10"><script>alert(1)</script><foreignObject><body/></foreignObject><rect width="10" height="10" onclick="alert(1)" href="${UNSAFE_SCRIPT_URL}"/></svg>`)
  assert.equal(strippedSvg.ok, true)
  if (strippedSvg.ok) {
    assert.ok(!strippedSvg.svg.includes('<script'))
    assert.ok(!strippedSvg.svg.includes('foreignObject'))
    assert.ok(!strippedSvg.svg.includes('onclick'))
    assert.ok(!strippedSvg.svg.includes('javascript:'))
  }
})

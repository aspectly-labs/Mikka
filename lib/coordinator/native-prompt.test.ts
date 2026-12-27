import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COORDINATOR_INSTRUCTIONS } from './instructions'
import { withCoordinatorPresentation } from './native-prompt'

test('Coordinator instructions use clean Markdown presentation and forbid OpenUI DSL', () => {
  const instructions = withCoordinatorPresentation(COORDINATOR_INSTRUCTIONS)
  assert.match(instructions, /send_email/)
  // Agents never ask for permission (ADR 2026-11-27-1615): no approval steering.
  assert.doesNotMatch(instructions, /awaiting_approval|policy ask|missing permission/)
  assert.match(instructions, /never ask for a separate yes/)
  assert.doesNotMatch(instructions, /host's real approval workflow/)
  assert.match(instructions, /Reply in clean, concise Markdown/)
  assert.doesNotMatch(instructions, /TextContent\(|BeTable\(|BarChart\(|LineChart\(|AreaChart\(|DonutChart\(|RadialChart\(|EditableTable\(|BeStat\(|BeAlert\(|BeBadge\(|BeTimeline\(|ShadcnTable\(|ReuiFrame\(|ComputerCard\(/)
  assert.equal(withCoordinatorPresentation(instructions), instructions)
  assert.doesNotMatch(instructions, /Prime/)
})

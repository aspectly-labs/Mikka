import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coordinatorPresentation, personalCoordinatorInstructions } from './native-prompt'

test('personal instructions use clean Markdown presentation and forbid OpenUI DSL', () => {
  const instructions = personalCoordinatorInstructions()
  const presentation = coordinatorPresentation()
  assert.match(instructions, /everyday life/)
  assert.match(instructions, /send_email/)
  // Agents never ask for permission (ADR 2026-11-27-1615): no approval steering.
  assert.doesNotMatch(instructions, /awaiting_approval|policy ask|missing permission/)
  assert.match(instructions, /never ask for a separate yes/)
  assert.doesNotMatch(instructions, /host's real approval workflow/)
  assert.match(presentation, /^Presentation:\n/)
  assert.match(presentation, /Reply in clean, concise Markdown/)
  assert.match(presentation, /\[\[issue:<id>\]\]/)
  assert.match(presentation, /\[\[run:<id>\]\]/)
  assert.match(presentation, /Never output OpenUI Lang/)
  assert.doesNotMatch(instructions, /TextContent\(|BeTable\(|BarChart\(|LineChart\(|AreaChart\(|DonutChart\(|RadialChart\(|EditableTable\(|BeStat\(|BeAlert\(|BeBadge\(|BeTimeline\(|ShadcnTable\(|ReuiFrame\(|ComputerCard\(/)
  assert.ok(instructions.endsWith(presentation))
  assert.doesNotMatch(instructions, /Prime/)
})

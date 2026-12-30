import type { JSONContent } from '@tiptap/core'

export function createsIssueCycle(id: string, targets: string[], graph: Map<string, string[]>) {
  const seen = new Set<string>()
  const queue = [...targets]
  while (queue.length) {
    const next = queue.pop()!
    if (next === id) return true
    if (seen.has(next)) continue
    seen.add(next)
    queue.push(...(graph.get(next) ?? []))
  }
  return false
}

function canonicalDescription(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalDescription)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).flatMap(([key, entry]) => {
    if (entry === null || entry === undefined) return []
    const normalized = canonicalDescription(entry)
    if (key === 'attrs' && Object.keys(normalized as object).length === 0) return []
    return [[key, normalized]]
  }))
}

export function descriptionKey(content: JSONContent) {
  return JSON.stringify(canonicalDescription(content.content ?? []))
}

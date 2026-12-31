import type { ApiKeyView } from './model-api-key-providers'

export function maskedKeyLabel({ name, last4 }: Pick<ApiKeyView, 'name' | 'last4'>) {
  return [name, last4 && '····' + last4].filter(Boolean).join(' ')
}

/** One label per visible source:id, regardless of how many models it offers.
 * Suffixes use the internal record ID, never the credential or binding. */
export function accountDisplayLabels(accounts: Iterable<readonly [id: string, label: string | null | undefined]>) {
  const labels = new Map<string, string>()
  for (const [id, label] of accounts) labels.set(id, label?.trim() || '')
  for (const [name, group] of Map.groupBy(labels, ([, label]) => label)) {
    if (name && group.length === 1) continue
    for (const [id] of group) {
      let length = 6
      while (group.some(([other]) => other !== id && other.slice(-length) === id.slice(-length))) length++
      labels.set(id, (name ? name + ' ' : '') + '…' + id.slice(-length))
    }
  }
  return labels
}

import 'server-only'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isSafeTarget } from './ssh-target'

export interface SshHost {
  alias: string
  hostName: string | null
  user: string | null
}

/**
 * The hosts in the server machine's `~/.ssh/config`, in file order. These are
 * the machines this app can reach without a password; the UI lists them the
 * way a terminal does.
 */
export async function listSshHosts(): Promise<SshHost[]> {
  let text: string
  try {
    text = await readFile(join(homedir(), '.ssh', 'config'), 'utf8')
  } catch {
    return []
  }
  const hosts: SshHost[] = []
  let current: SshHost | null = null
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const [key, ...rest] = line.split(/\s+/)
    const value = rest.join(' ')
    const name = key.toLowerCase()
    if (name === 'host') {
      for (const alias of value.split(/\s+/)) {
        if (!alias || alias.includes('*') || alias.includes('?') || !isSafeTarget(alias)) continue
        current = { alias, hostName: null, user: null }
        hosts.push(current)
      }
    } else if (current && name === 'hostname') current.hostName = value
    else if (current && name === 'user') current.user = value
  }
  return hosts
}

/** The first line of output worth showing as a step's detail. */
export function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.slice(0, 200) ?? ''
}

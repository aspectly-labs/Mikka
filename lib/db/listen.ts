import { Client } from 'pg'
import { readEnv } from '@/lib/env/server'
import { directPoolOptions } from '../../scripts/postgres-connection.mjs'

export interface PgListenHandle {
  close(): Promise<void>
}

/**
 * Opens a dedicated direct PostgreSQL `LISTEN` session inside `lib/db/**`
 * (satisfying `mikka(no-direct-low-level-client)`). Returns `null` when
 * `MIKKA_DATABASE_URL` is unset or the listener connection cannot be established.
 */
export async function openPgListenClient(
  channel: string,
  applicationName: string,
  onPayload: (payload: string | undefined) => void,
  onDisconnect: () => void,
): Promise<PgListenHandle | null> {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(channel)) throw new Error('Invalid PostgreSQL LISTEN channel name')
  const connectionString = readEnv('MIKKA_DATABASE_URL')
  if (!connectionString) return null

  const client = new Client({
    ...directPoolOptions({ connectionString }),
    connectionTimeoutMillis: 5_000,
    application_name: applicationName,
  })
  client.on('error', error => {
    console.warn(`[${applicationName}] pg listen error`, error.name)
    onDisconnect()
  })
  client.on('end', onDisconnect)
  client.on('notification', message => {
    if (message.channel === channel) onPayload(message.payload)
  })
  try {
    await client.connect()
    await client.query(`LISTEN ${channel}`)
    return {
      close: () => client.end().catch(error => {
        console.warn(`[${applicationName}] pg listener close error`, error instanceof Error ? error.name : 'unknown')
      }),
    }
  } catch (error) {
    console.warn(`[${applicationName}] pg listen unavailable`, error instanceof Error ? error.name : 'unknown')
    await client.end().catch(endError => {
      console.warn(`[${applicationName}] pg cleanup error`, endError instanceof Error ? endError.name : 'unknown')
    })
    return null
  }
}

import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { readEnv } from '../../env/server'
import type { ThreadForemanInput, ThreadForemanOperation } from './contract'

export const deviceForeman = () => readEnv('MIKKA_DEVICE_FOREMAN') === '1'

// The device peer has no app credentials. Its only job authority is the
// parent's private IPC channel, which is bound to one admitted attempt.
export function deviceForemanCall<T>(input: ThreadForemanInput, action: ThreadForemanOperation['action']) {
  return new Promise<T>((resolve, reject) => {
    if (!process.connected || !process.send) throw new Error('threadDeliveryUnavailable')
    const id = randomUUID()
    function finish(message?: { ok: boolean; value: T }) {
      clearTimeout(timer)
      process.off('message', receive)
      process.off('disconnect', finish)
      if (message?.ok) resolve(message.value)
      else reject(new Error('threadDeliveryUnavailable'))
    }
    function receive(message: unknown) {
      if (message && typeof message === 'object' && 'id' in message && message.id === id)
        finish(message as { id: string; ok: boolean; value: T })
    }
    const timer = setTimeout(finish, 10_000)
    process.on('message', receive)
    process.once('disconnect', finish)
    process.send({ id, input, action }, error => { if (error) finish() })
  })
}

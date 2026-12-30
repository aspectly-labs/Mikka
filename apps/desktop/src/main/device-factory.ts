import type { MessageBoxOptions } from 'electron'
import type { LocalCliProfile } from '@mikka/daemon/local-cli'
import { daemonRpc } from '@mikka/protocol/daemon'

type Run = (args: string[], io: { out(line: string): void; err(line: string): void }, profile: LocalCliProfile) => Promise<number>
type Ask = (options: MessageBoxOptions) => Promise<{ response: number }>
type DeviceModel = { id: string; url: string }

export async function deviceModels(request = fetch): Promise<DeviceModel[]> {
  const models = await Promise.allSettled([11434, 1234].map(async port => {
    const url = `http://127.0.0.1:${port}/v1`
    const response = await request(url + '/models', { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(3000) })
    if (!response.ok) return []
    const { data } = await response.json() as { data?: { id: unknown }[] }
    if (!Array.isArray(data)) return []
    return [...new Set(data.map(item => item?.id))].flatMap(id =>
      typeof id === 'string' && /^[\w][\w.:/-]{0,127}$/.test(id) ? [{ id, url }] : [])
  }))
  // Either local model server can be offline while the other one is usable.
  return models.flatMap(result => result.status === 'fulfilled' ? result.value : [])
}

async function selectModel(ask: Ask, zh: boolean, discover: () => Promise<DeviceModel[]>) {
  const models = await discover()
  if (!models.length) return null
  const pageSize = 4
  let index = 0
  for (;;) {
    const choices = models.slice(index, index + pageSize)
    const labels = choices.map(({ id, url }) => id + ' · ' + new URL(url).port)
    if (models.length > pageSize) labels.push(zh ? '更多模型' : 'More models')
    const { response } = await ask({
      type: 'question',
      message: zh ? '选择本机模型' : 'Choose a local model',
      detail: zh ? '请选择支持工具调用的模型。消息经已登录的服务器中继，模型在此设备运行。' : 'Choose a model with tool support. Your signed-in server relays messages. The model runs here.',
      buttons: [...labels, zh ? '取消' : 'Cancel'], cancelId: labels.length,
    })
    if (response < 0 || response === labels.length) return false
    if (choices[response]) return choices[response]
    index = index + pageSize >= models.length ? 0 : index + pageSize
  }
}

function modelError(code?: string) {
  return code === 'localModelNotListed' || code === 'localModelUnavailable' || code === 'localModelRequired' || code === 'localModelSettingsInvalid'
}

function guidance(code: string | undefined, zh: boolean) {
  if (modelError(code))
    return zh ? '请启动 Ollama 或 LM Studio，并加载支持工具调用的模型。其他端口可通过 mikka local start --model 和 --model-url 配置。'
      : 'Start Ollama or LM Studio with a tool-capable model. For other ports use mikka local start with --model and --model-url.'
  if (code === 'localResourcesMissing')
    return zh ? '请安装包含本机运行组件的 Mikka。' : 'Install Mikka with the device service package.'
  return zh ? '请先登录当前服务器，并在设备设置中连接这台电脑。'
    : 'Sign in to the selected server and connect this computer in Devices.'
}

function matches(profile: LocalCliProfile, result: Partial<LocalCliProfile> | null) {
  return profile.serverUrl === result?.serverUrl && profile.ownerId === result.ownerId && profile.deviceId === result.deviceId
}

/** Only native menus reach this function. Resolve the signed-in server,
 * owner and registered computer again after every modal interaction. */
export async function configureDeviceFactory(options: {
  ask: Ask; locale: string; run: Run; verify: () => Promise<LocalCliProfile | null>
  discover?: () => Promise<DeviceModel[]>
}) {
  const { ask, run, verify, discover = deviceModels } = options
  const zh = options.locale.toLowerCase().startsWith('zh')
  const problem = async (error?: string) => {
    await ask({ type: 'warning', message: zh ? '无法在本机运行' : 'Device unavailable', detail: guidance(error, zh) })
    return false
  }
  const profile = await verify()
  if (!profile) return problem()
  const command = async (args: string[]) => {
    let line = ''
    try {
      const code = await run([...args, '--json'], { out: value => { line = value }, err: () => {} }, profile)
      const result = daemonRpc['device.foreman'].result.safeParse(JSON.parse(line)).data
      if (!result || !matches(profile, result)) return { state: null, error: 'localDeviceMismatch' }
      // A configured model can fail its status probe while the signed-in daemon still accepts changes.
      const valid = result.state === 'unavailable'
        ? args[0] === 'status' && code === 1 && result.model && (modelError(result.error) || result.error === 'localResourcesMissing')
        : code === 0
      return valid ? result : { state: null, error: result.error }
    } catch (error) {
      return { state: null, error: error instanceof SyntaxError ? 'invalidDaemonResponse' : 'localServiceUnavailable' }
    }
  }
  const status = await command(['status'])
  if (!status.state) return problem(status.error)
  if (!matches(profile, await verify())) return false
  if (status.state !== 'stopped') {
    const { response } = await ask({
      type: 'question',
      message: status.state === 'running'
        ? (zh ? '正在本机运行' : 'Running on this device')
        : (zh ? '本机模型不可用' : 'Local model unavailable'),
      detail: [status.model, profile.serverUrl].filter(Boolean).join(' · '),
      buttons: zh ? ['切换模型', '停止本机运行', '取消'] : ['Change model', 'Stop on this device', 'Cancel'],
      cancelId: 2,
    })
    if ((response !== 0 && response !== 1) || !matches(profile, await verify())) return false
    if (response === 1) {
      const stopped = await command(['stop'])
      return stopped.state === 'stopped' || problem(stopped.error)
    }
  }
  const model = await selectModel(ask, zh, discover)
  if (model === false || !matches(profile, await verify())) return false
  if (!model) return problem('localModelRequired')
  const started = await command(['start', '--model', model.id, '--model-url', model.url])
  return (started.state === 'running' && started.model === model.id) || problem(started.error)
}

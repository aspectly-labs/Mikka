import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Daemon } from '../src/main'

type RegistrationHarness = { register(credential: string): Promise<void>; device: { deviceId: string; workspaceId: string; credential: string; ownerId?: string }; stopped: boolean; registered: boolean }
function harness(directory: string, registerDevice: () => Promise<{deviceId: string}>, cloud = true) {
  const daemon = Object.assign(Object.create(Daemon.prototype), {
    options: { hostedSubscriptions: cloud, e2bContainerRuntime: cloud, link: { registerDevice } },
    device: { deviceId:'device-a', workspaceId:'workspace-a', credential:'private-test-credential' },
    paths: { dataDir: directory }, log:{ info:vi.fn(), warn:vi.fn() },
    stopped:false, registered:false, inventory: { harnesses: [] },
    wakeCommands:vi.fn(),
  }) as RegistrationHarness
  return daemon
}
async function temporary(check:(directory:string)=>Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'registration-main-'))
  const previous = process.env.MIKKA_DEVICE_TYPE
  process.env.MIKKA_DEVICE_TYPE = 'server'
  try { await check(directory) }
  finally {
    if (previous === undefined) delete process.env.MIKKA_DEVICE_TYPE
    else process.env.MIKKA_DEVICE_TYPE = previous
    await rm(directory,{recursive:true,force:true})
  }
}
it('writes only after the actual link registration succeeds with the current installed credential', async () => temporary(async directory => {
  let complete!: (value:{deviceId:string})=>void
  const linked = new Promise<{deviceId:string}>(resolve=>{complete=resolve})
  const daemon = harness(directory,()=>linked)
  const pending = daemon.register(daemon.device.credential)
  await expect(readFile(join(directory,'registration.json'))).rejects.toMatchObject({code:'ENOENT'})
  complete({deviceId:'device-a'}); await pending
  expect(JSON.parse(await readFile(join(directory,'registration.json'),'utf8'))).toEqual({
    version:1,deviceId:'device-a',workspaceId:'workspace-a',
    tokenSha256:createHash('sha256').update(daemon.device.credential).digest('hex')
  })
}))
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

for (const changed of ['credential','workspaceId','deviceId','ownerId'] as const) {
  it('does not register a replaced '+changed+' while closing the previous Foreman', async()=>temporary(async directory=>{
    const register = vi.fn(async()=>({deviceId:'device-a'}))
    const daemon = harness(directory, register)
    const closing = gate()
    Object.assign(daemon,{ closingForeman: closing.promise })
    const pending = daemon.register(daemon.device.credential)
    daemon.device[changed]='replaced'
    closing.resolve()
    await expect(pending).rejects.toThrow('Device session changed before registration')
    expect(register).not.toHaveBeenCalled()
  }))
  it('late registration cannot notify after '+changed+' changes', async()=>temporary(async directory=>{
    let complete!:(value:{deviceId:string})=>void
    const linked=new Promise<{deviceId:string}>(resolve=>{complete=resolve})
    const started = gate()
    const daemon=harness(directory,()=>{ started.resolve(); return linked })
    const pending=daemon.register(daemon.device.credential)
    await started.promise
    daemon.device[changed]='replaced'; complete({deviceId:'device-a'})
    await expect(pending).rejects.toThrow('Device session changed during registration')
    await expect(readFile(join(directory,'registration.json'))).rejects.toMatchObject({code:'ENOENT'})
  }))
}
it('failed, stopped and ordinary desktop registrations never publish a cloud receipt',async()=>temporary(async directory=>{
  const failed=harness(directory,async()=>{throw new Error('fixture registration refused')})
  await expect(failed.register(failed.device.credential)).rejects.toThrow('fixture registration refused')
  const register = vi.fn(async()=>({deviceId:'device-a'}))
  const stopped=harness(directory,register);stopped.stopped=true
  await expect(stopped.register(stopped.device.credential)).rejects.toThrow('Device session changed before registration')
  expect(register).not.toHaveBeenCalled()
  const desktop=harness(directory,async()=>({deviceId:'device-a'}),false)
  await desktop.register(desktop.device.credential)
  await expect(readFile(join(directory,'registration.json'))).rejects.toMatchObject({code:'ENOENT'})
}))

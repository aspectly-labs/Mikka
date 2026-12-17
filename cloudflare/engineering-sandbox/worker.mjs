import { DurableObject } from 'cloudflare:workers'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { AUDIENCE, DEADLINE_MS, EVE_DEADLINE_MS, RECEIPT_MS, REPOSITORY, githubRun, jobs, validJob } from '@mikka/protocol/engineering-sandbox'
import { sourceFiles } from './jobs.mjs'
import command from './command.txt'
import eveCommand from './eve-build.txt'
import { approvedEveBuild, retainEveArtifact, verifyEveArtifact } from './eve-artifact.mjs'

const issuer = 'https://token.actions.githubusercontent.com'
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'))
const maximumConcurrent = 2

// One account-wide admission object. A slot is released after the owning
// execution confirms stop. A failed cleanup keeps the slot and retries by alarm.
export class EngineeringCapacity extends DurableObject {
  async acquire(owner) {
    return this.ctx.storage.transaction(async transaction => {
      const slots = await transaction.list({ prefix: 'slot:' })
      if (slots.has('slot:' + owner)) return true
      if (slots.size >= maximumConcurrent) return false
      await transaction.put('slot:' + owner, true)
      return true
    })
  }
  async release(owner) {
    await this.ctx.storage.delete('slot:' + owner)
  }
}

export class EngineeringRun extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    ctx.blockConcurrencyWhile(async () => {
      const previous = await ctx.storage.get('run')
      if (!previous || previous.stoppedAt) return
      // The original request and its exec handle died with the old object.
      // All source is immutable in Git; a partially run suite cannot pass.
      if (ctx.container?.running) await ctx.container.setInactivityTimeout(30_000)
      await this.finish(Date.now() >= previous.deadline ? 'deadline' : 'interrupted')
    })
  }
  capacity() { return this.env.CAPACITY.getByName('engineering') }
  async begin(job) {
    const postgres = job.workload === 'postgres-policy'
    const eve = job.workload === 'eve-host-build'
    let eveInput
    if (eve) {
      try { eveInput = approvedEveBuild(job, this.env) }
      catch { return { status: 409, message: 'Build source or artifact destination is not approved' } }
    }
    const instance = eve ? 'standard-3' : postgres ? 'standard-1' : 'lite'
    const maximumDuration = eve ? EVE_DEADLINE_MS : DEADLINE_MS
    const claim = await this.ctx.blockConcurrencyWhile(async () => {
      const previous = await this.ctx.storage.get('run')
      if (previous) {
        if (previous.job && ['owner', 'workload', 'sha', 'issue'].some(key => previous.job[key] !== job[key])) {
          return { status: 409, message: 'run already identifies a different job' }
        }
        return { status: previous.state === 'active' ? 409 : 200, receipt: previous }
      }
      const now = Date.now()
      // A crash during admission must leave a wake that can release this slot.
      await this.ctx.storage.setAlarm(now + maximumDuration)
      await this.ctx.storage.put('run', { job, provider: 'cloudflare', providerInstanceId: this.ctx.id.toString(),
        repository: REPOSITORY, instance,
        state: 'active', requestedAt: now, deadline: now + maximumDuration })
      if (await this.capacity().acquire(job.owner)) return null
      await this.ctx.storage.delete('run')
      await this.ctx.storage.deleteAlarm()
      return { status: 429, message: 'both engineering containers are in use' }
    })
    if (claim) return claim
    let result
    try {
      const files = await sourceFiles(job)
      const run = await this.ctx.storage.get('run')
      if (run.state !== 'active') return { status: 200, receipt: run }
      const remaining = run.deadline - Date.now()
      if (remaining <= 0) return this.finish('deadline')
      const container = this.ctx.container
      if (!container) throw new Error('engineering container binding unavailable')
      container.start({
        image: postgres ? container.images.postgres : 'cloudflare/debian-trixie', instance, enableInternet: eve,
        entrypoint: ['node', '-e', 'setTimeout(() => {}, ' + remaining + ')'],
      })
      await container.setInactivityTimeout(eve ? remaining : 30_000)
      const body = new Response(JSON.stringify(eve ? eveInput : { files, workload: job.workload })).body
      const proc = await container.exec(['node', '--input-type=module', '-e', eve ? eveCommand : command], { stdin: body })
      const output = await proc.output()
      if (output.exitCode !== 0) throw new Error('container test driver exited ' + output.exitCode)
      result = JSON.parse(new TextDecoder().decode(output.stdout))
      if (eve && result.ok) {
        result.artifact = await retainEveArtifact(container, this.env.EVE_BUILD_ARTIFACTS, job, result.artifact,
          key => this.ctx.storage.put('eveArtifactKey', key))
        await container.destroy()
        if (container.running) throw new Error('Compiler instance stop unconfirmed')
        result.compileStoppedAt = Date.now()
        const opened = await this.ctx.blockConcurrencyWhile(async () => {
          const active = await this.ctx.storage.get('run')
          const remaining = active.deadline - Date.now()
          if (active.state !== 'active' || remaining <= 0) return false
          container.start({image:'cloudflare/debian-trixie',instance:'standard-1',enableInternet:false,
            entrypoint:['node','-e','setTimeout(()=>{},'+remaining+')']})
          await container.setInactivityTimeout(Math.min(remaining,120_000))
          return true
        })
        if (!opened) return this.finish('deadline')
        result.restoredHost = await verifyEveArtifact(container, this.env.EVE_BUILD_ARTIFACTS, result.artifact,
          files[0].text, job.sha, result.artifact.releaseId)
      }
      const passed = eve ? result.ok === true : result.exitCode === 0
      return this.finish(passed ? 'passed' : 'failed', { result })
    } catch (error) {
      return this.finish('failed', { cause: String(error).slice(0, 1000) })
    }
  }
  async finish(state, details = {}) {
    // In-flight task completion, cancellation and an alarm can arrive together.
    // A unique DO owns each Actions attempt, so cleanup cannot stop another run.
    if (this.finishing) return this.finishing
    const settled = this.finalize(state, details)
    this.finishing = settled
    try { return await settled } finally { this.finishing = null }
  }
  async finalize(state, details) {
    let run = await this.ctx.storage.get('run')
    if (run?.stoppedAt) return { status: 200, receipt: run }
    if (run?.state !== 'stopping') {
      run = { ...run, ...details, state: 'stopping', outcome: state, settledAt: Date.now() }
      await this.ctx.storage.put('run', run)
    }
    // Make the result durable first. An alarm can finish cleanup after a crash.
    await this.ctx.storage.setAlarm(Date.now() + 30_000)
    const container = this.ctx.container
    if (container?.running) await container.destroy()
    if (container?.running) throw new Error('engineering container stop unconfirmed')
    if (run.job) await this.capacity().release(run.job.owner)
    const receipt = { ...run, state: run.outcome, stoppedAt: Date.now() }
    await this.ctx.storage.put('run', receipt)
    await this.ctx.storage.setAlarm(receipt.stoppedAt + RECEIPT_MS)
    return { status: 200, receipt }
  }
  async receipt() {
    const receipt = await this.ctx.storage.get('run')
    return receipt ? { status: 200, receipt } : { status: 404, message: 'engineering run not found' }
  }
  async alarm() {
    const run = await this.ctx.storage.get('run')
    if (!run) return
    if (!run.stoppedAt) {
      await this.finish('deadline')
    } else if (Date.now() >= run.stoppedAt + RECEIPT_MS) {
      const key = await this.ctx.storage.get('eveArtifactKey')
      if (key) await this.env.EVE_BUILD_ARTIFACTS.delete(key)
      await this.ctx.storage.deleteAll()
    } else {
      await this.ctx.storage.setAlarm(run.stoppedAt + RECEIPT_MS)
    }
  }
}

export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url)
    const method = { '/run': 'POST', '/cancel': 'POST', '/receipt': 'GET' }[pathname]
    if (!method || method !== request.method) return new Response(null, { status: 404 })
    const header = request.headers.get('authorization') ?? ''
    if (!header.startsWith('Bearer ') || header.length > 16_384) return new Response(null, { status: 401 })
    let owner
    try {
      const { payload } = await jwtVerify(header.slice(7), keys, {
        issuer, audience: AUDIENCE, algorithms: ['RS256'], requiredClaims: ['iat', 'exp', 'sub'],
      })
      owner = githubRun(payload, env.CALLER_REPOSITORY, env.CALLER_REPOSITORY_ID)
    } catch {
      return new Response(null, { status: 401 })
    }
    if (!owner) return new Response(null, { status: 403 })
    const workload = searchParams.get('workload')
    if (!Object.hasOwn(jobs, workload)) return new Response(null, { status: 400 })
    owner += '/' + workload
    const run = env.RUNS.getByName(owner)
    let reply
    if (pathname === '/run') {
      if (Number(request.headers.get('content-length')) > 2048) return new Response(null, { status: 413 })
      let job
      try { job = await request.json() } catch { return new Response(null, { status: 400 }) }
      if (!validJob(job) || job.workload !== workload) return new Response('Invalid issue, workload or Git SHA', { status: 400 })
      reply = await run.begin({ owner, sha: job.sha, workload: job.workload, issue: job.issue })
    } else if (pathname === '/cancel') {
      reply = await run.finish('cancelled')
    } else {
      reply = await run.receipt()
    }
    return Response.json(reply.receipt ?? { message: reply.message }, { status: reply.status })
  },
}

import { ToolApprovalGate } from "../src/agents/tool-approval"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterEach, expect, it, vi } from "vitest"

import { CodexAdapter } from "../src/adapters/codex"
import { spawnCli } from "../src/agents/child"
import { buildChildEnv } from "../src/env"
import { createLogger } from "../src/log"
import { cleanupTempDirs, subscriptionClaim, makeRepo, tempDir } from "./helpers"

afterEach(cleanupTempDirs)

async function fixture() {
  const home = tempDir("mikka-native-owner-")
  const userHome = join(home, "native")
  mkdirSync(userHome)
  // A native auth file must not be linked/read when host-managed auth is used.
  writeFileSync(
    join(userHome, "auth.json"),
    "DO NOT READ: synthetic native state"
  )
  const binary = resolve(
    import.meta.dirname,
    "fakes/fake-codex-subscription.mjs"
  )
  chmodSync(binary, 0o755)
  const stateDir = tempDir("mikka-external-state-")
  const adapter = new CodexAdapter({ spawnCli, stateDir, binary })
  const options = {
    ...subscriptionClaim('openai'),
    runId: "external-run",
    toolApproval: new ToolApprovalGate("external-run", { isLive: () => true }),
    cwd: await makeRepo(),
    prompt: "hello",
    env: buildChildEnv({ host: { PATH: process.env.PATH, HOME: home } }),
    log: createLogger({ level: "silent" })
  }
  return { adapter, options, stateDir }
}

it('rechecks revocation after initialization before starting the first native turn', async () => {
  const { adapter, options, stateDir } = await fixture()
  const isLive = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
  options.toolApproval = new ToolApprovalGate(options.runId, { isLive })
  await expect(adapter.start(options)).rejects.toThrow()
  expect(isLive).toHaveBeenCalledTimes(2)
  expect(existsSync(join(stateDir, 'runs', options.runId, 'codex-home', 'fixture-process.json'))).toBe(false)
})

it.each(["FAIL", "CRASH"])(
  "does not expose auth/provider diagnostics on %s",
  async (prompt) => {
    const { adapter, options } = await fixture()
    const childLogger=options.log.child<string>({})
    const warn = vi.spyOn(childLogger, 'warn')
    vi.spyOn(options.log, 'child').mockReturnValue(childLogger)
    const session = await adapter.start({ ...options, prompt })
    const events = []
    for await (const event of session.events()) events.push(event)
    expect(events.at(-1)).toMatchObject({
      type: "exit",
      outcome: "failed",
      error: prompt === 'FAIL' ? 'Codex subscription execution failed (turn_completed: unknown)' : 'Codex subscription execution failed (child_exit: cli_exited_early)'
    })
    expect(JSON.stringify({events, logs: warn.mock.calls})).not.toContain("fixture-secret")
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({event:'codex_subscription_turn_failed',phase:prompt==='FAIL'?'turn_completed':'child_exit'}),'Codex subscription turn failed')
  }
)


it.each([
  { phase:'turn_completed', category:'responseStreamDisconnected', status:502, scenario:{error:{message:'fixture-secret-provider-body',additionalDetails:'fixture-access',codexErrorInfo:{responseStreamDisconnected:{httpStatusCode:502}}}} },
  { phase:'turn_completed', category:'unauthorized', scenario:{error:{message:'fixture-secret-provider-body',codexErrorInfo:'unauthorized'}} },
  { phase:'turn_completed', category:'httpConnectionFailed', status:503, scenario:{notification:{message:'fixture-secret-provider-body',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:503}}}} },
  { phase:'turn_completed', category:'unknown', scenario:{error:{message:'fixture-secret-provider-body',additionalDetails:'fixture-access',codexErrorInfo:{'fixture-secret-field':{httpStatusCode:503}}}} },
  { phase:'turn_completed', category:'unknown', scenario:{error:{message:'fixture-secret-provider-body',codexErrorInfo:'fixture-secret-category'}} },
  { phase:'turn_completed', category:'unknown', scenario:{error:{message:'fixture-secret-provider-body',code:'fixture-secret-code'}} },
  { phase:'turn_completed', category:'responseStreamDisconnected', scenario:{error:{message:'fixture-secret-provider-body',codexErrorInfo:{responseStreamDisconnected:{httpStatusCode:'fixture-secret-status'}}}} },
  { phase:'turn_completed', category:'httpConnectionFailed', scenario:{error:{message:'fixture-secret-provider-body',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:700}}}} },
  { phase:'turn_completed', category:'activeTurnNotSteerable', scenario:{error:{message:'fixture-secret-provider-body',codexErrorInfo:{activeTurnNotSteerable:{turnKind:'fixture-secret-turnkind'}}}} },
])('retains safe terminal classification $category without provider text', async ({phase,category,status,scenario})=>{
  const {adapter,options}=await fixture();
  const childLogger=options.log.child<string>({});const warn=vi.spyOn(childLogger,'warn');
  vi.spyOn(options.log,'child').mockReturnValue(childLogger);
  const session=await adapter.start({...options,prompt:'DIAGNOSTIC '+JSON.stringify(scenario)});
  const events=[];for await(const event of session.events())events.push(event);
  expect(events.at(-1)).toMatchObject({type:'exit',outcome:'failed',error:`Codex subscription execution failed (${phase}: ${category}${status?`; HTTP ${status}`:''})`});
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({event:'codex_subscription_turn_failed',phase,category,...(status?{httpStatus:status}:{})}),'Codex subscription turn failed');
  const retained=JSON.stringify({events,logs:warn.mock.calls});
  expect(retained).not.toContain('fixture-secret');expect(retained).not.toContain('fixture-access');
});

it('keeps quota reset metadata and ignores a retrying error as a terminal failure', async()=>{
  for(const scenario of [
    {error:{message:'fixture-secret-provider-body',codexErrorInfo:'usageLimitExceeded'},rateLimits:{primary:{usedPercent:100,resetsAt:2000000000}}},
    {error:{message:'fixture-secret-provider-body',codexErrorInfo:{responseTooManyFailedAttempts:{httpStatusCode:429}}},rateLimits:{primary:{usedPercent:100,resetsAt:2000000000}}},
    {notification:{message:'fixture-secret-provider-body',codexErrorInfo:'serverOverloaded'},willRetry:true,succeed:true},
  ]){
    const {adapter,options}=await fixture();const session=await adapter.start({...options,prompt:'DIAGNOSTIC '+JSON.stringify(scenario)});
    const events=[];for await(const event of session.events())events.push(event);
    expect(events.at(-1)).toMatchObject(scenario.succeed?{type:'exit',outcome:'succeeded'}:{type:'exit',outcome:'failed',quota:{resetsAt:new Date(2000000000*1000).toISOString()}});
    expect(JSON.stringify(events)).not.toContain('fixture-secret');
  }
});

it('keeps only a numeric RPC code when turn/start fails', async()=>{
  const {adapter,options}=await fixture();const childLogger=options.log.child<string>({});const warn=vi.spyOn(childLogger,'warn');vi.spyOn(options.log,'child').mockReturnValue(childLogger);
  await expect(adapter.start({...options,prompt:'DIAGNOSTIC '+JSON.stringify({rpc:{code:-32603,message:'fixture-secret-provider-body',data:{secret:'fixture-access'}}})})).rejects.toThrow('Codex subscription execution failed (turn_start: rpc_refused; RPC -32603)');
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({event:'codex_subscription_turn_failed',phase:'turn_start',category:'rpc_refused',rpcCode:-32603}),'Codex subscription turn failed');
  expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture-secret');expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture-access');
});


it('retains only the JSON-RPC library numeric rejection code when the wire code is invalid',async()=>{
  const {adapter,options}=await fixture();const childLogger=options.log.child<string>({});const warn=vi.spyOn(childLogger,'warn');vi.spyOn(options.log,'child').mockReturnValue(childLogger);
  await expect(adapter.start({...options,prompt:'DIAGNOSTIC '+JSON.stringify({rpc:{code:'fixture-secret-code',message:'fixture-secret-body',data:{secret:'fixture-access'}}})})).rejects.toThrow('Codex subscription execution failed (turn_start: rpc_refused; RPC -32001)');
  const calls=warn.mock.calls.filter(([fields])=>fields && typeof fields==='object' && 'event' in fields && fields.event==='codex_subscription_turn_failed');
  expect(calls).toHaveLength(1);expect(calls[0][0]).toHaveProperty('rpcCode',-32001);
  expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture-secret');expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture-access');
});

it("warns with the outer RPC code while the run and provider use the structured turn error", async () => {
  const { adapter, options } = await fixture()
  const logger = options.log.child<string>({})
  const warn = vi.spyOn(logger, "warn")
  vi.spyOn(options.log, "child").mockReturnValue(logger)
  const rpc = {
    code: -32603, message: "fixture-secret-outer",
    data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } },
  }
  await expect(adapter.start({ ...options, prompt: "DIAGNOSTIC " + JSON.stringify({ rpc }) })).rejects.toMatchObject({
    name: "ProviderFailureError",
    providerFailure: { kind: "auth", status: 401 },
    failureDetails: { runId: options.runId, category: "subscription", status: 401 },
    cause: { code: -32603 },
  })
  expect(warn).toHaveBeenCalledWith({
    event: "codex_subscription_turn_failed", phase: "turn_start", category: "rpc_refused", rpcCode: -32603,
  }, "Codex subscription turn failed")
  expect(JSON.stringify(warn.mock.calls)).not.toContain("fixture-secret")
})

it.each([
  { error: { codexErrorInfo: "contextWindowExceeded", message: "fixture-secret" }, owner: "contextWindowExceeded", run: { category: "context_length" }, kind: "auth" },
  { error: { message: "unexpected status 403" }, owner: "unauthorized", run: { category: "access_denied", status: 403 }, kind: "auth" },
  { error: { codexErrorInfo: "serverOverloaded", message: "fixture-secret" }, owner: "serverOverloaded", run: { category: "provider" }, kind: "unavailable" },
])("uses the final $run.category diagnosis and retains only missing notification fields", async ({ error, owner, run, kind }) => {
  const { adapter, options } = await fixture()
  const notification = { codexErrorInfo: "unauthorized", message: "fixture-secret-notification" }
  const session = await adapter.start({ ...options, prompt: "DIAGNOSTIC " + JSON.stringify({ notification, error }) })
  const events = []
  for await (const event of session.events()) events.push(event)
  expect(events.at(-1)).toMatchObject({
    type: "exit", outcome: "failed", error: `Codex subscription execution failed (turn_completed: ${owner})`,
    failureDetails: run, providerFailure: { kind },
  })
  expect(events.at(-1)).not.toHaveProperty("providerFailure.status")
  expect(JSON.stringify(events)).not.toContain("fixture-secret")
})

it("keeps notification-only provider details when the failed turn omits its error", async () => {
  const { adapter, options } = await fixture()
  const session = await adapter.start({ ...options, prompt: "DIAGNOSTIC " + JSON.stringify({ notification: { message: 'unexpected status 401: {"error":{"type":"authentication_error","message":"Session expired"}}', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } } }) })
  const events = []
  for await (const event of session.events()) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "failed", failureDetails: { runId: options.runId, provider: "codex", category: "subscription", status: 401 } })
  expect(JSON.stringify(events)).not.toContain("fixture-access")
})

it("retains completed Codex message text when the only streamed delta was empty", async () => {
  const { adapter, options } = await fixture()
  const session = await adapter.start({ ...options, prompt: "EMPTY_DELTA_THEN_COMPLETED" })
  const events = []
  for await (const event of session.events()) events.push(event)
  const chunks = events.flatMap(event => event.type === "chunk" ? [event.chunk] : [])
  expect(chunks.flatMap(chunk => chunk.type === "text-delta" ? [chunk.delta] : []))
    .toEqual(["Subscription fixture completed"])
  expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })
})

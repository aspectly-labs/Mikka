// Independent bounded contract for one logical occurrence, two workers and one
// existing PR. No SQL, clock, networking, implementation imports or new CI gate.
import assert from 'node:assert/strict'
import test from 'node:test'

type CrashFault = { generation: 1 | 2; erase: 'accepted' | 'fence' | 'both' }
type Fault = CrashFault | 'none' | 'duplicate dispatch' | 'erased acceptance' | 'lost work' | 'stale receipt' | 'relabelled stale receipt' | 'false delivery'
type State = { granted: boolean; prExists: boolean; starts: number; generation: number; live: boolean; stopped: boolean; receipt: number }
type Event = 'trigger' | 'claim' | 'revoke' | 'crash/expire' | 'receipt/1' | 'receipt/2'
const initial: State = { granted:true, prExists:true, starts:0, generation:0, live:false, stopped:false, receipt:0 }
const events: Event[] = ['trigger','claim','revoke','crash/expire','receipt/1','receipt/2']

function step(s: State, e: Event, fault: Fault): State {
  if (e==='trigger') {
    if (fault==='erased acceptance' && s.starts && s.generation===1 && !s.live && !s.receipt)
      return {...s,starts:0,generation:0}
    return s.starts && fault!=='duplicate dispatch' ? s : {...s,starts:s.starts+1}
  }
  if (e==='revoke') return {...s,granted:false}
  if (!s.starts || s.receipt || s.stopped) return s
  if (e==='claim') return s.live || s.generation>=2 ? s : {...s,live:true,generation:s.generation+1}
  if (e==='crash/expire') {
    if (!s.live) return s
    const crashed = {...s,live:false,stopped:fault==='lost work'}
    if (typeof fault==='object' && fault.generation===s.generation) {
      return {...crashed, ...(fault.erase!=='fence' ? {starts:0} : {}), ...(fault.erase!=='accepted' ? {generation:0} : {})}
    }
    return crashed
  }
  if ((!s.prExists || !s.granted) && fault!=='false delivery') return s
  const generation=e==='receipt/1'?1:2
  if (fault==='relabelled stale receipt' && generation<s.generation && s.live)
    return {...s,live:false,receipt:s.generation}
  return (generation===s.generation && s.live) || (fault==='stale receipt' && generation<=s.generation)
    ? {...s,live:false,receipt:generation} : s
}

function violation(fault: Fault): string | null {
  const q: {s:State;path:Event[]}[]= [true,false].flatMap(granted => [true,false].map(prExists => ({s:{...initial,granted,prExists},path:[]})))
  const seen=new Set<string>()
  for (let i=0;i<q.length;i++) {
    const {s,path}=q[i]!, key=JSON.stringify(s)
    if (seen.has(key)) continue
    seen.add(key)
    // After a first-generation crash, a new worker must still be able to deliver.
    if (s.granted && s.prExists && s.starts && !s.live && !s.receipt && s.generation===1 &&
      step(step(s,'claim',fault),'receipt/2',fault).receipt!==2) return 'lost work: '+path.join('>')
    for (const e of events) {
      const n=step(s,e,fault), trace=[...path,e]
      if (n.starts>1) return 'duplicate dispatch: '+trace.join('>')
      // Inspect pre-state on every edge: a crash, revoke or receipt can never unaccept the occurrence.
      const firstAdmission = e==='trigger' && s.starts===0
      if (n.starts!==s.starts+Number(firstAdmission)) return 'changed accepted work: '+trace.join('>')
      // Claim identity never moves backward, and only a new live claim can advance it.
      const nextClaim = e==='claim' && s.starts===1 && !s.receipt && !s.stopped && !s.live && s.generation<2
      if (n.generation!==s.generation && (!nextClaim || n.generation!==s.generation+1 || !n.live))
        return 'changed claim fence: '+trace.join('>')
      // A duplicate must preserve the pre-transition obligation and claim facts, even if they were erased.
      if (e==='trigger' && s.starts && (Object.keys(s) as (keyof State)[]).some(k => n[k]!==s[k]))
        return 'changed accepted work: '+trace.join('>')
      if (n.receipt!==s.receipt && (!s.granted || !s.prExists)) return 'false delivery: '+trace.join('>')
      if (n.receipt!==s.receipt && (!s.live || s.generation!==n.receipt)) return 'stale receipt: '+trace.join('>')
      if (n.receipt!==s.receipt && e!==`receipt/${n.receipt}`) return 'relabelled stale receipt: '+trace.join('>')
      q.push({s:n,path:trace})
    }
  }
  return null
}

test('occurrence retry and late PR receipt: exhaustive two-generation model and rejecting mutants', () => {
  assert.equal(violation('none'),null)
  for (const fault of ['duplicate dispatch','lost work','stale receipt','false delivery'] as const)
    assert.ok(violation(fault)?.startsWith(fault+':'),fault)
  assert.equal(violation('relabelled stale receipt'), 'relabelled stale receipt: trigger>claim>crash/expire>claim>receipt/1')
  assert.equal(violation('erased acceptance'), 'changed accepted work: trigger>claim>crash/expire>trigger')
})

test('accepted work and its claim fence survive either bounded crash', async t => {
  for (const generation of [1,2] as const) {
    const path = generation===1 ? 'trigger>claim>crash/expire' : 'trigger>claim>crash/expire>claim>crash/expire'
    for (const erase of ['accepted','fence','both'] as const) {
      const reason = erase==='fence' ? 'changed claim fence' : 'changed accepted work'
      await t.test('generation '+generation+' rejects loss of '+erase, () =>
        assert.equal(violation({generation,erase}), reason+': '+path))
    }
  }
})

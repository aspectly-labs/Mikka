import assert from 'node:assert/strict'
import test from 'node:test'
import { NEON_PROJECT, neonUsage, summarize, run, publish } from './egress-monitor.mjs'
const now = Date.parse('2026-11-03T12:15:00Z')
const usage = (bytes=1000) => ({projects:[{project_id:NEON_PROJECT,periods:[{period_start:'2026-11-03T10:56:54Z',period_plan:'launch',consumption:[{timeframe_start:'2026-11-03T11:00:00Z',timeframe_end:'2026-11-03T12:00:00Z',metrics:[{metric_name:'public_network_transfer_bytes',value:bytes}]}]}]}]})
test('provider usage respects billing resets; missing and stale data never become healthy zero',()=>{
  const actual=neonUsage(usage(),now)
  assert.equal(actual.periodBytes,1000);assert.equal(actual.stale,false)
  assert.equal(neonUsage(usage(),now+4*3600000).stale,true)
  assert.throws(()=>neonUsage({projects:[]},now))
  assert.throws(()=>neonUsage(usage(-1),now))
  const reset=usage();reset.projects[0].periods.push({...reset.projects[0].periods[0],period_start:'2026-10-01T00:00:00Z',period_end:'2026-11-03T10:56:54Z'})
  assert.equal(neonUsage(reset,now).periodBytes,1000)
})

test('provider collection uses only hourly data on the first UTC day of a billing period', async () => {
  const capturedAt = Date.parse('2026-12-01T09:35:00Z')
  const bucket = (start, end, value) => ({
    timeframe_start: start, timeframe_end: end,
    metrics: [{ metric_name: 'public_network_transfer_bytes', value }],
  })
  const hourly = { projects: [{ project_id: NEON_PROJECT, periods: [
    {
      period_start: '2026-11-01T00:00:00Z', period_end: '2026-12-01T00:00:00Z',
      consumption: [bucket('2026-11-30T23:00:00Z', '2026-12-01T00:00:00Z', 9000)],
    },
    {
      period_start: '2026-12-01T00:00:00Z', period_plan: 'launch',
      consumption: [
        bucket('2026-12-01T07:00:00Z', '2026-12-01T08:00:00Z', 500),
        bucket('2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z', 700),
      ],
    },
  ] }] }
  const granularities = []
  const report = await run({ now: capturedAt, providerOnly: true, neonToken: 'fixture-private-key',
    fetchImpl: async (url) => {
      const granularity = new URL(url).searchParams.get('granularity')
      granularities.push(granularity)
      // Neon rounds the daily end to midnight and rejects the empty range.
      return granularity === 'daily' ? new Response(null, { status: 400 }) : Response.json(hourly)
    },
  })
  assert.equal(report.status, 'ok', report.reasons.join(', '))
  assert.deepEqual(granularities, ['hourly'])
  assert.equal(report.neon.periodBytes, 1200)
  assert.equal(report.neon.latestHourBytes, 700)
})

test('provider collection combines daily and hourly usage from a mid-month billing period', async () => {
  const capturedAt = Date.parse('2026-12-15T09:35:00Z')
  const granularities = []
  const report = await run({ now: capturedAt, providerOnly: true, neonToken: 'fixture-private-key',
    fetchImpl: async (url) => {
      const params = new URL(url).searchParams
      const granularity = params.get('granularity')
      granularities.push(granularity)
      const daily = granularity === 'daily'
      if (daily) {
        assert.equal(params.get('from'), '2026-12-14T00:00:00.000Z')
        assert.equal(params.get('to'), '2026-12-15T00:00:00.000Z')
      }
      const payload = usage(daily ? 1500 : 700)
      const period = payload.projects[0].periods[0]
      period.period_start = '2026-12-14T00:00:00Z'
      period.consumption[0].timeframe_start = daily ? '2026-12-14T00:00:00Z' : '2026-12-15T08:00:00Z'
      period.consumption[0].timeframe_end = daily ? '2026-12-15T00:00:00Z' : '2026-12-15T09:00:00Z'
      return Response.json(payload)
    },
  })
  assert.equal(report.status, 'ok', report.reasons.join(', '))
  assert.deepEqual(granularities, ['hourly', 'daily'])
  assert.equal(report.neon.periodBytes, 2200)
  assert.equal(report.neon.todayBytes, 700)
})
test('sample estimates stay separate from billed bytes; reports exclude raw data',()=>{
  const sample={msg:'db_sample',timestamp:new Date(now-1000).toISOString(),sampleRate:.01,statement:'abc123def456',route:'/actions/issues/poll',rows:100,bytes:20000,sql:'PRIVATE',body:'PRIVATE'}
  const request={msg:'api_request',timestamp:sample.timestamp,invocationId:'i',route:'/api/test',status:500,body:'PRIVATE'}
  const events=[{deploymentId:'dpl_test',environment:'production',message:[sample,request,request].map(e=>JSON.stringify(e)).join('\n')}]
  const report=summarize(events,'dpl_test',now)
  assert.equal(report.queries[0].estimatedBytes,2000000);assert.equal(report.sampledBytes,20000)
  assert.equal(report.requests[0].count,1);assert.equal(report.requests[0].errors,1)
  assert.ok(!JSON.stringify(report).includes('PRIVATE'))
  assert.throws(()=>summarize(events,'dpl_other',now))
  assert.equal(summarize([{...events[0],truncated:true}],'dpl_test',now).truncated,1)
})
test('missing inputs publish unhealthy coverage, never successful zero; delivery failure rejects',async()=>{
  const report=await run({now})
  assert.equal(report.status,'insufficient');assert.ok(report.reasons.includes('neon_token_unavailable'))
  let payload
  await publish(report,'public-ingestion-token',async(url,options)=>{
    assert.equal(url,'https://us.i.posthog.com/batch/');assert.equal(options.redirect,'error')
    payload=JSON.parse(options.body);return new Response('{}',{status:200})
  })
  assert.equal(payload.batch[0].properties.collection_healthy,0)
  assert.equal(payload.batch[0].properties.period_bytes,undefined)
  await assert.rejects(()=>publish(report,'token',async()=>new Response(null,{status:503})),/telemetry_delivery_failed/)
})

test('minute-cron provider fallback never requires Vercel privileges or invents runtime samples',async()=>{
  const report=await run({now,providerOnly:true,neonToken:'fixture-private-key',fetchImpl:async(url,options)=>{
    assert.equal(new URL(url).hostname,'console.neon.tech');assert.equal(options.redirect,'error')
    return Response.json(usage())
  }})
  assert.equal(report.status,'ok');assert.equal(report.neon.latestHourBytes,1000)
  assert.equal(report.runtime,undefined);assert.equal(report.collectionScope,'provider')
  let payload
  await publish(report,'public-ingestion-key',async(_url,options)=>{payload=JSON.parse(options.body);return Response.json({})})
  assert.equal(payload.batch[0].properties.collection_healthy,1)
  assert.equal(payload.batch[0].properties.collection_scope,'provider')
  assert.equal(payload.batch[0].properties.collector_source,'cloudflare_provider_fallback')
  assert.equal(payload.batch[0].properties.provider_healthy,1)
  assert.equal(payload.batch[0].properties.samples,undefined)
  assert.equal(payload.batch[0].properties.sampled_bytes,undefined)
  assert.equal(payload.batch[0].properties.request_count,undefined)
  assert.ok(!JSON.stringify(payload).includes('fixture-private-key'))
  const failed=await run({now,providerOnly:true,neonToken:'fixture-private-key',fetchImpl:async()=>new Response(null,{status:503})})
  await publish(failed,'public-ingestion-key',async(_url,options)=>{payload=JSON.parse(options.body);return Response.json({})})
  assert.equal(payload.batch[0].properties.collection_healthy,0)
  assert.equal(payload.batch[0].properties.latest_hour_bytes,undefined)
})

test('billing rollover keeps a fresh heartbeat while the new period is pending', async () => {
  const midnight = '2026-12-01T00:00:00Z'
  const raw = usage(4072707)
  const [closed] = raw.projects[0].periods
  closed.period_end = midnight
  closed.consumption[0].timeframe_start = '2026-11-30T23:00:00Z'
  closed.consumption[0].timeframe_end = midnight
  const queries = []
  const collect = (at) => run({
    now: Date.parse(at),
    providerOnly: true,
    neonToken: 'fixture-private-key',
    fetchImpl: async (url) => {
      const granularity = new URL(url).searchParams.get('granularity')
      queries.push(granularity)
      return granularity === 'daily' ? new Response(null, { status: 400 }) : Response.json(raw)
    },
  })
  const pending = await collect('2026-12-01T00:35:00Z')
  assert.deepEqual(queries, ['hourly'])
  assert.equal(pending.status, 'ok')
  let properties
  await publish(pending, 'public-ingestion-key', async (_url, options) => {
    properties = JSON.parse(options.body).batch[0].properties
    return Response.json({})
  })
  assert.equal(properties.collection_healthy, 1)
  assert.equal(properties.provider_healthy, 1)
  assert.equal(properties.billing_period_pending, 1)
  assert.equal(properties.latest_hour_bytes, 4072707)
  assert.equal(properties.latest_hour_end, '2026-12-01T00:00:00.000Z')
  for (const key of ['daily_budget_ratio', 'monthly_budget_ratio', 'today_bytes', 'period_bytes']) {
    assert.equal(properties[key], undefined)
  }

  const late = await collect('2026-12-01T03:00:01Z')
  assert.equal(late.status, 'insufficient')
  closed.consumption[0].timeframe_start = '2026-11-30T20:00:00Z'
  closed.consumption[0].timeframe_end = '2026-11-30T21:00:00Z'
  const stale = await collect('2026-12-01T00:35:00Z')
  assert.deepEqual(stale.reasons, ['neon_usage_stale'])
  raw.projects[0].periods.push({
    period_start: midnight,
    period_plan: 'launch',
    consumption: [],
  })
  const empty = await collect('2026-12-01T00:35:00Z')
  assert.deepEqual(empty.reasons, ['neon_usage_stale'])
  raw.projects[0].periods[1].consumption.push({
    timeframe_start: midnight,
    timeframe_end: '2026-12-01T01:00:00Z',
    metrics: [{ metric_name: 'public_network_transfer_bytes', value: 19 }],
  })
  const current = await collect('2026-12-01T01:30:00Z')
  assert.equal(current.status, 'ok')
  assert.equal(current.neon.periodBytes, 19)
  assert.equal(current.neon.todayBytes, 19)
  assert.deepEqual(queries, Array(5).fill('hourly'))
})

test('billing totals include completed days once after rollover', async () => {
  const periodStart = '2026-12-01T00:00:00Z'
  const dayStart = '2026-12-02T00:00:00Z'
  const bucket = (timeframe_start, timeframe_end, value) => ({
    timeframe_start, timeframe_end,
    metrics: [{ metric_name: 'public_network_transfer_bytes', value }],
  })
  const queries = []
  const collectedAt = '2026-12-02T01:30:00.000Z'
  const report = await run({
    now: Date.parse(collectedAt),
    providerOnly: true,
    neonToken: 'fixture-private-key',
    fetchImpl: async (url) => {
      const query = new URL(url).searchParams
      const granularity = query.get('granularity')
      queries.push({ granularity, from: query.get('from'), to: query.get('to') })
      const consumption = granularity === 'daily' ? [bucket(periodStart, dayStart, 100)] : [
        bucket('2026-12-01T23:00:00Z', dayStart, 40),
        bucket(dayStart, '2026-12-02T01:00:00Z', 19),
      ]
      return Response.json({ projects: [{ project_id: NEON_PROJECT, periods: [
        { period_start: periodStart, period_plan: 'launch', consumption },
      ] }] })
    },
  })
  assert.deepEqual(queries, [
    { granularity: 'hourly', from: '2026-12-01T01:30:00.000Z', to: collectedAt },
    { granularity: 'daily', from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' },
  ])
  assert.equal(report.status, 'ok')
  assert.equal(report.neon.todayBytes, 19)
  assert.equal(report.neon.periodBytes, 119)
})

test('required daily Neon usage failure publishes an unhealthy snapshot without budget totals', async () => {
  const hourly = usage(19)
  const [period] = hourly.projects[0].periods
  period.period_start = '2026-12-01T00:00:00Z'
  period.consumption[0].timeframe_start = '2026-12-02T06:00:00Z'
  period.consumption[0].timeframe_end = '2026-12-02T07:00:00Z'
  const report = await run({
    now: Date.parse('2026-12-02T07:35:00Z'),
    providerOnly: true,
    neonToken: 'fixture-private-key',
    fetchImpl: async (url) => new URL(url).searchParams.get('granularity') === 'daily'
      ? new Response(null, { status: 503 })
      : Response.json(hourly),
  })
  assert.equal(report.status, 'insufficient')
  assert.deepEqual(report.reasons, ['neon_usage_unavailable'])
  assert.equal(report.neon, undefined)
  let properties
  await publish(report, 'public-ingestion-key', async (_url, options) => {
    properties = JSON.parse(options.body).batch[0].properties
    return Response.json({})
  })
  assert.equal(properties.collection_healthy, 0)
  assert.equal(properties.provider_healthy, 0)
  assert.equal(properties.period_bytes, undefined)
  assert.equal(properties.monthly_budget_ratio, undefined)
})

test('daily Neon usage includes the first partial day of a period spanning two months', async () => {
  const periodStart = '2026-11-30T10:00:00Z'
  const rawWithBucket = (start, end, bytes) => {
    const raw = usage(bytes)
    const [period] = raw.projects[0].periods
    period.period_start = periodStart
    period.consumption[0].timeframe_start = start
    period.consumption[0].timeframe_end = end
    return raw
  }
  const dayStart = '2026-12-01T00:00:00.000Z'
  let dailyRange
  const report = await run({
    now: Date.parse('2026-12-01T06:35:00Z'),
    providerOnly: true,
    neonToken: 'fixture-private-key',
    fetchImpl: async (url) => {
      const query = new URL(url).searchParams
      if (query.get('granularity') === 'hourly') {
        return Response.json(rawWithBucket('2026-12-01T05:00:00Z', '2026-12-01T06:00:00Z', 19))
      }
      const from = query.get('from'), to = query.get('to')
      dailyRange = { from, to }
      const roundedEnd = new Date(to).setUTCHours(0, 0, 0, 0)
      if (Date.parse(from) >= roundedEnd) return new Response(null, { status: 400 })
      return Response.json(rawWithBucket('2026-11-30T00:00:00Z', dayStart, 100))
    },
  })
  assert.deepEqual(report.reasons, [])
  assert.deepEqual(dailyRange, { from: '2026-11-30T00:00:00.000Z', to: dayStart })
  assert.equal(report.status, 'ok')
  assert.equal(report.neon.todayBytes, 19)
  assert.equal(report.neon.periodBytes, 119)
})

test('large-result census and random small samples retain separate inclusion weights',()=>{
  const common={msg:'db_sample',timestamp:new Date(now-1000).toISOString(),statement:'abc123def456',route:'/actions/coordinator/poll',rows:1}
  const events=[{deploymentId:'dpl_test',environment:'production',message:[
    {...common,sampleRate:.01,bytes:100},
    {...common,sampleRate:1,bytes:100000},
  ].map(e=>JSON.stringify(e)).join('\n')}]
  const report=summarize(events,'dpl_test',now)
  assert.equal(report.queries[0].samples,2)
  assert.equal(report.queries[0].estimatedBytes,110000)
  assert.equal(report.sampledBytes,100100)
})

test('background job labels group like routes; anything else stays unattributed',()=>{
  const common={msg:'db_sample',timestamp:new Date(now-1000).toISOString(),sampleRate:1,statement:'abc123def456',rows:1,bytes:10}
  const routes=['after:coordinator-wake','cron:run-recovery','workflow:runPublication/publishResult','after:bad label','user@example.com']
  const events=[{deploymentId:'dpl_test',environment:'production',message:routes.map(route=>JSON.stringify({...common,route})).join('\n')}]
  const grouped=summarize(events,'dpl_test',now).queries.map(q=>String(q.route)).sort()
  assert.deepEqual(grouped,['after:coordinator-wake','cron:run-recovery','null','workflow:runPublication/publishResult'])
})

test('Cloudflare collector combines current runtime and provider usage without double counting',async()=>{
  const sample={msg:'db_sample',timestamp:new Date(now-1000).toISOString(),sampleRate:.01,statement:'abc123def456',route:'/actions/issues/poll',rows:1,bytes:100}
  const containerWindow={applicationId:'app-1',environment:'production',start:now-15*60_000,end:now,events:[{deploymentId:'app-1',environment:'production',message:JSON.stringify(sample)}]}
  const fetchImpl=async (raw,options)=>{
    const url=new URL(raw)
    assert.equal(url.hostname,'console.neon.tech');assert.equal(options.redirect,'error')
    if(url.searchParams.get('granularity')==='daily')return Response.json({projects:[]})
    return Response.json(usage(1000))
  }
  const report=await run({containerWindow,neonToken:'n',now,fetchImpl})
  assert.equal(report.status,'ok');assert.equal(report.neon.periodBytes,1000)
  assert.equal(report.neon.latestHourBytes,1000);assert.equal(report.runtime.samples,1)
  const missing=await run({neonToken:'n',now,fetchImpl})
  assert.equal(missing.status,'insufficient');assert.ok(missing.reasons.includes('container_window_unavailable'))
  const aged=await run({neonToken:'n',now:now+4*3600000,fetchImpl})
  assert.ok(aged.reasons.includes('neon_usage_stale'))
})

test('delayed equal-value hourly samples retain their provider boundaries in PostHog', async () => {
  const raw = usage(79932425)
  const buckets = raw.projects[0].periods[0].consumption
  // The latest bucket is not the last array item, and equal bytes cannot identify it.
  buckets.push({ ...buckets[0], timeframe_start: '2026-11-03T10:56:54Z', timeframe_end: '2026-11-03T11:00:00Z' })
  const capturedAt = now + 3600000
  const report = await run({ now: capturedAt, providerOnly: true, neonToken: 'fixture-private-key',
    fetchImpl: async () => Response.json(raw) })
  assert.equal(report.observedAt, '2026-11-03T13:15:00.000Z')
  assert.equal(report.neon.reportedThrough, '2026-11-03T12:00:00.000Z')
  assert.equal(report.neon.latestBucketStart, '2026-11-03T11:00:00.000Z')
  assert.equal(report.neon.latestBucketEnd, '2026-11-03T12:00:00.000Z')
  let payload
  await publish(report, 'public-ingestion-token', async (_url, options) => {
    payload = JSON.parse(options.body); return Response.json({})
  })
  const event = payload.batch[0], properties = event.properties
  assert.equal(event.timestamp, report.observedAt, 'capture time remains a separate fact')
  assert.equal(properties.latest_hour_bytes, 79932425)
  assert.equal(properties.latest_hour_start, '2026-11-03T11:00:00.000Z')
  assert.equal(properties.latest_hour_end, '2026-11-03T12:00:00.000Z')
  assert.equal(properties.provider_healthy, 1)
  assert.equal(properties.period_bytes, report.neon.periodBytes)
  assert.equal(properties.daily_budget_ratio, report.neon.todayBytes / report.neon.dailyBudgetBytes)
  assert.ok(!JSON.stringify(payload).includes('fixture-private-key'))
})

test('missing or stale provider data does not acquire a fabricated current-hour label', async () => {
  const reports = [
    await run({ now, providerOnly: true }),
    await run({ now: now + 4 * 3600000, providerOnly: true, neonToken: 'fixture-private-key',
      fetchImpl: async () => Response.json(usage()) }),
  ]
  for (const [index, report] of reports.entries()) {
    let payload
    await publish(report, 'public-ingestion-token', async (_url, options) => {
      payload = JSON.parse(options.body); return Response.json({})
    })
    const properties = payload.batch[0].properties
    assert.equal(properties.collection_healthy, 0)
    assert.equal(properties.provider_healthy, 0)
    assert.equal(properties.latest_hour_start, index ? '2026-11-03T11:00:00.000Z' : undefined)
    assert.equal(properties.latest_hour_end, index ? '2026-11-03T12:00:00.000Z' : undefined)
    assert.equal(properties.latest_hour_bytes, index ? 1000 : undefined)
  }
})

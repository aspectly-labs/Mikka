import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

test('channel IDs and tickets bind both ownerId and workspaceId to prevent cross-workspace leakage', () => {
  const liveChannel = read('packages/protocol/src/live-channel.ts')
  assert.match(
    liveChannel,
    /createHash\('sha256'\)\.update\(JSON\.stringify\(\[scope\.ownerId,\s*scope\.workspaceId\]\)\)\.digest\('hex'\)/,
    'liveChannelId must hash both ownerId and workspaceId as a JSON tuple',
  )

  // Verify the tuple-hashing contract cannot collide across owner or workspace boundaries.
  const channelId = (ownerId, workspaceId) =>
    createHash('sha256').update(JSON.stringify([ownerId, workspaceId])).digest('hex')
  const aW1 = channelId('user-a', 'ws-1')
  const aW2 = channelId('user-a', 'ws-2')
  const bW1 = channelId('user-b', 'ws-1')
  const boundary1 = channelId('user:a', 'ws-1')
  const boundary2 = channelId('user', 'a:ws-1')
  assert.match(aW1, /^[a-f0-9]{64}$/)
  assert.notEqual(aW1, aW2, 'same owner across workspaces must use distinct channels')
  assert.notEqual(aW1, bW1, 'different owners in same workspace must use distinct channels')
  assert.notEqual(boundary1, boundary2, 'JSON tuple encoding must prevent delimiter-collision spoofing')

  const scope = read('lib/live/scope.ts')
  assert.match(scope, /liveChannelTicket\(liveChannelId\(scope\)/, 'liveTicket must derive its channel from liveChannelId(scope)')
  assert.match(scope, /deviceGatewayTicket\(`live:\$\{channel\}`/, 'worker live tickets must bind the exact live:<channel> capability')
  assert.match(scope, /sessionLiveTicket\(channel,/, 'builtin live tickets must bind the exact channel')

  const sessionTicket = read('lib/live/session-ticket.ts')
  assert.match(sessionTicket, /timingSafeEqual\(/, 'session live ticket verification must use timingSafeEqual')
  assert.match(sessionTicket, /LIVE_CHANNEL\.test\(channel\)/, 'session live tickets must validate 64-hex channel format')

  const homeProof = read('lib/live/home-scope-proof.ts')
  assert.match(homeProof, /timingSafeEqual\(/, 'home-scope proof verification must use timingSafeEqual')
  assert.match(homeProof, /valid\?\.ownerId === ownerId/, 'home-scope proof must verify ownerId matches the authenticated viewer')

  const channels = read('lib/live/channels.ts')
  assert.match(channels, /new Map<string \| null,\s*Entry>\(\)/, 'LiveChannels must isolate channel instances per workspaceId')
  assert.match(channels, /if\s*\(!LIVE_ID\.test\(id\)\)/, 'LiveChannels.subscribe must reject non-UUID entity IDs')
  assert.match(channels, /if\s*\(!LIVE_ID\.test\(workspaceId\) \|\| \/\^0\{8\}-0\{4\}-0\{4\}-0\{4\}-0\{12\}\$\/\.test\(workspaceId\)\)/, 'LiveChannels.retain must reject invalid or nil workspace UUIDs')

  const tabShare = read('lib/live/tab-share.ts')
  assert.match(
    tabShare,
    /tabShareChannelName\s*=\s*\(namespace:\s*string,\s*scope:\s*string \| null\)\s*=>\s*`mikka-live-read:\$\{JSON\.stringify\(\[namespace,\s*scope\]\)\}`/,
    'TabShare BroadcastChannel name must isolate by [namespace, scope] JSON tuple',
  )
  assert.match(tabShare, /close\(\)\s*\{[^}]*this\.waiters\.clear\(\)[^}]*this\.claims\.clear\(\)[^}]*this\.results\.clear\(\)/, 'TabShare.close must clear all in-memory state on sign-out or user switch')
})

test('server-side scope queries and fan-out deduplicate targets and prevent cross-tenant broadcasts', () => {
  const ownerScope = read('lib/live/owner-scope.ts')
  assert.match(ownerScope, /m\.status='active'/, 'ownerLiveScope must require active membership')
  assert.match(ownerScope, /w\.kind='personal'/, 'ownerLiveScope must restrict owner-wide transport to personal workspace')
  assert.match(ownerScope, /rows\.length === 1 \? rows\[0\] : null/, 'ownerLiveScope must fail closed when personal workspace is absent or ambiguous')

  const lists = read('lib/live/lists.ts')
  assert.match(lists, /m\.status='active'/, 'workspaceScopes must require active membership')
  assert.match(lists, /w\.kind='team' OR w\."userId"=m\."userId"/, 'workspaceScopes must prevent non-owner access to personal workspaces')
  assert.match(lists, /"ownershipState"='bound'/, 'issueListTargets must only fan out bound issues')
  assert.match(lists, /\[\.\.\.new Set\(kinds\)\]/, 'target() must deduplicate invalidation kinds per scope')
  assert.match(lists, /function mergeTargets\(/, 'lib/live/lists.ts must merge fan-out targets before delivery')
  assert.match(
    lists,
    /existing\.kind === event\.kind && existing\.id === event\.id/,
    'mergeTargets must deduplicate identical (kind, id) events per (ownerId, workspaceId) scope',
  )

  const revisions = read('lib/live/revisions.ts')
  assert.match(revisions, /const unique = new Map<string,\s*LiveRef>\(\)/, 'revisions must deduplicate LiveRefs before raising counters')
  assert.match(revisions, /liveRevisionKey\(value\.kind,\s*value\.id\.toLowerCase\(\)\)/, 'revisions must normalize UUID case when deduplicating keys')
})

test('wire invalidations stay metadata-only and client channels prevent duplicate reads and polling fallback', () => {
  const protocolLive = read('packages/protocol/src/live.ts')
  assert.match(protocolLive, /if\s*\(size === 2\) return \{ kind: record\.kind as LiveKind, id: record\.id \}/, 'v1 wire invalidations must carry only { kind, id }')
  assert.match(protocolLive, /if\s*\(!revisions \|\| size !== 3 \|\| !liveRevision\(record\.rev\) \|\| !isLiveRevisionKind\(record\.kind as LiveKind\)\) return null/, 'v2 wire invalidations must reject extra fields or invalid revisions')
  assert.match(protocolLive, /value\.length < 1 \|\| value\.length > 16/, 'wire invalidation batches must be bounded to 1..16 events')

  const channel = read('lib/live/channel.ts')
  assert.match(channel, /export const LIVE_FALLBACK_MS = 60_000/, 'disconnected fallback interval must stay at 60s slow fallback')
  assert.match(channel, /if\s*\(this\.allSupported\(\)\) this\.clear\('fallback'\)/, 'healthy live channel must stop fallback timer once all subscriptions are supported')
  assert.match(channel, /if\s*\(!this\.subscriptions\.size\)\s*\{\s*this\.clear\('retry'\);\s*this\.clear\('fallback'\)\s*\}/, 'unsubscribing the last key must stop retry and fallback timers')
  assert.match(channel, /this\.skippedReads\+\+/, 'channel must skip redundant reads when held revision already covers incoming push')

  const listRead = read('lib/live/list-read.ts')
  assert.match(listRead, /export const liveListReadOptions = \{ refreshInterval: 0, revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false \} as const/)
  assert.match(listRead, /read\?\.live\?\.ownerId === ownerId && read\.live\.workspaceId && LIVE_ID\.test\(read\.live\.workspaceId\)/, 'ownerListWorkspace must reject mismatched ownerId or non-UUID workspaceId')

  const browserRuntime = read('lib/live/browser-runtime.ts')
  assert.match(browserRuntime, /if\s*\(!workspaceId \|\| generation !== webSelectionVersion\(\)\) return null/, 'browserRuntime must fail closed without a workspaceId or after web-server selection changes')
  assert.match(browserRuntime, /selectedLiveURLAllowed\(ticket\.url,\s*server\)/, 'browserRuntime must verify live socket URL belongs to the selected server')
})

test('lib/live/ production modules never introduce timer-based polling primitives', () => {
  const liveDir = new URL('../../lib/live/', import.meta.url)
  const files = readdirSync(liveDir)
    .filter(name => /\.[cm]?[jt]sx?$/.test(name) && !/\.(?:test|db\.test|test-support)\.[cm]?[jt]sx?$/.test(name))
    .sort()

  assert.ok(files.length > 0)
  for (const name of files) {
    const source = read(`lib/live/${name}`)
    assert.doesNotMatch(source, /\bsetInterval\s*\(/, `lib/live/${name} must not use setInterval`)
    assert.doesNotMatch(source, /\bpollUntil\s*\(/, `lib/live/${name} must not use pollUntil`)
    assert.doesNotMatch(source, /\b(?:refreshInterval|refetchInterval)\s*:(?!\s*(?:0|false)\s*(?:[,}\n)]|$))/, `lib/live/${name} must not enable SWR/React Query polling`)
  }
})

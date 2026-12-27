// Hosted renderer compatibility owned by Release and Hosted UI (#4500); Protocol owns the live event contract.
// Remove this forwarding file and its Knip entry together once no supported renderer pin, including rollback,
// imports the old path and the affected pinned Web builds and hosted UI audits pass without it.
export { LIVE_ID, LIVE_KINDS, type LiveKind } from '@mikka/protocol/live'

import { readWebAuthority, readOwnerPipelinePromotion } from '../release/cloudflare-promoted-web.mjs'

export async function readCronPromotion({ receipt, token, fetchImpl = fetch, verify = readOwnerPipelinePromotion, authority = readWebAuthority }) {
  if (!token) throw Error('cron_promotion_arguments_invalid')
  const serving = await authority(fetchImpl)
  if (serving.provider !== 'cloudflare' || !/^[a-f0-9]{40}$/.test(serving.sha ?? '')) throw Error('cron_production_origin_invalid')
  const record = await verify(receipt, { token, fetchImpl })
  if (record.product !== serving.sha || record.servedBuild !== serving.sha || record.apiBuild !== serving.sha) throw Error('cron_promotion_source_mismatch')
  return { id: record.releasePin, sha: record.product, gatewayVersionSha256: record.gatewayVersionSha256 }
}

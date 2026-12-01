import { committedPromoters } from './release-policy.mjs'

/** A rebuild is a `workflow_dispatch` of `cloudflare-api-image.yml` on main with `overlay_sha` empty: it builds
 * the main commit it was dispatched at with the current reviewed overlay pin (decision 2026-12-01-1200). Only
 * its first attempt counts (a re-run deletes the earlier attempt's artifacts), and only a listed promoter or the
 * release bot (the operations GitHub App that opens overlay pin PRs) may start it. */
export const RELEASE_BOT = Object.freeze({ id: 359292689, login: 'mikka-aspectly-labs[bot]' })
export const REBUILD_WORKFLOW = '.github/workflows/cloudflare-api-image.yml'
/** Like a Mergify merge, a rebuild the release bot started only stages; a promoter's rebuild follows autoProduction. */
export const isReleaseBot = actor => Number(actor?.id) === RELEASE_BOT.id && actor?.login === RELEASE_BOT.login

export const rebuildDispatchers = (promoters = committedPromoters()) => [...promoters, RELEASE_BOT]

export function isRebuildDispatcher(actor, promoters) {
  const id = Number(actor?.id)
  return Number.isSafeInteger(id) && typeof actor?.login === 'string'
    && rebuildDispatchers(promoters).some(entry => entry.id === id && entry.login === actor.login)
}

/** The run record of a trusted rebuild: shape and identity only (provenance checks stay with the caller). */
export function trustedRebuildRun(run, promoters) {
  return run?.event === 'workflow_dispatch' && run.path === REBUILD_WORKFLOW && run.head_branch === 'main'
    && String(run.run_attempt) === '1' && isRebuildDispatcher(run.actor, promoters) && isRebuildDispatcher(run.triggering_actor, promoters)
}

/** The job `if` clause for a rebuild dispatcher: actor id, actor login and re-run actor. */
export function rebuildGateExpression(promoters = committedPromoters()) {
  const list = rebuildDispatchers(promoters)
  const ids = JSON.stringify(list.map(entry => String(entry.id)))
  const logins = JSON.stringify(list.map(entry => entry.login))
  return `(contains(fromJSON('${ids}'), github.actor_id) && contains(fromJSON('${logins}'), github.actor) && contains(fromJSON('${logins}'), github.triggering_actor))`
}

/** One-button release (decision 2026-12-01-1500): a promoter dispatches the rebuild with `release: production`, and the
 * build workflow names that run `Release main to production` (its run name, the API's `display_title`; any other rebuild
 * is `Rebuild main`). The run name is computed by main's own workflow file from the choice input, so it is the intent.
 * Its staging run then promotes production as `autoProduction: true` would, through every same gate; the release bot's
 * rebuild never does, whatever it asked for. `promoters` is the list to check (the committed copy by default). */
export const PRODUCTION_RELEASE_TITLE = 'Release main to production'
export const REBUILD_TITLE = 'Rebuild main'

export function productionReleaseRun(run, promoters = committedPromoters()) {
  const listed = actor => promoters.some(entry => entry.id === Number(actor?.id) && entry.login === actor?.login)
  return trustedRebuildRun(run, promoters) && run.display_title === PRODUCTION_RELEASE_TITLE
    && !isReleaseBot(run.actor) && !isReleaseBot(run.triggering_actor) && listed(run.actor) && listed(run.triggering_actor)
}

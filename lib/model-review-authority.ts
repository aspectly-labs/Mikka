import 'server-only'
import type { Pool } from 'pg'
import { z } from 'zod'
import { reviewModel } from './code-review/settings-contract'
import { modelEnabled, type ModelSettings } from './enabled-models-policy'
import { subscriptionModelOffersSql } from './execution-model-options'
import { memberCredentialsAllowedSql } from './member-credentials-sql'
import { gatewayKeyHarnesses, type ApiKeyView } from './model-api-key-providers'
import type { OrderScope } from './model-order'
import type { OrderEntry, StoredEntry } from './model-order-plan'
import { canObserveModelRouteOffer, matchesModelRouteOffer } from './model-route-offer'
import { jsonbFlagIsNotFalseSql } from './primitives/jsonb-predicates'

type Query = Pick<Pool, 'query'>
type Model = Pick<OrderEntry, 'harness' | 'model'>
type Key = Pick<ApiKeyView, 'provider' | 'protocol' | 'responsesApi' | 'baseUrl' | 'models' | 'modelsError'> & { modelSettings?: ModelSettings | null }
type Offer = { provider: string; model: string }
type Snapshot = { keys: Key[]; possibleSeat: boolean; hosted: boolean | null; setting: string | null; seatOffers: Offer[] }

/** One APP statement means one MVCC observation for owner policy, scope,
 * catalogue and (at Factory commit) the exact review setting. No provider
 * request, egress credential, or assumption that this locks future writers. */
async function observe(query: Query, scope: OrderScope, wanted: Model, inferHarness: boolean,
  keyId?: string, credits?: { expectedReviewModel?: string }) {
  const harnesses = inferHarness ? ['codex', 'claude_code'] as const : [wanted.harness]
  const providers = harnesses.map(harness => harness === 'codex' ? 'codex' : 'claude')
  const relevant = providers.filter(provider => canObserveModelRouteOffer(wanted.model, provider))
  const personal = memberCredentialsAllowedSql('$2')
  const { rows: [snapshot] } = await query.query<Snapshot>(`WITH key_catalogues AS (
    SELECT k.provider,k.protocol,k."responsesApi",k."baseUrl",k.models,k."modelsError",to_jsonb(k)->'modelSettings' AS "modelSettings"
    FROM model_api_keys k WHERE ($3::uuid IS NULL OR k.id=$3)
      AND (k."workspaceId"=$2::uuid OR (k."ownerId"=$1 AND ${personal}))
  ) SELECT COALESCE((SELECT jsonb_agg(to_jsonb(k)) FROM key_catalogues k),'[]'::jsonb) AS keys,
    ($3::uuid IS NULL AND EXISTS (
      SELECT 1 FROM byos_connections WHERE "ownerId"=$1 AND provider::text=ANY($4::text[])
        AND state='connected' AND paused=false AND "removedAt" IS NULL AND ${personal}
        AND (provider::text=ANY($5::text[]) OR ("modelCatalog"->>'revision'=epoch::text AND "modelCatalog"->'models' ? $6))
    )) AS "possibleSeat",
    ${credits ? `(SELECT ${jsonbFlagIsNotFalseSql('to_jsonb(u)', 'hostedModelEnabled')} FROM "user" u WHERE id=$1)` : 'NULL'} AS hosted,
    ${credits?.expectedReviewModel !== undefined ? '(SELECT model FROM workspace_code_review_configuration WHERE "workspaceId"=$2::uuid)' : 'NULL'} AS setting,
    ${credits ? `COALESCE((SELECT jsonb_agg(DISTINCT jsonb_build_object('provider',c.provider,'model',b."modelId"))
      ${subscriptionModelOffersSql}),'[]'::jsonb)` : "'[]'::jsonb"} AS "seatOffers"`,
  [scope.ownerId, z.uuid().safeParse(scope.workspaceId).data ?? null, keyId ?? null, providers, relevant, wanted.model])
  if (!snapshot) return { catalogue: 'unconfirmed' as const, allowed: false }
  const matches = (provider: string, model: string) => matchesModelRouteOffer(wanted.model, provider, model)
  const relevantKeys = snapshot.keys.filter(key =>
    gatewayKeyHarnesses(key).some(harness => harnesses.includes(harness)) &&
    (keyId || canObserveModelRouteOffer(wanted.model, key.provider, key.models)))
  // Positive model listings and absence evidence are different: incomplete
  // or failed native listings cannot justify replacing a possible payer.
  const uncertain = snapshot.possibleSeat || relevantKeys.some(key =>
    key.modelsError !== null || key.modelSettings?.catalogueComplete !== true || key.models.some(model => matches(key.provider, model)))
  const catalogue = uncertain ? 'unconfirmed' as const : relevantKeys.length ? 'absent' as const : 'noSource' as const
  if (!credits || uncertain || snapshot.hosted !== true) return { catalogue, allowed: false }
  if (credits.expectedReviewModel !== undefined && reviewModel.safeParse(snapshot.setting ?? '').data !== credits.expectedReviewModel)
    return { catalogue, allowed: false }
  // Like the initial candidate selection, a known enabled native offer on
  // the other CLI prevents a debit; it never changes the chosen Agent.
  const knownNative = snapshot.seatOffers.some(offer => matches(offer.provider, offer.model)) ||
    snapshot.keys.some(key => gatewayKeyHarnesses(key).length > 0 &&
      key.models.some(model => modelEnabled(key.modelSettings?.models ? key.modelSettings : null, model) && matches(key.provider, model)))
  return { catalogue, allowed: !knownNative }
}

/** Subscription negatives are never authoritative on their own. */
export async function providerModelCatalogue(query: Query, scope: OrderScope, wanted: Model,
  source?: StoredEntry['source'], inferHarness = false) {
  if (source?.kind === 'subscription') return 'unconfirmed'
  return (await observe(query, scope, wanted, inferHarness, source?.keyId)).catalogue
}

export async function reviewCreditsAuthority(query: Query, scope: OrderScope, wanted: Model,
  inferHarness: boolean, expectedReviewModel?: string) {
  return (await observe(query, scope, wanted, inferHarness, undefined, { expectedReviewModel })).allowed
}

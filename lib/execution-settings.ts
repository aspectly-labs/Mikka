import { reconcileSubscriptionModels, type ModelSettings } from './enabled-models-policy'
import type { SubscriptionCatalogueModel } from './subscription-service-tier'
import "server-only";
import { ActionFailureError } from "./action-error";
import { stableIdentity } from "@/lib/stable-identity";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { bots } from "./db/schema";
import { parseCreditsOption } from "./bot-model-menu-view";
import { hostedModels } from "./bot-model-choice";
import { creditsCapabilities } from "./model-capabilities-server";
import { subscriptionRouteReady } from "./subscription-routes";
import { subscriptionModelId } from "./hosted-model-selection";
import { executionBinding, executionModelOptions } from "./execution-model-options";
import { afterJob } from "./background";
import { databaseCommitScope } from "./db/commit-effects";
import { singleFlight } from "./single-flight";
import { abortable } from "@mikka/protocol/web-url-policy";
import { safeErrorAttributes } from "@mikka/protocol/tracing";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";

export interface ExecutionSettingsScope {
  ownerId: string;
  workspaceId: string;
}
/** Callers obtain scope from the session and current workspace, never from input. */
type CatalogueRequirements = { codexPriority?: true; deferOptional?: true };
type DiscoverModels = (ownerId: string, connectionId: string, signal?: AbortSignal) => Promise<SubscriptionCatalogueModel[]>;

export class ExecutionSettings {
  constructor(readonly pool: Pool) {}
  /** False once the owner left or was suspended and the bot was archived (§8.3), or when it is not theirs. */
  async botActive(scope: ExecutionSettingsScope, botId: string) {
    const [active] = await drizzle(this.pool).select({ id: bots.id }).from(bots).where(and(
      eq(bots.id, botId), eq(bots.ownerId, scope.ownerId), eq(bots.workspaceId, scope.workspaceId), isNull(bots.archivedAt),
    ));
    return Boolean(active);
  }
  /** Execution resolves its saved binding independently of the deduplicated catalogue. */
  async botBinding(scope: ExecutionSettingsScope, bindingId: string) {
    return executionBinding(this.pool, scope, bindingId);
  }
  /** A bot chat's subscription options: `botModels` on a route that answers chats for its owner (`subscriptionRouteReady`). */
  async chatModels(scope: ExecutionSettingsScope, query: Pick<PoolClient, "query"> = this.pool, rows?: Awaited<ReturnType<ExecutionSettings["botModels"]>>) {
    return chatReady(rows ?? await this.botModels(scope, query));
  }
  /** A saved chat choice, while its route answers chats. */
  async chatBinding(scope: ExecutionSettingsScope, bindingId: string) {
    const row = await this.botBinding(scope, bindingId);
    return row && (await chatReady([row])).length ? row : undefined;
  }
  /** One option per model/account. Binding lookups remain independent of this presentation deduplication. */
  async botModels(
    scope: ExecutionSettingsScope,
    query: Pick<PoolClient, "query"> = this.pool,
  ) {
    return executionModelOptions(query, scope);
  }
  /** Missing models are refreshed for every consumer; menu/settings reads may also request optional Fast metadata. */
  async connectedSubscriptions(ownerId: string, missingOnly = false, requirements: CatalogueRequirements = {}): Promise<string[]> {
    return (await this.catalogueCandidates(ownerId, missingOnly, requirements)).map(row => row.id);
  }
  private async catalogueCandidates(ownerId: string, missingOnly: boolean, requirements: CatalogueRequirements) {
    return (await this.pool.query<{ id: string; epoch: string; missing: boolean }>(
      `SELECT id::text AS id,epoch::text AS epoch,"modelCatalog"->>'revision' IS DISTINCT FROM epoch::text AS missing
       FROM byos_connections WHERE "ownerId"=$1 AND state='connected' AND paused=false AND "removedAt" IS NULL
       AND ($2::boolean=false OR "modelCatalog"->>'revision' IS DISTINCT FROM epoch::text
         OR ($3::boolean AND provider='codex' AND "modelCatalog"->>'priorityVersion' IS DISTINCT FROM '1')) ORDER BY id`,
      [ownerId, missingOnly, requirements.codexPriority === true])).rows;
  }
  /**
   * A subscription's models reach the menu, 优先使用的模型 and dispatch only through its catalogue.
   * Each connected subscription with none for its current revision asks its account once; one that
   * does not answer in time is cancelled and asked again on the next read. Valid
   * models need not wait for optional metadata; the menu owns that bounded after job.
   */
  async ensureCatalogues(scope: ExecutionSettingsScope, timeoutMs = 8000, discover?: DiscoverModels, requirements: CatalogueRequirements = {}): Promise<boolean> {
    const candidates = await this.catalogueCandidates(scope.ownerId, true, requirements);
    const deferred = requirements.deferOptional ? candidates.filter(row => !row.missing) : [];
    trace.getActiveSpan()?.setAttributes({
      'mikka.catalogue.cache': candidates.some(row => row.missing) ? 'miss' : candidates.length ? 'optional_metadata' : 'hit',
      'mikka.catalogue.refresh_candidates': candidates.length,
      'mikka.catalogue.deferred': deferred.length,
    });
    if (deferred.length) {
      afterJob('after:subscription-catalogue', async () => {
        // Recheck current ownership/state/revision in the owned background
        // context; another request may already have completed the upgrade.
        if (await this.ensureCatalogues(scope, timeoutMs, discover, { codexPriority: true })) {
          await (await import('./live/lists')).ownerSettingsChanged(this.pool, scope.ownerId);
        }
      });
    }
    const results = await Promise.all(candidates.filter(row => !requirements.deferOptional || row.missing).map(connection =>
      singleFlight(['subscription-catalogue', scope.ownerId, scope.workspaceId, connection.id, connection.epoch, timeoutMs], async () => {
        try {
          await this.refreshSubscriptionCatalogue(scope.ownerId, connection.id, discover, AbortSignal.timeout(timeoutMs));
          return true;
        } catch (error: unknown) {
          // The reason only, never the provider response or its credential.
          const safe = safeErrorAttributes(error instanceof ActionFailureError && error.cause ? error.cause : error);
          console.warn(JSON.stringify({ level: 'warn', msg: 'subscription_catalogue_failed', code: safe['mikka.error.code'] ?? safe['error.type'] ?? 'unknown' }));
          return false;
        }
      }, databaseCommitScope(this.pool))));
    // The flight shares no menu/credential projection. Each caller reads its
    // own authorized view after this barrier in its own request context.
    return results.some(Boolean);
  }
  async refreshBotModels(scope: ExecutionSettingsScope, connectionId: string, discover?: DiscoverModels, signal?: AbortSignal) {
    const discovered = new Set(await this.refreshSubscriptionCatalogue(scope.ownerId, connectionId, discover, signal));
    return (await this.botModels(scope)).filter(row => row.connectionId === connectionId && discovered.has(row.modelId));
  }
  /** Return the account's distinct IDs in reported order. Each caller reads its own workspace-authorized options. */
  async refreshSubscriptionCatalogue(ownerId: string, connectionId: string, discover?: DiscoverModels, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!z.uuid().safeParse(connectionId).success) throw new ActionFailureError("executionAccountUnavailable");
    const connection = (await this.pool.query(
      `SELECT epoch,provider,"workspaceId" FROM byos_connections WHERE id=$1 AND "ownerId"=$2 AND state='connected' AND paused=false AND "removedAt" IS NULL`,
      [connectionId, ownerId])).rows[0];
    if (!connection) throw new ActionFailureError("executionAccountUnavailable");
    let models: SubscriptionCatalogueModel[];
    try {
      models = await trace.getTracer('mikka.subscription').startActiveSpan('subscription.models', {
        kind: SpanKind.CLIENT, attributes: { 'mikka.catalogue.provider': connection.provider === 'codex' ? 'codex' : 'claude', 'mikka.catalogue.refresh_count': 1 },
      }, async span => {
        try {
          const readModels = async () => discover ? discover(ownerId, connectionId, signal)
            : (await import("./subscription-runtime")).subscriptionRuntime().models(ownerId, connectionId, signal);
          return signal ? await abortable(readModels, signal) : await readModels();
        } catch (error) {
          span.setAttributes(safeErrorAttributes(error));
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw error;
        } finally { span.end(); }
      });
    } catch (error) { throw new ActionFailureError("executionAccountUnavailable", undefined, undefined, { cause: error }); }
    signal?.throwIfAborted();
    const unique = [...new Map(models.map(model => [model.id, model])).values()];
    const modelIds = unique.map(model => model.id);
    const route = connection.provider === 'codex' ? 'codex_cpa' : 'claude_cpa';
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      signal?.throwIfAborted();
      const { rows: [current] } = await client.query<{ modelSettings: ModelSettings | null }>(
        `SELECT "modelSettings" FROM byos_connections WHERE id=$1 AND "ownerId"=$2 AND epoch=$3 AND state='connected' AND paused=false AND "removedAt" IS NULL FOR UPDATE`,
        [connectionId, ownerId, connection.epoch]);
      if (!current) throw new ActionFailureError("executionAccountUnavailable");
      signal?.throwIfAborted();
      // Bindings keep the account's workspace, even when refreshed from another workspace.
      const bindingIds = modelIds.map(modelId => {
        if (!subscriptionModelId.safeParse(modelId).success) throw new ActionFailureError("executionModelUnknown");
        return stableIdentity(JSON.stringify([ownerId, connectionId, connection.epoch, modelId])).id;
      });
      await client.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
        SELECT id,$3,$4,id::text,$5,$6,$7,model FROM unnest($1::uuid[],$2::text[]) AS binding(id,model)
        ON CONFLICT (id) DO NOTHING`, [bindingIds, modelIds, ownerId, connection.workspaceId, connectionId, connection.epoch, route]);
      const codexUltrafast = connection.provider === 'codex'
        ? Object.fromEntries(unique.filter(model => typeof model.ultrafastSupported === 'boolean').map(model => [model.id, model.ultrafastSupported]))
        : null;
      const claudeFast = connection.provider === 'claude'
        ? Object.fromEntries(unique.filter(model => typeof model.fastSupported === 'boolean').map(model => [model.id, model.fastSupported]))
        : null;
      const webSearchSupport = Object.fromEntries(unique.filter(model => typeof model.webSearchSupported === 'boolean').map(model => [model.id, model.webSearchSupported]));
      const catalogPayload = {
        revision: String(connection.epoch),
        models: modelIds,
        webSearchVersion: 1,
        ...(connection.provider === 'codex' ? {
          priorityVersion: 1,
          prioritySupport: Object.fromEntries(unique.filter(model => typeof model.prioritySupported === 'boolean').map(model => [model.id, model.prioritySupported])),
          ...(codexUltrafast && Object.keys(codexUltrafast).length ? { ultrafastSupport: codexUltrafast } : {}),
        } : {}),
        ...(claudeFast && Object.keys(claudeFast).length ? { fastSupport: claudeFast } : {}),
        ...(Object.keys(webSearchSupport).length ? { webSearchSupport } : {}),
        // Each model's reasoning levels as the account's catalogue lists them (lib/model-capabilities.ts reads them).
        ...(unique.some(model => model.efforts) ? { effortSupport: Object.fromEntries(unique.filter(model => model.efforts).map(model => [model.id, model.efforts])) } : {}),
        ...(unique.some(model => model.defaultEffort) ? { defaultEffort: Object.fromEntries(unique.filter(model => model.defaultEffort).map(model => [model.id, model.defaultEffort])) } : {}),
        // The seat's Daybreak access: each model's tiers its catalogue offers (Capy's per-seat `DaybreakAccess`).
        ...(unique.some(model => model.daybreak?.length) ? { daybreakSupport: Object.fromEntries(unique.filter(model => model.daybreak?.length).map(model => [model.id, model.daybreak])) } : {}),
      };
      signal?.throwIfAborted();
      const settings = reconcileSubscriptionModels(modelIds, current.modelSettings);
      await client.query(`UPDATE byos_connections SET "modelCatalog"=$2::jsonb,"modelSettings"=$3::jsonb WHERE id=$1`,
        [connectionId, JSON.stringify(catalogPayload), JSON.stringify({ ...settings, refreshedAt: new Date().toISOString() })]);
      signal?.throwIfAborted();
      await client.query('COMMIT');
    } catch(error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    return modelIds;
  }
  async setBotModel(
    scope: ExecutionSettingsScope,
    botId: string | null,
    bindingId: string | null,
  ) {
    if (botId !== null && (!z.uuid().safeParse(botId).success || !await this.botActive(scope, botId)))
      throw new ActionFailureError("botNotFound");
    const key = botId ?? "coordinator";
    // A model run on Mikka 额度 (decision 2026-11-15-1900): `credits:<vendor/model>`, no binding or key behind it.
    const credits = parseCreditsOption(bindingId ?? "");
    if (credits) {
      const model = (await hostedModels(this.pool, scope.ownerId)).find(entry => entry.id === credits);
      if (!model) throw new ActionFailureError("executionModelUnknown");
      await this.pool.query(
        `INSERT INTO bot_model_choices AS c ("ownerId","workspaceId","botKey","creditsModel") VALUES ($1,$2,$3,$4)
         ON CONFLICT ("ownerId","workspaceId","botKey") DO UPDATE SET
           "bindingId"=NULL,"apiKeyId"=NULL,"apiKeyModel"=NULL,"creditsModel"=EXCLUDED."creditsModel",pro=false,daybreak=false
         WHERE c."creditsModel" IS DISTINCT FROM EXCLUDED."creditsModel" OR (c.pro AND NOT $5)`,
        [scope.ownerId, scope.workspaceId, key, credits, creditsCapabilities(model).pro === true],
      );
      return;
    }
    if (bindingId === null || bindingId === "auto")
      throw new ActionFailureError("executionAutoNotAllowed");
    if (!z.uuid().safeParse(bindingId).success)
      throw new ActionFailureError("executionModelUnknown");
    bindingId = await this.bindingForBot(scope, botId, bindingId, "save");
    // Daybreak follows the same account and model across Bot binding rotations.
    await this.pool.query(
      `INSERT INTO bot_model_choices AS c ("ownerId","workspaceId","botKey","bindingId") VALUES ($1,$2,$3,$4)
       ON CONFLICT ("ownerId","workspaceId","botKey") DO UPDATE SET
         "bindingId"=EXCLUDED."bindingId","apiKeyId"=NULL,"apiKeyModel"=NULL,"creditsModel"=NULL,
         pro=false,daybreak=c.daybreak AND EXISTS (SELECT 1
           FROM byos_bindings prior JOIN byos_bindings picked USING ("ownerId","connectionId","modelId")
           WHERE prior.id=c."bindingId" AND picked.id=EXCLUDED."bindingId" AND picked."ownerId"=$1)
       WHERE c."bindingId" IS DISTINCT FROM EXCLUDED."bindingId" OR c.pro`,
      [scope.ownerId, scope.workspaceId, key, bindingId],
    );
  }
  /** Clone only the owner's connected account reference, never a credential. The clone belongs to
   * the run's workspace, so membership, admission and the admin switch are checked there. */
  async bindingForBot(
    scope: ExecutionSettingsScope,
    botId: string | null,
    bindingId: string,
    purpose: "save" | "run" = "run",
  ): Promise<string> {
    const source = await this.botBinding(scope, bindingId);
    if (!source) {
      if (purpose === "save") throw new ActionFailureError("executionModelUnknown");
      const { SubscriptionRefusal } = await import("@mikka/protocol/subscription");
      throw new SubscriptionRefusal("account_unavailable");
    }
    if (source.workspaceId === scope.workspaceId && (botId === null || source.consumerId === botId)) return bindingId;
    const { id } = stableIdentity(
      JSON.stringify([scope.ownerId, scope.workspaceId, botId ?? "coordinator", bindingId]),
    );
    const result = await this.pool.query(
      `INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
      SELECT $1,b."ownerId",$4::text,$6::text,b."connectionId",b."connectionRevision",b.route,b."modelId" FROM byos_bindings b
      JOIN byos_connections c ON c.id=b."connectionId" AND c."ownerId"=b."ownerId" AND c.epoch=b."connectionRevision" AND c.state='connected' AND c.paused=false
      WHERE b.id=$5 AND b."ownerId"=$3
      AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM bots bot WHERE bot.id=$2::uuid AND bot."ownerId"=$3 AND bot."workspaceId"=$4::uuid))
      ON CONFLICT (id) DO UPDATE SET id=EXCLUDED.id RETURNING id`,
      [id, botId, scope.ownerId, scope.workspaceId, bindingId, botId ?? id],
    );
    if (!result.rows[0]) throw new ActionFailureError("executionModelUnknown");
    return result.rows[0].id;
  }
}

/** Bot scope is exact. Work with no bot of its own (the Coordinator's triage,
 * memory extraction) runs and bills in the owner's first active workspace, as
 * before: it is charged where it happens, never moved to a new personal
 * workspace (decision 2026-10-31-2225). */
export async function executionWorkspace(
  ownerId: string,
  botId: string | null,
): Promise<string> {
  const { pool } = await import("./db");
  if (botId) {
    const bot = (
      await pool.query(
        // An archived bot (its owner left or was suspended) runs nothing until an admin takes it over (§8.3).
        'SELECT "workspaceId" FROM bots WHERE id=$1 AND "ownerId"=$2 AND "archivedAt" IS NULL',
        [botId, ownerId],
      )
    ).rows[0];
    if (!bot) throw new ActionFailureError("botNotFound");
    await (
      await import("./subscription-runtime")
    ).authorizeSubscriptionWorkspace(ownerId, bot.workspaceId);
    return bot.workspaceId;
  }
  const { workspaceDb } = await import("./workspace-db");
  const { workspaceMembers, workspaces } =
    await import("./db/workspace-schema");
  const { and, eq, asc } = await import("drizzle-orm");
  const [workspace] = await workspaceDb
    .select({ id: workspaces.id })
    .from(workspaces)
    .innerJoin(
      workspaceMembers,
      eq(workspaceMembers.workspaceId, workspaces.id),
    )
    .where(
      and(
        eq(workspaceMembers.userId, ownerId),
        eq(workspaceMembers.status, "active"),
      ),
    )
    .orderBy(asc(workspaces.createdAt))
    .limit(1);
  if (!workspace) throw new ActionFailureError("workspaceAccessDenied");
  return workspace.id;
}

/** The rows whose route answers bot chats for the subscription's owner; one check per owner and route. */
async function chatReady<T extends { route: string; ownerId: string }>(rows: T[]): Promise<T[]> {
  const ready = new Map<string, Promise<boolean>>();
  const check = (row: T) => {
    const key = `${row.ownerId}|${row.route}`;
    if (!ready.has(key)) ready.set(key, subscriptionRouteReady(row.route, row.ownerId));
    return ready.get(key)!;
  };
  const answers = await Promise.all(rows.map(check));
  return rows.filter((_, index) => answers[index]);
}

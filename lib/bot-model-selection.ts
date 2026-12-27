import "server-only";
import { z } from "zod";
import { pool } from "./db";
import { ActionFailureError } from "./action-error";
import { apiKeyCapabilities, creditsCapabilities, subscriptionCapabilityReader } from "./model-capabilities-server";
import { cyberAccessProgram, type ModelCapabilities } from "./model-capabilities";
import { ExecutionSettings, executionWorkspace } from "./execution-settings";
import { botModelPreference, resolveBotModelChoice } from "./bot-model-choice";
import { MODEL_ROUTING_EFFORTS, MODEL_SERVICE_TIERS, type ModelRoutingEffort } from "./model-routing";
import {
  freezeHostedModelSelection,
  hostedApiKeySnapshotSchema,
  type HostedModelDependencies,
  type HostedModelScope,
  type HostedRuntimeSnapshot,
} from "./subscription-model-snapshot";

/** Runs inside the first reservation callback; replays keep their frozen choice. */
export async function freezeBotModel(
  scope: HostedModelScope,
  dependencies: HostedModelDependencies,
): Promise<HostedRuntimeSnapshot> {
  const workspaceId = scope.workspaceId ?? (await executionWorkspace(scope.ownerId, scope.botId));
  const botId = scope.botId ?? await (await import("./coordinator/coordinator-bot")).chatBotId(scope.ownerId, null, workspaceId, { backfill: false });
  const { snapshot, fellBack, capabilities: selected, chat } = await freezeBotModelChoice({ ...scope, botId, workspaceId }, dependencies);
  const { rows: [orderRow] } = await pool.query<{ effort: string | null; tier: string | null }>(
    `SELECT to_jsonb(model_order_settings)->>'defaultEffort' AS effort,
            to_jsonb(model_order_settings)->>'defaultServiceTier' AS tier
     FROM model_order_settings WHERE "ownerId"=$1 AND "workspaceId"=$2`,
    [scope.ownerId, workspaceId],
  );
  const workspaceEffort = MODEL_ROUTING_EFFORTS.find(item => item === orderRow?.effort);
  const effort: ModelRoutingEffort | undefined = chat.effort ?? (workspaceEffort && workspaceEffort !== "medium" ? workspaceEffort : undefined);
  // The chat's own speed (bot_model_choices.serviceTier) comes before the workspace's default.
  const savedTier = chat.serviceTier ?? MODEL_SERVICE_TIERS.find(item => item === orderRow?.tier);
  const allowDaybreak = !fellBack && chat.modes.daybreak;
  let capabilities = selected;
  const seat = snapshot.modelSelection;
  if (seat?.type === "subscription" && (effort || allowDaybreak || (savedTier && savedTier !== "standard"))) {
    const subscription = await subscriptionCapabilityReader(pool, [seat.connectionId]);
    capabilities = subscription(seat.connectionId, seat.route === "claude_cpa" ? "claude" : "codex", seat.modelId);
  }
  const serviceTier = savedTier && savedTier !== "standard" && !capabilities?.speedModes.includes(savedTier)
    ? "standard" : savedTier;
  return {
    ...snapshot,
    ...(!chat.modes.pro && effort && capabilities?.efforts.includes(effort) ? { effort } : {}),
    ...(chat.modes.pro ? { pro: true as const } : serviceTier ? { serviceTier } : {}),
    ...(allowDaybreak && capabilities?.daybreak ? { cyberAccessProgram: cyberAccessProgram(capabilities.daybreak) } : {}),
  };
}

async function freezeBotModelChoice(
  scope: HostedModelScope & { botId: string; workspaceId: string },
  dependencies: HostedModelDependencies,
): Promise<{ snapshot: HostedRuntimeSnapshot; fellBack: boolean; capabilities?: ModelCapabilities; chat: Awaited<ReturnType<typeof botModelPreference>>["chat"] }> {
  const { workspaceId } = scope;
  const settings = new ExecutionSettings(pool);
  // An archived bot (its owner left or was suspended) runs nothing until an admin takes it over (§8.3).
  if (scope.botId && !(await settings.botActive(scope.ownerId, scope.botId)))
    throw new ActionFailureError("botNotFound");
  const settingsScope = { ownerId: scope.ownerId, workspaceId };
  const { chat, key, selected: saved } = await botModelPreference(pool, settingsScope, scope.botId);
  // Only an empty preference needs the first subscription binding created.
  const selected = key ? undefined : saved ?? await settings.botModel(settingsScope, scope.botId);
  // A member's saved choice can still name an owner's subscription binding
  // (borrowed before owner-only, decision 2026-11-17): refuse the run as
  // theirs-not-yours, not an unselected model — menus keep their fallback
  // (issue #3057).
  if (selected && z.uuid().safeParse(selected).success
    && await settings.bindingHeldElsewhere(settingsScope, selected)) {
    const { SubscriptionRefusal } = await import("@mikka/protocol/subscription");
    throw new SubscriptionRefusal("account_unavailable");
  }
  const choice = await resolveBotModelChoice(pool, settings, settingsScope, scope.botId,
    { selected, key, chat });
  const fellBack = Boolean(choice.fallback);
  if (choice.kind === "hosted") return { snapshot: { harness: "ai_sdk", model: choice.model.id }, fellBack, chat, capabilities: creditsCapabilities(choice.model) };
  // Nothing chosen and nothing to fall back to: the chat asks for a model first (decision 2026-11-15-1900).
  if (choice.kind === "none") throw new ActionFailureError("executionModelUnknown");
  if (choice.kind === "apiKey")
    return {
      fellBack, chat, capabilities: apiKeyCapabilities(choice.key, choice.model),
      snapshot: {
        harness: "ai_sdk",
        model: choice.model,
        modelSelection: hostedApiKeySnapshotSchema.parse({
          consumerId: scope.botId,
          type: "api_key", keyId: choice.key.id, ownerId: scope.ownerId, workspaceId, modelId: choice.model,
          ...(choice.fallback === "points" ? { afterPoints: true } : {}),
          ...(choice.quota ? { afterQuota: {
            subscription: choice.quota.subscription === "codex" ? "codex" : "claude",
            plan: choice.quota.plan,
            keyProvider: choice.key.provider,
            keyName: choice.key.name,
          } } : {}),
        }),
      },
    };
  const bindingId = await settings.bindingForBot(settingsScope, scope.botId, choice.binding.bindingId);
  const frozen = await freezeHostedModelSelection(
    { ...scope, workspaceId },
    { harness: "ai_sdk", model: null },
    { type: "subscription", bindingId },
    dependencies,
  );
  return {
    fellBack, chat,
    snapshot: choice.fallback === "points" && frozen.modelSelection
      ? { ...frozen, modelSelection: { ...frozen.modelSelection, afterPoints: true } }
      : frozen,
  };
}

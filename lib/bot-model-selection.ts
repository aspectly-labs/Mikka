import "server-only";
import { pool } from "./db";
import { ActionFailureError } from "./action-error";
import { apiKeyCapabilities, creditsCapabilities, subscriptionCapabilityReader } from "./model-capabilities-server";
import { cyberAccessProgram, type ModelCapabilities } from "./model-capabilities";
import { ExecutionSettings, executionWorkspace } from "./execution-settings";
import { reserveBotModelChoice, reserveTurnModelChoice, type TurnModelPreference } from "./bot-model-choice";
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
  pick?: TurnModelPreference,
): Promise<HostedRuntimeSnapshot> {
  const workspaceId = scope.workspaceId ?? (await executionWorkspace(scope.ownerId, scope.botId));
  const botId = scope.botId ?? await (await import("./coordinator/coordinator-bot")).chatBotId(scope.ownerId, null, workspaceId, { backfill: false });
  const { snapshot, fellBack, capabilities: selected, chat } = await freezeBotModelChoice({ ...scope, botId, workspaceId }, dependencies, pick);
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
  if (pick?.effort && !capabilities?.efforts.includes(pick.effort)) throw new ActionFailureError("threadModelUnavailable");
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
  pick?: TurnModelPreference,
): Promise<{ snapshot: HostedRuntimeSnapshot; fellBack: boolean; capabilities?: ModelCapabilities; chat: Awaited<ReturnType<typeof reserveBotModelChoice>>["chat"] }> {
  const { workspaceId } = scope;
  const settings = new ExecutionSettings(pool);
  const { choice, chat } = pick ? await reserveTurnModelChoice(settings, scope, pick) : await reserveBotModelChoice(settings, scope);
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
  const bindingId = await settings.bindingForBot(scope, scope.botId, choice.binding.bindingId);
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

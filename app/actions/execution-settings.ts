"use server";
import { clearInactiveDeviceChoice } from "@/lib/tenant-data/device-turns";
import { deviceModelMenu, type ForemanHost } from "@/lib/threads/device-models";
import { headers } from "@/lib/server-runtime/headers";
import { auth } from "@/lib/auth";
import { ActionFailureError, runAction } from "@/lib/action-error";
import type { ActionResult } from "@/lib/action-result";
import { chatModelOptionsSchema } from "@/lib/model-picker-options";
import type { ModelModes } from "@/lib/model-capabilities";
import type { BotModelMenu } from "@/lib/bot-model-menu-view";
import { loadWorkspaceContext } from "@/lib/workspace-access";
import { pool } from "@/lib/db";
import { ExecutionSettings } from "@/lib/execution-settings";
import { botModelMenu, botModelScope, chooseBotModel as chooseBotModelFor, refreshBotModelMenu, setPreferredRoute, setChatModelSettings } from "@/lib/bot-model-menu";
import { z } from "zod";
import { chatBotId } from "@/lib/coordinator/coordinator-bot";
async function context(workspaceId?: string) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) throw new ActionFailureError("authRequired");
  const workspace = await loadWorkspaceContext(workspaceId, session.user);
  return { ownerId: session.user.id, workspaceId: workspace.workspace.id };
}
export async function listBotModels() {
  return new ExecutionSettings(pool).botModels(await context());
}
/** The chat's bot (no bot named: the person's Coordinator, an ordinary bot row) and the scope its picker reads and saves in. */
async function chatScope(chatBot: string | null, workspaceId?: string) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) throw new ActionFailureError("authRequired");
  if (chatBot !== null && !z.uuid().safeParse(chatBot).success) throw new ActionFailureError("botNotFound");
  // No bot named: the Coordinator of the workspace the person has open.
  const botId = chatBot ?? await chatBotId(session.user.id, null, (await loadWorkspaceContext(workspaceId, session.user)).workspace.id);
  return { botId, scope: await botModelScope(session.user.id, botId, workspaceId) };
}
/** The composer's model menu for a bot, or the Coordinator (`null`). */
export async function getBotModelMenu(chatBot: string | null, workspaceId?: string, threadId?: string) {
  const { botId, scope } = await chatScope(chatBot, workspaceId);
  let host: ForemanHost | undefined;
  if (threadId !== undefined) {
    if (!chatBot || !workspaceId || !z.uuid().safeParse(threadId).success) throw new ActionFailureError("runNotFound");
    const { threadForemanHost } = await import("@/lib/threads/foreman-intake");
    host = await threadForemanHost(scope, botId, threadId);
  }
  const local = await deviceModelMenu(scope, botId, { host });
  if (local && (host || local.groups.length)) return local;
  const settings = new ExecutionSettings(pool);
  if (local) return { ...await botModelMenu(pool, settings, scope, botId), current: local.current, chat: undefined };
  // A valid catalogue is immediately usable; optional Fast metadata refreshes in the owned after queue.
  await settings.ensureCatalogues(scope, undefined, undefined, { codexPriority: true, deferOptional: true });
  return botModelMenu(pool, settings, scope, botId);
}
/** 刷新模型列表: re-reads what this person can use here, after asking each subscription for its models. */
export async function refreshBotModelMenuAction(chatBot: string | null) {
  const { botId, scope } = await chatScope(chatBot);
  const local = await deviceModelMenu(scope, botId);
  if (local?.groups.length) return local;
  const menu = await refreshBotModelMenu(pool, new ExecutionSettings(pool), scope, botId);
  return local ? { ...menu, current: local.current, chat: undefined } : menu;
}
/**
 * Saves the composer's pick for the bot's next runs; a run already going keeps its model.
 * An API key model (`apikey:<keyId>:<model>`, C22) is saved as that key's choice.
 * A pick that cannot be saved (the account went away, the bot is gone) is an expected
 * error, returned as `{ error }` rather than thrown, so the request does not answer 500.
 */
export async function chooseBotModel(chatBot: string | null, id: string): Promise<ActionResult<BotModelMenu>> {
  return runAction(async () => {
    const { botId, scope } = await chatScope(chatBot);
    if (typeof id !== "string" || !id) throw new ActionFailureError("threadModelUnavailable");
    const local = await deviceModelMenu(scope, botId, { save: id });
    if (local) return local;
    const menu = await chooseBotModelFor(pool, new ExecutionSettings(pool), scope, botId, id);
    if (menu.current.kind !== "none") await clearInactiveDeviceChoice(pool, scope, botId);
    return menu;
  });
}

/**
 * Saves the chat's reasoning level and/or serving speed beside its model (decision 2026-11-25-1700) and returns
 * the menu. A field left out keeps its value; null goes back to the default. The picker offers only what the
 * chosen model supports, and the next run checks it again against the model it freezes.
 */
export async function setChatModelOptions(chatBot: string | null, change: { effort?: string | null; serviceTier?: string | null; modes?: ModelModes }): Promise<ActionResult<BotModelMenu>> {
  return runAction(async () => {
    const parsed = chatModelOptionsSchema.safeParse(change);
    if (!parsed.success) throw new ActionFailureError("validationGeneric");
    const { botId, scope } = await chatScope(chatBot);
    const settings = new ExecutionSettings(pool);
    if (await deviceModelMenu(scope,botId)) throw new ActionFailureError("threadModelUnavailable");
    const menu = await botModelMenu(pool, settings, scope, botId);
    await setChatModelSettings(pool, scope, botId, parsed.data, menu.current.capabilities);
    return botModelMenu(pool, settings, scope, botId);
  });
}

/** Validate a preference chosen by the caller's picker without changing the account or chat. */
export async function setPreferredModelRoute(chatBot: string | null, modelKey: string, optionId: string): Promise<ActionResult<BotModelMenu>> {
  return runAction(async () => {
    const { botId, scope } = await chatScope(chatBot);
    return setPreferredRoute(pool, new ExecutionSettings(pool), scope, botId, modelKey, optionId);
  });
}

export async function refreshBotModels(connectionId: string, workspaceId?: string) {
  return new ExecutionSettings(pool).refreshBotModels(await context(workspaceId), connectionId);
}

/**
 * The person's subscriptions that hit their usage limit here and the threads each paused (#2938). Read again when the
 * live channel reports a thread-list change, which the pause itself pushes; owner only.
 */
export async function getUsageLimits(workspaceId?: string) {
  const { readUsageLimits } = await import("@/lib/usage-limits");
  const scope = await context(workspaceId);
  return readUsageLimits(pool, scope.ownerId, scope.workspaceId);
}

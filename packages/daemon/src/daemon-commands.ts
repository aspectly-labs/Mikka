// Server-pushed run control command dispatch (steer, stop, answer, pause_goal,
// mailbox_notice, compact, and follow-up messages), extracted from Daemon so
// main.ts stays focused on lifecycle and transport orchestration.
import { COMMANDS_MAX_SKIP, isTerminalRunState, type RunCommand } from "@mikka/protocol"

import { RunNotFoundError } from "./errors"
import type { Logger } from "./log"
import type { JournalEntry, RunJournal } from "./runs/journal"
import type { RunSupervisor } from "./runs/supervisor"

export interface DaemonCommandContext {
  journal: RunJournal
  supervisor: RunSupervisor
  log: Logger
  unacked: Set<string>
  refusedSteers: Set<string>
  stopping: Set<string>
  pausingGoals: Set<string>
  ended: Set<string>
  pendingCommandsForRun: Set<string>
}

async function applySteerCommand(
  ctx: DaemonCommandContext,
  entry: JournalEntry,
  command: Extract<RunCommand, { kind: "steer" }>,
) {
  const id = command.messageId
  const prior = entry.steerReceipts?.[id]
  if (prior === "accepted") {
    ctx.unacked.add(id)
    return
  }
  if (prior || isTerminalRunState(entry.state)) {
    ctx.refusedSteers.add(id)
    return
  }
  // Commit the attempt before the external call. The previous turn may
  // have ended while the daemon was disconnected. Never send it again.
  const record = (outcome: "starting" | "accepted" | "refused") =>
    ctx.journal.update(command.runId, {
      steerReceipts: { ...ctx.journal.get(command.runId)?.steerReceipts, [id]: outcome },
    })
  record("starting")
  try {
    await ctx.supervisor.send(command.runId, command.text, {
      mode: "steer",
      inputContext: command.inputContext,
    })
    record("accepted")
    ctx.unacked.add(id)
  } catch {
    record("refused")
    ctx.refusedSteers.add(id)
  }
}

function handleTerminalRunCommand(ctx: DaemonCommandContext, command: RunCommand) {
  ctx.pendingCommandsForRun.delete(command.runId)
  // The server cancelled a run this daemon had parked on a question:
  // nothing runs there, so its leftovers can go.
  if (command.kind === "stop") void ctx.supervisor.discardIfEmpty(command.runId, command.runId)
  ctx.ended.add(command.runId)
  // Only the latest matter: the server soon has their end too.
  for (const old of ctx.ended) {
    if (ctx.ended.size <= COMMANDS_MAX_SKIP / 2) break
    ctx.ended.delete(old)
  }
}

async function applyActiveRunCommand(
  ctx: DaemonCommandContext,
  entry: JournalEntry,
  command: Exclude<RunCommand, { kind: "steer" }>,
) {
  if (command.kind === "stop") {
    ctx.pendingCommandsForRun.delete(command.runId)
    if (ctx.stopping.has(command.runId)) return
    ctx.stopping.add(command.runId)
    ctx.log.info({ run_id: command.runId }, "stop requested; cancelling")
    void ctx.supervisor
      .cancel(command.runId)
      .catch((err: unknown) => ctx.log.warn({ run_id: command.runId, err }, "cancel failed"))
      .finally(() => ctx.stopping.delete(command.runId))
    return
  }
  const notePendingIfPreparing = () => {
    const latest = ctx.journal.get(command.runId)
    if (latest && !isTerminalRunState(latest.state) && !ctx.stopping.has(command.runId)) {
      ctx.pendingCommandsForRun.add(command.runId)
    }
  }
  if (command.kind === "answer") {
    if (!ctx.stopping.has(command.runId)) {
      if (entry.state === "preparing") notePendingIfPreparing()
      else ctx.supervisor.answer(command.runId, command.answer)
    }
    return
  }
  if (command.kind === "pause_goal") {
    if (ctx.stopping.has(command.runId) || ctx.pausingGoals.has(command.runId)) return
    ctx.pausingGoals.add(command.runId)
    void ctx.supervisor
      .pauseGoal(command.runId, command.goalId)
      .catch((error: unknown) => {
        if (error instanceof RunNotFoundError) notePendingIfPreparing()
        else ctx.log.warn({ run_id: command.runId, error: error instanceof Error ? error.name : "unknown" }, "Could not pause the Goal")
      })
      .finally(() => ctx.pausingGoals.delete(command.runId))
    return
  }
  if (command.kind === "mailbox_notice") {
    if (ctx.stopping.has(command.runId)) return
    const ids = command.messageIds.filter(id => !ctx.unacked.has(id))
    if (!ids.length) return
    try {
      await ctx.supervisor.notifyMailbox(command.runId, ids)
      for (const id of ids) ctx.unacked.add(id)
      ctx.log.info({ run_id: command.runId, count: ids.length }, "mailbox notice handed to the agent")
    } catch (error) {
      if (error instanceof RunNotFoundError) notePendingIfPreparing()
      else ctx.log.warn({ run_id: command.runId, err: error }, "could not notify the agent mailbox")
    }
    return
  }
  if (command.kind === "compact") {
    if (ctx.stopping.has(command.runId) || ctx.unacked.has(command.messageId)) return
    try {
      await ctx.supervisor.compact(command.runId, command.instructions)
      ctx.unacked.add(command.messageId)
      ctx.log.info({ run_id: command.runId, message_id: command.messageId }, "compact handed to the agent")
    } catch (error) {
      if (error instanceof RunNotFoundError) notePendingIfPreparing()
      else ctx.log.warn({ run_id: command.runId, err: error }, "could not compact the agent session")
    }
    return
  }
  if (ctx.unacked.has(command.messageId)) return
  try {
    const { inputContext, clientComposed, slashCommand } = command
    await ctx.supervisor.send(command.runId, command.text, { inputContext, clientComposed, slashCommand })
    ctx.unacked.add(command.messageId)
    ctx.log.info({ run_id: command.runId, message_id: command.messageId }, "message handed to the agent")
  } catch (error) {
    // No session yet (still preparing): retry once the native session opens.
    if (error instanceof RunNotFoundError) notePendingIfPreparing()
    else ctx.log.warn({ run_id: command.runId, err: error }, "could not hand the message to the agent")
  }
}

export async function applyRunCommands(ctx: DaemonCommandContext, commands: RunCommand[]): Promise<void> {
  for (const command of commands) {
    const entry = ctx.journal.get(command.runId)
    // Not a run of this daemon (yet), or one that already ended.
    if (!entry) continue
    if (command.kind === "steer") {
      await applySteerCommand(ctx, entry, command)
      continue
    }
    if (isTerminalRunState(entry.state)) {
      handleTerminalRunCommand(ctx, command)
      continue
    }
    await applyActiveRunCommand(ctx, entry, command)
  }
}

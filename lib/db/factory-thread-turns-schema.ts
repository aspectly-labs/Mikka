import { sql } from 'drizzle-orm'
import { check, index, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { agentRuns, bots, coordinatorEvents, devices, factoryAttempts, threads, users } from './schema.ts'

/** Persisted Foreman turns on a Thread, independent of whether a worker run was spawned. */
export const factoryThreadTurns = pgTable('factory_thread_turns', {
  attemptId: uuid('attempt_id').primaryKey().references(() => factoryAttempts.id, { onDelete: 'cascade' }),
  threadId: uuid('thread_id').notNull().references(() => threads.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').notNull(),
  botId: uuid('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
  environmentId: uuid('environment_id').notNull(),
  requestId: uuid('request_id').notNull(),
  requestHash: text('request_hash').notNull(),
  message: text('message').notNull(),
  settings: jsonb('settings').$type<Record<string, unknown>>().notNull(),
  runtime: jsonb('runtime').$type<Record<string, unknown>>().notNull(),
  sessionId: text('session_id'),
  outcome: text('outcome').$type<'answer' | 'question' | 'execution' | 'cancelled' | 'failed'>(),
  response: text('response'),
  failureCode: text('failure_code'),
  workerRunId: uuid('worker_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
  stopRequestedAt: timestamp('stop_requested_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  executionDeviceId: uuid('execution_device_id').references(() => devices.id),
  executionTokenId: uuid('execution_token_id'),
  homeEventId: uuid('home_event_id').references(() => coordinatorEvents.id, { onDelete: 'cascade' }),
}, table => [
  unique('factory_thread_turns_owner_id_request_id_key').on(table.ownerId, table.requestId),
  check('factory_thread_turns_outcome_check', sql`${table.outcome} = ANY (ARRAY['answer', 'question', 'execution', 'cancelled', 'failed'])`),
  check('factory_thread_turns_check', sql`(${table.outcome} IS NULL) = (${table.finishedAt} IS NULL)`),
  uniqueIndex('factory_thread_one_active_turn').on(table.threadId).where(sql`${table.outcome} IS NULL`),
  index('factory_thread_turn_history').on(table.threadId, table.createdAt.desc(), table.attemptId.desc()),
  index('device_foreman_queue').on(table.executionDeviceId, table.createdAt).where(sql`(${table.executionDeviceId} IS NOT NULL) AND (${table.outcome} IS NULL)`),
])

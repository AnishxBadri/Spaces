import {
  date,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { user } from './auth'
import { entity } from './entities'
import { apiToken } from './tokens'
import { tsvector } from './helpers'

/**
 * Tasks: the resurrection machinery for Parked deals, plus diligence chores.
 * - A plain table, deliberately not an entity kind — no backlinks or
 *   mentions. Cmd-K searches them as their own lane over `tsv`.
 * - due_date is nullable: a dateless task is legal, forced deadlines create
 *   fake urgency.
 */
export const task = pgTable(
  'task',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    content: text('content').notNull(),
    // Generated column — derived from content by Postgres, never written by
    // the app. Cmd-K's task lane reads it.
    tsv: tsvector('tsv'),
    dueDate: date('due_date'),
    assigneeId: text('assignee_id')
      .notNull()
      .references(() => user.id),
    doneAt: timestamp('done_at', { withTimezone: true }),
    createdBy: text('created_by')
      .notNull()
      .references(() => user.id),
    // The write-up an action item came from, while the note lives. A note's
    // hard delete nulls it: the task outlives the prose it was read from.
    sourceNoteId: uuid('source_note_id').references(() => entity.id, {
      onDelete: 'set null',
    }),
    // The API token an outside assistant wrote it through; null for a task
    // made in the app. Revoking keeps the token's row, so its name still
    // reads; only deleting its owner takes the row, and the task stays.
    viaTokenId: uuid('via_token_id').references(() => apiToken.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('task_assignee_open_idx')
      .on(t.assigneeId, t.dueDate)
      .where(sql`${t.doneAt} is null`),
  ],
)

/** Linked records — the task shows on each entity's rail. */
export const taskEntity = pgTable(
  'task_entity',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => task.id, { onDelete: 'cascade' }),
    entityId: uuid('entity_id')
      .notNull()
      .references(() => entity.id),
  },
  (t) => [
    uniqueIndex('task_entity_unique').on(t.taskId, t.entityId),
    index('task_entity_entity_idx').on(t.entityId),
  ],
)

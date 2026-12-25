/**
 * Columns shared by every table: a UUID text id and UTC creation and update times.
 *
 * Defaults are generated here, not by the database: the schema (created by the original Alembic
 * baseline) has no server-side defaults, and generating them in one place keeps every writer
 * consistent.
 */
import { randomUUID } from 'node:crypto';
import { timestamp, varchar } from 'drizzle-orm/pg-core';

export const utc = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });


export function baseColumns() {
  return {
    id: varchar('id', { length: 64 })
      .primaryKey()
      .$defaultFn(() => randomUUID()),
    createdAt: utc('created_at')
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: utc('updated_at')
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  };
}

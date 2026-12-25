/**
 * PostgreSQL access: a node-postgres pool wrapped by Drizzle.
 *
 * Every connection runs in UTC with a statement timeout, so a runaway query cannot hold a
 * connection (and the pool) indefinitely.
 */
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import pg from 'pg';
import * as schema from './schema/index.ts';

export type Schema = typeof schema;
export type Database = PgDatabase<PgQueryResultHKT, Schema>;

export interface DatabaseHandle {
  db: Database;
  /** Run raw SQL text (several statements allowed); used by the migration runner. */
  exec(statements: string): Promise<void>;
  /** Rows of one raw statement without parameters; used by the migration runner. */
  query<T>(statement: string): Promise<T[]>;
  /** A connection reserved for the callback (advisory locks are per connection). */
  withConnection<T>(work: (exec: (statements: string) => Promise<void>) => Promise<T>): Promise<T>;
  ping(): Promise<number>;
  close(): Promise<void>;
}

export interface DatabaseOptions {
  url: string;
  poolSize: number;
  statementTimeoutMs: number;
  applicationName?: string;
}

/** Accept postgres:// and postgresql+psycopg2:// (older .env files) as well as postgresql://. */
export function normaliseUrl(url: string): string {
  return url.replace(/^postgres(?:ql)?(?:\+\w+)?:\/\//u, 'postgresql://');
}


export function createDatabase(options: DatabaseOptions): DatabaseHandle {
  const pool = new pg.Pool({
    connectionString: normaliseUrl(options.url),
    max: options.poolSize,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: options.statementTimeoutMs,
    application_name: options.applicationName ?? 'mipaas-api',
    options: '-c timezone=UTC',
  });
  const db = drizzle(pool, { schema }) as unknown as Database;

  return {
    db,
    async exec(statements) {
      await pool.query(statements);
    },
    async query<T>(statement: string) {
      const result = await pool.query(statement);
      return result.rows as T[];
    },
    async withConnection(work) {
      const client = await pool.connect();
      try {
        return await work(async (statements) => {
          await client.query(statements);
        });
      } finally {
        client.release();
      }
    },
    async ping() {
      const started = performance.now();
      await db.execute(sql`select 1`);
      return Math.round((performance.now() - started) * 100) / 100;
    },
    close: () => pool.end(),
  };
}

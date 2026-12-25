/**
 * Schema migrations: plain SQL files in apps/server/migrations, applied in name order, each in its
 * own transaction, and recorded in `schema_migrations`.
 *
 * A session-level advisory lock serialises runners, so several API replicas starting at once (or
 * a migrate job racing a deploy) never apply the same file twice. The baseline is written with
 * IF NOT EXISTS throughout, so it is a no-op on databases created by the earlier Alembic history.
 */
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'migrations');
const LOCK_ID = 726_431_190;

export interface MigrationTarget {
  withConnection<T>(work: (exec: (statements: string) => Promise<void>) => Promise<T>): Promise<T>;
  query<T>(statement: string): Promise<T[]>;
}

export interface MigrationResult {
  applied: string[];
  skipped: number;
}

async function migrationFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir);
  return names.filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/u.test(name)).sort();
}


export async function migrate(target: MigrationTarget, dir = MIGRATIONS_DIR): Promise<MigrationResult> {
  const files = await migrationFiles(dir);
  return target.withConnection(async (exec) => {
    await exec(`SELECT pg_advisory_lock(${LOCK_ID})`);
    try {
      await exec(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version varchar(100) PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const done = new Set(
        (await target.query<{ version: string }>('SELECT version FROM schema_migrations')).map(
          (row) => row.version,
        ),
      );
      const applied: string[] = [];
      for (const file of files) {
        if (done.has(file)) {
          continue;
        }
        const statements = await readFile(resolve(dir, file), 'utf8');
        await exec(
          `BEGIN;\n${statements}\nINSERT INTO schema_migrations (version) VALUES ('${file.replaceAll("'", "''")}');\nCOMMIT;`,
        );
        applied.push(file);
      }
      return { applied, skipped: files.length - applied.length };
    } catch (error) {
      await exec('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await exec(`SELECT pg_advisory_unlock(${LOCK_ID})`);
    }
  });
}

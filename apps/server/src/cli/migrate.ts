/**
 * Apply pending schema migrations (apps/server/migrations) and exit.
 *
 *   npm run migrate                 development (.env)
 *   node dist/cli/migrate.js        release step in the container (infra/deploy, service `migrate`)
 */
import { loadConfig } from '../config/env.ts';
import { createDatabase } from '../db/client.ts';
import { migrate } from '../db/migrate.ts';

const config = loadConfig();
const database = createDatabase({
  url: config.DATABASE_URL,
  poolSize: 2,
  statementTimeoutMs: 600_000,
  applicationName: 'mipaas-migrate',
});

try {
  const result = await migrate(database);
  console.log(
    result.applied.length > 0
      ? `Applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`
      : `Schema is up to date (${result.skipped} migration(s) already applied).`,
  );
} catch (error) {
  console.error('Migration failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await database.close();
}

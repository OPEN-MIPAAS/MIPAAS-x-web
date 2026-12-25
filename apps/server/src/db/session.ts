/**
 * Units of work.
 *
 * A request that changes data runs inside one transaction. Side effects that must only happen
 * once the change is saved (queueing an e-mail, publishing a record event) are registered with
 * `afterCommit` and run after COMMIT; a rollback drops them. This mirrors the SQLAlchemy
 * `after_commit` listeners the Python API used, without hidden global state.
 */
import type { FastifyBaseLogger } from 'fastify';
import type { Database } from './client.ts';

type Task = () => unknown;

export interface Session {
  readonly db: Database;
  afterCommit(task: Task): void;
}

async function runTasks(tasks: Task[], log: Pick<FastifyBaseLogger, 'warn'>): Promise<void> {
  for (const task of tasks) {
    try {
      await task();
    } catch (error) {
      // The data is already saved: a failed side effect is logged, never turned into an error response.
      log.warn({ err: error }, 'after_commit_task_failed');
    }
  }
}


export async function inTransaction<T>(
  db: Database,
  log: Pick<FastifyBaseLogger, 'warn'>,
  work: (session: Session) => Promise<T>,
): Promise<T> {
  const tasks: Task[] = [];
  const result = await db.transaction(async (tx) =>
    work({
      db: tx,
      afterCommit: (task) => {
        tasks.push(task);
      },
    }),
  );
  await runTasks(tasks, log);
  return result;
}


/** A session for reads outside a transaction (no afterCommit work is expected). */
export function readSession(db: Database, log: Pick<FastifyBaseLogger, 'warn'>): Session {
  return {
    db,
    afterCommit: (task) => {
      void runTasks([task], log);
    },
  };
}

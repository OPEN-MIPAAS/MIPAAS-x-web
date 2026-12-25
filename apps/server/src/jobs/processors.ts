/**
 * What each background job does. The same processors run in the worker process (BullMQ) and, in
 * development and tests, in-process (InlineQueue).
 */
import { and, eq, lt } from 'drizzle-orm';
import type { AppContext } from '../context.ts';
import { emailOutbox } from '../db/schema/index.ts';
import { executeRun } from '../modules/agents/agents.service.ts';
import { runImagingJob } from '../modules/imaging/analysis.service.ts';
import { sendPhoneUpdate } from '../modules/notifications/notify.service.ts';
import type { Processors } from './queue.ts';

export function createProcessors(ctx: AppContext): Processors {
  return {
    'imaging.analyze': (data, job) => runImagingJob(ctx, data, job),
    'agents.run': (data) => executeRun(ctx, data.runId),
    'mail.deliver': (data, job) => ctx.mailer.deliver(ctx.database.db, data.outboxId, job),
    'phone.notify': (data) => sendPhoneUpdate(ctx, data.userId, data.kind, data.link),
  };
}


/**
 * Re-queue e-mails still marked `queued` after ten minutes (for example when Redis lost its
 * queue). The job id makes this idempotent: a message is never sent twice.
 */
export async function requeueStaleMail(ctx: AppContext): Promise<number> {
  const stale = await ctx.database.db
    .select({ id: emailOutbox.id })
    .from(emailOutbox)
    .where(
      and(eq(emailOutbox.status, 'queued'), lt(emailOutbox.createdAt, new Date(Date.now() - 10 * 60_000))),
    )
    .limit(500);
  for (const row of stale) {
    await ctx.queue.enqueue('mail.deliver', { outboxId: row.id }, { jobId: `mail-${row.id}` });
  }
  return stale.length;
}

/**
 * Outgoing e-mail.
 *
 * Every message is first written to `email_outbox` inside the caller's transaction (an audit trail
 * and the development inbox); after the commit a `mail.deliver` job sends it:
 *   MAIL_BACKEND=outbox   (default) keep it in the table only; the admin console shows it
 *   MAIL_BACKEND=console  outbox, and log the text body
 *   MAIL_BACKEND=smtp     deliver through SMTP_HOST (STARTTLS unless SMTP_TLS=0, TLS on port 465)
 * Delivery failures are retried by the queue and recorded on the row; they never fail the request
 * that produced the message.
 */
import { eq } from 'drizzle-orm';
import nodemailer, { type Transporter } from 'nodemailer';
import type { Config } from '../../config/env.ts';
import type { Database } from '../../db/client.ts';
import type { Session } from '../../db/session.ts';
import { emailOutbox } from '../../db/schema/index.ts';
import type { JobContext, JobQueue } from '../../jobs/queue.ts';
import { escapeHtml } from '../../lib/html.ts';

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html?: string | null;
  kind?: string | null;
  userId?: string | null;
}

interface Log {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface Mailer {
  link(path: string): string;
  html(title: string, paragraphs: string[], cta?: { label: string; url: string }): string;
  queue(session: Session, email: OutgoingEmail): Promise<string>;
  deliver(db: Database, outboxId: string, job: JobContext): Promise<void>;
  close(): void;
}

export function createMailer(config: Config, queue: JobQueue, log: Log): Mailer {
  const baseUrl = config.APP_BASE_URL.replace(/\/+$/u, '');
  let transport: Transporter | null = null;

  const smtp = (): Transporter => {
    transport ??= nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_PORT === 465,
      requireTLS: config.SMTP_TLS && config.SMTP_PORT !== 465,
      ...(config.SMTP_USER ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } } : {}),
      pool: true,
      connectionTimeout: 20_000,
      socketTimeout: 30_000,
    });
    return transport;
  };

  return {
    link: (path) => `${baseUrl}${path}`,

    html(title, paragraphs, cta) {
      const body = paragraphs
        .map(
          (p) =>
            `<p style="margin:0 0 14px;font-size:15px;line-height:22px;color:#1f2328">${escapeHtml(p)}</p>`,
        )
        .join('');
      const button = cta
        ? `<p style="margin:22px 0"><a href="${escapeHtml(cta.url)}" style="display:inline-block;padding:12px 20px;` +
          `border-radius:8px;background:#0f1010;color:#fff;text-decoration:none;font-weight:600">` +
          `${escapeHtml(cta.label)}</a></p>`
        : '';
      return (
        '<div style="max-width:560px;margin:0 auto;padding:28px;font-family:Inter,Segoe UI,Arial,sans-serif">' +
        `<p style="margin:0 0 20px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#6b7280">${escapeHtml(config.APP_NAME)}</p>` +
        `<h1 style="margin:0 0 18px;font-size:22px;line-height:28px;color:#0f1010">${escapeHtml(title)}</h1>` +
        `${body}${button}` +
        '<p style="margin:26px 0 0;font-size:12px;color:#6b7280">If you did not expect this e-mail you can ignore it. ' +
        'AI results on MIPAAS are for information only and are not a diagnosis.</p></div>'
      );
    },

    async queue(session, email) {
      const [row] = await session.db
        .insert(emailOutbox)
        .values({
          userId: email.userId ?? null,
          toAddress: email.to,
          subject: email.subject.slice(0, 255),
          textBody: email.text,
          htmlBody: email.html ?? null,
          kind: email.kind ?? null,
          status: 'queued',
        })
        .returning({ id: emailOutbox.id });
      const id = row?.id ?? '';
      session.afterCommit(() => queue.enqueue('mail.deliver', { outboxId: id }, { jobId: `mail-${id}` }));
      return id;
    },

    async deliver(db, outboxId, job) {
      const [row] = await db.select().from(emailOutbox).where(eq(emailOutbox.id, outboxId));
      if (!row || row.status === 'sent' || row.status === 'outbox') {
        return;
      }
      try {
        if (config.MAIL_BACKEND === 'smtp') {
          if (!config.SMTP_HOST) {
            throw new Error('SMTP_HOST is not configured');
          }
          await smtp().sendMail({
            from: config.MAIL_FROM,
            to: row.toAddress,
            subject: row.subject,
            text: row.textBody,
            ...(row.htmlBody ? { html: row.htmlBody } : {}),
          });
        } else if (config.MAIL_BACKEND === 'console') {
          log.info({ to: row.toAddress, subject: row.subject, body: row.textBody }, 'mail_console');
        }
        await db
          .update(emailOutbox)
          .set({
            status: config.MAIL_BACKEND === 'smtp' ? 'sent' : 'outbox',
            sentAt: new Date(),
            error: null,
          })
          .where(eq(emailOutbox.id, outboxId));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn({ err: error, outbox_id: outboxId }, 'mail_delivery_failed');
        await db
          .update(emailOutbox)
          .set({
            status: job.attempt >= job.maxAttempts ? 'failed' : 'queued',
            error: message.slice(0, 2000),
          })
          .where(eq(emailOutbox.id, outboxId));
        if (job.attempt < job.maxAttempts) {
          throw error;
        }
      }
    },

    close() {
      transport?.close();
    },
  };
}

/**
 * Record events for the patient chat service, over Redis Streams.
 *
 * When something the health assistant should know about changes (an X-ray added, reviewed or
 * deleted), a small event is appended to the patient's stream:
 *
 *   mipaas:patient:<user_id>:events    fields: type, at, study_id and a few status fields
 *
 * Events carry ids and status only, never findings or names; the chat service fetches details from
 * this API with the patient's own session, which checks AI consent (apps/agents/record_events.py).
 * Publish only after the change is committed (Session.afterCommit). Redis is optional: without it,
 * or while it is down, nothing is sent and the request still succeeds.
 */
import type { Redis } from 'ioredis';

export const MAX_EVENTS = 100;
export const RETENTION_SECONDS = 7 * 24 * 3600;

export type RecordEventType = 'xray.added' | 'xray.reviewed' | 'xray.deleted';

export interface RecordEvents {
  publish(
    userId: string,
    type: RecordEventType,
    fields?: Record<string, string | null | undefined>,
  ): Promise<string | null>;
  forget(userId: string): Promise<void>;
}

interface Log {
  warn(obj: object, msg: string): void;
}

export function streamKey(userId: string): string {
  return `mipaas:patient:${userId}:events`;
}


export function createRecordEvents(redis: Redis | null, log: Log): RecordEvents {
  return {
    async publish(userId, type, fields = {}) {
      if (!redis || !userId) {
        return null;
      }
      const values: string[] = ['type', type, 'at', new Date().toISOString()];
      for (const [key, value] of Object.entries(fields)) {
        if (value !== null && value !== undefined) {
          values.push(key, value);
        }
      }
      const key = streamKey(userId);
      try {
        const result = await redis
          .multi()
          .xadd(key, 'MAXLEN', '~', MAX_EVENTS, '*', ...values)
          .expire(key, RETENTION_SECONDS)
          .exec();
        const id = result?.[0]?.[1];
        return typeof id === 'string' ? id : null;
      } catch (error) {
        log.warn({ err: error, event_type: type }, 'record_event_not_sent');
        return null;
      }
    },
    async forget(userId) {
      if (!redis || !userId) {
        return;
      }
      try {
        await redis.del(streamKey(userId));
      } catch (error) {
        log.warn({ err: error }, 'record_events_not_removed');
      }
    },
  };
}

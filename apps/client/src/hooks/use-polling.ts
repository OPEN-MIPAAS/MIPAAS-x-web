import { useEffect, useEffectEvent } from 'react';

export interface PollingOptions {
  /** Delay before the first poll, in milliseconds. */
  intervalMs?: number;
  /** Longest delay: each wait is half as long again as the one before, up to this. */
  maxIntervalMs?: number;
}

/**
 * Calls `poll` again and again while `active` is true, for state that changes on the server (an
 * X-ray the model is still analysing, for example).
 *
 * - One request at a time: the next poll is scheduled only after the previous one settled (a
 *   setTimeout chain, not setInterval), so a slow server never gets overlapping requests.
 * - Backs off: the delay grows by half each time, up to `maxIntervalMs`, so a long or stuck job
 *   costs little.
 * - Pauses while the page is hidden (Page Visibility API) and polls as soon as it is visible again.
 * - Stops when `active` turns false or the component unmounts.
 *
 * `poll` is read through useEffectEvent, so it always sees the latest props and state without
 * restarting the timer.
 */
export function usePolling(poll: () => Promise<unknown>, active: boolean, options: PollingOptions = {}): void {
  const { intervalMs = 2_000, maxIntervalMs = 30_000 } = options;
  const onPoll = useEffectEvent(poll);

  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let stopped = false;
    let delay = intervalMs;

    const run = async () => {
      timer = undefined;
      // Hidden: wait for the visibilitychange listener below instead of polling in the background.
      if (document.visibilityState === 'hidden') return;
      inFlight = true;
      try {
        await onPoll();
      } catch {
        // The caller keeps its own error state; a failed poll is retried on the next tick.
      } finally {
        inFlight = false;
      }
      if (stopped) return;
      delay = Math.min(delay * 1.5, maxIntervalMs);
      timer = setTimeout(run, delay);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && timer === undefined && !inFlight && !stopped) {
        void run();
      }
    };

    timer = setTimeout(run, delay);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [active, intervalMs, maxIntervalMs]);
}

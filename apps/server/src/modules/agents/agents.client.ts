/**
 * Client for the agents service (apps/agents/server.py): POST /agents/{key}/run with the
 * minimised input and whether a language model may see it. Calls carry X-Agents-Key.
 */
import { AppError } from '../../lib/errors.ts';

export interface AgentsClient {
  readonly configured: boolean;
  run(key: string, body: { input: unknown; llm_allowed: boolean }): Promise<Record<string, unknown>>;
}

export function createAgentsClient(
  baseUrl: string | null,
  serviceKey: string,
  timeoutMs: number,
  development: boolean,
): AgentsClient {
  return {
    configured: baseUrl !== null,
    async run(key, body) {
      if (!baseUrl) {
        throw new AppError("AI agents aren't set up on this server.", 503, 'agents_unavailable');
      }
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/agents/${encodeURIComponent(key)}/run`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(serviceKey ? { 'x-agents-key': serviceKey } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new AppError(
          `The AI agents service can't be reached right now.${development ? ' Start it with: python apps/agents/server.py' : ''}`,
          503,
          'agents_unreachable',
        );
      }
      const data = (await response.json().catch(() => ({}))) as {
        result?: Record<string, unknown>;
        error?: string;
      };
      if (!response.ok) {
        throw new AppError(
          (data.error ?? `agents service returned ${response.status}`).slice(0, 300),
          502,
          'agent_failed',
        );
      }
      return data.result ?? {};
    },
  };
}

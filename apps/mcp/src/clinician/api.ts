/**
 * The MIPAAS API, as the signed-in doctor.
 *
 * The MCP server holds no privileges of its own: every call carries the doctor's session token, so
 * the API applies the same role checks, care-link scopes, rate limits and audit trail as the
 * desktop app. Every call also says it comes from an AI assistant (X-MIPAAS-Client: mcp); the API
 * then refuses to return a patient's record data unless that patient allowed AI processing.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly type: string;

  constructor(message: string, status: number, type: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.type = type;
  }
}

export interface Api {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

export interface ApiOptions {
  baseUrl: string;
  token: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface Envelope<T> {
  success?: boolean;
  data?: T;
  error?: { type?: string; message?: string };
}

export function createApi(options: ApiOptions): Api {
  const base = `${options.baseUrl.replace(/\/+$/u, '')}/api/v1`;
  const doFetch = options.fetchImpl ?? fetch;

  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    if (!options.token) {
      throw new ApiError(
        'Not signed in: set MIPAAS_API_TOKEN (run `npm run login -w @mipaas/mcp`), or send a bearer token over HTTP.',
        401,
        'unauthenticated',
      );
    }
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${options.token}`,
          'x-mipaas-client': 'mcp',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      });
    } catch {
      throw new ApiError(`The MIPAAS API is not reachable at ${options.baseUrl}.`, 503, 'unreachable');
    }
    const envelope = (await response.json().catch(() => ({}))) as Envelope<T>;
    if (!response.ok || envelope.success === false) {
      throw new ApiError(
        envelope.error?.message ?? `The MIPAAS API answered ${response.status}.`,
        response.status,
        envelope.error?.type ?? 'error',
      );
    }
    return envelope.data as T;
  }

  return {
    get: (path) => call('GET', path),
    post: (path, body) => call('POST', path, body),
  };
}

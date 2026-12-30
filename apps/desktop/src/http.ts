/** HTTP transport shared by the browser fallback's JSON, binary and empty responses. */
export class CommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CommandError';
    this.code = code;
  }
}

export async function checkedFetch(url: string, init?: RequestInit, login = false): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new CommandError('NETWORK', 'Could not reach the MIPAAS server.');
  }
  if (response.ok) return response;

  const payload = await response.json().catch(() => null);
  const error = payload?.error;
  const code = response.status === 401 && !login
    ? 'SESSION_EXPIRED'
    : typeof error?.code === 'string' ? error.code : login && response.status === 401 ? 'INVALID' : 'HTTP_' + response.status;
  const message = typeof error?.message === 'string' ? error.message
    : typeof error === 'string' ? error : `Request failed (HTTP ${response.status}).`;
  throw new CommandError(code, message);
}

export async function fetchJson(url: string, init?: RequestInit, login = false) {
  const response = await checkedFetch(url, init, login);
  try {
    return await response.json();
  } catch {
    throw new CommandError('SERVER', 'Server returned invalid JSON.');
  }
}

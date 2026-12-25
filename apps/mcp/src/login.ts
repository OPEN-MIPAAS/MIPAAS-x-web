/**
 * Get a doctor session token for the MCP server (stdio mode reads it from MIPAAS_API_TOKEN).
 *
 *   npm run login -w @mipaas/mcp
 *
 * Signs in like the desktop app (client "desktop": verified clinicians only, two-step code when the
 * account has it) and prints the token. The token is a normal session: it appears under Account ->
 * Devices, expires like any session, and can be revoked there.
 */
import { createInterface } from 'node:readline/promises';

const apiUrl = (process.env.MIPAAS_API_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/u, '');

/** Read a line without echoing it (for the password). */
function hidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const input = process.stdin;
    let value = '';
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          input.setRawMode(false);
          input.pause();
          input.off('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          process.exit(130);
        }
        value = char === '\u007f' || char === '\b' ? value.slice(0, -1) : value + char;
      }
    };
    input.on('data', onData);
  });
}


async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${apiUrl}/api/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const envelope = (await response.json()) as {
    data?: Record<string, unknown>;
    error?: { message?: string };
  };
  if (!response.ok) {
    throw new Error(envelope.error?.message ?? `HTTP ${response.status}`);
  }
  return envelope.data ?? {};
}


const rl = createInterface({ input: process.stdin, output: process.stdout });
const email = await rl.question('E-mail: ');
rl.close();
const password = await hidden('Password: ');
let data = await post('/auth/login', { email, password, client: 'desktop' });
if (data.mfa_required === true) {
  const codeReader = createInterface({ input: process.stdin, output: process.stdout });
  const code = await codeReader.question('Two-step code: ');
  codeReader.close();
  data = await post('/auth/mfa/verify', { mfa_token: data.mfa_token, code });
}
process.stdout.write(
  `\nMIPAAS_API_TOKEN=${String(data.token)}\n(expires ${String(data.expires_at)}; revoke it under Account -> Devices)\n`,
);

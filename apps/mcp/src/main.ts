/**
 * Run the MIPAAS MCP server.
 *
 *   --toolset clinician (default)   tools for a doctor's AI assistant, acting as that doctor through the API
 *       stdio (default)             for desktop AI clients; the doctor's token comes from MIPAAS_API_TOKEN
 *       --http                      Streamable HTTP on MCP_HTTP_HOST:MCP_HTTP_PORT (default 127.0.0.1:8400),
 *                                   path /mcp; each request carries the doctor's own token as
 *                                   `Authorization: Bearer ...`, passed through to the API (which
 *                                   verifies it on every call)
 *   --toolset agents                the agents service's agents (stdio only; it holds the service key)
 *
 * Settings: MIPAAS_API_URL (default http://127.0.0.1:8080), MIPAAS_AGENTS_URL (default
 * http://127.0.0.1:8100), AGENTS_SERVICE_KEY. Logs go to stderr: stdout is the JSON-RPC channel in
 * stdio mode.
 */
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import {
  localhostHostValidation,
  localhostOriginValidation,
  toNodeHandler,
} from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { buildAgentsServer } from './agents/server.ts';
import { createAgentsService } from './agents/service.ts';
import { createApi } from './clinician/api.ts';
import { buildServer } from './clinician/server.ts';

const { values } = parseArgs({
  options: {
    http: { type: 'boolean', default: false },
    toolset: { type: 'string', default: 'clinician' },
  },
});
const apiUrl = process.env.MIPAAS_API_URL ?? 'http://127.0.0.1:8080';
const agentsUrl = process.env.MIPAAS_AGENTS_URL ?? 'http://127.0.0.1:8100';

function log(message: string): void {
  process.stderr.write(`[mipaas-mcp] ${message}\n`);
}


function onStop(close: () => Promise<void>): void {
  const stop = (): void => {
    void close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}


function serveClinicianHttp(): void {
  const host = process.env.MCP_HTTP_HOST ?? '127.0.0.1';
  const port = Number(process.env.MCP_HTTP_PORT ?? '8400');
  const handler = createMcpHandler(({ requestInfo }) => {
    const header = requestInfo?.headers.get('authorization') ?? '';
    return buildServer(
      createApi({ baseUrl: apiUrl, token: header.startsWith('Bearer ') ? header.slice(7).trim() : null }),
    );
  });
  const serve = toNodeHandler(handler);
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const server = createServer((req, res) => {
    // DNS-rebinding protection for a localhost bind, then a token, then the protocol.
    if (!validateHost(req, res) || !validateOrigin(req, res)) {
      return;
    }
    if ((req.url ?? '').split('?')[0] !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (!req.headers.authorization?.startsWith('Bearer ')) {
      res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
      return;
    }
    void serve(req, res);
  });
  server.listen(port, host, () => {
    log(`clinician toolset over HTTP on http://${host}:${port}/mcp -> ${apiUrl}`);
  });
  onStop(async () => {
    await handler.close();
    server.close();
  });
}


function serveClinicianStdio(): void {
  const handle = serveStdio(() =>
    buildServer(createApi({ baseUrl: apiUrl, token: process.env.MIPAAS_API_TOKEN ?? null })),
  );
  log(`clinician toolset over stdio -> ${apiUrl}`);
  onStop(() => handle.close());
}


function serveAgentsStdio(): void {
  const service = createAgentsService({
    baseUrl: agentsUrl,
    serviceKey: process.env.AGENTS_SERVICE_KEY ?? null,
  });
  const handle = serveStdio(() => buildAgentsServer(service));
  log(`agents toolset over stdio -> ${agentsUrl}`);
  onStop(() => handle.close());
}


if (values.toolset === 'clinician') {
  if (values.http) {
    serveClinicianHttp();
  } else {
    serveClinicianStdio();
  }
} else if (values.toolset === 'agents' && !values.http) {
  serveAgentsStdio();
} else {
  log('usage: mipaas-mcp [--toolset clinician [--http] | --toolset agents]');
  process.exitCode = 2;
}

# MIPAAS MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server built on the official TypeScript
SDK, so an AI assistant can use MIPAAS tools. It has two toolsets:

| Toolset             | Start with                           | Tools                                                                                                                                                                   | Acts as                                |
| ------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| clinician (default) | `node dist/main.js`                  | the doctor tools from `GET /doctor/tools` (scores with their sources, patient timeline, prior comparison), `list_patients`, `worklist`, `consult_brief`, `draft_report` | the signed-in doctor (their own token) |
| agents              | `node dist/main.js --toolset agents` | every agent of the agents service, plus `upload_image`                                                                                                                  | an operator (the service key)          |

The clinician toolset holds no privileges of its own: the API applies the doctor's roles, care-link
scopes, the patient's AI consent, rate limits and the audit trail to every call. The patient chat
service starts the agents toolset itself. Details: [docs/ai/agents.md](../../docs/ai/agents.md).

## Connect an AI assistant (clinician toolset)

```bash
npm install && npm run build -w @mipaas/mcp       # from the repository root
npm run login -w @mipaas/mcp                      # verified doctors only; prints MIPAAS_API_TOKEN
```

Then add the server to the assistant's MCP configuration (stdio), for example:

```json
{
  "mcpServers": {
    "mipaas": {
      "command": "node",
      "args": ["<repository>/apps/mcp/dist/main.js"],
      "env": {
        "MIPAAS_API_URL": "https://health.example.org",
        "MIPAAS_API_TOKEN": "<token from npm run login>"
      }
    }
  }
}
```

The token is a normal session: it appears under Account → Devices and can be revoked there.
`--http` serves Streamable HTTP on `127.0.0.1:8400/mcp` instead (`MCP_HTTP_HOST`, `MCP_HTTP_PORT`); each
request must carry the doctor's token as `Authorization: Bearer ...`.

## Settings

| Variable             | Default                 | Used by           |
| -------------------- | ----------------------- | ----------------- |
| `MIPAAS_API_URL`     | `http://127.0.0.1:8080` | clinician         |
| `MIPAAS_API_TOKEN`   | none                    | clinician (stdio) |
| `MIPAAS_AGENTS_URL`  | `http://127.0.0.1:8100` | agents            |
| `AGENTS_SERVICE_KEY` | none                    | agents            |

## Develop

`npm run dev -w @mipaas/mcp` (or `dev:http`, `dev:agents`) runs the TypeScript directly;
`npm test -w @mipaas/mcp` runs both toolsets against a real MCP client. Logs go to stderr, because
stdout is the protocol channel.

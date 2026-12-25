# MIPAAS server

The backend: one TypeScript codebase (Node.js, Fastify) that runs as three processes.

| Process | Entry point     | Does                                                                          |
| ------- | --------------- | ----------------------------------------------------------------------------- |
| API     | `src/main.ts`   | every `/api/v1` route for the web app, the desktop app and the MCP server     |
| worker  | `src/worker.ts` | background jobs: imaging analyses, AI agent runs, e-mail, text messages       |
| CLI     | `src/cli/*.ts`  | `migrate` (schema) and `manage-users` (accounts, doctor verification, outbox) |

The design is in [docs/architecture/overview.md](../../docs/architecture/overview.md) and the code
layout in [docs/architecture/project-structure.md](../../docs/architecture/project-structure.md).

## Run (from the repository root)

```bash
npm install
docker compose -f infra/database/docker-compose.db.yml up -d   # PostgreSQL and Redis
cp apps/server/.env.example apps/server/.env                    # then adjust
npm run dev -w @mipaas/server            # API with reload; applies pending migrations first
npm run dev:worker -w @mipaas/server     # only with REDIS_URL; without Redis, jobs run inside the API
```

The API also needs the model service (`apps/inference`, default `http://127.0.0.1:8300`) for X-ray
readings, and the agents service (`apps/agents`, default `http://127.0.0.1:8100`) for AI agents.
Without them the API still runs: X-rays are saved but not read (doctors can re-run a study later), and
agent runs fail with a message.

## Commands

| Command                                    | Does                                                         |
| ------------------------------------------ | ------------------------------------------------------------ |
| `npm test -w @mipaas/server`               | the test suite (real PostgreSQL in WebAssembly, no services) |
| `npm run typecheck -w @mipaas/server`      | type-check                                                   |
| `npm run build -w @mipaas/server`          | compile to `dist/` for production                            |
| `npm run migrate -w @mipaas/server`        | apply `migrations/`                                          |
| `npm run users -w @mipaas/server -- <cmd>` | account administration (`infra/database/README.md`)          |

Lint and formatting run from the root for every workspace: `npm run lint`, `npm run format`.

## Settings

Every setting, with its development default, is in `src/config/env.ts`; `.env.example` lists the usual
ones. Outside development the API refuses to start until `src/config/preflight.ts` passes. The
production image is built from the repository root: `docker build -f apps/server/Dockerfile .`

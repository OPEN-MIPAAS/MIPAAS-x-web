# MIPAAS

Medical Image Processing as a Software Service.

- [docs/README.md](docs/README.md): index of every document
- [docs/architecture/overview.md](docs/architecture/overview.md): how the system is built (services, request path, jobs, security)
- [docs/architecture/project-structure.md](docs/architecture/project-structure.md): repository layout, conventions and commands
- [docs/operations/launch-checklist.md](docs/operations/launch-checklist.md): what must be true before real patients use it
- each app's own `README.md` (`apps/server`, `apps/mcp`, `apps/inference`, `apps/agents`, `apps/frontend`, `apps/desktop`): how to run and test it

```bash
npm install                                                   # API, worker and MCP server (npm workspaces)
docker compose -f infra/database/docker-compose.db.yml up -d  # PostgreSQL and Redis for development
cp apps/server/.env.example apps/server/.env
npm run dev -w @mipaas/server                                 # API on http://localhost:8080 (applies migrations)

# model service (from apps/inference): python -m mipaas_inference.server       -> http://127.0.0.1:8300
# web app (from apps/frontend):        npm install && npm run dev               -> http://localhost:3000
```

Checks run in CI: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`.

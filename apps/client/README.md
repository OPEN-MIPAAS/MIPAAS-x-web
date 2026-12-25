# MIPAAS web app

Next.js app for patients (health record, X-rays, care connections, chat assistant), sign-in and account
security, and administration. Doctors use the desktop app (`apps/desktop`) instead.

Browser code calls `/api/v1/...` on its own origin; `next.config.ts` rewrites it to the server, so the
session cookie stays first-party. Layout and conventions:
[docs/architecture/project-structure.md](../../docs/architecture/project-structure.md) ("Web app").

## Run (from apps/frontend)

```bash
npm install
npm run dev            # http://localhost:3000; needs the server running (apps/server)
npm run build          # production build (CI also runs: npx tsc --noEmit, npx eslint src next.config.ts)
npm start
```

## Settings

| Variable                 | Default                  | Meaning                                               |
| ------------------------ | ------------------------ | ----------------------------------------------------- |
| `NEXT_PUBLIC_API_ORIGIN` | `http://127.0.0.1:8080`  | the server, as the web app reaches it                 |
| `API_ORIGIN`             | `NEXT_PUBLIC_API_ORIGIN` | the server for server-side rewrites, when different   |
| `MIPAAS_CHAT_ORIGIN`     | `http://127.0.0.1:8200`  | the patient chat service (`apps/agents`)              |

In the Docker image these are build arguments: they are compiled into the rewrites.

This version of Next.js changes APIs and conventions: read the guide in `node_modules/next/dist/docs/`
before writing code (see `AGENTS.md` in this folder).

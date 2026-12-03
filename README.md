# CodeExam

CodeExam is a React and Node.js coding assessment platform. The React application
lives in [`frontend/`](./frontend), while the production API and Socket.IO server
lives in [`backend/`](./backend).

## Stack

- React and Vite frontend in [`frontend/`](./frontend)
- JavaScript, Express, and Socket.IO backend in [`backend/`](./backend)
- Supabase PostgreSQL when configured
- Monaco Editor for coding questions

## Local development

Configure the backend in [`backend/.env`](./backend/.env) (or deployment
environment variables) and set `JWT_SECRET`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`,
and `SUPABASE_JWKS_URL` for a persistent deployment. Keep
`SUPABASE_SECRET_KEY` server-only; only the publishable key may be exposed to the
frontend.

```powershell
cd backend
npm install
$env:NODE_ENV = "development"
npm start
```

In a second terminal:

```powershell
cd frontend
npm install
npm run dev
```

The API listens on `http://localhost:5000`. The Vite development server proxies
`/api` and Socket.IO traffic to it, so the frontend communicates with the
backend API rather than using Supabase service-role credentials.

## API

All API responses use the shape:

```json
{ "success": true, "data": {} }
```

Errors use an appropriate HTTP status and include `success: false`, `message`,
and `errorCode`. Health is available at
`GET /api/health`. The active assessment WebSocket uses Socket.IO events
`AUTHENTICATE`, `HEARTBEAT`, `SESSION_SYNC`, `TIME_SYNC`, and
`SUBMISSION_STATUS`.

## Production notes

Set a strong, unique `JWT_SECRET` and configure Supabase before deployment.
Production code execution requires a private, isolated Judge0-compatible
service configured with the server-only `JUDGE0_URL` and optional
`JUDGE0_AUTH_TOKEN`. The API refuses to execute submitted code on its own host
in production, and no public execution service is used as a fallback. Configure
the sandbox before enabling production assessments. Run and submit endpoints
require an authenticated application token. Restrict CORS to the deployed
frontend origin in the deployment environment.

The production database is identified by both `SUPABASE_URL` and
`SUPABASE_EXPECTED_PROJECT_REF`; the backend exits before serving requests if
they disagree. Production requires a server-only Supabase key and never reads
or writes `backend/data/db_store.json`. Startup only hydrates data from Supabase.
Builds and restarts do not run migrations or seeds. The Vercel API and socket
URLs are configured per environment with `VITE_API_URL` and `VITE_SOCKET_URL`;
preview builds are required to use `VITE_DEPLOYMENT_TIER=staging` so they can be
connected to an isolated staging backend/database. Apply reviewed migrations
manually after confirming a current Supabase backup and target project.

The included [`docker-compose.yml`](./docker-compose.yml) intentionally does not
define a Postgres service or `DATABASE_URL`; it runs Redis only as an application
dependency and requires the existing Supabase credentials from the deployment
environment.

# Krikbuzz Live

A live cricket match center with a simulated T20, persisted PostgreSQL match state, ball-by-ball WebSocket updates, predictions, fan chat, and match-grounded Q&A.

## Requirements

- Node.js 20.19 or newer
- npm
- PostgreSQL (local PostgreSQL or Neon)

## Configure the database

Copy `.env.example` to `.env`, then set `DATABASE_URL`, `DIRECT_URL`, and a private `JWT_SECRET` with at least 32 bytes. Keep `.env` local; it is ignored by Git.

For Neon, use its pooled connection string for `DATABASE_URL` and its direct connection string for `DIRECT_URL`. The example file shows the expected shapes without credentials. Prisma uses the pooled URL for application traffic and the direct URL for migration commands.

## First run

```sh
npm install
npm run db:validate
npm run db:generate
npm run db:migrate:deploy
npm run db:seed
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The API and WebSocket server run on port 4000. The development command waits for the API health endpoint before starting Vite so the first page load does not race database startup.

The permanent demo match ID is `demo`. Its sequence and active innings state are stored in PostgreSQL and resume after a restart. The simulator generates a delivery every 2.5 seconds. It persists a delivery and the resulting innings/match state in one transaction before broadcasting the event.

## Importing the previous JSON state

The previous local state is kept in `data/demo.json`. After applying the schema migration and before starting the PostgreSQL-backed server, import it with:

```sh
npm run db:import-json
```

The import script creates `data/demo.json.backup` once, keeps the original file, uses unique database keys to avoid duplicate rows, and verifies imported delivery/cycle/account/chat/prediction/commentary counts. It will not move the database’s current match sequence backwards if the database has advanced beyond the JSON snapshot. The JSON file is no longer used at runtime; the server fails clearly if PostgreSQL is unavailable.

## Useful commands

```sh
npm run db:validate       # Validate the Prisma schema
npm run db:generate       # Generate Prisma Client
npm run db:migrate:dev    # Create/apply a development migration
npm run db:migrate:deploy # Apply committed migrations
npm run db:seed           # Idempotently create demo teams, players, match and first innings
npm run db:import-json    # Import retained JSON data once or safely repeat
npm run db:smoke          # Run the isolated PostgreSQL API/WebSocket smoke and auth checks
npm run test:auth         # Full auth/RBAC/WebSocket suite in a temporary isolated PostgreSQL schema
npm run test:ws-load      # 50-client / 30-delivery WebSocket SLA test in a temporary schema
npm run test:ws-replay    # WebSocket replay/restart/protocol integration test in a temporary schema
npm run test:cadence      # 100 committed deliveries; strict <=3s committed and live receipt intervals
npm run verify:live-feed  # Observe 30 persisted deliveries and print actual simulator intervals
npm run admin:create      # Provision one new ADMIN account from ADMIN_* environment variables
npm run build             # Build the frontend
npm start                 # Serve dist/ and the API from port 4000
```

See [DATABASE.md](./DATABASE.md) for Neon configuration, the schema diagram, migration workflow, and recovery notes. See [AUTHENTICATION.md](./AUTHENTICATION.md) for sessions, roles, rate limits, and admin setup.
See [REALTIME.md](./REALTIME.md) for WebSocket replay and lifecycle behavior and [PERFORMANCE_REPORT.md](./PERFORMANCE_REPORT.md) for measured status and isolated local PostgreSQL test setup.

## API surface

- `GET /api/health` (liveness) and `GET /api/ready` (database readiness)
- `POST /api/auth/signup`, `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/logout`
- `GET /api/matches`, `GET /api/matches/:id`, `GET /api/matches/:id/balls?since=0`
- `WS /ws?matchId=demo&since=0`
- `POST /api/matches/:id/predictions`, `GET /api/matches/:id/leaderboard`
- `GET /api/matches/:id/chat`, `POST /api/matches/:id/chat`
- `POST /api/matches/:id/ask`
- `POST /api/matches/:id/simulate` (admin only)

Signup requires a valid email, a name, and a password of 12 or more characters. It always creates a `FAN`. Auth tokens expire after 15 minutes; sign in again when the session expires. Login and signup are rate-limited per IP in each API process.

Frontend API and WebSocket URLs use `VITE_API_URL` and `VITE_WS_URL`. Leave them blank to use the Vite development proxy. `VITE_API_PROXY_TARGET` and `VITE_WS_PROXY_TARGET` configure proxy destinations. Add direct browser origins to `CORS_ORIGINS` when using cross-origin API URLs.

## Current feature scope

Commentary is deterministic template text and Ask the Match uses backend match data with a small set of supported intents. External AI, Redis, AI moderation, PWA/offline, voice, and push notifications are not implemented in this phase.

## Cricket scoring engine

The always-live `demo` is a simulated T20 match. It now uses a deterministic scoring state transition with weighted seeded delivery generation, separate extras, free-hit tracking, strike changes, player scorecards, and automatic innings/cycle progression. The additive migration is `20261227100000_cricket_engine`; run `npm run db:migrate:deploy` before starting the updated server. Read [CRICKET_ENGINE.md](./CRICKET_ENGINE.md) for rule details and known simplifications.

New read-only endpoints: `GET /api/matches/:id/scorecard`, `/stats`, `/innings`, and `/history`. Run `npm run test:cricket` for scoring tests and 1,000 seeded in-memory full-match simulations. Legacy player-level stats are not reconstructed when older delivery rows lack those facts.

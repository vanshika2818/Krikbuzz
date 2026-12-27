# Krikbuzz PostgreSQL Architecture

Krikbuzz uses PostgreSQL through Prisma ORM 6.19.3. PostgreSQL is the runtime source of truth for users, match state, innings, deliveries, predictions, chat, and commentary. The server has no JSON fallback. It refuses to start if `DATABASE_URL` is missing, but it now keeps the HTTP liveness endpoint available when PostgreSQL is temporarily unreachable. The simulator and bootstrap retry on a single backoff schedule; database-backed routes return a sanitized 503 when a connection failure is transient.

## Entity relationship diagram

```mermaid
erDiagram
  TEAM ||--o{ PLAYER : has
  TEAM ||--o{ MATCH : home_team
  TEAM ||--o{ MATCH : away_team
  TEAM ||--o{ MATCH_CYCLE : wins
  MATCH ||--o{ MATCH_CYCLE : cycles
  MATCH ||--o{ BALL : records
  MATCH ||--o{ CHAT_MESSAGE : has
  MATCH_CYCLE ||--o{ INNINGS : contains
  MATCH_CYCLE ||--o{ BALL : contains
  MATCH_CYCLE ||--o{ PREDICTION : receives
  MATCH_CYCLE ||--o{ CHAT_MESSAGE : groups
  INNINGS ||--o{ BALL : contains
  INNINGS ||--o{ COMMENTARY : has
  INNINGS ||--o{ INNINGS_SUMMARY : summarizes
  PLAYER ||--o{ BALL : batter
  PLAYER ||--o{ BALL : non_striker
  PLAYER ||--o{ BALL : bowler
  USER ||--o{ PREDICTION : submits
  USER ||--o{ CHAT_MESSAGE : writes
  USER ||--o{ PUSH_SUBSCRIPTION : owns
  USER ||--o{ AUTH_SESSION : owns
  BALL ||--o| COMMENTARY : receives

  TEAM {
    string id PK
    string name
    string shortName UK
  }
  PLAYER {
    string id PK
    string teamId FK
    string name
    int battingOrder
  }
  MATCH {
    string id PK
    string homeTeamId FK
    string awayTeamId FK
    int currentCycle
    int currentInnings
    int currentSequence
    string simulatorLeaseOwner
  }
  MATCH_CYCLE {
    string id PK
    string matchId FK
    int cycleNumber
    string status
  }
  INNINGS {
    string id PK
    string matchCycleId FK
    int inningsNumber
    string battingTeamId FK
    string bowlingTeamId FK
    int runs
    int wickets
    int legalBalls
    json simulatorState
  }
  BALL {
    string id PK
    string matchId FK
    string matchCycleId FK
    string inningsId FK
    int seq
    int over
    int ballNumber
    string batterId FK
    string bowlerId FK
    int totalRuns
    boolean isLegal
    boolean isWicket
  }
  USER {
    string id PK
    string email UK
    string passwordHash
    string role
  }
  AUTH_SESSION {
    string id PK
    string userId FK
    datetime expiresAt
    datetime revokedAt
    datetime createdAt
  }
  PREDICTION {
    string id PK
    string userId FK
    string matchCycleId FK
    int inningsNumber
    int overNumber
    string bucket
    int awardedPoints
    string settlementStatus
  }
  CHAT_MESSAGE {
    string id PK
    string matchId FK
    string matchCycleId FK
    string userId FK
    string message
    datetime createdAt
  }
  COMMENTARY {
    string id PK
    string ballId FK
    string inningsId FK
    string text
  }
  INNINGS_SUMMARY {
    string id PK
    string matchCycleId FK
    string inningsId FK
    string summary
  }
  PUSH_SUBSCRIPTION {
    string id PK
    string userId FK
    string endpoint UK
  }
```

## Neon and environment setup

The root `.env` file is local-only and is covered by `.gitignore`. Never paste connection strings into source files or commit `.env`.

- `DATABASE_URL`: Neon pooled connection string for API runtime. Keep Neon’s TLS requirement (`sslmode=require`) and pooler parameter. The sample includes a small Prisma `connection_limit` for local development.
- `DIRECT_URL`: Neon direct connection string for schema migrations and administrative CLI access. Prisma 6 reads this from `directUrl` in `prisma/schema.prisma`.
- `JWT_SECRET`: private signing secret of at least 32 bytes. Use a long random value outside local development.
- `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`: temporary local values used only by `npm run admin:create`; the command requires a new, unique email and a password of at least 16 characters.
- `PORT`: API port, default `4000`.
- `CORS_ORIGINS`: comma-separated browser origins allowed to call the API directly.
- `VITE_API_URL`, `VITE_WS_URL`: optional direct browser API/WebSocket base URLs. Leave blank for the Vite proxy.
- `VITE_API_PROXY_TARGET`, `VITE_WS_PROXY_TARGET`: local Vite proxy destinations.

Percent-encode special characters in the username/password portion of a PostgreSQL URL. Do not share the resulting string in logs, screenshots, or source control.

## Migration and seed workflow

After configuring `.env`:

```sh
npm install
npm run db:validate
npm run db:generate
npm run db:migrate:deploy
npm run db:seed
npm run db:import-json
npm run dev
```

Use `npm run db:migrate:dev -- --name describe_change` when developing a schema change. Commit the generated migration SQL, not database credentials. Use `npm run db:migrate:deploy` in an environment that applies existing migrations. `npm run db:seed` is safe to run repeatedly and creates the permanent `demo` match plus 11 players for India and 11 for Australia.

The JSON importer is a separate, explicit command. It first copies `data/demo.json` to `data/demo.json.backup` if that backup does not already exist. The source and backup are kept. It maps deliveries, cycles, innings state, users, predictions, chat, and existing commentary into the relational schema, inserts deliveries in chunks, relies on unique keys to skip duplicates, and checks persisted counts before committing. If the database has already advanced beyond the old file’s sequence, re-running import does not move active match state backwards.

## Connection pooling

Prisma Client 6 uses its query-engine-managed PostgreSQL pool. For Neon, the application URL should use the pooled `-pooler` hostname and the migration URL should use the direct hostname. The client reuses one Prisma instance per process. If absent from `DATABASE_URL`, runtime defaults add `connection_limit=5`, `pool_timeout=15`, and `connect_timeout=30`; the settings can be changed with `DB_CONNECTION_LIMIT`, `DB_POOL_TIMEOUT_SECONDS`, and `DB_CONNECT_TIMEOUT_SECONDS`. Keep `DIRECT_URL` available to Prisma CLI operations. Migrations use the direct connection rather than running DDL through the transaction pooler.

The Neon connection parameters do not repair DNS outages. During the Phase 4.1 investigation, both configured hostnames intermittently returned Node DNS `EAI_AGAIN`; Prisma then reported P1001. The pooled hostname and direct hostname were both in the correct forms, and their sanitized query options showed TLS required. The runtime URL was missing explicit pool and connection timeouts, so the defaults above now provide more time for compute activation and put a cap on per-process connections. There was no P2024 evidence of connection-pool exhaustion. Neon's status page reported all systems operational during the check, so the evidence points to a transient local/resolver path issue rather than a confirmed regional Neon incident. A cold compute remains possible but was not established as the cause.

Neon documents that compute can scale to zero after inactivity and that Prisma's default connection timeout is five seconds; its Prisma guidance recommends a longer `connect_timeout` for cold-start latency. The 30-second default here follows that guidance, while `pool_timeout` follows Prisma's documented v6 URL setting. See [Neon with Prisma v6](https://www.prisma.io/docs/orm/v6/overview/databases/neon), [Prisma v6 connection pools](https://www.prisma.io/docs/orm/v6/prisma-client/setup-and-configuration/databases-connections/connection-pool), and [Neon's status page](https://neonstatus.com/).

## Liveness, readiness, and recovery

- `GET /api/health` is a liveness check and always returns HTTP 200 with exactly `{"status":"ok"}`. It does not claim the database is available.
- `GET /api/ready` runs `SELECT 1`, coalesces concurrent probes, and returns `{"status":"ready"}` with HTTP 200 or `{"status":"unavailable"}` with HTTP 503. It exposes no connection details.
- The HTTP server listens before demo bootstrap. A transient database failure does not crash the server. Bootstrap uses bounded transient-only retries; the simulator then uses one recursive timer with exponential backoff and jitter, capped at 30 seconds after repeated failures.
- `P1001`, DNS/network errors, connection-closed errors, Prisma pool-timeout `P2024`, and Prisma client initialization failures without a surfaced code are treated as transient. Structured logs contain only an event name, a sanitized error code, and a retryable flag; WebSocket replay failures use the same sanitized logger.
- Delivery transactions are not blindly retried. A tick broadcasts only after commit and after the post-commit score snapshot succeeds. If a connection drops after commit, the next tick reads `Match.currentSequence` and persisted innings state under the advisory lock; WebSocket replay can recover the committed delivery without allocating the same sequence again.
- Auth, prediction, and other non-idempotent writes are never wrapped in automatic retry. Readiness and idempotent demo bootstrap may retry.

If DNS continues returning `EAI_AGAIN` for both connection hosts while Neon's status page is operational, test the same hostnames from another network or resolver, check VPN/firewall DNS forwarding, and confirm outbound TCP 5432 is allowed. Then run `npm run db:smoke` and `npm run verify:live-feed` again. Do not rotate or paste database credentials as a DNS troubleshooting step.

## Match sequence and restart recovery

`Match.currentSequence` is the durable high-water mark. Every `Ball` has a globally increasing `seq` for that stable `matchId`, with a database unique constraint on `(matchId, seq)`. The simulator never uses `SELECT MAX(seq) + 1`.

Each simulator tick takes a PostgreSQL transaction-scoped advisory lock namespaced by the configured database URL schema and match ID, reads the durable match/innings state, and claims or renews a short simulator lease in the `Match` row. It allocates `currentSequence + 1` while holding the lock. The same transaction inserts the delivery and commentary, updates innings score and persisted simulator JSON, settles completed-over predictions, and advances the match sequence. WebSocket publication happens only after the transaction commits. The schema comes from the URL because `current_schema()` through the Neon pooler can report `public` even for Prisma clients configured to use a temporary schema.

`Match.currentCycle`, `Match.currentInnings`, and `Innings.simulatorState` restore the active batting order, batter figures, next batter index, and current-over runs when the server starts. `MatchCycle` keeps completed simulated match cycles separate. The demo ID remains `demo` while `currentSequence` continues increasing through cycles.

## Transactions and integrity

- Unique `(matchId, seq)` protects delivery identity.
- Unique `(matchId, cycleNumber)` prevents duplicate match cycles.
- Unique `(matchCycleId, inningsNumber)` prevents duplicate innings.
- Unique `(userId, matchCycleId, inningsNumber, overNumber)` prevents duplicate predictions.
- Foreign keys tie matches to teams, cycles to matches, innings to cycles/teams, deliveries to match/cycle/innings/players, and chat/predictions/subscriptions to users.
- `AuthSession` rows belong to users and store a UUID session ID, expiry, creation time, and revocation time. They do not store bearer tokens or password material.
- Replay queries use `(matchId, seq)` in ascending order. The HTTP endpoint pages with `limit` (up to 500); WebSocket catch-up captures a high-water sequence, reads contiguous ordered pages, and buffers live events until replay completes. See `REALTIME.md` for limits and the delivery contract.
- Prediction settlement queries pending rows by cycle/innings/over and uses a conditional update from `PENDING` to `SETTLED`. This makes retrying settlement idempotent.

## Backup and recovery

For Neon, use the provider’s backup/restore controls for managed recovery. For a manual dump, run `pg_dump` against the direct connection string from a secure shell environment and store the dump outside the repository. Do not put the URL on a command line that is saved in shell history; use a protected `PGSERVICE`/password file or a secret manager. Restore into a separate database first, run `npm run db:migrate:deploy`, then verify `/api/health`, demo cycle/sequence, and delivery counts before switching the application.

The legacy JSON source and backup are not automatically deleted. They provide a local source snapshot if the first database import needs to be repeated. Do not restore both the JSON snapshot and a later database dump into a live database without checking the sequence high-water mark first.

## Current limitations

WebSocket rooms and broadcasts remain process-local; the database simulator lease prevents multiple processes from generating duplicate sequences but is not a cross-instance pub/sub layer. The Phase 5.1 isolated cadence run passed 100 deliveries with all 99 committed and receipt intervals under three seconds (max 2.279 seconds). A separate 50-client load run passed the one-second transport target, although its database transaction tail reached 6.544 seconds under load; the next delivery interval can therefore exceed three seconds during contention. The final replay retry passed against an isolated schema with 10 reconnect clients, ordered history, and live handoff. Earlier DNS `EAI_AGAIN` errors mean hosted Neon connectivity should still be checked in the target environment. The isolated WebSocket scripts accept `TEST_DATABASE_URL` and use a unique schema; see `PERFORMANCE_REPORT.md`. Other deferred features include distributed chat rate limiting, AI provider calls, background jobs, AI moderation, innings summaries, offline/PWA support, voice, and push notifications.

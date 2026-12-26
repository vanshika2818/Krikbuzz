# Krikbuzz PostgreSQL Architecture

Krikbuzz uses PostgreSQL through Prisma ORM 6.19.3. PostgreSQL is the runtime source of truth for users, match state, innings, deliveries, predictions, chat, and commentary. The server has no JSON fallback. It refuses to start if `DATABASE_URL` is not configured or the database cannot be reached.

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

Prisma Client 6 uses its query-engine-managed PostgreSQL pool. For Neon, the application URL should be the pooled endpoint and the migration URL should be the direct endpoint. `connection_limit=5` in the example is a per-process pool cap; adjust it to the Neon plan and the number of API processes. Keep `DIRECT_URL` available to Prisma CLI operations. The migration uses the direct connection instead of trying to run DDL through the transaction pooler.

## Match sequence and restart recovery

`Match.currentSequence` is the durable high-water mark. Every `Ball` has a globally increasing `seq` for that stable `matchId`, with a database unique constraint on `(matchId, seq)`. The simulator never uses `SELECT MAX(seq) + 1`.

Each simulator tick takes a PostgreSQL transaction-scoped advisory lock for the demo match, reads the durable match/innings state, and claims or renews a short simulator lease in the `Match` row. It allocates `currentSequence + 1` while holding the lock. The same transaction inserts the delivery and commentary, updates innings score and persisted simulator JSON, settles completed-over predictions, and advances the match sequence. WebSocket publication happens only after the transaction commits.

`Match.currentCycle`, `Match.currentInnings`, and `Innings.simulatorState` restore the active batting order, batter figures, next batter index, and current-over runs when the server starts. `MatchCycle` keeps completed simulated match cycles separate. The demo ID remains `demo` while `currentSequence` continues increasing through cycles.

## Transactions and integrity

- Unique `(matchId, seq)` protects delivery identity.
- Unique `(matchId, cycleNumber)` prevents duplicate match cycles.
- Unique `(matchCycleId, inningsNumber)` prevents duplicate innings.
- Unique `(userId, matchCycleId, inningsNumber, overNumber)` prevents duplicate predictions.
- Foreign keys tie matches to teams, cycles to matches, innings to cycles/teams, deliveries to match/cycle/innings/players, and chat/predictions/subscriptions to users.
- `AuthSession` rows belong to users and store a UUID session ID, expiry, creation time, and revocation time. They do not store bearer tokens or password material.
- Replay queries use `(matchId, seq)` in ascending order. The HTTP endpoint pages with `limit` (up to 500); WebSocket catch-up reads ordered pages and buffers live events until replay completes.
- Prediction settlement queries pending rows by cycle/innings/over and uses a conditional update from `PENDING` to `SETTLED`. This makes retrying settlement idempotent.

## Backup and recovery

For Neon, use the provider’s backup/restore controls for managed recovery. For a manual dump, run `pg_dump` against the direct connection string from a secure shell environment and store the dump outside the repository. Do not put the URL on a command line that is saved in shell history; use a protected `PGSERVICE`/password file or a secret manager. Restore into a separate database first, run `npm run db:migrate:deploy`, then verify `/api/health`, demo cycle/sequence, and delivery counts before switching the application.

The legacy JSON source and backup are not automatically deleted. They provide a local source snapshot if the first database import needs to be repeated. Do not restore both the JSON snapshot and a later database dump into a live database without checking the sequence high-water mark first.

## Current limitations

This phase does not add Redis fan-out, distributed chat rate limiting, AI provider calls, background jobs, AI moderation, innings summaries, offline/PWA support, voice, or push notifications. The WebSocket server currently broadcasts from the single active application process; the database simulator lease prevents multiple processes from generating duplicate sequences but is not a cross-instance WebSocket pub/sub layer.

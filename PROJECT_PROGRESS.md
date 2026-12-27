# Krikbuzz Live — Project Progress

## Phase 2: PostgreSQL integration

**Status: Implemented and verified against the configured Neon PostgreSQL database.**

### Completed

- Added Prisma ORM 6.19.3, Prisma Client, a reusable client module, and generated `package-lock.json` dependency state.
- Added a normalized schema for users, teams, players, matches, match cycles, innings, balls, predictions, chat, commentary, innings summaries, and push subscriptions.
- Added database uniqueness, indexes, foreign keys, per-process connection pooling configuration, and a direct migration URL for Neon.
- Added the initial migration and applied it to the configured database.
- Seeded the permanent `demo` match and two 11-player teams.
- Imported the prior local JSON state: 1,206 deliveries across five cycles and 50 commentary rows. Created a one-time JSON backup and kept the source file.
- Replaced runtime JSON reads/writes with PostgreSQL-backed routes and simulator state.
- Added transaction-locked sequence allocation, a short simulator lease, restart recovery, ball persistence before WebSocket publication, paged replay, and prediction settlement in the same transaction as over completion.
- Kept the existing auth, match, prediction, leaderboard, chat, Ask, simulation, and WebSocket API routes.
- Added environment-based database/API configuration, the required health response, a Prisma command wrapper, and a development API readiness gate.
- Added PostgreSQL smoke checks that clean up their temporary user after successful verification.
- Kept the legacy `/api/matches` team-name shape and release the simulator lease on graceful shutdown.

### Commands verified

- `npm install @prisma/client@6.19.3 --no-audit --no-fund`
- `npm install --save-dev prisma@6.19.3 --no-audit --no-fund`
- `npm run db:validate`
- `npm run db:generate`
- `npm run db:migrate:deploy`
- `npm run db:seed`
- `npm run db:import-json`
- `npm run db:smoke`
- `npm run build`
- `npm run dev`
- `npm start`
- Production checks: `/api/health` returned `{"status":"ok"}`, the frontend returned HTTP 200, and match `demo` returned persisted state.
- Restarted `npm run dev` and replayed persisted WebSocket deliveries from an earlier cursor.

All checks passed. The repeated JSON import preserved the live sequence and verified 1,206 legacy deliveries, six cycles, and 50 commentary rows without changing the source or backup. The smoke checks passed for database health, signup/login, sequence resume, ordered WebSocket delivery, persisted/replayable balls, chat persistence, duplicate prediction rejection, and leaderboard reads. After restarting the API, WebSocket replay returned deliveries newer than cursor `1263`. The browser showed the live match page at `http://127.0.0.1:5173/` with a changing score and commentary.

Prisma currently emits a deprecation warning for the Prisma 6 `package.json#prisma.seed` setting. Prisma 6.19.3 is intentionally pinned for the current schema and JavaScript setup; migrate this setting to `prisma.config.ts` when upgrading Prisma.

### Next phases

1. Add Redis pub/sub and distributed rate limits.
2. Add real AI commentary, moderation, grounded Q&A phrasing, and innings summaries through background jobs.
3. Add the 50-client WebSocket load test and broader automated tests.
4. Add PWA/offline scorecard, voice input, and wicket push notifications.

## Phase 3: Secure authentication and authorization

**Status: Implemented; database migration, isolated authentication tests, build, and local production startup verified.**

### Completed

- Preserved bcrypt compatibility with existing cost-10 password hashes and set cost 12 for new signup/admin hashes.
- Added signup validation (normalized email, bounded name, 12-character password minimum and bcrypt byte limit), duplicate-email handling, safe user responses, and public-signup `FAN` enforcement.
- Added 15-minute HS256 JWTs with issuer/audience/signature/expiry validation and a minimum 32-byte environment secret.
- Added PostgreSQL-backed `AuthSession` records, `GET /api/auth/me`, `POST /api/auth/logout`, server-side revocation, and live database role reads for permission changes.
- Added reusable authentication and role middleware, admin-only simulation, and per-IP signup/login rate limits.
- Added `npm run admin:create`, which provisions only a new administrator from `ADMIN_*` environment variables.
- Updated the existing auth modal with password visibility, signup password guidance, accessible error announcements, a restored profile, initials avatar, profile menu, and logout. Guest match viewing remains available.
- Added `AUTHENTICATION.md` and an isolated-schema auth integration suite.

### Verification performed

- `npm run db:validate` passed.
- `npm run db:generate` passed using Prisma 6.19.3.
- `npm run test:auth` passed in a unique temporary PostgreSQL schema; the suite removed that schema afterward.
- The suite passed signup/login, normalized email, duplicate signup, invalid fields/credentials, injected ADMIN role rejection, missing/tampered/expired token rejection, profile and response hash checks, bcrypt cost-10 compatibility, authenticated chat and prediction writes, public leaderboard/history, 401/403 admin boundaries, admin provisioning, current-role revocation, logout invalidation, signup/login 429 limits, WebSocket replay, and ball persistence.
- `npm run db:migrate:deploy` applied only `20261226130000_auth_sessions`; no reset was run.
- `npm run build` passed.
- `npm start` launched the production app; health returned `{"status":"ok"}`, the demo match was readable, `/api/auth/me` without a token returned 401, and the frontend returned HTTP 200.
- Browser inspection confirmed the dashboard remains available as a guest and the login/signup forms, password toggle, and signup password hint render.

### Remaining authentication limitations

- The rate limiter is per-process memory and must move to Redis before multi-instance deployment.
- The bearer token remains in `localStorage` to preserve the current API contract; a successful XSS could read it.
- Tokens last 15 minutes with no refresh flow. Users sign in again after expiry.
- Password recovery, MFA, admin management UI, and scheduled expired-session cleanup are not implemented.

## Phase 4: Cricket simulation and scoring engine

**Status: Core engine, migration, isolated PostgreSQL integration, and build implemented. The configured runtime PostgreSQL endpoint later became unreachable (Prisma P1001), so the persistent local server/browser verification remains incomplete. Changes remain uncommitted.**

### Implemented

- Added a pure delivery state transition, seeded phase-weighted outcome generation, rate/overs helpers, batting and bowling figures, partnerships, fall of wickets, and innings result helpers under `server/cricket/`.
- Replaced the inline simulator with the engine-backed transaction path while retaining the PostgreSQL advisory lock, persisted match sequence, lease, and post-commit WebSocket broadcasts.
- Added the additive Prisma migration `20261227100000_cricket_engine` for extras, completed runs, dismissal/free-hit state, toss, and cycle result fields. No reset or data rewrite was run.
- Added scorecard, stats, innings, and history read routes; updated the guest dashboard with live scorecard figures and simulated-match labeling.
- Changed the timer to a non-overlapping recursive schedule.
- Added 37 deterministic scoring checks and 1,000 in-memory seeded full matches with score, wicket, ball, and bowler-delivery invariants.
- Added `CRICKET_ENGINE.md` and this phase record.

### Verification

- `npm run test:cricket`: 37 deterministic checks passed; 1,000/1,000 full matches passed; 0 invariant failures; 16 ties; mean combined runs 395.8; mean wickets 8.3; about 19 seconds.
- `npm run db:validate`, `npm run db:generate`, and `npm run build` passed.
- `npm run db:smoke` passed against a unique temporary PostgreSQL schema, including migration application, API startup, admin simulation, persisted WebSocket replay, prediction settlement/leaderboard, auth checks, and schema cleanup.
- `npm run db:migrate:deploy` first hit a transient P1001, then succeeded and applied only `20261227100000_cricket_engine` to the configured `public` schema. No reset was run.
- Local server startup succeeded on port 4102 with a process-only `DATABASE_URL=DIRECT_URL` override, and `/api/health` returned `{"status":"ok"}`. The subsequent match snapshot failed because the configured Neon connection became unreachable (P1001); the dashboard rendered but showed replayed ball data without a successful snapshot. Full runtime/browser verification remains incomplete.

### Remaining issues

- The migration was applied to the configured `public` schema; the later blocker is intermittent DNS reachability, not a pending schema change.
- The probability generator uses coarse role-based abilities and phase/chase aggression; no player-specific ability ratings are stored yet.
- Run-out crossing/overthrow edge cases and uncommon dismissals are simplified as documented in `CRICKET_ENGINE.md`.

## Phase 4.1: PostgreSQL connectivity and dashboard recovery

**Status: Reliability changes implemented and unit/integration checks passed. Full live-feed timing verification remains externally blocked by intermittent DNS failures.**

### Diagnosis

- Sanitized inspection showed the runtime `DATABASE_URL` uses the Neon `-pooler` hostname, `DIRECT_URL` uses the direct hostname, and both require TLS. Neither URL initially specified explicit Prisma pool/connect timeouts.
- Node DNS lookup returned `EAI_AGAIN` for both hosts on repeated checks. Prisma surfaced P1001. The Neon status page reported all systems operational at investigation time. This establishes a temporary resolver/network-path failure in this environment; it does not establish a Neon compute suspension or connection exhaustion.
- Prisma remained a singleton. No evidence of duplicate Prisma clients or P2024 pool exhaustion was found.

### Changes

- Added pooled connection defaults: limit 5, pool timeout 15 seconds, connect timeout 30 seconds, all configurable by `DB_*` environment values.
- Kept liveness available without PostgreSQL and added `/api/ready` with a coalesced, bounded database probe.
- Added transient error classification (including Prisma initialization errors without a surfaced P-code), bounded exponential retry with jitter for readiness/bootstrap only, structured sanitized error logs, and a single simulator recovery timer with capped backoff.
- The simulator does not retry a delivery transaction. It publishes only after commit and a successful post-commit snapshot; the next tick resumes from the persisted sequence under the advisory lock.
- Added frontend stale-data messaging, preserved last-known score state, bounded snapshot retry, and exponential WebSocket reconnect.
- Added `npm run test:db-reliability` and an isolated `npm run verify:live-feed` command.

### Verification

- `npm run db:validate`, `npm run db:generate`, `npm run test:auth`, `npm run test:cricket`, `npm run test:db-reliability`, and `npm run build` passed.
- The auth suite verified health/readiness, demo startup, authentication, simulator writes, and persisted WebSocket replay in a temporary schema; cleanup passed.
- The isolated 30-delivery command first failed migration with P1001 and could not verify cleanup during that outage. A later retry applied the temporary schema and cleaned it successfully, but no 30-ball sample arrived before the verification timeout; no delivery intervals were collected.
- The healthy-database live dashboard and refresh restoration remain unverified in this pass. The outage dashboard showed `RECONNECTING` and the last-score fallback; the browser console had no warning/error entries. No healthy-database console result is claimed.
- `npm run test:db-outage` passed against a deliberately invalid database hostname after the classifier update: liveness stayed HTTP 200, readiness returned HTTP 503, the server process remained alive, and no delivery event was broadcast without persistence.

### Remaining action

Retry `npm run db:smoke` and `npm run verify:live-feed` after DNS resolves. If `EAI_AGAIN` persists while Neon reports operational, check the local DNS resolver, VPN/firewall path, and outbound TCP 5432. The app’s connection configuration, liveness endpoint, and simulator recovery behavior are now in place.

## Phase 5: WebSocket reliability and performance

**Status: Reliability implementation complete; the 50-client transport SLA, strict 100-delivery cadence check, and final replay retry passed.**

- Replaced the global `wss.clients` broadcast loop with match-specific room sets and one shared serialized frame per live event. Ball frames include top-level `seq`, generation, commit, and server-send timestamps while retaining the existing nested `ball` object.
- Added strict WebSocket upgrade validation, ascending contiguous replay through a database high-water sequence, duplicate suppression at handoff, bounded replay/send buffers, slow-client close `1013`, malformed/oversized payload handling, allowed-origin validation, and ping/pong cleanup.
- The browser persists a `demo`-scoped cursor and score cache, filters duplicates, detects gaps and fetches the HTTP ball pages, uses jittered reconnect, and handles network online/offline events with one connection generation.
- Added isolated-schema `npm run test:ws-load` and `npm run test:ws-replay`, plus `docker-compose.test.yml` and `TEST_DATABASE_URL` support. Results are written under ignored `test-results/`.
- Reduced database work inside each committed delivery, and removed per-client database reads from the normal WebSocket connect path. Reconnect replay uses a bounded recent-delivery ring and coalesces overlapping PostgreSQL page reads.
- `npm run test:ws-load` passed with 50/50 clients and all 1,500/1,500 expected receipts, zero missing, duplicate, or out-of-order deliveries, and zero disconnects. Latest server-send receipt latency was p95 7 ms and max 9 ms. A transaction tail reached 6.544 seconds under the 50-client load, so the cadence is not a hosted-service guarantee under all contention conditions.
- The first post-change replay attempt timed out before isolated server readiness. Its retry passed with 20 persisted offline deliveries, 10 concurrent reconnect clients, 77 ordered replay frames per client, successful post-high-water live delivery, and zero missing, duplicate, out-of-order, or disconnected clients. Invalid/missing cursors returned 400; malformed/oversized frames closed with 1007/1009.
- The benchmark and replay run succeeded against temporary PostgreSQL schemas. Docker CLI is present, but Docker Compose and Docker socket access are unavailable here; Neon availability can still vary because earlier checks returned DNS `EAI_AGAIN`.
- See [REALTIME.md](./REALTIME.md) for the replay contract and [PERFORMANCE_REPORT.md](./PERFORMANCE_REPORT.md) for the full measurements and local database setup.

## Phase 5.1: Simulator cadence optimization

**Status: The strict 100-delivery cadence check passes on an isolated PostgreSQL schema. Replay needs a clean rerun after a test-server readiness timeout.**

- Added monotonic deadline scheduling and `simulator_tick_profile` timings for scheduler delay, lock/state query, engine work, persistence query, transaction/commit, broadcast, and event-loop delay. The development default is `SIMULATION_INTERVAL_MS=1500`; it remains configurable.
- Reduced score snapshot database work by storing bowler maiden and active-over conceded-run counters in `Innings.simulatorState`. Legacy states are normalized with one grouped delivery query and then retain the counters.
- Combined the final first-innings delivery with creation of innings two and the `Match.currentInnings` update in one atomic persistence statement. This removed the separate lifecycle transaction that previously pushed the measured boundary interval above three seconds.
- `npm run test:cadence` passed 100 consecutive deliveries: all 99 commit intervals and all 99 client receipt intervals were at or below 3,000 ms. Commit average 1,584.90 ms, p95 2,057 ms, max 2,279 ms; receipt average 1,584.87 ms, p95 2,057.18 ms, max 2,278.66 ms. Prediction settlement and innings transition were verified; zero database failures occurred. Raw results are in ignored `test-results/cadence-latest.json`.
- `npm run test:ws-load` passed all 1,500/1,500 receipts from 50 clients with no missing, duplicate, out-of-order, or disconnected clients. Transport p95 was 7 ms and max 9 ms. One database commit reached 4.567 seconds, demonstrating that the strict cadence result does not imply a universal hosted-load guarantee.
- `npm run verify:live-feed` passed 30 deliveries with interval average 1.519 seconds and max 2.472 seconds (the first zero interval includes replay/start handling). `npm run test:db-reliability` and `npm run test:db-outage` passed. `npm run db:smoke` passed the auth/persistence suite and removed its temporary schema.
- `npm run db:validate`, `npm run db:generate`, `npm run build`, `npm run test:cricket` (38 deterministic cases and 1,000 seeded matches), and `npm run test:auth` passed. The auth test removed its temporary schema. The replay retry also passed after the first server-readiness timeout.
- No Prisma schema or migration change was required. No remote, staging, commit, or push operations were performed.

## Phase 6: Predictions and live leaderboard

**Status: Implementation complete; production build passed. Prediction integration suite is blocked by intermittent Neon availability and did not complete all assertions.**

- Added bucket label validation and scoring (10 points for a match, 3 for an adjacent bucket, otherwise 0), authenticated prediction history and next-over state, top-ten leaderboard statistics, personal rank/accuracy, and leaderboard WebSocket events.
- Prediction submissions now share the simulator’s schema-scoped PostgreSQL advisory lock and retain the database uniqueness constraint for one prediction per user, cycle, innings, and over. Delivery settlement is conditional on pending status, includes extras, and settles an incomplete over when the innings ends.
- Added isolated `npm run test:predictions` coverage for scoring, duplicate requests, first-delivery locking, settlement, history, leaderboard, and cycle isolation. The test server can pause its simulator through `SIMULATOR_ENABLED=false`; the normal default remains enabled.
- Verification: `npm run build` passed. `npm run test:predictions` reached and passed scoring, authenticated submission, duplicate protection, WebSocket leaderboard, first-extra locking, and extras-inclusive settlement checks in one run, then exposed and led to a schema-aware leaderboard fix. Later complete runs could not be obtained: Neon setup intermittently returned P1001 or the isolated server readiness timed out. No passing full-suite result is claimed.
- No database migration was needed. Re-run `npm run test:predictions` once Neon is consistently reachable.

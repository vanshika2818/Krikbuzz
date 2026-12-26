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

- Apply the additive migration once PostgreSQL is reachable, then run the isolated auth suite and database smoke suite before relying on the new runtime service.
- The probability generator uses coarse role-based abilities and phase/chase aggression; no player-specific ability ratings are stored yet.
- Run-out crossing/overthrow edge cases and uncommon dismissals are simplified as documented in `CRICKET_ENGINE.md`.

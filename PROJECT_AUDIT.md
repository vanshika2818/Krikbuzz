# Krikbuzz Live — Project Audit

**Audit scope:** Read-only inspection of the current workspace project. This report is the only file added for this phase. No application code, Git remotes, or existing files were changed.

> **Phase 2 and 3 update:** The initial audit below records the pre-database/pre-auth-hardening state and is retained as project history. PostgreSQL is now the runtime source of truth through Prisma 6.19.3. Authentication now uses expiring, revocable sessions, current database roles, rate limits, and a separate admin provisioning command. The additive session migration and isolated auth suite passed. See [PROJECT_PROGRESS.md](./PROJECT_PROGRESS.md), [DATABASE.md](./DATABASE.md), and [AUTHENTICATION.md](./AUTHENTICATION.md) for current behavior and remaining limitations. Earlier statements about JSON runtime storage, a JWT fallback, no token expiry, and no admin bootstrap are historical.

## 1. Current implementation status

This is a small single-process prototype with a polished React dashboard and one Express/WebSocket server. It demonstrates the intended product shape, but it is not yet a production-ready or hackathon-complete implementation.

The browser shows India vs Australia, score, batters, a recent-delivery strip, commentary, predictions, leaderboard, fan chat, and a match Q&A panel. The server creates a simulated delivery every 2.5 seconds, stores a bounded event history and application state in `data/demo.json`, exposes REST endpoints, and broadcasts match and chat messages to connected WebSocket clients.

The dashboard’s “AI COMMENTARY” and “AI POWERED” labels overstate the current implementation: commentary is built from fixed templates, and Q&A is a few regular-expression branches over in-memory state. There is no AI provider integration, AI moderation, queue, or innings-summary generation.

The frontend and backend could not be launched during this audit. There is no `node_modules` directory or lockfile, and the prior build attempt reported `vite: not found`. The current environment did not complete npm dependency installation, so frontend/runtime behavior and performance remain unverified. `node --check server/index.js` passed in the earlier workspace check; this is not a substitute for app tests.

## 2. Existing technology stack

| Area | Current implementation |
|---|---|
| Frontend | React 18, Vite, JavaScript/JSX, hand-written CSS |
| Backend | Node.js ES modules, Express 4 |
| Realtime | Native `ws` WebSocket server, `/ws?matchId=demo&since=N` |
| Authentication | bcryptjs password hashing, JWT bearer tokens |
| Storage | One local JSON file at `data/demo.json`; in-memory state is authoritative while the process runs |
| Environment | dotenv is loaded; `.env.example` defines `PORT` and `JWT_SECRET` only |
| Build / run | npm scripts for Vite, Node watch, build, and production start |
| Tests | No test script, test files, or test dependencies found |
| Deployment support | No Docker, database migrations, Redis config, or deployment manifest found |

There is no TypeScript, PostgreSQL, MongoDB, Prisma, Redis, BullMQ, service worker, Web App Manifest, push-notification setup, or speech API integration in the inspected project.

## 3. Completed requirements

“Completed” here means a basic local implementation exists, not that the requirement has passed automated or load testing.

- **Fan signup and login:** Signup hashes passwords with bcryptjs and assigns the `fan` role. Login returns a signed JWT. Auth middleware verifies bearer tokens.
- **Server-side admin check:** `POST /api/matches/demo/simulate` checks the JWT role and returns 403 for a normal fan. There is no supported admin provisioning flow, so this path is not usable through the product as shipped.
- **Demo simulator:** The server maintains the `demo` ID and generates deliveries on a 2.5 second timer. It models runs, wickets, legal deliveries, wides/no-balls, batter scores, strike changes, overs, run rate, innings changes, and match cycles at a basic level.
- **Delivery sequence:** `seq` increases and is retained through simulated cycles. Delivery history is kept in the local state file, capped at 2,500 entries.
- **Basic WebSocket feed:** Native WebSockets broadcast ball and score messages. Connections can provide `since`; the server sends retained deliveries above that sequence and then a snapshot.
- **Basic prediction flow:** Authenticated fans can submit one of three buckets for a target over. The server rejects a second prediction for the same user/cycle/innings/over and awards 10, 3, or 0 points when the over ends.
- **Basic fan chat:** Authenticated users can post messages. Messages are broadcast to connected clients, and the server applies a per-process limit of five messages per ten seconds.
- **Basic responsive presentation:** CSS includes mobile breakpoints and a dark visual treatment. Signup/login, match, chat, prediction, and Q&A surfaces are present.
- **Grounded-answer intent:** Unsupported questions receive a fixed refusal, and supported answers use values from current local state. This is rule-based code rather than an LLM-grounding pipeline, and some calculations are incorrect (see bugs below).

## 4. Partially completed requirements

- **Authentication and roles:** Hashing, JWT verification, and a fan/admin check exist. The JWT secret has an insecure fallback, tokens have no expiry, admin creation is not implemented, and there is no user/session management beyond local storage.
- **Cricket data model:** Basic event fields and legal-ball arithmetic exist, but there is no normalized innings, batter, bowler, match-cycle, or scorecard model. State resets at innings boundaries and loses the first innings’ current score from the active snapshot. Wicket/batter and delivery semantics need stronger validation.
- **WebSocket replay:** Basic `since` replay exists, but only the latest 2,500 balls remain. There is no cursor-expired response, replay pagination, explicit gap detection, Redis fan-out, slow-client handling, heartbeat, metrics, or tested delivery SLA. A snapshot follows replay, but there is no durable transactional event/outbox design.
- **Predictions and leaderboard:** Basic scoring exists. There is no database uniqueness constraint, leaderboard identity is keyed by display name, and the UI does not reset the selected prediction on later overs. The lock calculation uses legal-ball count only, so a wide/no-ball before the first legal delivery does not lock the over.
- **Chat and moderation:** Basic validation, a small English blocked-word regex, and local rate limiting exist. This is neither AI moderation nor robust multilingual abuse detection, and the controls do not coordinate across processes.
- **Commentary and Q&A:** Delivery templates and a small set of deterministic Q&A branches exist. No model is called, no asynchronous commentary job is created, and no AI innings summary exists. The Q&A top-scorer answer considers only the current two batters, not all innings batters.
- **Engineering and UX:** The UI is visually complete enough to demonstrate the concept, but the “theme” button has no behavior, the momentum chart and weather are static, connection errors are swallowed, and the page has no loading skeletons or explicit `aria-live` announcements for score updates. No test suite or repeatable CI evidence exists.

## 5. Missing requirements

- **Required persistent database:** No PostgreSQL or MongoDB. User records, predictions, chat, and delivery records currently live in one JSON document. There are no migrations, transactions, indexes, foreign keys, or uniqueness constraints.
- **Redis pub/sub:** Missing. The process-local WebSocket hub cannot fan out events between multiple backend instances.
- **50-client / one-second guarantee:** Not measured. No concurrent-client test, latency instrumentation, deployment topology, or resource limits exist.
- **AI commentary:** No AI provider, async worker, queue, retries, deduplication, or generated commentary persistence.
- **AI moderation:** Missing; a short hard-coded regex is used instead.
- **AI innings summaries:** Missing.
- **PWA offline scorecard:** No manifest, service worker, offline cache, install prompt, or offline state handling.
- **Voice-powered Ask the Match:** No microphone control or browser speech recognition/synthesis integration.
- **Wicket push notifications:** No service-worker push subscription, VAPID configuration, or notification delivery path.
- **Automated verification:** No unit/API/contract tests, reconnect tests, 50-client load test, lint/type checks, or CI configuration.
- **Production hardening:** No deployment/container configuration, request rate limiting outside chat, health/readiness distinction, structured logging, monitoring, or documented admin bootstrap procedure.

## 6. Bugs and security vulnerabilities

### Correctness and reliability

1. **Prediction controls become unusable after one successful choice.** `pick` is set once and never cleared when the next over opens. The page disables every option thereafter. The client also has no endpoint to restore the signed-in user’s existing prediction after reload.
2. **Over locking can be bypassed by an extra.** `expectedOver` depends only on `legalBalls`. A wide/no-ball does not increment that field, so a prediction can still be accepted after the over has already started.
3. **“This over” can show the wrong deliveries.** The UI takes the last six deliveries from a twelve-ball list, not deliveries filtered to the current over. Extras also share the legal-ball-derived label, which can duplicate a ball label.
4. **Top-scorer Q&A is wrong after a batter leaves the crease.** Only the current two batter objects are considered; dismissed batters are dropped from the active batter array. The response may confidently report a non-leading batter.
5. **Q&A wording is hard-coded to India.** Score and sixes answers say India even while Australia is batting in the second innings.
6. **Delivery durability is weaker than broadcast ordering suggests.** `generateBall()` starts a file save without awaiting it, then broadcasts the delivery. A process crash or write error can leave clients with a ball that was never durably stored.
7. **JSON persistence is not multi-process safe.** Each server process would hold independent state and write the same file without coordination. A crash during `writeFile` can leave invalid JSON; there is no atomic replace or recovery strategy.
8. **Replay has an unreported history gap.** Since the server retains only 2,500 deliveries, a client reconnecting behind that range silently receives an incomplete replay and a current snapshot. It is not told that events were dropped.
9. **No-ball/wide lock and scorecard semantics need a single cricket rules model.** Extra deliveries do not count as legal balls, and no-ball balls-faced is handled, but event numbering, over transitions, batter history, and innings persistence need explicit tests against cricket scenarios.
10. **UI status can mislead.** Static momentum/weather values and fixed crowd count appear live; the “AI” labels are not backed by AI. The selected prediction panel text always says India, including Australia’s innings.
11. **WebSocket event processing hides malformed payloads.** The client catches all parsing and state-update exceptions with an empty catch. A protocol error becomes silent stale UI.

### Security and abuse controls

1. **Insecure JWT fallback:** `JWT_SECRET` defaults to a committed, predictable development string. If deployed without an environment override, tokens can be forged.
2. **JWTs have no expiration:** Tokens are not short-lived and there is no refresh/revocation strategy.
3. **Tokens are stored in `localStorage`:** A future XSS bug can expose bearer tokens. Consider secure, HttpOnly, SameSite cookies or a documented short-lived-token approach with a strong CSP.
4. **No API-wide rate limit:** Signup, login, Ask, and other routes are not rate-limited. Chat’s Map limiter is process-local, resets on restart, and grows with user IDs.
5. **Chat moderation is bypassable:** A small English regex misses variants, obfuscation, non-English abuse, harassment, and context. The word `hate` can also reject benign use. No moderation audit trail exists.
6. **No WebSocket origin/connection controls:** Upgrade validates path and match ID only. There is no origin policy, maximum connection count, message-size policy at the hub, heartbeat timeout, or slow-consumer/backpressure handling.
7. **No schema validation library:** Routes rely on ad hoc property checks. Add consistent payload schemas, length limits, normalization, and safe error handling.
8. **Signup duplicate-email race:** Duplicate checks and writes are not atomic; concurrent signup requests can create duplicate accounts.
9. **Logout clears all origin local storage:** The UI uses `localStorage.clear()` instead of removing only Krikbuzz keys.

## 7. Estimated evaluation score with justification

This is a code-inspection estimate, not an evaluator result. Missing runtime verification and the absence of database/AI/load-test evidence make the score uncertain.

| Area | Estimate | Why |
|---|---:|---|
| Authentication and roles (10) | 5/10 | bcrypt, JWT middleware, fan default, and 403 role guard exist; secret fallback, no expiry, no admin bootstrap, and no user lifecycle controls remain. |
| Live feed and cricket model (12) | 6/12 | Always-running simulator, sequence, extras, legal balls, score, and run rate exist; persistent normalized match/innings model and reliable scorecard history are absent. |
| WebSocket realtime and replay (20) | 9/20 | Native `ws`, broadcasts, and `since` replay exist; replay is bounded and unverified, with no Redis, load test, metrics, or multi-instance fan-out. |
| Predictions and leaderboard (15) | 6/15 | Basic predictions and point calculation exist; lock edge case, UI one-prediction lifetime bug, no database constraint, and weak leaderboard identity remain. |
| Fan chat and moderation (10) | 4/10 | Basic real-time posting and per-process rate limit exist; moderation is a regex, not AI, and limits are not distributed. |
| AI commentary and grounded Q&A (18) | 1/18 | Templates and a few exact local-state responses exist, but there is no AI integration; top-scorer grounding is incorrect. |
| Engineering quality, testing, UX (15) | 6/15 | Responsive visual design and basic API structure exist; no tests, lockfile, build confirmation, accessible live announcements, or production observability. |
| **Estimated total (100)** | **37/100** | **Prototype-level coverage; no bonus features demonstrated.** |
| Bonus (30 additional) | **0/30** | PWA, voice, and push notifications are absent. |

## 8. Recommended architecture

Keep the existing React/Vite and Node/Express/native-WebSocket direction. Evolve the current implementation in place into a small modular monolith before splitting services:

```text
React + TypeScript + Vite
  ├─ match dashboard, prediction/chat/Q&A clients
  ├─ service worker + offline scorecard
  └─ Web Speech API voice input
           │ REST + native WebSocket
Node API (Express) ─ Auth / Match / Prediction / Chat / Ask modules
  ├─ PostgreSQL (Prisma migrations, constraints, transactions)
  ├─ Redis (pub/sub, distributed chat limits, job queue backend)
  └─ BullMQ workers
       ├─ AI commentary and innings-summary provider adapter
       └─ AI chat moderation provider adapter
           │
WebSocket hub: Redis event fan-out → match rooms → connected clients
```

### Data and event design

- Keep public match ID `demo` stable. Add `match_cycles` so each restart/cycle has independent innings while the global `seq` remains increasing.
- Store `users`, `matches`, `match_cycles`, `innings`, `deliveries`, `predictions`, `chat_messages`, `commentaries`, and optionally `push_subscriptions` in PostgreSQL.
- Give deliveries a unique `(match_id, seq)` key and an index on `(match_id, seq)`. Include cycle, innings, legal-ball index, over, delivery number, batter, bowler, bat runs, extras/type, wicket, and resulting score fields.
- Enforce one prediction with a unique key on `(user_id, match_id, cycle_id, innings, over)`. Calculate and award points in a transaction when the over closes.
- Commit each delivery before publishing it. Use a transactional outbox (or another durable publish design) to prevent broadcast-before-save data loss.
- On WebSocket reconnect, validate `since`, replay a paginated ordered range from PostgreSQL, buffer concurrent live events during catch-up, then drain the buffer in sequence order. Return an explicit cursor-expired/gap response if history is unavailable.
- Publish committed match events to Redis. Each API instance subscribes and fans out only to local clients in the relevant match room. Add heartbeat, send-buffer limits, connection metrics, and a slow-client policy.
- Enqueue one AI commentary job per committed delivery and one summary job per innings. Broadcast the live score without waiting for AI. Store generated output and include only delivery facts supplied by the backend.
- Keep Ask the Match numeric facts in backend queries/calculations. Have an LLM classify intent or phrase already-verified values; reject unsupported questions. Make provider failure behavior explicit.
- Moderate chat before saving or broadcasting. Use a bounded provider timeout and a defined failure policy; persist moderation outcome and apply distributed Redis rate limits before the moderation call.

## 9. Prioritized implementation roadmap

### P0 — Make the current baseline reproducible

1. Install dependencies in a network-enabled environment, create and commit a lockfile, and verify `npm run build` and server startup.
2. Add focused tests for auth role checks, simulator rules, prediction locking/scoring, chat throttling, WebSocket sequence/replay, and Q&A calculations.
3. Fix the documented correctness defects before layering on new features, especially prediction state/locking, batter history, innings-aware answers, and current-over rendering.

### P1 — Move persistence to PostgreSQL

1. Add schema and migrations for users, match cycles, innings, deliveries, predictions, chat, and commentary.
2. Replace `data/demo.json` state reads/writes with repositories and transactions. Preserve the `demo` ID and monotonic sequence across restarts.
3. Add unique indexes, query indexes, pagination, safe admin bootstrap, and integration tests.

### P2 — Make realtime replay measurable and scale-ready

1. Persist delivery before publication and add durable replay cursors with explicit gap handling.
2. Add Redis pub/sub, match rooms, heartbeat and backpressure behavior, plus connection/event/latency metrics.
3. Add the 50-client test: every client records every sequence, verifies order/no gaps, and measures generated-to-received latency against the one-second target.

### P3 — Correct prediction and leaderboard lifecycle

1. Model over start/close from delivery events, including extras, rather than deriving lock state only from legal-ball count.
2. Restore the user’s prediction on page load and reset controls when the next prediction window opens.
3. Score in a transaction at over close and query leaderboard from persisted points with stable user IDs.

### P4 — Implement chat moderation and AI features

1. Add configurable AI provider adapters and a bounded worker queue. Generate commentary asynchronously after each ball is committed and persist it once.
2. Add moderation with multilingual tests, rate-limit coordination in Redis, provider timeouts, and audit records.
3. Implement innings summaries from verified database aggregates.
4. Expand Ask the Match intents and tests; ground every numeric answer in data queries and refuse unsupported questions.

### P5 — Product quality and bonus features

1. Add accessible live regions, loading/error/empty/offline states, real theme behavior, keyboard-safe modal behavior, and remove simulated live metrics.
2. Add Web App Manifest and service worker with a clearly marked cached scorecard and stale timestamp.
3. Add voice input with browser capability detection and a typed-input fallback.
4. Add wicket push subscription and delivery flow with consent and service-worker handling.

### P6 — Release evidence

1. Add API/contract/integration tests and CI.
2. Run simulator rule scenarios, reconnect replay tests, security checks, and the 50-client load test.
3. Document environment setup, database/Redis services, admin creation, AI provider setup, demo credentials, and deployment.

## 10. Exact files that need modification

### Existing files

- `package.json` — add database/Redis/queue/AI/PWA/test dependencies and scripts; create a lockfile through the chosen package manager.
- `README.md` — correct current capability claims, setup, admin bootstrap, provider requirements, test commands, architecture, and deployment instructions.
- `server/index.js` — split into route modules, simulator/domain services, repositories, auth middleware, AI workers, moderation, and WebSocket hub; remove JSON-file persistence and hard-coded fallback secret.
- `src/main.jsx` — fix prediction lifecycle, over filtering, innings-aware wording, error feedback, accessible live updates, voice UI, and real data states. Split components/hooks as the feature set grows.
- `src/styles.css` — retain the visual system while adding accessible focus states, loading/offline/error states, and responsive offline/voice/push states.
- `index.html` — add PWA-related metadata and links to manifest/icons when PWA work begins.
- `vite.config.js` — configure any PWA plugin and retain development API/WebSocket proxy behavior.
- `.env.example` — document PostgreSQL, Redis, JWT, AI provider, worker, VAPID, and public URL settings without secrets.
- `.gitignore` — ignore generated test/build artifacts and local env files; stop treating the local database file as app persistence.

### New files and directories

- `prisma/schema.prisma` and `prisma/migrations/` (or an equivalent migration directory) — relational schema and migrations.
- `server/routes/`, `server/services/`, `server/repositories/`, `server/ws/`, `server/jobs/`, and `server/lib/` — modular server implementation.
- `server/queues/` — BullMQ queues and worker registration if BullMQ is selected.
- `public/manifest.webmanifest`, `public/sw.js`, and app icons — PWA install/offline behavior.
- `tests/unit/`, `tests/integration/`, and `tests/load/` — rule, contract, reconnect, and 50-client coverage.
- `Dockerfile`, `docker-compose.yml`, and CI workflow — reproducible local services and validation, if containerized development is chosen.

## Git and workspace finding

The workspace directory does not resolve as its own Git repository. `git -C . rev-parse --show-toplevel` resolves to `/home/vanshika`, and the only configured `origin` is `https://github.com/vanshika2818/Annotex_main.git` for both fetch and push. Git reports `No commits yet on main` and a large set of unrelated untracked paths under the home directory; it does not report tracked project files under this workspace. The requested `Krikbuzz` remote is therefore not connected to this workspace. This audit did not change the remote or stage/push any files.

## Phase 4 addendum — 2026-12-27

The earlier audit's Git paragraph is historical and predates the independent child repository setup. Current phase work is in the Krikbuzz child repository and remains uncommitted; no remote was changed.

### Implemented in this phase

- Pure cricket delivery state transitions, seeded outcome generation, rates, player stats, extras, strike/free-hit logic, partnership and fall-of-wickets state, and result helpers.
- Transactional integration retaining the match advisory lock, monotonic sequence allocation, prediction settlement, and post-commit WebSocket publishing.
- New read endpoints for scorecard, statistics, innings, and cycle history; frontend scorecard display and simulated-match label.
- Additive Prisma migration `20261227100000_cricket_engine` and `npm run test:cricket`.

### Verification and blockers

- 37 deterministic rule checks and 1,000 full in-memory simulations passed with 0 invariant failures (16 ties, mean combined runs 395.8, mean wickets 8.3, ~19 seconds).
- Prisma schema validation, client generation, and Vite production build passed.
- `npm run db:smoke` passed in a temporary isolated PostgreSQL schema, including migration application, auth, admin simulator transaction, replayed persisted delivery, prediction settlement/leaderboard, and cleanup.
- Migration deployment initially returned P1001, then successfully applied `20261227100000_cricket_engine` to the configured `public` schema. No reset was run.
- Server startup succeeded on port 4102 with a process-only direct-URL override and health returned `{"status":"ok"}`. Match snapshot requests later failed with P1001 when Neon became unreachable. The dashboard rendered, but live snapshot and complete scorecard verification did not pass.
- `scripts/smoke-postgres.js` still directly targets the configured database; `npm run db:smoke` now invokes the isolated-schema suite instead.

### Remaining engineering concerns

- Player-specific ability ratings are not stored; role-based ability factors and phase/chase aggression are used.
- Run-out crossing and uncommon cricket edge cases remain simplified as described in `CRICKET_ENGINE.md`.

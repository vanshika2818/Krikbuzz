# WebSocket performance and replay report

## Acceptance target

The requested acceptance target is 50 concurrent standard WebSocket clients, 30 consecutive deliveries, 1,500 expected receipts, zero missing/duplicate/out-of-order messages, and every measured server-send-to-client receipt under 1,000 ms.

## Current measurements

### Before and after

| Measure | Previous baseline | Phase 5.1 result |
| --- | ---: | ---: |
| Maximum delivery interval | 4.853 s (`verify:live-feed`; 3.959 s in the old 50-client run) | 2.279 s in the strict 100-delivery run |
| WebSocket send-to-receipt p95 / max | 14 ms / 23 ms | 7 ms / 9 ms under 50-client load |
| 50-client receipts | 1,500 / 1,500 | 1,500 / 1,500 |

The current `npm run verify:live-feed` run also passed 30 deliveries. Its interval summary reported min 0.000 s, average 1.519 s, and max 2.472 s; the initial zero includes replay/start handling.

### Bottleneck and region analysis

In the strict run, engine/player computation averaged 0.48 ms and event-loop delay peaked at 28.11 ms. Lock acquisition measured inside PostgreSQL averaged 0.01 ms. By contrast, the app-to-database lock/state query round trip averaged 362.20 ms, the write/persistence round trip averaged 421.37 ms, and transaction commit averaged 735.24 ms. PostgreSQL round trips and commit acknowledgement dominate this sample; Node computation, lock contention, serialization, broadcast, and event-loop work do not explain its delivery time. Under the separate 50-client load, commit reached 4.567 seconds and total transaction time reached 6.544 seconds.

The configured hosted database host is Neon US East (`us-east-2`). The backend's physical deployment region is not exposed by this local run, so these measurements cannot prove that geographic distance is the cause. They do show substantial client-observed database latency. Deploy the backend in the same Neon region, use the pooled runtime endpoint, and repeat both strict cadence and 50-client tests from that deployment. This is a recommendation only; no infrastructure or database was migrated.

### Strict 100-delivery cadence

The latest `npm run test:cadence` completed against an isolated PostgreSQL schema with 100 consecutive live deliveries and 100 matched simulator profiles:

| Measurement | Result |
| --- | ---: |
| Committed intervals (99) | average 1,584.90 ms, p95 2,057 ms, max 2,279 ms |
| Client receipt intervals (99) | average 1,584.87 ms, p95 2,057.18 ms, max 2,278.66 ms |
| Generation intervals (99) | average 1,584.23 ms, p95 2,022 ms, max 2,277 ms |
| Intervals over 3,000 ms | 0 committed, 0 client receipt, 0 generation |
| Database transactions (100) | average 1,519.41 ms, p95 2,013 ms, max 2,274.72 ms |
| Lock/state query round trip | average 362.20 ms, p95 421.40 ms, max 786.16 ms |
| Write/persistence round trip | average 421.37 ms, p95 570.12 ms, max 927.92 ms |
| Transaction commit average | 735.24 ms |
| Engine/player calculation average | 0.48 ms |
| Event loop delay | average 21.40 ms, max 28.11 ms |
| Prediction settlement / innings transition | passed / passed |

An earlier run on the same code before the first-to-second innings transition was folded into the final delivery transaction had one boundary interval at 3.598 seconds. After the change, the strict rerun passed. The ordinary delivery transaction persists the ball, commentary, prediction settlement, scoreboard, sequence, and first-to-second innings transition atomically where applicable. Maiden and current-over bowler counters are incremental, removing the full current-innings delivery scan from normal score snapshots. Legacy simulator states use one grouped historical aggregate to initialize missing counters.

### 50-client WebSocket load

The latest `npm run test:ws-load` completed against an isolated PostgreSQL schema:

| Measurement | Result |
| --- | ---: |
| Connected clients | 50 / 50 |
| Consecutive deliveries | 30 (sequences 1–30) |
| Expected / actual receipts | 1,500 / 1,500 |
| Missing / duplicate / out of order | 0 / 0 / 0 |
| Disconnected clients | 0 |
| Server-send-to-receipt latency | p50 3 ms, p95 7 ms, p99 8 ms, max 9 ms |
| Generation interval | average 1,888 ms, p95 2,711 ms, max 6,551 ms |
| Database transaction | average 1,852 ms, p95 2,703 ms, max 6,544 ms |
| Transaction commit | average 905 ms, p95 1,379 ms, max 4,567 ms |
| Profiles matched | 30 / 30 |
| Total benchmark duration | 50,651 ms |

The 50-client one-second transport target passed. This run also observed one large PostgreSQL transaction/commit tail while the 50 clients were connected; the separate strict cadence test passed without concurrent client load. Thus the cadence requirement was met in its strict 100-delivery acceptance run but is not established as a hard hosted-service guarantee under all database load and network conditions.

### Replay

The first post-change `npm run test:ws-replay` attempt timed out while waiting for the isolated server to become ready. A retry passed: 20 deliveries were persisted during disconnection, the server restarted at sequence 105, 10 concurrent reconnect clients each received 77 ordered replay frames and live frames after the captured high-water mark. Missing, duplicate, out-of-order, and disconnected counts were zero. Invalid/missing cursors returned 400; malformed and oversized frames closed with 1007 and 1009.

`npm run verify:live-feed` had previously passed 30 deliveries, but its earlier interval sample reached 4.853 seconds before the Phase 5.1 scheduler and lifecycle changes. The strict 100-delivery result above is the latest cadence measurement.

The latest local machine-readable results, when present, are written under ignored `test-results/` files:

- `test-results/ws-load-latest.json`
- `test-results/ws-replay-latest.json`
- `test-results/cadence-latest.json`

These are local test outputs and are not committed. A passing load report must include all 1,500 receipts and zero failures; partial results remain a failure.

## Measurement method

The load harness opens 50 ordinary `ws` clients from the same test machine. Each ball includes `serverSentAt`, captured immediately before broadcast. Receipt latency is `client Date.now() - serverSentAt`; both clocks are on the same host, avoiding cross-machine clock offset. `ball.persistedAt` comes from PostgreSQL's `createdAt`, so commit-to-receipt figures can still include database/server clock skew and should be treated as approximate outside a single local host. Generation intervals use successive `serverSentAt` values. The script reports min, average, p50, p95, p99, max, missing, duplicate, out-of-order, disconnect, duration, and measurable process RSS.

## Local PostgreSQL option

`docker-compose.test.yml` describes a disposable PostgreSQL 16 database on `127.0.0.1:55432`. This environment has Docker CLI but no Compose plugin and cannot access `/var/run/docker.sock`, so that local server could not be started here. To use it on a machine with Docker Compose:

```bash
docker compose -f docker-compose.test.yml up -d
export TEST_DATABASE_URL='postgresql://krikbuzz_test:krikbuzz-test-only@127.0.0.1:55432/krikbuzz_test?schema=public'
export TEST_DIRECT_URL="$TEST_DATABASE_URL"
npm run test:ws-load
npm run test:ws-replay
```

Each integration script applies existing migrations to a randomly named schema and drops only that schema. It does not reset the configured database or public schema. Local results must be labeled as local PostgreSQL; they do not establish Neon availability or a hosted deployment SLA.

## Known limits

- PostgreSQL was reachable for the latest isolated-schema load and replay runs. Earlier intermittent DNS/network failures remain possible and should be rechecked in the deployment environment.
- Replay test coverage includes ordered reconnect, persisted state across server restart, concurrent reconnects, and malformed/missing/negative cursor handling. It does not yet produce a controlled slow TCP consumer or force a reconnect precisely across a real innings/cycle boundary.
- Room broadcast is single-process. Redis fan-out is intentionally deferred.
- The `commitToReceipt` value uses PostgreSQL and application timestamps; clock synchronization matters for that figure.

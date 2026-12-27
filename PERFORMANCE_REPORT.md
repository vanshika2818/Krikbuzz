# WebSocket performance and replay report

## Acceptance target

The requested acceptance target is 50 concurrent standard WebSocket clients, 30 consecutive deliveries, 1,500 expected receipts, zero missing/duplicate/out-of-order messages, and every measured server-send-to-client receipt under 1,000 ms.

## Current measurements

The latest `npm run test:ws-load` completed against an isolated PostgreSQL schema:

| Measurement | Result |
| --- | ---: |
| Connected clients | 50 / 50 |
| Consecutive deliveries | 30 (sequences 5–34) |
| Expected / actual receipts | 1,500 / 1,500 |
| Missing / duplicate / out of order | 0 / 0 / 0 |
| Disconnected clients | 0 |
| Server-send-to-receipt latency | p50 4 ms, p95 14 ms, p99 20 ms, max 23 ms |
| Generation-to-receipt latency | p50 2,303 ms, p95 3,949 ms, max 4,383 ms |
| Generation interval | average 2,622 ms, p50 2,501 ms, p95 3,772 ms, max 3,959 ms |
| Server / runner RSS | 104,038,400 / 88,092,672 bytes |
| Total benchmark duration | 74,078 ms |

The requested 50-client delivery guarantee passed: all clients received every delivery and server-send-to-receipt stayed below one second. The simulator cadence did **not** stay within three seconds on every delivery; its measured maximum interval was 3,959 ms and p95 was 3,772 ms. The `generationToReceipt` and database-row timestamp measures include database/application timing and are not WebSocket transport latency.

The latest `npm run test:ws-replay` passed after the final simulator transaction change. It persisted 20 deliveries during disconnection, restarted at sequence 28, replayed 23 ordered frames to each of 10 concurrent reconnecting clients, and delivered live frames after the captured high-water mark. Missing, duplicate, out-of-order, and disconnected counts were zero. Missing and invalid cursors returned 400; malformed and oversized frames closed with 1007 and 1009.

The separate `npm run verify:live-feed` check also passed with 30 consecutive deliveries persisted and received. Receipt intervals were 0.000, 2.556, 2.139, 2.489, 2.480, 3.210, 3.991, 2.253, 2.659, 2.256, 2.678, 2.342, 2.762, 2.256, 2.662, 2.455, 2.312, 2.480, 4.853, 2.450, 2.499, 2.202, 2.751, 2.541, 2.170, 2.502, 2.834, 2.484, and 2.230 seconds. The first 0.000 interval includes the initially replayed frame and is not a simulator cadence measurement. Across subsequent intervals, average was approximately 2.62 seconds and maximum was 4.853 seconds, independently confirming occasional misses of the three-second cadence target.

The latest local machine-readable results, when present, are written under ignored `test-results/` files:

- `test-results/ws-load-latest.json`
- `test-results/ws-replay-latest.json`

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

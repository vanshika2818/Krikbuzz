# Krikbuzz Live realtime architecture

## Current connection model

The Node API owns the standard WebSocket endpoint `/ws?matchId=demo&since=<seq>`. The public viewer does not need an account. Connections are registered in a match-specific in-process room before any database read begins, so live events cannot pass unnoticed while replay is being prepared. PostgreSQL remains the durable source of delivery order; WebSocket frames are a low-latency notification and delivery path.

The server sends every ball as both a compatibility payload and an explicit top-level cursor:

```json
{"type":"ball","seq":101,"serverGeneratedAt":1760000000000,"serverCommittedAt":1760000000001,"serverSentAt":1760000000002,"ball":{"seq":101,"persistedAt":1760000000001}}
```

`ball.seq` stays available to existing clients. Only ball frames advance the replay cursor. Score, wicket, over, innings, lifecycle, commentary, chat, leaderboard, and prediction events do not advance it. Existing event producers can use the same room broadcast path.

## Reconnect sequence

```mermaid
sequenceDiagram
    participant C as Client
    participant W as WebSocket room
    participant D as PostgreSQL
    C->>W: Upgrade /ws?matchId=demo&since=N
    W->>W: Register in replaying state
    W->>D: Read Match.currentSequence (H)
    D-->>W: High-water sequence H
    W->>D: Read ordered pages where N < seq <= H
    D-->>W: Persisted deliveries in ascending order
    loop Replay pages
        W-->>C: ball N+1 through H
    end
    Note over W: Live room frames are buffered while replay runs
    W-->>C: snapshot
    W-->>C: Buffered ball frames above H, ascending
    W->>W: Switch connection to live mode
    W-->>C: Future live frames
```

The high-water mark is captured from the process's sequence updated only after a committed delivery or initial database bootstrap. Normal live connections read that in-memory cursor and cached score, with no database query per fan. The latest 1,000 committed ball payloads are held in a bounded ring for fast reconnect replay. Older cursors use ordered PostgreSQL pages, shared briefly by concurrent clients with the same cursor and high-water mark. The replay range is bounded by its high-water mark, so newly committed deliveries are held in the connection buffer and cannot interleave with historical pages. The server requires each page to continue at `cursor + 1`; a missing/discontinuous page closes with a retryable replay code instead of silently claiming a complete replay.

The room retains sequence order from the database. Per-connection `lastSentSeq` suppresses a ball that appears in both the replay range and the live buffer. The browser separately stores its last processed sequence for `demo`, filters duplicate frames, checks for gaps, and requests missing pages from `GET /api/matches/demo/balls?since=<seq>` before applying a later ball.

## Resource limits and lifecycle

- Room membership is held in a `Set` and removed on close. The ball replay ring is bounded to 1,000 payloads; older history comes from PostgreSQL.
- One serialized live frame is shared by room recipients.
- Each client is disconnected with close code `1013` if its send buffer exceeds 512 KiB or its replay buffer exceeds 2,048 frames / 1 MiB. It can reconnect from its last processed sequence.
- The WebSocket server rejects payloads above 16 KiB. Malformed JSON is closed with `1007`; valid application messages are rejected because the match feed is read-only.
- A ping/pong heartbeat runs every 30 seconds and terminates peers that do not answer.
- The simulator uses a monotonic deadline and `SIMULATION_INTERVAL_MS` (default 1,500 ms). It serializes ticks, skips missed deadline slots instead of accumulating catch-up timers, and keeps outage retries on a separate capped backoff. Completing the first innings creates innings two in the committed final-delivery statement, avoiding an extra lifecycle transaction between innings.
- Structured `simulator_tick_profile` events measure scheduler delay, lock acquisition, state read, engine/player-stat calculation, delivery/commentary insertion, prediction/scoreboard persistence, transaction/commit, event serialization/broadcast, and event-loop delay.
- The 100-delivery `npm run test:cadence` records committed and live receipt intervals and fails if any of the 99 intervals exceeds 3,000 ms. A successful isolated run also verifies prediction settlement and first-to-second innings persistence.
- Simulator advisory-lock keys include the explicitly configured PostgreSQL URL schema and match ID, so test schemas do not block the public schema while instances in one schema remain coordinated. This avoids relying on `current_schema()` through Neon’s transaction pooler.
- Server shutdown clears the heartbeat and simulator timers and closes connected sockets.
- Browser reconnect delay grows exponentially to 15 seconds with jitter. The browser uses one active connection generation, persists `krikbuzz-seq:demo`, and listens for online/offline changes.
- Cached score content is shown as stale while offline or reconnecting; the header distinguishes `LIVE`, `RECONNECTING`, and `OFFLINE`.

## Validation and security

Upgrade requests must use `/ws`, specify exactly one `matchId=demo` and one non-negative safe-integer `since` cursor, and contain no unknown query parameters. Known browser origins are checked against `CORS_ORIGINS`; non-browser clients without an `Origin` header remain supported. Match viewing remains public.

## Deployment boundary

Match rooms are local to one Node process. PostgreSQL's simulator lease prevents duplicate delivery generation, but it does not fan out a committed ball to every WebSocket process. Before horizontal scaling, publish committed events through Redis (or another durable fan-out transport), then have each process route them to its local match room. Keep the database sequence as the replay authority and make Redis delivery idempotent by `(matchId, seq)`.

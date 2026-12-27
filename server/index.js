import 'dotenv/config';
import express from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import bcrypt from 'bcryptjs';
import { databaseSchema, isTransientDatabaseError, logDatabaseFailure, prisma, retryTransientDatabase } from './db.js';
import { ensureDemo } from './demo-seed.js';
import { generateBall, getScore, serializeBall } from './cricket/match-service.js';
import { AUTH_TOKEN_TTL_SECONDS, createAuthMiddleware, createAuthSession, requireRole, signAuthToken } from './auth.js';
import { rateLimit } from './rate-limit.js';
import { displayPredictionBucket, nextEligibleOver, normalizePredictionBucket } from './predictions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const server = createServer(app);
server.on('error', (error) => {
  console.error(JSON.stringify({ level: 'error', event: 'http_server_failed', code: typeof error?.code === 'string' ? error.code : 'UNKNOWN' }));
  if (!server.listening) { shuttingDown = true; process.exitCode = 1; }
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const rooms = new Map([['demo', new Set()]]);
const MAX_SOCKET_BUFFER_BYTES = 512 * 1024;
const MAX_CATCHUP_EVENTS = 2_048;
const MAX_CATCHUP_BYTES = 1 * 1024 * 1024;
const MAX_CACHED_BALLS = 1_000;
const MAX_REPLAY_PAGE_CACHE = 100;
const requestedReplayPageSize = Number(process.env.WS_REPLAY_PAGE_SIZE);
const REPLAY_PAGE_SIZE = Number.isSafeInteger(requestedReplayPageSize) && requestedReplayPageSize > 0 ? Math.min(500, requestedReplayPageSize) : 500;
const HEARTBEAT_INTERVAL_MS = 30_000;
const requestedSimulationInterval = Number(process.env.SIMULATION_INTERVAL_MS);
const SIMULATION_INTERVAL_MS = Number.isSafeInteger(requestedSimulationInterval) && requestedSimulationInterval >= 500 && requestedSimulationInterval <= 30_000 ? requestedSimulationInterval : 1_500;
const eventLoopDelayHistogram = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelayHistogram.enable();
const port = Number(process.env.PORT || 4000);
const secret = process.env.JWT_SECRET;
const matchId = 'demo';
const instanceId = `${process.pid}-${randomUUID()}`;
const recentBallPayloads = new Map();
const replayPageCache = new Map();
const allowedOrigins = new Set((process.env.CORS_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173')
  .split(',').map((origin) => origin.trim()).filter(Boolean));
const recentChat = new Map();
const requireAuth = createAuthMiddleware(prisma, secret);
const signupRateLimit = rateLimit({ limit: 5, windowMs: 15 * 60_000, message: 'Too many signup attempts. Try again later.' });
const loginRateLimit = rateLimit({ limit: 10, windowMs: 15 * 60_000, message: 'Too many login attempts. Try again later.' });
let simulatorTimer;
let nextSimulatorDeadline = null;
let shuttingDown = false;
let demoReady = false;
let demoBootstrapPromise;
let simulatorFailures = 0;
let lastSimulatorSkipLog = 0;
let lastSimulatorSkipReason = '';
let readinessProbe;
let scoreRefreshRequest = 0;
let scoreRefreshCompleted = 0;
let scoreRefreshRunning = false;
let lastPublishedScoreSeq = -1;
let latestCommittedSeq = 0;
let latestScoreSnapshot = null;

app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
  }
  if (req.method === 'OPTIONS') {
    if (origin && !allowedOrigins.has(origin)) return res.status(403).json({ error: 'Origin is not allowed.' });
    return res.sendStatus(204);
  }
  next();
});

const closeSlowClient = (ws) => {
  if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1013, 'Client fell behind; reconnect with the last sequence.');
};
const sendFrame = (ws, frame, sequence = null) => {
  if (ws.readyState !== ws.OPEN) return false;
  if (ws.bufferedAmount > MAX_SOCKET_BUFFER_BYTES) { closeSlowClient(ws); return false; }
  if (sequence != null && sequence <= ws.lastSentSeq) return true;
  if (sequence != null && sequence !== ws.lastSentSeq + 1) { closeSlowClient(ws); return false; }
  ws.send(frame);
  if (sequence != null) ws.lastSentSeq = sequence;
  return true;
};
const makeFrame = (type, payload) => {
  const seq = type === 'ball' ? payload.ball?.seq : null;
  const serverSentAt = Date.now();
  const serverGeneratedAt = seq == null ? null : (Number.isSafeInteger(payload.serverGeneratedAt) ? payload.serverGeneratedAt : serverSentAt);
  const serverCommittedAt = seq == null ? null : (Number.isSafeInteger(payload.serverCommittedAt) ? payload.serverCommittedAt : serverSentAt);
  return { seq, serverGeneratedAt, serverCommittedAt, text: JSON.stringify({ type, ...payload, ...(seq == null ? {} : { seq, serverGeneratedAt, serverCommittedAt, serverSentAt }) }) };
};
const transmit = (ws, type, payload) => {
  const frame = makeFrame(type, payload);
  return sendFrame(ws, frame.text, frame.seq);
};
const send = (ws, type, payload) => {
  if (ws.readyState !== ws.OPEN) return;
  const frame = makeFrame(type, payload);
  if (ws.catchingUp) {
    const bytes = Buffer.byteLength(frame.text);
    if (ws.catchupBuffer.length >= MAX_CATCHUP_EVENTS || ws.catchupBufferBytes + bytes > MAX_CATCHUP_BYTES) { closeSlowClient(ws); return; }
    ws.catchupBuffer.push(frame);
    ws.catchupBufferBytes += bytes;
    return;
  }
  sendFrame(ws, frame.text, frame.seq);
};
const broadcast = (type, payload) => {
  const serializationStartedAt = performance.now();
  const frame = makeFrame(type, payload);
  const serializationMs = performance.now() - serializationStartedAt;
  const broadcastStartedAt = performance.now();
  let recipients = 0;
  if (type === 'ball' && Number.isSafeInteger(frame.seq)) {
    recentBallPayloads.set(frame.seq, { ball: payload.ball, generatedAt: frame.serverGeneratedAt, committedAt: frame.serverCommittedAt });
    while (recentBallPayloads.size > MAX_CACHED_BALLS) recentBallPayloads.delete(recentBallPayloads.keys().next().value);
  }
  for (const ws of rooms.get(matchId) || []) {
    if (ws.readyState !== ws.OPEN) continue;
    recipients += 1;
    if (ws.catchingUp) {
      const bytes = Buffer.byteLength(frame.text);
      if (ws.catchupBuffer.length >= MAX_CATCHUP_EVENTS || ws.catchupBufferBytes + bytes > MAX_CATCHUP_BYTES) { closeSlowClient(ws); continue; }
      ws.catchupBuffer.push(frame);
      ws.catchupBufferBytes += bytes;
      continue;
    }
    sendFrame(ws, frame.text, frame.seq);
  }
  return { serializationMs, broadcastMs: performance.now() - broadcastStartedAt, recipients };
};
const replayPage = async (cursor, highWatermark) => {
  const key = `${cursor}:${highWatermark}`;
  const existing = replayPageCache.get(key);
  if (existing && existing.expiresAt > Date.now()) return existing.promise || existing.rows;
  const entry = { expiresAt: Date.now() + 1_000, promise: null, rows: null };
  entry.promise = prisma.ball.findMany({
    where: { matchId, seq: { gt: cursor, lte: highWatermark } },
    orderBy: { seq: 'asc' }, take: REPLAY_PAGE_SIZE,
    include: { batter: true, nonStriker: true, bowler: true, matchCycle: { select: { cycleNumber: true } }, innings: { select: { inningsNumber: true } } },
  }).then((rows) => { entry.rows = rows; entry.promise = null; return rows; }).catch((error) => { replayPageCache.delete(key); throw error; });
  replayPageCache.set(key, entry);
  while (replayPageCache.size > MAX_REPLAY_PAGE_CACHE) replayPageCache.delete(replayPageCache.keys().next().value);
  return entry.promise;
};
const scheduleScoreSnapshot = () => {
  scoreRefreshRequest += 1;
  if (scoreRefreshRunning || shuttingDown) return;
  scoreRefreshRunning = true;
  void (async () => {
    try {
      while (!shuttingDown && scoreRefreshCompleted < scoreRefreshRequest) {
        const requestVersion = scoreRefreshRequest;
        const score = await getScore(prisma, matchId);
        if (score && score.seq >= lastPublishedScoreSeq) {
          latestScoreSnapshot = score;
          broadcast('score', { score });
          lastPublishedScoreSeq = score.seq;
        }
        scoreRefreshCompleted = requestVersion;
      }
    } catch (error) {
      logDatabaseFailure('score_snapshot_refresh_failed', error);
    } finally {
      scoreRefreshRunning = false;
      if (!shuttingDown && scoreRefreshCompleted < scoreRefreshRequest) {
        const retry = setTimeout(scheduleScoreSnapshot, 1_000);
        retry.unref();
      }
    }
  })();
};
const ensureDemoReady = () => {
  if (demoReady) return Promise.resolve();
  if (!demoBootstrapPromise) {
    demoBootstrapPromise = retryTransientDatabase(() => ensureDemo(prisma), { attempts: 3, baseDelayMs: 300, maxDelayMs: 1_500 })
      .then((match) => {
        latestCommittedSeq = match.currentSequence;
        demoReady = true;
        scheduleScoreSnapshot();
      })
      .catch((error) => { demoBootstrapPromise = undefined; throw error; });
  }
  return demoBootstrapPromise;
};
const publishCommittedResult = (result) => {
  let ballBroadcastProfile = null;
  if (Number.isSafeInteger(result.seq)) latestCommittedSeq = Math.max(latestCommittedSeq, result.seq);
  if (result.ball) ballBroadcastProfile = broadcast('ball', { ball: result.ball, serverGeneratedAt: result.generatedAt, serverCommittedAt: result.committedAt });
  if (result.wicket) broadcast('wicket', { ...result.wicket, seq: result.seq });
  if (result.overComplete) broadcast('over_complete', { seq: result.seq, runs: result.overRuns });
  if (result.inningsComplete) broadcast('innings_complete', { seq: result.seq, innings: result.inningsNumber });
  if (result.completedCycle) broadcast('match_complete', { ...result.completedCycle, seq: result.seq });
  if (result.lifecycle) broadcast('match_started', { cycle: result.cycle, innings: result.innings, seq: result.seq });
  if (result.overComplete || result.inningsComplete) {
    void getLeaderboard(matchId).then((leaderboard) => broadcast('leaderboard', { entries: leaderboard })).catch((error) => logDatabaseFailure('leaderboard_broadcast_failed', error));
  }
  scheduleScoreSnapshot();
  return ballBroadcastProfile;
};
const dbError = (error, res) => {
  if (error?.code === 'P2002') return res.status(409).json({ error: 'That record already exists.' });
  if (error?.code === 'DEMO_NOT_READY') return res.status(503).json({ error: 'The demo match is initializing.' });
  logDatabaseFailure('database_request_failed', error);
  return res.status(isTransientDatabaseError(error) ? 503 : 500).json({ error: isTransientDatabaseError(error) ? 'The database is temporarily unavailable.' : 'The database request failed.' });
};
const getLeaderboard = async (id) => {
  const schemaIdentifier = `"${databaseSchema.replaceAll('"', '""')}"`;
  const rows = await prisma.$queryRawUnsafe(`
    SELECT p."userId" AS "userId", u."name" AS name,
      COALESCE(SUM(p."awardedPoints"), 0)::int AS points,
      COUNT(*)::int AS settled,
      COUNT(*) FILTER (WHERE p."awardedPoints" = 10)::int AS correct
    FROM ${schemaIdentifier}."Prediction" p
    JOIN ${schemaIdentifier}."MatchCycle" c ON c."id" = p."matchCycleId"
    JOIN ${schemaIdentifier}."User" u ON u."id" = p."userId"
    WHERE c."matchId" = $1 AND p."settlementStatus" = 'SETTLED'
    GROUP BY p."userId", u."name"
    ORDER BY points DESC, correct DESC, u."name" ASC`, id);
  return rows.map((row, index) => ({
    userId: row.userId, name: row.name, rank: index + 1, points: row.points,
    settled: row.settled, correct: row.correct,
    accuracy: row.settled ? Math.round((row.correct / row.settled) * 100) : 0,
  }));
};

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

app.get('/api/ready', async (_req, res) => {
  try {
    if (!readinessProbe) {
      const probe = retryTransientDatabase(() => prisma.$queryRaw`SELECT 1`, { attempts: 2, baseDelayMs: 200, maxDelayMs: 500 });
      readinessProbe = probe.finally(() => { readinessProbe = undefined; });
    }
    let timeout;
    try {
      await Promise.race([readinessProbe, new Promise((_, reject) => { timeout = setTimeout(() => reject(Object.assign(new Error('Readiness probe timed out.'), { code: 'DB_READINESS_TIMEOUT' })), 5_000); })]);
    } finally { clearTimeout(timeout); }
    res.json({ status: 'ready' });
  } catch (error) {
    logDatabaseFailure('readiness_check_failed', error);
    res.status(503).json({ status: 'unavailable' });
  }
});

app.get('/api/matches', async (_req, res) => {
  try {
    const matches = await prisma.match.findMany({ orderBy: { createdAt: 'asc' } });
    const result = await Promise.all(matches.map(async (match) => {
      const score = await getScore(prisma, match.id);
      return { id: match.id, status: match.status, ...score, home: score.home.name, away: score.away.name };
    }));
    res.json(result);
  } catch (error) { dbError(error, res); }
});

app.get('/api/matches/:id', async (req, res) => {
  try {
    const score = await getScore(prisma, req.params.id);
    if (!score) return res.status(404).json({ error: 'Match not found.' });
    res.json(score);
  } catch (error) { dbError(error, res); }
});

app.get('/api/matches/:id/scorecard', async (req, res) => {
  try { const score = await getScore(prisma, req.params.id); if (!score) return res.status(404).json({ error: 'Match not found.' }); res.json(score.scorecard || { available: false, reason: 'Detailed player statistics are unavailable for this legacy innings.' }); }
  catch (error) { dbError(error, res); }
});
app.get('/api/matches/:id/stats', async (req, res) => {
  try { const score = await getScore(prisma, req.params.id); if (!score) return res.status(404).json({ error: 'Match not found.' }); res.json({ runs: score.runs, wickets: score.wickets, legalBalls: score.legalBalls, overs: score.overs, runRate: score.runRate, requiredRunRate: score.requiredRunRate, target: score.target, extras: score.extras, partnership: score.partnership, fallOfWickets: score.fallOfWickets, lastWicket: score.lastWicket, matchPhase: score.matchPhase, matchResult: score.matchResult }); }
  catch (error) { dbError(error, res); }
});
app.get('/api/matches/:id/innings', async (req, res) => {
  try { const rows = await prisma.innings.findMany({ where: { matchCycle: { matchId: req.params.id } }, orderBy: [{ matchCycle: { cycleNumber: 'desc' } }, { inningsNumber: 'asc' }], include: { matchCycle: { select: { cycleNumber: true, status: true, result: true, resultMargin: true, winnerTeamId: true } } } }); res.json(rows.map((row) => ({ id: row.id, cycle: row.matchCycle.cycleNumber, innings: row.inningsNumber, battingTeamId: row.battingTeamId, bowlingTeamId: row.bowlingTeamId, runs: row.runs, wickets: row.wickets, legalBalls: row.legalBalls, overs: `${Math.floor(row.legalBalls / 6)}.${row.legalBalls % 6}`, target: row.target, status: row.status, result: row.matchCycle.result, resultMargin: row.matchCycle.resultMargin, winnerTeamId: row.matchCycle.winnerTeamId }))); }
  catch (error) { dbError(error, res); }
});
app.get('/api/matches/:id/history', async (req, res) => {
  try { const cycles = await prisma.matchCycle.findMany({ where: { matchId: req.params.id }, orderBy: { cycleNumber: 'desc' }, take: 50, include: { innings: { orderBy: { inningsNumber: 'asc' }, select: { inningsNumber: true, battingTeamId: true, runs: true, wickets: true, legalBalls: true, target: true, status: true } } } }); res.json(cycles.map((cycle) => ({ cycle: cycle.cycleNumber, status: cycle.status, result: cycle.result, margin: cycle.resultMargin, winnerTeamId: cycle.winnerTeamId, innings: cycle.innings }))); }
  catch (error) { dbError(error, res); }
});

app.get('/api/matches/:id/balls', async (req, res) => {
  const since = Number(req.query.since || 0);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit || 500)));
  if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit)) return res.status(400).json({ error: 'since and limit must be valid non-negative integers.' });
  try {
    const match = await prisma.match.findUnique({ where: { id: req.params.id }, select: { currentSequence: true } });
    if (!match) return res.status(404).json({ error: 'Match not found.' });
    const rows = await prisma.ball.findMany({
      where: { matchId: req.params.id, seq: { gt: since } }, orderBy: { seq: 'asc' }, take: limit,
      include: { batter: true, nonStriker: true, bowler: true, matchCycle: { select: { cycleNumber: true } }, innings: { select: { inningsNumber: true } } },
    });
    const balls = rows.map(serializeBall);
    const nextSince = balls.at(-1)?.seq ?? since;
    res.json({ balls, latestSeq: match.currentSequence, nextSince, hasMore: nextSince < match.currentSequence });
  } catch (error) { dbError(error, res); }
});

const validEmail = (email) => typeof email === 'string' && email.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const publicUser = (user) => ({ id: user.id, name: user.name, email: user.email, role: user.role.toLowerCase() });

app.post('/api/auth/signup', signupRateLimit, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = req.body?.password;
  if (!name || name.length > 40 || !validEmail(email)) {
    return res.status(400).json({ error: 'Enter a name of 1–40 characters and a valid email address.' });
  }
  if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(400).json({ error: 'Password must be at least 12 characters and at most 72 UTF-8 bytes.' });
  }

  try {
    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing) return res.status(409).json({ error: 'An account with that email already exists.' });
  } catch (error) { return dbError(error, res); }

  const sessionId = randomUUID();
  const expiresAt = new Date(Date.now() + AUTH_TOKEN_TTL_SECONDS * 1000);
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({ data: { name, email, passwordHash, role: 'FAN' } });
      await tx.authSession.create({ data: { id: sessionId, userId: created.id, expiresAt } });
      return created;
    });
    res.status(201).json({ token: signAuthToken({ userId: user.id, sessionId, secret }), user: publicUser(user) });
  } catch (error) {
    if (error?.code === 'P2002') return res.status(409).json({ error: 'An account with that email already exists.' });
    return dbError(error, res);
  }
});

app.post('/api/auth/login', loginRateLimit, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = req.body?.password;
  if (!validEmail(email) || typeof password !== 'string' || !password || password.length > 1024) {
    return res.status(400).json({ error: 'Enter a valid email address and password.' });
  }
  try {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !await bcrypt.compare(password, user.passwordHash)) return res.status(401).json({ error: 'Email or password is incorrect.' });
    const session = await createAuthSession(prisma, user.id, secret);
    res.json({ token: session.token, user: publicUser(user) });
  } catch (error) { return dbError(error, res); }
});

app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: req.user }));

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  try {
    await prisma.authSession.updateMany({
      where: { id: req.authSessionId, userId: req.user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    res.json({ ok: true });
  } catch (error) { dbError(error, res); }
});

app.post('/api/matches/:id/predictions', requireAuth, async (req, res) => {
  const over = Number(req.body?.over);
  const requestedInnings = req.body?.innings == null ? null : Number(req.body.innings);
  const bucket = normalizePredictionBucket(req.body?.bucket);
  if (!Number.isInteger(over) || over < 1 || over > 20 || (requestedInnings != null && (!Number.isInteger(requestedInnings) || requestedInnings < 1 || requestedInnings > 2)) || !bucket) {
    return res.status(400).json({ error: 'Provide a valid innings, over, and run bucket (0-5, 6-10, or 11+).' });
  }
  try {
    const prediction = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${databaseSchema}:krikbuzz-simulator:${req.params.id}`}, 0)) IS NULL AS acquired`;
      const match = await tx.match.findUnique({ where: { id: req.params.id }, select: { currentCycle: true, currentInnings: true } });
      if (!match) return { error: 'MATCH_NOT_FOUND' };
      if (requestedInnings != null && requestedInnings !== match.currentInnings) return { error: 'CLOSED' };
      const cycle = await tx.matchCycle.findUnique({ where: { matchId_cycleNumber: { matchId: req.params.id, cycleNumber: match.currentCycle } }, select: { id: true } });
      if (!cycle) return { error: 'CLOSED' };
      const innings = await tx.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: match.currentInnings } } });
      if (!innings || innings.status !== 'IN_PROGRESS' || innings.legalBalls >= 120 || innings.wickets >= 10 || (innings.target != null && innings.runs >= innings.target)) return { error: 'CLOSED' };
      const overIndex = Math.floor(innings.legalBalls / 6);
      const currentOverStarted = Boolean(await tx.ball.findFirst({ where: { inningsId: innings.id, over: overIndex }, select: { id: true } }));
      const expectedOver = nextEligibleOver(innings.legalBalls, currentOverStarted);
      if (over !== expectedOver) return { error: 'CLOSED' };
      const existingPrediction = await tx.prediction.findUnique({
        where: { userId_matchCycleId_inningsNumber_overNumber: { userId: req.user.id, matchCycleId: cycle.id, inningsNumber: innings.inningsNumber, overNumber: over } },
        select: { id: true },
      });
      if (existingPrediction) return { error: 'DUPLICATE' };
      const created = await tx.prediction.create({ data: {
        userId: req.user.id, matchCycleId: cycle.id, inningsNumber: innings.inningsNumber,
        overNumber: over, bucket,
      } });
      return { prediction: created, cycleNumber: match.currentCycle };
    }, { maxWait: 10_000, timeout: 30_000 });
    if (prediction?.error === 'MATCH_NOT_FOUND') return res.status(404).json({ error: 'Match not found.' });
    if (prediction?.error === 'DUPLICATE') return res.status(409).json({ error: 'You already predicted this over.' });
    if (prediction?.error) return res.status(409).json({ error: 'Predictions are closed for that over.' });
    const createdPrediction = prediction.prediction;
    const entries = await getLeaderboard(req.params.id);
    broadcast('leaderboard', { entries: entries.slice(0, 10) });
    res.status(201).json({ ok: true, cycle: prediction.cycleNumber, innings: createdPrediction.inningsNumber, over: createdPrediction.overNumber, bucket: displayPredictionBucket(createdPrediction.bucket), settlementStatus: createdPrediction.settlementStatus });
  } catch (error) { dbError(error, res); }
});

app.get('/api/matches/:id/leaderboard', async (req, res) => {
  try { res.json((await getLeaderboard(req.params.id)).slice(0, 10)); }
  catch (error) { dbError(error, res); }
});

app.get('/api/matches/:id/predictions', requireAuth, async (req, res) => {
  try {
    const match = await prisma.match.findUnique({ where: { id: req.params.id }, select: { currentCycle: true, currentInnings: true } });
    if (!match) return res.status(404).json({ error: 'Match not found.' });
    const cycle = await prisma.matchCycle.findUnique({ where: { matchId_cycleNumber: { matchId: req.params.id, cycleNumber: match.currentCycle } }, select: { id: true } });
    const innings = cycle ? await prisma.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: match.currentInnings } } }) : null;
    if (!innings) return res.status(503).json({ error: 'Prediction state is initializing.' });
    const overIndex = Math.floor(innings.legalBalls / 6);
    const currentOverStarted = Boolean(await prisma.ball.findFirst({ where: { inningsId: innings.id, over: overIndex }, select: { id: true } }));
    const complete = innings.status !== 'IN_PROGRESS' || innings.legalBalls >= 120 || innings.wickets >= 10 || (innings.target != null && innings.runs >= innings.target);
    const nextOver = complete ? null : nextEligibleOver(innings.legalBalls, currentOverStarted);
    const activeOver = overIndex + 1;
    const [history, rows] = await Promise.all([
      prisma.prediction.findMany({ where: { userId: req.user.id, matchCycle: { matchId: req.params.id } }, orderBy: [{ createdAt: 'desc' }], take: 50, include: { matchCycle: { select: { cycleNumber: true } } } }),
      getLeaderboard(req.params.id),
    ]);
    const currentPrediction = nextOver == null ? null : history.find((item) => item.matchCycleId === cycle.id && item.inningsNumber === match.currentInnings && item.overNumber === nextOver) || null;
    const activePrediction = currentOverStarted ? history.find((item) => item.matchCycleId === cycle.id && item.inningsNumber === match.currentInnings && item.overNumber === activeOver) || null : null;
    const personalRank = rows.find((row) => row.userId === req.user.id);
    res.json({
      nextEligible: nextOver == null ? null : { innings: match.currentInnings, over: nextOver },
      lockedOver: currentOverStarted ? { innings: match.currentInnings, over: activeOver } : null,
      currentPrediction: currentPrediction ? { ...currentPrediction, bucket: displayPredictionBucket(currentPrediction.bucket) } : null,
      activePrediction: activePrediction ? { ...activePrediction, bucket: displayPredictionBucket(activePrediction.bucket) } : null,
      history: history.map((item) => ({ ...item, bucket: displayPredictionBucket(item.bucket), cycle: item.matchCycle.cycleNumber, matchCycle: undefined })),
      personal: personalRank ? { rank: personalRank.rank, points: personalRank.points, accuracy: personalRank.accuracy, settled: personalRank.settled, correct: personalRank.correct } : { rank: null, points: 0, accuracy: 0, settled: 0, correct: 0 },
    });
  } catch (error) { dbError(error, res); }
});

app.get('/api/matches/:id/chat', async (req, res) => {
  try {
    const rows = await prisma.chatMessage.findMany({
      where: { matchId: req.params.id }, orderBy: { createdAt: 'desc' }, take: 50,
      include: { user: { select: { name: true } } },
    });
    res.json(rows.reverse().map((row) => ({ id: row.id, name: row.user.name, message: row.message, at: row.createdAt.toISOString() })));
  } catch (error) { dbError(error, res); }
});

app.post('/api/matches/:id/chat', requireAuth, async (req, res) => {
  const now = Date.now();
  const times = (recentChat.get(req.user.id) || []).filter((time) => now - time < 10_000);
  if (times.length >= 5) return res.status(429).json({ error: 'Slow down — up to 5 messages every 10 seconds.' });
  const messageText = String(req.body?.message || '').trim();
  if (!messageText || messageText.length > 240) return res.status(400).json({ error: 'Message must be 1–240 characters.' });
  if (/\b(?:idiot|moron|stupid|fuck|shit|bitch|hate)\b/i.test(messageText)) return res.status(422).json({ error: 'Please keep the chat respectful.' });
  try {
    const match = await prisma.match.findUnique({ where: { id: req.params.id }, select: { currentCycle: true } });
    if (!match) return res.status(404).json({ error: 'Match not found.' });
    const cycle = await prisma.matchCycle.findUnique({ where: { matchId_cycleNumber: { matchId: req.params.id, cycleNumber: match.currentCycle } } });
    const message = await prisma.chatMessage.create({ data: { matchId: req.params.id, matchCycleId: cycle.id, userId: req.user.id, message: messageText }, include: { user: { select: { name: true } } } });
    times.push(now); recentChat.set(req.user.id, times);
    const payload = { id: message.id, name: message.user.name, message: message.message, at: message.createdAt.toISOString() };
    broadcast('chat', { message: payload });
    res.status(201).json(payload);
  } catch (error) { dbError(error, res); }
});

app.post('/api/matches/:id/ask', requireAuth, async (req, res) => {
  const question = String(req.body?.question || '').trim().toLowerCase();
  if (!question) return res.status(400).json({ error: 'Ask a question about this match.' });
  try {
    const score = await getScore(prisma, req.params.id);
    if (!score) return res.status(404).json({ error: 'Match not found.' });
    const innings = await prisma.innings.findFirst({
      where: { matchCycle: { matchId: req.params.id, cycleNumber: score.cycle }, inningsNumber: score.innings },
      select: { id: true, battingTeam: { select: { name: true } } },
    });
    let answer;
    if (/top scor|highest scor|most runs/.test(question)) {
      const totals = await prisma.ball.groupBy({ by: ['batterId'], where: { inningsId: innings.id }, _sum: { batterRuns: true } });
      const top = totals.sort((a, b) => (b._sum.batterRuns || 0) - (a._sum.batterRuns || 0))[0];
      if (!top) answer = 'No batter has faced a delivery in this innings yet.';
      else {
        const player = await prisma.player.findUnique({ where: { id: top.batterId }, select: { name: true } });
        const balls = await prisma.ball.count({ where: { inningsId: innings.id, batterId: top.batterId, isLegal: true } });
        answer = `${player.name} is the top scorer with ${top._sum.batterRuns || 0} runs from ${balls} balls.`;
      }
    } else if (/run rate|rr\b/.test(question)) answer = `The current run rate is ${score.runRate}.`;
    else if (/how many.*six|six.*hit/.test(question)) {
      const sixes = await prisma.ball.count({ where: { inningsId: innings.id, batterRuns: 6 } });
      answer = `${innings.battingTeam.name} has hit ${sixes} sixes in this innings.`;
    } else if (/score|scoreboard|wicket|over/.test(question)) {
      answer = `${innings.battingTeam.name} are ${score.runs}/${score.wickets} after ${score.overs} overs. The current run rate is ${score.runRate}.`;
    } else answer = 'I can answer questions supported by the current match data, such as the score, run rate, or top scorer.';
    res.json({ answer, grounded: true });
  } catch (error) { dbError(error, res); }
});

app.post('/api/matches/:id/simulate', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    let result;
    for (let attempt = 0; attempt < 20 && !result; attempt += 1) {
      result = await generateBall(prisma, instanceId, req.params.id);
      if (!result) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!result) return res.status(409).json({ error: 'The simulator is currently owned by another server instance.' });
    publishCommittedResult(result);
    res.json({ ok: true, seq: result.seq, transition: Boolean(result.lifecycle) });
  } catch (error) { dbError(error, res); }
});

server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return rejectUpgrade(socket, 400, 'Bad Request'); }
  if (url.pathname !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');
  const origin = req.headers.origin;
  if (origin && !allowedOrigins.has(origin)) return rejectUpgrade(socket, 403, 'Forbidden');
  if ([...url.searchParams.keys()].some((key) => !['matchId', 'since'].includes(key)) ||
      url.searchParams.getAll('matchId').length !== 1 || url.searchParams.getAll('since').length !== 1) {
    return rejectUpgrade(socket, 400, 'Bad Request');
  }
  if (url.searchParams.get('matchId') !== matchId) return rejectUpgrade(socket, 404, 'Not Found');
  const rawSince = url.searchParams.get('since');
  if (!/^(0|[1-9]\d*)$/.test(rawSince || '')) return rejectUpgrade(socket, 400, 'Bad Request');
  const since = Number(rawSince);
  if (!Number.isSafeInteger(since)) return rejectUpgrade(socket, 400, 'Bad Request');
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.matchId = matchId;
    ws.catchingUp = true;
    ws.catchupBuffer = [];
    ws.catchupBufferBytes = 0;
    ws.lastSentSeq = since;
    wss.emit('connection', ws, req, since);
  });
});

function rejectUpgrade(socket, status, reason) {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

wss.on('connection', (ws, _req, since) => {
  rooms.get(matchId).add(ws);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {});
  ws.on('message', (raw) => {
    try { JSON.parse(raw.toString()); }
    catch { ws.close(1007, 'Malformed JSON message.'); return; }
    ws.close(1008, 'This match feed is read-only.');
  });
  ws.once('close', () => {
    rooms.get(ws.matchId)?.delete(ws);
    ws.catchupBuffer.length = 0;
    ws.catchupBufferBytes = 0;
  });
  void (async () => {
    try {
      await ensureDemoReady();
      const highWatermark = latestCommittedSeq;
      if (since > highWatermark) {
        transmit(ws, 'error', { code: 'CURSOR_AHEAD', message: 'The requested sequence is newer than this match.' });
        ws.close(1008, 'Invalid sequence cursor.');
        return;
      }
      transmit(ws, 'status', { connected: true, latestSeq: highWatermark });
      let cursor = since;
      const firstCachedSeq = recentBallPayloads.keys().next().value;
      const replayCount = highWatermark - cursor;
      let canReplayFromMemory = replayCount === 0 || (firstCachedSeq != null && cursor + 1 >= firstCachedSeq && replayCount <= recentBallPayloads.size);
      if (canReplayFromMemory && replayCount > 0) {
        for (let seq = cursor + 1; seq <= highWatermark; seq += 1) if (!recentBallPayloads.has(seq)) { canReplayFromMemory = false; break; }
      }
      if (canReplayFromMemory) {
        while (cursor < highWatermark && ws.readyState === ws.OPEN) {
          const cached = recentBallPayloads.get(cursor + 1);
          if (!cached || !transmit(ws, 'ball', { ball: cached.ball, serverGeneratedAt: cached.generatedAt, serverCommittedAt: cached.committedAt })) throw Object.assign(new Error('Replay cache is missing a sequence.'), { code: 'REPLAY_GAP' });
          cursor += 1;
        }
      } else {
        while (cursor < highWatermark && ws.readyState === ws.OPEN) {
          const rows = await replayPage(cursor, highWatermark);
          if (!rows.length || rows[0].seq !== cursor + 1) throw Object.assign(new Error('Replay history contains a sequence gap.'), { code: 'REPLAY_GAP' });
          for (const row of rows) {
            if (row.seq !== cursor + 1) throw Object.assign(new Error('Replay history contains a sequence gap.'), { code: 'REPLAY_GAP' });
            const ball = serializeBall(row);
            if (!transmit(ws, 'ball', { ball, serverGeneratedAt: ball.persistedAt, serverCommittedAt: ball.persistedAt })) return;
            cursor = row.seq;
          }
        }
      }
      if (ws.readyState !== ws.OPEN) return;
      if (cursor !== highWatermark) throw Object.assign(new Error('Replay did not reach its high-water sequence.'), { code: 'REPLAY_GAP' });
      if (latestScoreSnapshot) transmit(ws, 'snapshot', { score: latestScoreSnapshot });
      const buffered = ws.catchupBuffer;
      ws.catchupBuffer = [];
      ws.catchupBufferBytes = 0;
      for (const event of buffered) if (!sendFrame(ws, event.text, event.seq)) return;
      ws.catchingUp = false;
    } catch (error) {
      logDatabaseFailure('websocket_catchup_failed', error);
      if (ws.readyState === ws.OPEN) {
        transmit(ws, 'error', { message: 'Could not replay the match feed. Reconnect using the last received sequence.' });
        ws.close(error?.code === 'REPLAY_GAP' ? 1013 : 1011, 'Replay unavailable');
      }
    }
  })();
});

const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    if (ws.readyState !== ws.OPEN) continue;
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_INTERVAL_MS);
heartbeatTimer.unref();

const distDir = path.join(here, '..', 'dist');
if (existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API route not found.' });
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

async function main() {
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('JWT_SECRET must be configured with at least 32 bytes before starting Krikbuzz.');
  }
  server.listen(port, '127.0.0.1', () => {
    console.log(`Krikbuzz PostgreSQL API and WebSocket listening on http://127.0.0.1:${port}`);
    if (process.env.SIMULATOR_ENABLED !== 'false') void runSimulatorTick();
  });
}

async function runSimulatorTick() {
  const scheduledDeadline = nextSimulatorDeadline ?? performance.now();
  nextSimulatorDeadline = null;
  const tickStartedAt = performance.now();
  const scheduleDelayMs = Math.max(0, tickStartedAt - scheduledDeadline);
  eventLoopDelayHistogram.reset();
  let databaseProfile = null;
  let lifecycleTransitionTick = false;
  try {
    await ensureDemoReady();
    let skipReason = 'UNKNOWN';
    const result = await generateBall(prisma, instanceId, matchId, (reason) => { skipReason = reason; }, (profile) => { databaseProfile = profile; });
    lifecycleTransitionTick = Boolean(result?.inningsComplete || result?.lifecycle);
    if (!result) {
      if (skipReason !== lastSimulatorSkipReason || Date.now() - lastSimulatorSkipLog > 10_000) {
        console.warn(JSON.stringify({ level: 'warn', event: 'simulator_tick_skipped', reason: skipReason }));
        lastSimulatorSkipReason = skipReason; lastSimulatorSkipLog = Date.now();
      }
      return;
    }
    if (shuttingDown) return;
    const simulatorProcessingMs = performance.now() - tickStartedAt;
    const broadcastProfile = publishCommittedResult(result);
    const loopMeanMs = eventLoopDelayHistogram.mean / 1e6;
    const loopMaxMs = eventLoopDelayHistogram.max / 1e6;
    console.info(JSON.stringify({ level: 'info', event: 'simulator_tick_profile', seq: result.seq, intervalMs: SIMULATION_INTERVAL_MS,
      scheduleDelayMs: Number(scheduleDelayMs.toFixed(2)), simulatorProcessingMs: Number(simulatorProcessingMs.toFixed(2)),
      ...(databaseProfile || {}), serializationMs: Number((broadcastProfile?.serializationMs || 0).toFixed(3)),
      broadcastMs: Number((broadcastProfile?.broadcastMs || 0).toFixed(3)), broadcastRecipients: broadcastProfile?.recipients || 0,
      eventLoopDelayMeanMs: Number((Number.isFinite(loopMeanMs) ? loopMeanMs : 0).toFixed(3)),
      eventLoopDelayMaxMs: Number((Number.isFinite(loopMaxMs) ? loopMaxMs : 0).toFixed(3)) }));
    simulatorFailures = 0;
  } catch (error) {
    simulatorFailures += 1;
    logDatabaseFailure('simulator_tick_failed', error);
  } finally {
    if (!shuttingDown) {
      const exponential = Math.min(30_000, 2_500 * (2 ** Math.min(simulatorFailures, 4)));
      const completedAt = performance.now();
      const delay = simulatorFailures ? Math.round(exponential * (0.8 + Math.random() * 0.4)) : lifecycleTransitionTick ? 0 : Math.max(0, scheduledDeadline + SIMULATION_INTERVAL_MS - completedAt);
      nextSimulatorDeadline = completedAt + delay;
      simulatorTimer = setTimeout(runSimulatorTick, delay);
    }
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearTimeout(simulatorTimer);
  clearInterval(heartbeatTimer);
  eventLoopDelayHistogram.disable();
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  server.close(async () => {
    await prisma.match.updateMany({
      where: { id: matchId, simulatorLeaseOwner: instanceId },
      data: { simulatorLeaseOwner: null, simulatorLeaseUntil: null },
    }).catch((error) => logDatabaseFailure('simulator_lease_release_failed', error));
    await prisma.$disconnect().catch((error) => logDatabaseFailure('database_disconnect_failed', error));
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5_000).unref();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
main().catch(async (error) => {
  logDatabaseFailure('server_start_failed', error);
  await prisma.$disconnect().catch((disconnectError) => logDatabaseFailure('database_disconnect_failed', disconnectError));
  process.exitCode = 1;
});

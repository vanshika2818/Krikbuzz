import 'dotenv/config';
import express from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from './db.js';
import { ensureDemo } from './demo-seed.js';
import { generateBall, getScore, serializeBall, predictionBucketFromIndex } from './match-service.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const port = Number(process.env.PORT || 4000);
const secret = process.env.JWT_SECRET;
const matchId = 'demo';
const instanceId = `${process.pid}-${randomUUID()}`;
const allowedOrigins = new Set((process.env.CORS_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173')
  .split(',').map((origin) => origin.trim()).filter(Boolean));
const recentChat = new Map();
let simulatorTimer;
let shuttingDown = false;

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

const transmit = (ws, type, payload) => {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ type, ...payload }));
};
const send = (ws, type, payload) => {
  if (ws.readyState !== ws.OPEN) return;
  if (ws.catchingUp) { ws.catchupBuffer.push({ type, payload }); return; }
  transmit(ws, type, payload);
};
const broadcast = (type, payload) => {
  for (const ws of wss.clients) if (ws.matchId === matchId) send(ws, type, payload);
};
const auth = (req, res, next) => {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    req.user = jwt.verify(token, secret);
    next();
  } catch {
    res.status(401).json({ error: 'Please sign in to continue.' });
  }
};
const dbError = (error, res) => {
  if (error?.code === 'P2002') return res.status(409).json({ error: 'That record already exists.' });
  console.error('Database request failed:', error?.code || error?.name || 'unknown');
  return res.status(500).json({ error: 'The database request failed.' });
};
const getLeaderboard = async (id) => {
  const grouped = await prisma.prediction.groupBy({
    by: ['userId'], where: { matchCycle: { matchId: id }, settlementStatus: 'SETTLED' },
    _sum: { awardedPoints: true },
  });
  const userIds = grouped.map((row) => row.userId);
  const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } });
  const names = new Map(users.map((user) => [user.id, user.name]));
  return grouped.map((row) => ({ name: names.get(row.userId) || 'Fan', points: row._sum.awardedPoints || 0 }))
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name)).slice(0, 10);
};

app.get('/api/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok' });
  } catch {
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

app.post('/api/auth/signup', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = req.body?.password;
  if (!name || !/^\S+@\S+\.\S+$/.test(email) || typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Enter a name, valid email, and password of at least 8 characters.' });
  }
  try {
    const user = await prisma.user.create({ data: { name: name.slice(0, 40), email, passwordHash: await bcrypt.hash(password, 10), role: 'FAN' } });
    const token = jwt.sign({ id: user.id, name: user.name, role: user.role.toLowerCase() }, secret, { expiresIn: '12h' });
    res.status(201).json({ token, user: { name: user.name, role: user.role.toLowerCase() } });
  } catch (error) { dbError(error, res); }
});

app.post('/api/auth/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = req.body?.password;
  try {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || typeof password !== 'string' || !await bcrypt.compare(password, user.passwordHash)) return res.status(401).json({ error: 'Email or password is incorrect.' });
    const token = jwt.sign({ id: user.id, name: user.name, role: user.role.toLowerCase() }, secret, { expiresIn: '12h' });
    res.json({ token, user: { name: user.name, role: user.role.toLowerCase() } });
  } catch (error) { dbError(error, res); }
});

app.post('/api/matches/:id/predictions', auth, async (req, res) => {
  const over = Number(req.body?.over);
  const pick = Number(req.body?.bucket);
  if (!Number.isInteger(over) || !Number.isInteger(pick) || pick < 0 || pick > 2) return res.status(400).json({ error: 'Choose a bucket for the next over.' });
  try {
    const match = await prisma.match.findUnique({ where: { id: req.params.id } });
    if (!match) return res.status(404).json({ error: 'Match not found.' });
    const cycle = await prisma.matchCycle.findUnique({ where: { matchId_cycleNumber: { matchId: match.id, cycleNumber: match.currentCycle } } });
    const innings = await prisma.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: match.currentInnings } } });
    const latest = await prisma.ball.findFirst({ where: { inningsId: innings.id }, orderBy: { seq: 'desc' }, select: { over: true } });
    const expectedOver = latest ? latest.over + 2 : 1;
    if (over !== expectedOver) return res.status(409).json({ error: 'Predictions are closed for that over.' });
    const existingPrediction = await prisma.prediction.findUnique({
      where: { userId_matchCycleId_inningsNumber_overNumber: { userId: req.user.id, matchCycleId: cycle.id, inningsNumber: innings.inningsNumber, overNumber: over } },
      select: { id: true },
    });
    if (existingPrediction) return res.status(409).json({ error: 'You already predicted this over.' });
    await prisma.prediction.create({ data: {
      userId: req.user.id, matchCycleId: cycle.id, inningsNumber: innings.inningsNumber,
      overNumber: over, bucket: predictionBucketFromIndex(pick),
    } });
    res.status(201).json({ ok: true, over, bucket: pick });
  } catch (error) { dbError(error, res); }
});

app.get('/api/matches/:id/leaderboard', async (req, res) => {
  try { res.json(await getLeaderboard(req.params.id)); }
  catch (error) { dbError(error, res); }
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

app.post('/api/matches/:id/chat', auth, async (req, res) => {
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

app.post('/api/matches/:id/ask', auth, async (req, res) => {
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

app.post('/api/matches/:id/simulate', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required.' });
  try {
    const result = await generateBall(prisma, instanceId, req.params.id);
    if (!result) return res.status(409).json({ error: 'The simulator is currently owned by another server instance.' });
    broadcast('ball', { ball: result.ball });
    broadcast('score', { score: result.score });
    res.json({ ok: true, seq: result.ball.seq });
  } catch (error) { dbError(error, res); }
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== matchId) return socket.destroy();
  const since = Number(url.searchParams.get('since') || 0);
  if (!Number.isSafeInteger(since) || since < 0) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.matchId = matchId;
    ws.catchingUp = true;
    ws.catchupBuffer = [];
    wss.emit('connection', ws, req, since);
  });
});

wss.on('connection', (ws, _req, since) => {
  void (async () => {
    try {
      const match = await prisma.match.findUnique({ where: { id: matchId }, select: { currentSequence: true } });
      if (!match) throw new Error('Demo match is not seeded.');
      const highWatermark = match.currentSequence;
      transmit(ws, 'status', { connected: true, latestSeq: highWatermark });
      let cursor = since;
      while (cursor < highWatermark && ws.readyState === ws.OPEN) {
        const rows = await prisma.ball.findMany({
          where: { matchId, seq: { gt: cursor, lte: highWatermark } },
          orderBy: { seq: 'asc' }, take: 500,
          include: { batter: true, nonStriker: true, bowler: true, matchCycle: { select: { cycleNumber: true } }, innings: { select: { inningsNumber: true } } },
        });
        if (!rows.length) break;
        for (const row of rows) transmit(ws, 'ball', { ball: serializeBall(row) });
        cursor = rows.at(-1).seq;
      }
      const snapshot = await getScore(prisma, matchId);
      transmit(ws, 'snapshot', { score: snapshot });
      const buffered = ws.catchupBuffer;
      ws.catchupBuffer = [];
      ws.catchingUp = false;
      for (const event of buffered) send(ws, event.type, event.payload);
    } catch (error) {
      console.error('WebSocket catch-up failed:', error?.code || error?.name || 'unknown');
      transmit(ws, 'error', { message: 'Could not replay the match feed.' });
      ws.close(1011, 'Replay failed');
    }
  })();
});

const distDir = path.join(here, '..', 'dist');
if (existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API route not found.' });
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

async function main() {
  if (!secret) throw new Error('JWT_SECRET is required. Configure it in the local environment before starting Krikbuzz.');
  await prisma.$connect();
  await ensureDemo(prisma);
  server.listen(port, '127.0.0.1', () => {
    console.log(`Krikbuzz PostgreSQL API and WebSocket listening on http://127.0.0.1:${port}`);
    void runSimulatorTick();
    simulatorTimer = setInterval(runSimulatorTick, 2_500);
  });
}

async function runSimulatorTick() {
  try {
    const result = await generateBall(prisma, instanceId, matchId);
    if (!result || shuttingDown) return;
    broadcast('ball', { ball: result.ball });
    broadcast('score', { score: result.score });
  } catch (error) {
    console.error('Simulator tick failed:', error?.code || error?.name || 'database error');
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(simulatorTimer);
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  server.close(async () => {
    await prisma.match.updateMany({
      where: { id: matchId, simulatorLeaseOwner: instanceId },
      data: { simulatorLeaseOwner: null, simulatorLeaseUntil: null },
    }).catch(() => {});
    await prisma.$disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5_000).unref();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
main().catch(async (error) => {
  console.error('Krikbuzz startup failed:', error?.code || error?.name || error?.message || 'unknown error');
  await prisma.$disconnect();
  process.exitCode = 1;
});

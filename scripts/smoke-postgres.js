import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import jwt from 'jsonwebtoken';
import { prisma } from '../server/db.js';

const apiBase = (process.env.VITE_API_URL || 'http://127.0.0.1:4000').replace(/\/$/, '');
const testSuffix = randomUUID();
const email = `krikbuzz-smoke-${testSuffix}@example.invalid`;
const password = `Smoke-${randomUUID()}-Pass`;
let userId;
const check = (condition, label) => { if (!condition) throw new Error(`FAILED: ${label}`); console.log(`PASS: ${label}`); };
const request = (path, init = {}) => fetch(`${apiBase}${path}`, init);
const json = (response) => response.json();

try {
  const health = await request('/api/health');
  check(health.ok && (await json(health)).status === 'ok', 'health reports database-ready status');

  const signup = await request('/api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Database Smoke Fan', email, password }) });
  const signupBody = await json(signup);
  check(signup.status === 201 && signupBody.token, 'signup creates a fan account');
  userId = jwt.decode(signupBody.token)?.id;
  check(Boolean(userId), 'signup returns a usable JWT identity');

  const login = await request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const loginBody = await json(login);
  check(login.status === 200 && loginBody.token, 'login verifies the persisted password hash');
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${loginBody.token}` };

  const beforeResponse = await request('/api/matches/demo');
  const before = await json(beforeResponse);
  check(beforeResponse.ok && before.matchId === 'demo' && before.seq > 0, 'demo match resumes its persisted sequence');

  const firstBall = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:4000/ws?matchId=demo&since=${before.seq}`);
    const timeout = setTimeout(() => { ws.close(); reject(new Error('No live ball arrived within five seconds.')); }, 5_000);
    ws.on('message', (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'ball' && event.ball.seq > before.seq) {
        clearTimeout(timeout); ws.close(); resolve(event.ball);
      }
    });
    ws.on('error', (error) => { clearTimeout(timeout); reject(error); });
  });
  check(firstBall.seq === before.seq + 1, 'WebSocket receives the next ordered delivery');

  const storedBallResponse = await request(`/api/matches/demo/balls?since=${firstBall.seq - 1}`);
  const storedBallData = await json(storedBallResponse);
  check(storedBallData.balls.some((ball) => ball.seq === firstBall.seq), 'broadcast delivery is persisted and replayable');

  const chatResponse = await request('/api/matches/demo/chat', { method: 'POST', headers: authHeaders, body: JSON.stringify({ message: `database smoke ${testSuffix.slice(0, 8)}` }) });
  const chatMessage = await json(chatResponse);
  const chatHistory = await json(await request('/api/matches/demo/chat'));
  check(chatResponse.status === 201 && chatHistory.some((message) => message.id === chatMessage.id), 'chat message persists and appears in history');

  const latestResponse = await request('/api/matches/demo');
  const latestScore = await json(latestResponse);
  const latestBall = latestScore.lastBalls.at(-1);
  const targetOver = latestBall ? latestBall.over + 2 : 1;
  const predictionResponse = await request('/api/matches/demo/predictions', { method: 'POST', headers: authHeaders, body: JSON.stringify({ over: targetOver, bucket: 0 }) });
  check(predictionResponse.status === 201, 'prediction is stored for the next unopened over');
  const duplicateResponse = await request('/api/matches/demo/predictions', { method: 'POST', headers: authHeaders, body: JSON.stringify({ over: targetOver, bucket: 1 }) });
  check(duplicateResponse.status === 409, 'unique prediction constraint rejects a second submission');

  const userPrediction = await prisma.prediction.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } });
  await prisma.prediction.update({ where: { id: userPrediction.id }, data: { actualRuns: 4, awardedPoints: 10, settlementStatus: 'SETTLED' } });
  const leaderboard = await json(await request('/api/matches/demo/leaderboard'));
  check(leaderboard.some((entry) => entry.name === 'Database Smoke Fan' && entry.points === 10), 'leaderboard reads persisted settled prediction points');
  console.log(`REPLAY_CURSOR=${firstBall.seq}`);
} finally {
  if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  await prisma.$disconnect();
}

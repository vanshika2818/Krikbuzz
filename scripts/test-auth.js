import 'dotenv/config';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { PrismaClient } from '@prisma/client';
import { AUTH_TOKEN_AUDIENCE, AUTH_TOKEN_ISSUER } from '../server/auth.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseDatabaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const baseDirectUrl = process.env.TEST_DIRECT_URL || process.env.DIRECT_URL || baseDatabaseUrl;
if (!baseDatabaseUrl || !baseDirectUrl) {
  throw new Error('Set TEST_DATABASE_URL (recommended) or DATABASE_URL. Auth tests use a temporary isolated PostgreSQL schema.');
}

const schema = `krikbuzz_auth_test_${randomBytes(5).toString('hex')}`;
const withSchema = (raw, targetSchema) => {
  const url = new URL(raw);
  url.searchParams.set('schema', targetSchema);
  return url.toString();
};
const testDatabaseUrl = withSchema(baseDatabaseUrl, schema);
const testDirectUrl = withSchema(baseDirectUrl, schema);
const cleanupUrl = withSchema(baseDirectUrl, 'public');
const jwtSecret = randomBytes(48).toString('base64url');
const testEnv = {
  ...process.env,
  DATABASE_URL: testDatabaseUrl,
  DIRECT_URL: testDirectUrl,
  JWT_SECRET: jwtSecret,
  PORT: '',
  CORS_ORIGINS: 'http://127.0.0.1:5173',
};

const getPort = () => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close((error) => error ? reject(error) : resolve(port));
  });
});

const run = (command, args, env, label) => {
  const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status}.`);
  if (result.stdout?.trim()) process.stdout.write(result.stdout);
  if (result.stderr?.trim()) process.stderr.write(result.stderr);
};

let appProcess;
let stoppingApp = false;
let prisma;
let cleanupPrisma;
const pass = (label) => console.log(`PASS: ${label}`);
const request = (base, route, { token, method = 'GET', body, headers = {} } = {}) => fetch(`${base}${route}`, {
  method,
  headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const parsed = async (response) => ({ status: response.status, body: await response.json().catch(() => ({})) });
const assertNoHash = (payload) => assert.equal(JSON.stringify(payload).toLowerCase().includes('passwordhash'), false);

try {
  console.log(`Using an isolated PostgreSQL schema for auth checks: ${schema}`);
  run(process.execPath, ['scripts/prisma-cli.js', 'migrate', 'deploy'], testEnv, 'Isolated test schema migration');

  prisma = new PrismaClient({ datasources: { db: { url: testDatabaseUrl } } });
  const occupiedEmail = `occupied-${randomUUID()}@example.invalid`;
  await prisma.user.create({ data: {
    name: 'Existing Fan', email: occupiedEmail,
    passwordHash: await bcrypt.hash(`Existing-${randomBytes(10).toString('base64url')}`, 10), role: 'FAN',
  } });
  const adminName = 'Isolated Test Admin';
  const adminEmail = `admin-${randomUUID()}@example.invalid`;
  const adminPassword = `Admin-${randomBytes(18).toString('base64url')}`;
  const attemptedPromotion = spawnSync('npm', ['run', 'admin:create'], {
    cwd: root, env: { ...testEnv, ADMIN_NAME: 'No Promotion', ADMIN_EMAIL: occupiedEmail, ADMIN_PASSWORD: adminPassword },
    encoding: 'utf8', timeout: 60_000,
  });
  assert.notEqual(attemptedPromotion.status, 0);
  assert.equal((await prisma.user.findUnique({ where: { email: occupiedEmail } })).role, 'FAN');
  const adminCreate = spawnSync('npm', ['run', 'admin:create'], {
    cwd: root, env: { ...testEnv, ADMIN_NAME: adminName, ADMIN_EMAIL: adminEmail, ADMIN_PASSWORD: adminPassword },
    encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(adminCreate.status, 0, 'admin provisioning command succeeds with environment credentials');
  assert.equal(adminCreate.stdout.includes(adminPassword), false);
  pass('admin:create provisions a new account and does not promote an existing fan');

  const port = await getPort();
  testEnv.PORT = String(port);
  const base = `http://127.0.0.1:${port}`;
  appProcess = spawn(process.execPath, ['server/index.js'], { cwd: root, env: testEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  appProcess.on('exit', (code, signal) => {
    if (!stoppingApp) console.error(`Isolated API exited unexpectedly (code=${code}, signal=${signal || 'none'}).`);
  });
  appProcess.stdout.on('data', (chunk) => process.stdout.write(chunk));
  appProcess.stderr.on('data', (chunk) => process.stderr.write(chunk));
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (appProcess.exitCode !== null) throw new Error(`Test API exited before startup (${appProcess.exitCode}).`);
    try {
      const [healthResponse, readyResponse, matchResponse] = await Promise.all([
        fetch(`${base}/api/health`), fetch(`${base}/api/ready`), fetch(`${base}/api/matches/demo`),
      ]);
      if (healthResponse.ok && (await healthResponse.json()).status === 'ok' && readyResponse.ok && matchResponse.ok) { ready = true; break; }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(ready, true, 'isolated API became ready');
  pass('API liveness/readiness and demo match became available against the isolated schema');

  const password = `Fan-${randomBytes(12).toString('base64url')}-Blue`;
  const email = `auth-${randomUUID()}@example.invalid`;
  const signup = await parsed(await request(base, '/api/auth/signup', {
    method: 'POST', body: { name: 'Auth Test Fan', email: email.toUpperCase(), password, role: 'ADMIN' },
  }));
  assert.equal(signup.status, 201);
  assert.ok(signup.body.token);
  assert.equal(signup.body.user.role, 'fan');
  assert.equal(signup.body.user.email, email);
  assertNoHash(signup.body);
  pass('signup creates a fan, normalizes email, ignores admin role injection, and hides password hash');

  const duplicate = await parsed(await request(base, '/api/auth/signup', {
    method: 'POST', body: { name: 'Duplicate', email: email.toUpperCase(), password },
  }));
  assert.equal(duplicate.status, 409);
  pass('duplicate signup returns 409');

  const invalidEmail = await parsed(await request(base, '/api/auth/signup', {
    method: 'POST', body: { name: 'Bad Email', email: 'not-an-email', password },
  }));
  assert.equal(invalidEmail.status, 400);
  const weakPassword = await parsed(await request(base, '/api/auth/signup', {
    method: 'POST', body: { name: 'Weak Password', email: `weak-${randomUUID()}@example.invalid`, password: 'short' },
  }));
  assert.equal(weakPassword.status, 400);
  pass('invalid email and weak signup password return 400');

  const login = await parsed(await request(base, '/api/auth/login', {
    method: 'POST', body: { email: email.toUpperCase(), password },
  }));
  assert.equal(login.status, 200);
  assert.ok(login.body.token);
  assert.equal(login.body.user.email, email);
  assertNoHash(login.body);
  const claims = jwt.decode(login.body.token);
  assert.ok(claims.exp > claims.iat && claims.exp - claims.iat <= 15 * 60);
  pass('login normalizes email, returns an expiring JWT, and hides password hash');

  const wrongPassword = await parsed(await request(base, '/api/auth/login', {
    method: 'POST', body: { email, password: `${password}wrong` },
  }));
  assert.equal(wrongPassword.status, 401);
  const badLoginEmail = await parsed(await request(base, '/api/auth/login', {
    method: 'POST', body: { email: 'bad', password },
  }));
  assert.equal(badLoginEmail.status, 400);
  pass('invalid credentials return 401 and malformed login email returns 400');

  const missing = await parsed(await request(base, '/api/auth/me'));
  assert.equal(missing.status, 401);
  const tamperedToken = `${login.body.token.slice(0, -1)}${login.body.token.endsWith('a') ? 'b' : 'a'}`;
  const tampered = await parsed(await request(base, '/api/auth/me', { token: tamperedToken }));
  assert.equal(tampered.status, 401);
  const expiredToken = jwt.sign({ sid: randomUUID() }, jwtSecret, {
    algorithm: 'HS256', subject: signup.body.user.id, issuer: AUTH_TOKEN_ISSUER, audience: AUTH_TOKEN_AUDIENCE, expiresIn: -1,
  });
  const expired = await parsed(await request(base, '/api/auth/me', { token: expiredToken }));
  assert.equal(expired.status, 401);
  pass('missing, tampered, and expired tokens return 401');

  const me = await parsed(await request(base, '/api/auth/me', { token: login.body.token }));
  assert.equal(me.status, 200);
  assert.equal(me.body.user.id, signup.body.user.id);
  assertNoHash(me.body);
  pass('profile retrieval returns the current safe user record');

  const guestChat = await parsed(await request(base, '/api/matches/demo/chat', { method: 'POST', body: { message: 'guest attempt' } }));
  assert.equal(guestChat.status, 401);
  const fanChat = await parsed(await request(base, '/api/matches/demo/chat', {
    method: 'POST', token: signup.body.token, body: { message: 'isolated auth chat check' },
  }));
  assert.equal(fanChat.status, 201);
  const chatHistory = await parsed(await request(base, '/api/matches/demo/chat'));
  assert.ok(chatHistory.body.some((entry) => entry.id === fanChat.body.id));
  pass('chat posting requires a fan token while chat history stays public');

  let scoreForPrediction = await (await request(base, '/api/matches/demo')).json();
  let nextOver = scoreForPrediction.lastBalls.length ? scoreForPrediction.lastBalls.at(-1).over + 2 : 1;
  const guestPrediction = await parsed(await request(base, '/api/matches/demo/predictions', {
    method: 'POST', body: { over: nextOver, bucket: 0 },
  }));
  assert.equal(guestPrediction.status, 401);
  let fanPrediction;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    fanPrediction = await parsed(await request(base, '/api/matches/demo/predictions', {
      method: 'POST', token: signup.body.token, body: { over: nextOver, bucket: 0 },
    }));
    if (fanPrediction.status === 201) break;
    assert.equal(fanPrediction.status, 409);
    scoreForPrediction = await (await request(base, '/api/matches/demo')).json();
    nextOver = scoreForPrediction.lastBalls.length ? scoreForPrediction.lastBalls.at(-1).over + 2 : 1;
  }
  assert.equal(fanPrediction.status, 201);
  const duplicatePrediction = await parsed(await request(base, '/api/matches/demo/predictions', {
    method: 'POST', token: signup.body.token, body: { over: nextOver, bucket: 1 },
  }));
  assert.equal(duplicatePrediction.status, 409);
  const publicLeaderboard = await parsed(await request(base, '/api/matches/demo/leaderboard'));
  assert.equal(publicLeaderboard.status, 200);
  const settledPrediction = await prisma.prediction.findFirst({ where: { userId: signup.body.user.id, settlementStatus: 'PENDING' } });
  await prisma.prediction.update({ where: { id: settledPrediction.id }, data: { actualRuns: 4, awardedPoints: 10, settlementStatus: 'SETTLED' } });
  const settledLeaderboard = await parsed(await request(base, '/api/matches/demo/leaderboard'));
  assert.ok(settledLeaderboard.body.some((entry) => entry.name === 'Auth Test Fan' && entry.points === 10));
  pass('predictions require auth, reject duplicates, and public leaderboard remains readable');
  pass('settled prediction points persist and appear on the leaderboard');

  const noAdmin = await parsed(await request(base, '/api/matches/demo/simulate', { method: 'POST' }));
  const fanAdmin = await parsed(await request(base, '/api/matches/demo/simulate', { method: 'POST', token: login.body.token }));
  assert.equal(noAdmin.status, 401);
  assert.equal(fanAdmin.status, 403);
  pass('unauthenticated simulate is 401 and fan simulate is 403');

  const signupLimitSuccess = await parsed(await request(base, '/api/auth/signup', {
    method: 'POST', body: { name: 'Rate Test', email: `rate-${randomUUID()}@example.invalid`, password },
  }));
  const signupLimitBlocked = await parsed(await request(base, '/api/auth/signup', {
    method: 'POST', body: { name: 'Rate Test', email: `rate-${randomUUID()}@example.invalid`, password },
  }));
  assert.equal(signupLimitSuccess.status, 201);
  assert.equal(signupLimitBlocked.status, 429);
  pass('signup rate limit returns 429 after five attempts');

  const legacyEmail = `legacy-${randomUUID()}@example.invalid`;
  const legacyPassword = `Legacy-${randomBytes(10).toString('base64url')}-Pass`;
  const legacyUser = await prisma.user.create({ data: {
    name: 'Legacy Hash Fan', email: legacyEmail,
    passwordHash: await bcrypt.hash(legacyPassword, 10), role: 'FAN',
  } });
  const legacyLogin = await parsed(await request(base, '/api/auth/login', {
    method: 'POST', body: { email: legacyEmail, password: legacyPassword },
  }));
  assert.equal(legacyLogin.status, 200);
  assert.equal(legacyLogin.body.user.id, legacyUser.id);
  pass('existing bcrypt cost-10 password hashes remain compatible');

  const adminLogin = await parsed(await request(base, '/api/auth/login', {
    method: 'POST', body: { email: adminEmail.toUpperCase(), password: adminPassword },
  }));
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.body.user.role, 'admin');
  let simulate;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    simulate = await parsed(await request(base, '/api/matches/demo/simulate', { method: 'POST', token: adminLogin.body.token }));
    if (simulate.status !== 409) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.equal(simulate.status, 200);
  pass('admin token can access simulate');

  const simulatedSeq = simulate.body.seq;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${simulatedSeq - 1}`);
  const ballPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No persisted WebSocket replay event arrived.')), 12_000);
    socket.on('message', (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'ball' && event.ball.seq === simulatedSeq) {
        clearTimeout(timer); resolve(event.ball);
      }
    });
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  const wsBall = await ballPromise;
  socket.close();
  const persisted = await parsed(await request(base, `/api/matches/demo/balls?since=${wsBall.seq - 1}`));
  assert.ok(persisted.body.balls.some((ball) => ball.seq === wsBall.seq));
  pass('public WebSocket replay returns an admin-triggered ball persisted in PostgreSQL');

  await prisma.user.update({ where: { email: adminEmail }, data: { role: 'FAN' } });
  const demoted = await parsed(await request(base, '/api/matches/demo/simulate', { method: 'POST', token: adminLogin.body.token }));
  assert.equal(demoted.status, 403);
  pass('role changes take effect for already-issued tokens');

  const logout = await parsed(await request(base, '/api/auth/logout', { method: 'POST', token: login.body.token }));
  assert.equal(logout.status, 200);
  const revoked = await parsed(await request(base, '/api/auth/me', { token: login.body.token }));
  assert.equal(revoked.status, 401);
  pass('logout revokes the server-side session and invalidates its token');

  let rateLimited = false;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const response = await request(base, '/api/auth/login', { method: 'POST', body: { email: adminEmail, password: 'incorrect-password' } });
    if (response.status === 429) { rateLimited = true; break; }
  }
  assert.equal(rateLimited, true);
  pass('login rate limit returns 429');
} finally {
  if (appProcess && appProcess.exitCode === null) {
    stoppingApp = true;
    appProcess.kill('SIGTERM');
    await Promise.race([once(appProcess, 'exit'), new Promise((resolve) => setTimeout(resolve, 7_000))]);
    if (appProcess.exitCode === null) appProcess.kill('SIGKILL');
  }
  await prisma?.$disconnect().catch(() => {});
  cleanupPrisma = new PrismaClient({ datasources: { db: { url: cleanupUrl } } });
  try {
    await cleanupPrisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    console.log('PASS: removed the temporary auth-test schema');
  } catch (error) {
    console.error('Could not remove temporary auth-test schema. Schema name:', schema, 'Database error code:', error?.code || error?.name || 'unknown');
    process.exitCode = 1;
  } finally {
    await cleanupPrisma.$disconnect();
  }
}

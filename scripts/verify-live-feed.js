import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import WebSocket from 'ws';
import { PrismaClient } from '@prisma/client';
import { databaseErrorCode } from '../server/db.js';

const baseDatabaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const baseDirectUrl = process.env.TEST_DIRECT_URL || process.env.DIRECT_URL || baseDatabaseUrl;
if (!baseDatabaseUrl || !baseDirectUrl) throw new Error('Set TEST_DATABASE_URL (recommended) or DATABASE_URL.');
const schema = `krikbuzz_live_verify_${randomBytes(5).toString('hex')}`;
const withSchema = (raw, name) => { const url = new URL(raw); url.searchParams.set('schema', name); return url.toString(); };
const dbUrl = withSchema(baseDatabaseUrl, schema), directUrl = withSchema(baseDirectUrl, schema);
const cleanupUrl = withSchema(baseDirectUrl, 'public');
const env = { ...process.env, DATABASE_URL: dbUrl, DIRECT_URL: directUrl, JWT_SECRET: randomBytes(48).toString('base64url'), PORT: '' };
const getPort = () => new Promise((resolve, reject) => { const socket = createServer(); socket.once('error', reject); socket.listen(0, '127.0.0.1', () => { const port = socket.address().port; socket.close((error) => error ? reject(error) : resolve(port)); }); });
const run = (args) => { const result = spawnSync(process.execPath, args, { cwd: process.cwd(), env, encoding: 'utf8', timeout: 120_000, stdio: 'inherit' }); if (result.status !== 0) throw Object.assign(new Error(`Isolated migration command failed (exit ${result.status ?? 'unknown'}).`), { code: result.error?.code || 'MIGRATION_FAILED' }); };
let appProcess, prisma, cleanupPrisma, stopping = false, samples = [];
const serverEvents = [];
const collectSafeLogs = (stream) => {
  let pending = '';
  stream?.on('data', (chunk) => {
    pending += chunk.toString(); const lines = pending.split('\n'); pending = lines.pop() || '';
    for (const line of lines) {
      if (line.startsWith('Krikbuzz PostgreSQL API and WebSocket listening')) serverEvents.push(line);
      else { try { const event = JSON.parse(line); if (event && typeof event.event === 'string') serverEvents.push({ level: event.level, event: event.event, code: event.code, retryable: event.retryable, reason: event.reason, durationMs: event.durationMs }); } catch {} }
    }
  });
};
try {
  console.log(`Using isolated schema ${schema}.`);
  run(['scripts/prisma-cli.js', 'migrate', 'deploy']);
  prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
  env.PORT = String(await getPort()); const base = `http://127.0.0.1:${env.PORT}`;
  appProcess = spawn(process.execPath, ['server/index.js'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  collectSafeLogs(appProcess.stdout); collectSafeLogs(appProcess.stderr);
  appProcess.on('exit', (code) => { if (!stopping && code !== 0) console.error('Isolated live-feed server exited unexpectedly.'); });
  let snapshot;
  for (let i = 0; i < 90; i += 1) {
    try {
      const ready = await fetch(`${base}/api/ready`, { signal: AbortSignal.timeout(6_000) });
      const match = await fetch(`${base}/api/matches/demo`, { signal: AbortSignal.timeout(6_000) });
      if (ready.ok && match.ok) { snapshot = await match.json(); break; }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(snapshot, 'isolated app and demo match become ready');
  const ws = new WebSocket(`ws://127.0.0.1:${env.PORT}/ws?matchId=demo&since=${snapshot.seq}`);
  samples = [];
  await new Promise((resolve, reject) => {
    const requestedTimeout = Number(process.env.LIVE_FEED_TIMEOUT_MS);
    const timeoutMs = Number.isSafeInteger(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : 300_000;
    const timeout = setTimeout(() => reject(new Error(`Timed out before 30 live deliveries arrived after ${samples.length} received.`)), timeoutMs);
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type !== 'ball') return;
      samples.push({ seq: event.ball.seq, at: performance.now() });
      if (samples.length === 30) { clearTimeout(timeout); resolve(); }
    });
  });
  ws.close();
  const intervals = samples.slice(1).map((item, i) => (item.at - samples[i].at) / 1000);
  for (let i = 1; i < samples.length; i += 1) assert.equal(samples[i].seq, samples[i - 1].seq + 1, 'live delivery sequence is contiguous');
  const persisted = await prisma.match.findUnique({ where: { id: 'demo' }, select: { currentSequence: true } });
  assert.ok(persisted.currentSequence >= samples.at(-1).seq, 'broadcast sequence is persisted');
  const average = intervals.reduce((sum, value) => sum + value, 0) / intervals.length;
  console.log(`PASS: ${samples.length} consecutive isolated live deliveries persisted and reached WebSocket clients.`);
  console.log(`INTERVALS_SECONDS: ${intervals.map((value) => value.toFixed(3)).join(',')}`);
  console.log(`INTERVAL_SUMMARY: min=${Math.min(...intervals).toFixed(3)} max=${Math.max(...intervals).toFixed(3)} average=${average.toFixed(3)}`);
} catch (error) {
  console.error(JSON.stringify({ liveFeedStatus: 'incomplete', code: databaseErrorCode(error), detail: error?.message || 'Verification failed.', samplesReceived: samples?.length ?? 0, lastSequence: samples?.at(-1)?.seq ?? null, serverEvents }));
  process.exitCode = 1;
} finally {
  if (appProcess && appProcess.exitCode === null) { stopping = true; appProcess.kill('SIGTERM'); await Promise.race([once(appProcess, 'exit'), new Promise((resolve) => setTimeout(resolve, 7_000))]); if (appProcess.exitCode === null) appProcess.kill('SIGKILL'); }
  await prisma?.$disconnect().catch(() => {});
  cleanupPrisma = new PrismaClient({ datasources: { db: { url: cleanupUrl } } });
  try {
    let cleanupTimeout;
    await Promise.race([
      cleanupPrisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`),
      new Promise((_, reject) => { cleanupTimeout = setTimeout(() => reject(Object.assign(new Error(), { code: 'CLEANUP_TIMEOUT' })), 8_000); }),
    ]);
    console.log('PASS: removed the temporary live-feed schema.');
    clearTimeout(cleanupTimeout);
  } catch (error) { console.error(`TEMP_SCHEMA_CLEANUP_FAILED: ${databaseErrorCode(error)} schema=${schema}`); process.exitCode = 1; }
  finally { await Promise.race([cleanupPrisma.$disconnect(), new Promise((resolve) => setTimeout(resolve, 1_000))]); }
}

import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { PrismaClient } from '@prisma/client';

const runtimeUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const directUrl = process.env.TEST_DIRECT_URL || process.env.DIRECT_URL || runtimeUrl;
if (!runtimeUrl || !directUrl) throw new Error('Set TEST_DATABASE_URL (recommended) or DATABASE_URL and a direct database URL.');

const schema = `krikbuzz_ws_test_${randomBytes(6).toString('hex')}`;
const scoped = (raw, value) => { const url = new URL(raw); url.searchParams.set('schema', value); return url.toString(); };
const appUrl = scoped(runtimeUrl, schema);
const migrationUrl = scoped(directUrl, schema);
const cleanupUrl = scoped(directUrl, 'public');
const secret = randomBytes(48).toString('base64url');
const getPort = () => new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close((error) => error ? reject(error) : resolve(port));
  });
});

export async function withWebSocketTestServer(runTest, { replayPageSize, environment = {} } = {}) {
  let processHandle;
  let prisma;
  let stopping = false;
  const serverEvents = [];
  const collectSafeLogs = (stream) => {
    let pending = '';
    stream?.on('data', (chunk) => {
      pending += chunk.toString();
      const lines = pending.split('\n'); pending = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('Krikbuzz PostgreSQL API and WebSocket listening')) serverEvents.push(line);
        else { try { const event = JSON.parse(line); if (event && typeof event.event === 'string') serverEvents.push({ level: event.level, event: event.event, code: event.code, errorClass: event.errorClass, diagnostic: event.diagnostic, source: event.source, retryable: event.retryable, reason: event.reason, durationMs: event.durationMs, seq: event.seq, intervalMs: event.intervalMs, scheduleDelayMs: event.scheduleDelayMs, simulatorProcessingMs: event.simulatorProcessingMs, lockAcquisitionMs: event.lockAcquisitionMs, matchStateReadMs: event.matchStateReadMs, lockAndStateRoundTripMs: event.lockAndStateRoundTripMs, engineAndPlayerStatsMs: event.engineAndPlayerStatsMs, deliveryAndCommentaryInsertMs: event.deliveryAndCommentaryInsertMs, predictionSettlementAndScoreboardPersistenceMs: event.predictionSettlementAndScoreboardPersistenceMs, persistenceRoundTripMs: event.persistenceRoundTripMs, transactionMs: event.transactionMs, transactionCommitMs: event.transactionCommitMs, serializationMs: event.serializationMs, broadcastMs: event.broadcastMs, broadcastRecipients: event.broadcastRecipients, eventLoopDelayMeanMs: event.eventLoopDelayMeanMs, eventLoopDelayMaxMs: event.eventLoopDelayMaxMs }); } catch {} }
      }
      if (serverEvents.length > 100) serverEvents.splice(0, serverEvents.length - 100);
    });
  };
  const port = await getPort();
  const env = { ...process.env, DATABASE_URL: appUrl, DIRECT_URL: migrationUrl, JWT_SECRET: secret, PORT: String(port), ...environment };
  if (replayPageSize) env.WS_REPLAY_PAGE_SIZE = String(replayPageSize);
  try {
    const migration = spawnSync(process.execPath, ['scripts/prisma-cli.js', 'migrate', 'deploy'], { cwd: process.cwd(), env, stdio: 'ignore', timeout: 120_000 });
    if (migration.status !== 0) throw Object.assign(new Error('Isolated test schema migration failed.'), { code: migration.error?.code || 'MIGRATION_FAILED' });
    prisma = new PrismaClient({ datasources: { db: { url: appUrl } } });
    const start = () => {
      processHandle = spawn(process.execPath, ['server/index.js'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
      collectSafeLogs(processHandle.stdout); collectSafeLogs(processHandle.stderr);
      processHandle.on('exit', (code) => { if (!stopping && code !== 0) process.stderr.write('Isolated WebSocket test server exited unexpectedly.\n'); });
      return processHandle;
    };
    const stop = async () => {
      if (!processHandle || processHandle.exitCode !== null) return;
      stopping = true;
      processHandle.kill('SIGTERM');
      await Promise.race([new Promise((resolve) => processHandle.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 6_000))]);
      if (processHandle.exitCode === null) processHandle.kill('SIGKILL');
      processHandle = undefined;
      stopping = false;
    };
    const waitReady = async () => {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        if (processHandle?.exitCode !== null && processHandle?.exitCode !== undefined) throw new Error('Isolated test server exited before becoming ready.');
        try {
          const ready = await fetch(`http://127.0.0.1:${port}/api/ready`, { signal: AbortSignal.timeout(4_000) });
          const match = await fetch(`http://127.0.0.1:${port}/api/matches/demo`, { signal: AbortSignal.timeout(4_000) });
          if (ready.ok && match.ok) return match.json();
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      throw new Error('Isolated test server did not become ready before timeout.');
    };
    start();
    const snapshot = await waitReady();
    await runTest({ base: `http://127.0.0.1:${port}`, port, prisma, start, stop, waitReady, snapshot, schema, appUrl, getServerPid: () => processHandle?.pid, getServerEvents: () => [...serverEvents] });
  } finally {
    if (processHandle) {
      stopping = true;
      processHandle.kill('SIGTERM');
      await Promise.race([new Promise((resolve) => processHandle.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 6_000))]);
      if (processHandle.exitCode === null) processHandle.kill('SIGKILL');
    }
    await prisma?.$disconnect().catch(() => {});
    const cleanup = new PrismaClient({ datasources: { db: { url: cleanupUrl } } });
    try { await cleanup.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await cleanup.$disconnect().catch(() => {}); }
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

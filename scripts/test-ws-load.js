import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import WebSocket from 'ws';
import { withWebSocketTestServer } from './ws-test-environment.js';

const CLIENT_COUNT = 50;
const DELIVERY_COUNT = 30;
const EXPECTED = CLIENT_COUNT * DELIVERY_COUNT;
const startedAt = Date.now();
const clients = [];
const report = { status: 'incomplete', clients: CLIENT_COUNT, deliveries: DELIVERY_COUNT, expectedReceipts: EXPECTED };
const percentile = (values, p) => values.length ? values[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)] : null;
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? { minMs: sorted[0], averageMs: Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length), p50Ms: percentile(sorted, .50), p95Ms: percentile(sorted, .95), p99Ms: percentile(sorted, .99), maxMs: sorted.at(-1) } : null;
};
const readServerRss = async (pid) => {
  try { const status = await readFile(`/proc/${pid}/status`, 'utf8'); return Number(status.match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1]) * 1024 || null; } catch { return null; }
};

try {
  await withWebSocketTestServer(async ({ port, snapshot, getServerPid, getServerEvents }) => {
    const started = Date.now();
    const firstSeq = snapshot.seq + 1;
    const targetSeq = firstSeq + DELIVERY_COUNT - 1;
    const expected = Array.from({ length: CLIENT_COUNT }, () => new Set());
    const lastSeen = Array(CLIENT_COUNT).fill(snapshot.seq);
    const latency = [];
    const generationLatency = [];
    const commitLatency = [];
    const rowCreatedLatency = [];
    const generationTimes = new Map();
    let duplicateCount = 0;
    let outOfOrderCount = 0;
    let unexpectedDisconnects = 0;
    let readyCount = 0;
    let doneResolve;
    let doneReject;
    const done = new Promise((resolve, reject) => { doneResolve = resolve; doneReject = reject; });
    const readyTimeout = setTimeout(() => doneReject(new Error('Not all 50 WebSocket clients became ready.')), 20_000);
    const deliveryTimeout = setTimeout(() => {
      const counts = expected.map((set) => set.size);
      doneReject(new Error(`Timed out before 30 deliveries reached all 50 clients (${readyCount}/50 ready, ${counts.reduce((sum, count) => sum + count, 0)}/1500 receipts, per-client ${Math.min(...counts)}–${Math.max(...counts)}).`));
    }, 300_000);
    for (let index = 0; index < CLIENT_COUNT; index += 1) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${snapshot.seq}`);
      clients.push(ws);
      ws.on('error', () => {});
      ws.on('close', () => { if (expected[index].size < DELIVERY_COUNT) unexpectedDisconnects += 1; });
      ws.on('message', (raw) => {
        try {
          const message = JSON.parse(raw.toString());
          if (message.type === 'status' && !ws.__readyCounted) { ws.__readyCounted = true; readyCount += 1; if (readyCount === CLIENT_COUNT) clearTimeout(readyTimeout); }
          if (message.type !== 'ball') return;
          const seq = message.seq ?? message.ball?.seq;
          if (!Number.isSafeInteger(seq) || seq < firstSeq || seq > targetSeq) return;
          if (expected[index].has(seq)) { duplicateCount += 1; return; }
          if (seq <= lastSeen[index]) outOfOrderCount += 1;
          lastSeen[index] = seq;
          expected[index].add(seq);
          const receivedAt = Date.now();
          if (Number.isFinite(message.serverSentAt)) latency.push(receivedAt - message.serverSentAt);
          if (Number.isFinite(message.serverGeneratedAt)) generationLatency.push(receivedAt - message.serverGeneratedAt);
          if (Number.isFinite(message.serverCommittedAt)) commitLatency.push(receivedAt - message.serverCommittedAt);
          if (Number.isFinite(message.ball?.persistedAt)) rowCreatedLatency.push(receivedAt - message.ball.persistedAt);
          generationTimes.set(seq, message.serverGeneratedAt);
          if (expected.every((set) => set.size === DELIVERY_COUNT)) doneResolve();
        } catch (error) { doneReject(error); }
      });
    }
    try { await done; }
    catch (error) {
      report.connectedClients = readyCount;
      report.actualReceipts = expected.reduce((sum, set) => sum + set.size, 0);
      report.perClientReceipts = { min: Math.min(...expected.map((set) => set.size)), max: Math.max(...expected.map((set) => set.size)) };
      report.serverEvents = getServerEvents();
      throw error;
    }
    clearTimeout(readyTimeout); clearTimeout(deliveryTimeout);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const missingCount = expected.reduce((total, set) => total + DELIVERY_COUNT - set.size, 0);
    const orderedGenerationTimes = [...generationTimes.entries()].sort((a, b) => a[0] - b[0]);
    const intervals = orderedGenerationTimes.slice(1).map(([, at], index) => at - orderedGenerationTimes[index][1]);
    const profiles = getServerEvents().filter((event) => event.event === 'simulator_tick_profile' && event.seq >= firstSeq && event.seq <= targetSeq);
    report.status = 'completed';
    report.connectedClients = readyCount;
    report.sequenceRange = { first: firstSeq, last: targetSeq };
    report.deliveriesGenerated = generationTimes.size;
    report.actualReceipts = expected.reduce((sum, set) => sum + set.size, 0);
    report.serverSendToReceipt = summary(latency);
    report.generationToReceipt = summary(generationLatency);
    report.commitToReceipt = summary(commitLatency);
    report.databaseRowCreatedToReceipt = summary(rowCreatedLatency);
    report.generationIntervalsMs = summary(intervals);
    report.databaseTransactionMs = summary(profiles.map((event) => event.transactionMs).filter(Number.isFinite));
    report.lockAndStateRoundTripMs = summary(profiles.map((event) => event.lockAndStateRoundTripMs).filter(Number.isFinite));
    report.persistenceRoundTripMs = summary(profiles.map((event) => event.persistenceRoundTripMs).filter(Number.isFinite));
    report.transactionCommitMs = summary(profiles.map((event) => event.transactionCommitMs).filter(Number.isFinite));
    report.engineAndPlayerStatsMs = summary(profiles.map((event) => event.engineAndPlayerStatsMs).filter(Number.isFinite));
    report.eventLoopDelayMs = summary(profiles.map((event) => event.eventLoopDelayMaxMs).filter(Number.isFinite));
    report.profilesMatched = profiles.length;
    report.missingDeliveries = missingCount;
    report.duplicateDeliveries = duplicateCount;
    report.outOfOrderDeliveries = outOfOrderCount;
    report.disconnectedClients = unexpectedDisconnects;
    report.durationMs = Date.now() - started;
    report.serverRssBytes = await readServerRss(getServerPid());
    report.testRunnerRssBytes = process.memoryUsage().rss;
    report.pass = readyCount === CLIENT_COUNT && generationTimes.size >= DELIVERY_COUNT && report.actualReceipts === EXPECTED && missingCount === 0 && duplicateCount === 0 && outOfOrderCount === 0 && unexpectedDisconnects === 0 && latency.length === EXPECTED && latency.every((ms) => ms < 1_000);
    assert.equal(report.pass, true, '50 clients must receive 30 consecutive deliveries with zero gaps, duplicates, reordering, disconnects, or >=1s latency');
    console.log(JSON.stringify(report, null, 2));
  });
} catch (error) {
  report.errorCode = error?.code || 'TEST_FAILED';
  report.error = error?.message || 'WebSocket load test failed.';
  report.durationMs = Date.now() - startedAt;
  console.error(JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally {
  for (const ws of clients) if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000, 'Load test finished');
  await mkdir('test-results', { recursive: true });
  await writeFile('test-results/ws-load-latest.json', `${JSON.stringify(report, null, 2)}\n`);
}

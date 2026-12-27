import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import WebSocket from 'ws';
import { withWebSocketTestServer, sleep } from './ws-test-environment.js';

const CLIENTS = 10;
const BACKLOG = 20;
const allSockets = new Set();
const waitForSequence = async (prisma, sequence, timeoutMs = 240_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = await prisma.match.findUnique({ where: { id: 'demo' }, select: { currentSequence: true } });
    if (match.currentSequence >= sequence) return match.currentSequence;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for persisted sequence ${sequence}.`);
};
const connect = (port, since) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${since}`);
  allSockets.add(ws);
  ws.once('open', () => resolve(ws));
  ws.once('error', reject);
});
const invalidHandshake = (url, expectedStatus) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url);
  allSockets.add(ws);
  ws.on('unexpected-response', (_request, response) => { ws.terminate(); resolve(response.statusCode); });
  ws.on('open', () => { ws.close(); reject(new Error('Invalid WebSocket request unexpectedly upgraded.')); });
  ws.on('error', () => {});
  setTimeout(() => reject(new Error('Invalid WebSocket request did not receive an HTTP rejection.')), 5_000).unref();
}).then((status) => { assert.equal(status, expectedStatus); return status; });

const report = { status: 'incomplete', concurrentReconnects: CLIENTS, requiredBacklog: BACKLOG };
try {
  await withWebSocketTestServer(async ({ port, prisma, start, stop, waitReady, snapshot, getServerEvents }) => {
    const initial = await connect(port, snapshot.seq);
    let cursor;
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Initial live delivery timed out.')), 60_000);
        initial.on('message', (raw) => { const event = JSON.parse(raw.toString()); if (event.type === 'ball') { cursor = event.seq ?? event.ball.seq; clearTimeout(timeout); resolve(); } });
      });
    } catch (error) { report.serverEvents = getServerEvents(); throw error; }
    initial.close(1000, 'Intentional disconnect for replay');
    try { await waitForSequence(prisma, cursor + BACKLOG); }
    catch (error) { report.serverEvents = getServerEvents(); throw error; }
    const beforeRestart = await prisma.match.findUnique({ where: { id: 'demo' }, select: { currentSequence: true } });
    report.persistedWhileDisconnected = beforeRestart.currentSequence - cursor;
    await stop();
    start();
    const restartedSnapshot = await waitReady();
    report.restartRestoredSequence = restartedSnapshot.seq;
    assert.ok(restartedSnapshot.seq >= beforeRestart.currentSequence, 'persisted sequence survives server restart');

    const observations = Array.from({ length: CLIENTS }, () => ({ highWatermark: null, balls: [], disconnected: false }));
    const completion = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Reconnect clients did not receive post-replay live deliveries.')), 120_000);
      const finishIfReady = () => {
        if (observations.every((item) => item.highWatermark != null && item.balls.some((seq) => seq > item.highWatermark))) { clearTimeout(timeout); resolve(); }
      };
      observations.forEach((record, index) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${cursor}`);
        allSockets.add(ws); ws.on('error', () => {});
        ws.on('close', () => { record.disconnected = true; });
        ws.on('message', (raw) => {
          const event = JSON.parse(raw.toString());
          if (event.type === 'status') record.highWatermark = event.latestSeq;
          if (event.type === 'ball') record.balls.push(event.seq ?? event.ball.seq);
          finishIfReady();
        });
      });
    });
    try { await completion; }
    catch (error) {
      report.reconnectObservations = observations.map((record) => ({ highWatermark: record.highWatermark, firstSeq: record.balls[0] ?? null, lastSeq: record.balls.at(-1) ?? null, ballCount: record.balls.length, disconnected: record.disconnected }));
      report.serverEvents = getServerEvents();
      throw error;
    }
    for (const record of observations) {
      const expectedReplay = Array.from({ length: record.highWatermark - cursor }, (_, i) => cursor + i + 1);
      assert.deepEqual(record.balls.slice(0, expectedReplay.length), expectedReplay, 'replay is complete and ascending through its connection high-water mark');
      assert.ok(record.balls.some((seq) => seq > record.highWatermark), 'buffered live event follows replay');
      assert.equal(new Set(record.balls).size, record.balls.length, 'replay does not duplicate sequence numbers');
      assert.ok(record.balls.every((seq, i) => i === 0 || seq === record.balls[i - 1] + 1), 'replay and live handoff have no gaps or reordering');
      assert.equal(record.disconnected, false, 'healthy reconnect remains connected');
    }
    report.concurrentClientsPassed = CLIENTS;
    report.replaySequencesPerClient = observations.map((item) => item.highWatermark - cursor);
    report.liveAfterHighWatermarkClients = observations.filter((item) => item.balls.some((seq) => seq > item.highWatermark)).length;
    report.missing = 0; report.duplicates = 0; report.outOfOrder = 0; report.disconnected = 0;

    const invalidBase = `ws://127.0.0.1:${port}/ws`;
    report.invalidCursorStatus = await invalidHandshake(`${invalidBase}?matchId=demo&since=-1`, 400);
    report.missingCursorStatus = await invalidHandshake(`${invalidBase}?matchId=demo`, 400);
    const malformed = await connect(port, restartedSnapshot.seq);
    const malformedClose = new Promise((resolve) => malformed.once('close', (code) => resolve(code)));
    malformed.send('{bad json');
    report.malformedMessageCloseCode = await malformedClose;
    assert.equal(report.malformedMessageCloseCode, 1007);
    const oversized = await connect(port, restartedSnapshot.seq);
    const oversizedClose = new Promise((resolve) => oversized.once('close', (code) => resolve(code)));
    oversized.send('x'.repeat(20 * 1024));
    report.oversizedMessageCloseCode = await oversizedClose;
    assert.equal(report.oversizedMessageCloseCode, 1009);
    report.status = 'completed';
    report.pass = true;
    console.log(JSON.stringify(report, null, 2));
  }, { replayPageSize: 5 });
} catch (error) {
  report.errorCode = error?.code || 'TEST_FAILED';
  report.error = error?.message || 'WebSocket replay test failed.';
  report.pass = false;
  console.error(JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally {
  for (const ws of allSockets) if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
  await mkdir('test-results', { recursive: true });
  await writeFile('test-results/ws-replay-latest.json', `${JSON.stringify(report, null, 2)}\n`);
}

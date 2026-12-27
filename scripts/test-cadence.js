import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import { withWebSocketTestServer } from './ws-test-environment.js';
import { generateBall } from '../server/cricket/match-service.js';

const DELIVERY_COUNT = 100;
const INTERVAL_LIMIT_MS = 3_000;
const report = { status: 'incomplete', requestedDeliveries: DELIVERY_COUNT, intervalLimitMs: INTERVAL_LIMIT_MS };
const samples = [];
let getCapturedServerEvents = () => [];
const summarize = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] : null;
  return sorted.length ? {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    averageMs: Number((sorted.reduce((sum, value) => sum + value, 0) / sorted.length).toFixed(2)),
    medianMs: Number(percentile(.5).toFixed(2)),
    p95Ms: Number(percentile(.95).toFixed(2)),
    p99Ms: Number(percentile(.99).toFixed(2)),
    maxMs: Number(sorted.at(-1).toFixed(2)),
    over3000Ms: sorted.filter((value) => value > INTERVAL_LIMIT_MS).length,
  } : null;
};
const intervals = (samples, key) => samples.slice(1).map((sample, index) => sample[key] - samples[index][key]);

try {
  await withWebSocketTestServer(async ({ port, prisma, snapshot, schema, stop, getServerEvents }) => {
    getCapturedServerEvents = getServerEvents;
    const testUser = await prisma.user.create({ data: { name: 'Cadence Test', email: `cadence-${randomUUID()}@example.invalid`, passwordHash: randomUUID() } });
    const matchState = await prisma.match.findUnique({ where: { id: 'demo' }, select: { currentCycle: true, currentInnings: true } });
    const cycle = await prisma.matchCycle.findUnique({ where: { matchId_cycleNumber: { matchId: 'demo', cycleNumber: matchState.currentCycle } }, select: { id: true } });
    const innings = await prisma.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: matchState.currentInnings } }, select: { id: true } });
    const latestBall = await prisma.ball.findFirst({ where: { inningsId: innings.id }, orderBy: { seq: 'desc' }, select: { over: true } });
    const predictedOver = latestBall ? latestBall.over + 2 : 1;
    const prediction = await prisma.prediction.create({ data: { userId: testUser.id, matchCycleId: cycle.id, inningsNumber: matchState.currentInnings, overNumber: predictedOver, bucket: 'RUNS_0_5' } });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${snapshot.seq}`);
    const lifecycleEvents = [];
    let replayHighWatermark = null;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; ws.terminate(); }, 10 * 60_000);
    const received = new Promise((resolve, reject) => {
      ws.on('error', reject);
      ws.on('close', () => { if (samples.length < DELIVERY_COUNT) reject(new Error(timedOut ? `Cadence sample timed out after ${samples.length}/${DELIVERY_COUNT} deliveries.` : `Socket closed after ${samples.length}/${DELIVERY_COUNT} deliveries.`)); });
      ws.on('message', (raw) => {
        const receivedMonoMs = performance.now();
        const receivedWallMs = Date.now();
        let event;
        try { event = JSON.parse(raw.toString()); } catch { reject(new Error('Server sent invalid JSON.')); return; }
        if (event.type === 'status') { replayHighWatermark = event.latestSeq; return; }
        if (event.type === 'over_complete' || event.type === 'innings_complete' || event.type === 'match_started' || event.type === 'match_complete') {
          lifecycleEvents.push({ type: event.type, seq: event.seq, at: receivedMonoMs });
          return;
        }
        if (event.type !== 'ball') return;
        const seq = event.seq ?? event.ball?.seq;
        if (replayHighWatermark == null || seq <= replayHighWatermark) return;
        if (samples.length && seq !== samples.at(-1).seq + 1) { reject(new Error(`Non-consecutive delivery sequence at ${seq}.`)); return; }
        samples.push({ seq, generatedAt: event.serverGeneratedAt, committedAt: event.serverCommittedAt, sentAt: event.serverSentAt,
          receivedMonoMs, receivedWallMs, cycle: event.ball?.cycle, innings: event.ball?.innings, over: event.ball?.over, ballNumber: event.ball?.ballNumber });
        if (samples.length === DELIVERY_COUNT) resolve();
      });
    });
    try { await received; } finally { clearTimeout(timeout); }
    ws.close(1000, 'Cadence sample complete');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const serverEvents = getServerEvents();
    const settledPrediction = await prisma.prediction.findUnique({ where: { id: prediction.id }, select: { settlementStatus: true, actualRuns: true, awardedPoints: true } });
    assert.equal(settledPrediction.settlementStatus, 'SETTLED', 'prediction created for a covered over settles during the cadence sample');
    await stop();
    let lifecycleTransitionVerified = false;
    let transitionMatch = await prisma.match.findUnique({ where: { id: 'demo' }, select: { currentCycle: true, currentInnings: true } });
    if (transitionMatch.currentInnings === 1) {
      const cycle = await prisma.matchCycle.findUnique({ where: { matchId_cycleNumber: { matchId: 'demo', cycleNumber: transitionMatch.currentCycle } }, select: { id: true } });
      const activeInnings = await prisma.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: 1 } }, select: { id: true, status: true } });
      if (activeInnings.status !== 'COMPLETED') await prisma.innings.update({ where: { id: activeInnings.id }, data: { status: 'COMPLETED' } });
      const transition = await generateBall(prisma, `cadence-lifecycle-${randomUUID()}`, 'demo', () => {}, () => {}, schema);
      assert.equal(transition.lifecycle, true, 'complete innings runs the lifecycle transition without allocating another delivery');
      transitionMatch = await prisma.match.findUnique({ where: { id: 'demo' }, select: { currentCycle: true, currentInnings: true } });
    }
    const secondInnings = await prisma.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: `demo-cycle-${transitionMatch.currentCycle}`, inningsNumber: 2 } }, select: { id: true } });
    lifecycleTransitionVerified = transitionMatch.currentInnings === 2 && Boolean(secondInnings);
    assert.equal(lifecycleTransitionVerified, true, 'first-to-second innings transition is persisted atomically');
    const profileBySeq = new Map(serverEvents.filter((event) => event.event === 'simulator_tick_profile' && Number.isSafeInteger(event.seq)).map((event) => [event.seq, event]));
    const profiles = samples.map((sample) => profileBySeq.get(sample.seq)).filter(Boolean);
    const committedIntervals = intervals(samples, 'committedAt');
    const receiptIntervals = intervals(samples, 'receivedMonoMs');
    const priorSequence = snapshot.seq;
    const observedOverBoundaries = samples.filter((sample, index) => index > 0 && (sample.cycle !== samples[index - 1].cycle || sample.innings !== samples[index - 1].innings || sample.over !== samples[index - 1].over)).length;
    const overCompleteEvents = lifecycleEvents.filter((event) => event.type === 'over_complete').length;
    const databaseFailures = serverEvents.filter((event) => event.event === 'simulator_tick_failed');
    report.status = 'completed';
    report.startSequence = priorSequence;
    report.liveStartHighWatermark = replayHighWatermark;
    report.endSequence = samples.at(-1).seq;
    report.deliveriesObserved = samples.length;
    report.committedIntervals = summarize(committedIntervals);
    report.clientReceiptIntervals = summarize(receiptIntervals);
    report.generationIntervals = summarize(intervals(samples, 'generatedAt'));
    report.databaseTransactionMs = summarize(profiles.map((event) => event.transactionMs).filter(Number.isFinite));
    report.lockAndStateRoundTripMs = summarize(profiles.map((event) => event.lockAndStateRoundTripMs).filter(Number.isFinite));
    report.persistenceRoundTripMs = summarize(profiles.map((event) => event.persistenceRoundTripMs).filter(Number.isFinite));
    report.simulatorProcessingMs = summarize(profiles.map((event) => event.simulatorProcessingMs).filter(Number.isFinite));
    report.databaseStageAveragesMs = profiles.length ? Object.fromEntries([
      'lockAcquisitionMs', 'matchStateReadMs', 'engineAndPlayerStatsMs', 'deliveryAndCommentaryInsertMs',
      'predictionSettlementAndScoreboardPersistenceMs', 'transactionCommitMs',
    ].map((key) => [key, Number((profiles.reduce((sum, event) => sum + (Number(event[key]) || 0), 0) / profiles.length).toFixed(2))])) : null;
    report.eventLoopDelayMs = summarize(profiles.map((event) => event.eventLoopDelayMaxMs).filter(Number.isFinite));
    report.deliveryIntervalsOver3000Ms = report.committedIntervals?.over3000Ms ?? null;
    report.observedOverOrInningsBoundaries = observedOverBoundaries;
    report.overCompleteEvents = overCompleteEvents;
    report.predictionSettlementVerified = settledPrediction.settlementStatus === 'SETTLED';
    report.predictionSettlement = settledPrediction;
    report.lifecycleTransitionVerified = lifecycleTransitionVerified;
    report.inningsTransitions = lifecycleEvents.filter((event) => event.type === 'innings_complete' || event.type === 'match_started').length;
    report.databaseOutageObserved = databaseFailures.some((event) => event.retryable === true);
    report.databaseFailureCount = databaseFailures.length;
    report.profileEventsMatched = profiles.length;
    report.rawSamples = samples;
    report.rawProfiles = profiles;
    report.pass = samples.length === DELIVERY_COUNT && committedIntervals.length === DELIVERY_COUNT - 1 && receiptIntervals.length === DELIVERY_COUNT - 1 && committedIntervals.every((value) => value <= INTERVAL_LIMIT_MS) && receiptIntervals.every((value) => value <= INTERVAL_LIMIT_MS);
    assert.equal(report.pass, true, 'all 99 committed-delivery and client-receipt intervals must be <=3000ms');
    const { rawSamples, rawProfiles, ...summaryReport } = report;
    console.log(JSON.stringify(summaryReport, null, 2));
  }, { environment: { SIMULATION_INTERVAL_MS: process.env.CADENCE_INTERVAL_MS || '1500' } });
} catch (error) {
  const serverEvents = getCapturedServerEvents();
  report.errorCode = error?.code || 'TEST_FAILED';
  report.error = error?.message || 'Cadence test failed.';
  report.deliveriesObserved = samples.length;
  report.rawSamples = samples;
  report.serverEvents = serverEvents;
  report.databaseOutageObserved = serverEvents.some((event) => event.event === 'simulator_tick_failed' && event.retryable === true);
  report.databaseFailureCount = serverEvents.filter((event) => event.event === 'simulator_tick_failed').length;
  report.pass = false;
  const { rawSamples, rawProfiles, serverEvents: _serverEvents, ...summaryReport } = report;
  console.error(JSON.stringify({ ...summaryReport, rawSampleCount: rawSamples?.length ?? 0, profileCount: rawProfiles?.length ?? 0 }, null, 2));
  process.exitCode = 1;
} finally {
  await mkdir('test-results', { recursive: true });
  await writeFile('test-results/cadence-latest.json', `${JSON.stringify(report, null, 2)}\n`);
}

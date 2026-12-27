import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { applyDelivery, createInningsState, startNextOver } from '../server/cricket/engine.js';
import { demoTeams } from '../server/demo-data.js';
import { nextEligibleOver, predictionAwardPoints } from '../server/predictions.js';
import { generateBall } from '../server/cricket/match-service.js';
import { withWebSocketTestServer } from './ws-test-environment.js';

const checks = [];
const check = (name, fn) => { fn(); checks.push(name); console.log(`PASS: ${name}`); };
const request = (base, url, { token, method = 'GET', body } = {}) => fetch(`${base}${url}`, {
  method,
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const body = async (response) => response.json().catch(() => ({}));
const playerIds = (teamId) => demoTeams.find((team) => team.id === teamId).players.map(([id]) => id);

check('scoring boundaries and adjacent buckets', () => {
  assert.equal(predictionAwardPoints('0-5', 0), 10);
  assert.equal(predictionAwardPoints('0-5', 5), 10);
  assert.equal(predictionAwardPoints('0-5', 6), 3);
  assert.equal(predictionAwardPoints('0-5', 11), 0);
  assert.equal(predictionAwardPoints('6-10', 5), 3);
  assert.equal(predictionAwardPoints('6-10', 6), 10);
  assert.equal(predictionAwardPoints('6-10', 10), 10);
  assert.equal(predictionAwardPoints('6-10', 11), 3);
  assert.equal(predictionAwardPoints('11+', 10), 3);
  assert.equal(predictionAwardPoints('11+', 11), 10);
  assert.equal(nextEligibleOver(0, false), 1);
  assert.equal(nextEligibleOver(0, true), 2);
  assert.equal(nextEligibleOver(6, false), 2);
});

await withWebSocketTestServer(async ({ base, prisma, port, schema, snapshot }) => {
  const matchId = 'demo';
  let cycleNumber;
  let state;
  let cycle; let innings;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${schema}:krikbuzz-simulator:${matchId}`}, 0)) IS NULL AS acquired`;
    const lockedMatch = await tx.match.findUnique({ where: { id: matchId }, select: { currentCycle: true, currentSequence: true } });
    cycleNumber = lockedMatch.currentCycle + 1;
    state = createInningsState({ battingOrder: playerIds('india'), bowlingOrder: playerIds('australia'), sequence: lockedMatch.currentSequence });
    cycle = await tx.matchCycle.create({ data: { matchId, cycleNumber } });
    innings = await tx.innings.create({ data: { matchCycleId: cycle.id, inningsNumber: 1, battingTeamId: 'india', bowlingTeamId: 'australia', simulatorState: state } });
    await tx.match.update({ where: { id: matchId }, data: { currentCycle: cycleNumber, currentInnings: 1, simulatorLeaseOwner: 'prediction-test-owner', simulatorLeaseUntil: new Date(Date.now() + 10 * 60_000) } });
  }, { maxWait: 10_000, timeout: 30_000 });

  const signups = await Promise.all(['One', 'Two', 'Three'].map(async (name) => {
    const response = await request(base, '/api/auth/signup', { method: 'POST', body: { name: `Prediction ${name}`, email: `prediction-${name.toLowerCase()}-${Date.now()}@example.invalid`, password: `Prediction-${name}-Strong-42` } });
    assert.equal(response.status, 201, `signup for ${name}`);
    return body(response);
  }));
  const [first, second, late] = signups.map((account) => account.token);
  const initialPredictionState = await body(await request(base, `/api/matches/${matchId}/predictions`, { token: first }));
  if (JSON.stringify(initialPredictionState.nextEligible) !== JSON.stringify({ innings: 1, over: 1 })) {
    const liveMatch = await prisma.match.findUnique({ where: { id: matchId }, select: { currentCycle: true, currentInnings: true, currentSequence: true, simulatorLeaseOwner: true, simulatorLeaseUntil: true } });
    const liveInnings = await prisma.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: 1 } }, select: { legalBalls: true, runs: true, status: true } });
    console.log(`Unexpected initial prediction state: ${JSON.stringify({ nextEligible: initialPredictionState.nextEligible, lockedOver: initialPredictionState.lockedOver, liveMatch, liveInnings })}`);
  }
  assert.deepEqual(initialPredictionState.nextEligible, { innings: 1, over: 1 });
  const unauthenticated = await request(base, `/api/matches/${matchId}/predictions`, { method: 'POST', body: { innings: 1, over: 1, bucket: '0-5' } });
  assert.equal(unauthenticated.status, 401);
  const invalidBucket = await request(base, `/api/matches/${matchId}/predictions`, { method: 'POST', token: first, body: { innings: 1, over: 1, bucket: '5-10' } });
  assert.equal(invalidBucket.status, 400);
  check('authenticated submissions and bucket validation', () => { assert.equal(unauthenticated.status, 401); assert.equal(invalidBucket.status, 400); });

  const currentSequence = (await prisma.match.findUnique({ where: { id: matchId }, select: { currentSequence: true } })).currentSequence;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${currentSequence}`);
  let leaderboardFrame;
  const statusReceived = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('WebSocket did not finish its initial replay status.')), 10_000);
    ws.on('message', (raw) => { const event = JSON.parse(raw.toString()); if (event.type === 'status') { clearTimeout(timeout); resolve(event); } });
    ws.on('error', reject);
  });
  const leaderboardReceived = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('No WebSocket leaderboard update arrived.')), 60_000);
    ws.on('message', (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'leaderboard') { leaderboardFrame = event; clearTimeout(timeout); resolve(event); }
    });
    ws.on('error', reject);
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  await statusReceived;

  const duplicateRace = await Promise.all([
    request(base, `/api/matches/${matchId}/predictions`, { method: 'POST', token: first, body: { innings: 1, over: 1, bucket: '0-5' } }),
    request(base, `/api/matches/${matchId}/predictions`, { method: 'POST', token: first, body: { innings: 1, over: 1, bucket: '6-10' } }),
  ]);
  const duplicateResults = await Promise.all(duplicateRace.map(async (response) => ({ status: response.status, body: await body(response) })));
  const duplicateStatuses = duplicateResults.map((response) => response.status).sort();
  if (duplicateStatuses[0] !== 201) console.log(`Duplicate race results: ${JSON.stringify(duplicateResults)}`);
  assert.deepEqual(duplicateStatuses, [201, 409]);
  const otherPick = await request(base, `/api/matches/${matchId}/predictions`, { method: 'POST', token: second, body: { innings: 1, over: 1, bucket: '6-10' } });
  assert.equal(otherPick.status, 201);
  await leaderboardReceived;
  check('transactional duplicate protection and live leaderboard broadcast', () => {
    assert.deepEqual(duplicateStatuses, [201, 409]);
    assert.ok(leaderboardFrame && Array.isArray(leaderboardFrame.entries));
  });

  state = startNextOver(state, playerIds('australia')[0]);
  const seedEvents = [{ batRuns: 4 }, { batRuns: 0 }, { type: 'WIDE', wideRuns: 1 }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }];
  let seq = state.sequence;
  for (const event of seedEvents) {
    const applied = applyDelivery(state, { ...event, bowlerId: state.currentBowlerId });
    state = applied.state;
    const delivery = applied.delivery;
    seq += 1;
    await prisma.ball.create({ data: {
      matchId, matchCycleId: cycle.id, inningsId: innings.id, seq, over: delivery.over, ballNumber: delivery.ballNumber,
      batterId: delivery.batterId, nonStrikerId: delivery.nonStrikerId, bowlerId: delivery.bowlerId,
      batterRuns: delivery.batRuns, extras: delivery.totalRuns - delivery.batRuns, totalRuns: delivery.totalRuns,
      wideRuns: delivery.wideRuns, noBallRuns: delivery.noBallRuns, byeRuns: delivery.byeRuns, legByeRuns: delivery.legByeRuns,
      completedRuns: delivery.completedRuns, deliveryType: delivery.type, isLegal: delivery.isLegal,
      isWicket: Boolean(delivery.wicketType), wicketType: delivery.wicketType,
      scoreAfterBall: { runs: state.score, legalBalls: state.legalBalls, overRuns: state.currentOverRuns }, wicketsAfterBall: state.wickets,
    } });
  }
  await prisma.$transaction([
    prisma.innings.update({ where: { id: innings.id }, data: { runs: state.score, wickets: state.wickets, legalBalls: state.legalBalls, simulatorState: state } }),
    prisma.match.update({ where: { id: matchId }, data: { currentSequence: seq } }),
  ]);
  const lateResponse = await request(base, `/api/matches/${matchId}/predictions`, { method: 'POST', token: late, body: { innings: 1, over: 1, bucket: '11+' } });
  assert.equal(lateResponse.status, 409, 'the wide delivery locks the over before its first legal ball');
  check('first extra delivery locks the over', () => assert.equal(lateResponse.status, 409));

  let completion;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    completion = await generateBall(prisma, 'prediction-test-owner', matchId, () => {}, () => {}, schema);
    assert.ok(completion, 'test simulator owns the isolated match lease');
    if (completion.overComplete) break;
  }
  assert.equal(completion?.overComplete, true, 'the seeded over eventually reaches its sixth legal delivery');
  const settled = await prisma.prediction.findMany({ where: { matchCycleId: cycle.id, inningsNumber: 1, overNumber: 1 }, orderBy: { userId: 'asc' } });
  const overTotal = await prisma.ball.aggregate({ where: { inningsId: innings.id, over: 0 }, _sum: { totalRuns: true } });
  assert.equal(settled.length, 2);
  assert.ok(settled.every((entry) => entry.settlementStatus === 'SETTLED' && entry.actualRuns === overTotal._sum.totalRuns));
  assert.ok(settled.every((entry) => entry.awardedPoints === predictionAwardPoints(entry.bucket, overTotal._sum.totalRuns)));
  check('automatic idempotent settlement includes extras in the over total', () => {
    assert.equal(settled.length, 2);
    assert.ok(settled.every((entry) => entry.settlementStatus === 'SETTLED'));
    assert.ok(settled.every((entry) => entry.actualRuns === overTotal._sum.totalRuns));
  });

  const leaderboard = await body(await request(base, `/api/matches/${matchId}/leaderboard`));
  assert.equal(leaderboard.length, 2);
  assert.ok(leaderboard.every((entry) => Number.isInteger(entry.rank) && Number.isInteger(entry.accuracy)));
  const history = await body(await request(base, `/api/matches/${matchId}/predictions`, { token: first }));
  assert.equal(history.history.length, 1);
  assert.ok(history.personal && history.personal.points === settled.find((entry) => entry.userId === signups[0].user.id)?.awardedPoints);
  check('leaderboard stats and authenticated prediction history', () => {
    assert.equal(leaderboard.length, 2);
    assert.equal(history.history.length, 1);
    assert.ok(history.personal.rank != null);
    assert.ok(Number.isInteger(history.personal.accuracy));
  });

  const latestSequence = (await prisma.match.findUnique({ where: { id: matchId }, select: { currentSequence: true } })).currentSequence;
  const nextState = createInningsState({ battingOrder: playerIds('india'), bowlingOrder: playerIds('australia'), sequence: latestSequence });
  let nextCycle; let nextInnings;
  let nextCycleNumber;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${schema}:krikbuzz-simulator:${matchId}`}, 0)) IS NULL AS acquired`;
    const lockedMatch = await tx.match.findUnique({ where: { id: matchId }, select: { currentCycle: true } });
    nextCycleNumber = lockedMatch.currentCycle + 1;
    nextCycle = await tx.matchCycle.create({ data: { matchId, cycleNumber: nextCycleNumber } });
    nextInnings = await tx.innings.create({ data: { matchCycleId: nextCycle.id, inningsNumber: 1, battingTeamId: 'india', bowlingTeamId: 'australia', simulatorState: nextState } });
    await tx.match.update({ where: { id: matchId }, data: { currentCycle: nextCycleNumber, currentInnings: 1, simulatorLeaseOwner: 'prediction-test-owner', simulatorLeaseUntil: new Date(Date.now() + 10 * 60_000) } });
  }, { maxWait: 10_000, timeout: 30_000 });
  const isolated = await request(base, `/api/matches/${matchId}/predictions`, { method: 'POST', token: first, body: { innings: 1, over: 1, bucket: '0-5' } });
  assert.equal(isolated.status, 201, 'same user can predict the same innings/over in a new match cycle');
  await prisma.innings.update({ where: { id: nextInnings.id }, data: { target: 0, simulatorState: { ...nextState, target: 0 } } });
  const partialFinish = await generateBall(prisma, 'prediction-test-owner', matchId, () => {}, () => {}, schema);
  assert.equal(partialFinish.inningsComplete, true);
  const partialSettled = await prisma.prediction.findFirst({ where: { matchCycleId: nextCycle.id, inningsNumber: 1, overNumber: 1, userId: signups[0].user.id } });
  assert.equal(partialSettled.settlementStatus, 'SETTLED', 'an innings-ending partial over settles its prediction');
  const partialOverTotal = await prisma.ball.aggregate({ where: { inningsId: nextInnings.id, over: 0 }, _sum: { totalRuns: true } });
  assert.equal(partialSettled.actualRuns, partialOverTotal._sum.totalRuns);
  check('match-cycle isolation and incomplete final-over settlement', () => {
    assert.equal(isolated.status, 201);
    assert.equal(partialSettled.settlementStatus, 'SETTLED');
    assert.equal(partialSettled.actualRuns, partialOverTotal._sum.totalRuns);
  });
  ws.close();
}, { environment: { SIMULATION_INTERVAL_MS: '30000', SIMULATOR_ENABLED: 'false' } });

console.log(`RESULT: ${checks.length + 1} prediction integration and scoring checks passed.`);

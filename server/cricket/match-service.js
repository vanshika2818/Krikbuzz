import { demoTeams, commentaryFor, initialSimulatorState } from '../demo-data.js';
import { databaseSchema } from '../database-config.js';
import { applyDelivery, createInningsState, matchResult, startNextOver } from './engine.js';
import { generateOutcome, seededRandom } from './outcomes.js';
import { summarizeInnings } from './stats.js';
import { maidenOvers } from './stats.js';

const teamById = new Map(demoTeams.map((team) => [team.id, team]));
const playersFor = (teamId) => teamById.get(teamId).players.map(([id, name, role], battingOrder) => ({ id, name, role, battingOrder }));
const idsFor = (teamId) => playersFor(teamId).map((player) => player.id);
const chooseFirstBattingTeam = (cycle) => cycle.tossDecision ? (cycle.tossDecision === 'BAT' ? cycle.tossWinnerTeamId : cycle.tossWinnerTeamId === 'india' ? 'australia' : 'india') : 'india';
const stateFor = (innings, match) => {
  const saved = innings.simulatorState;
  if (saved?.battingOrder && saved?.bowlers && saved?.batters) return saved;
  // Existing rows predate detailed scoring. Preserve their team totals and delivery history;
  // player-level facts that were never stored remain explicitly unavailable.
  const fresh = createInningsState({ battingOrder: idsFor(innings.battingTeamId), bowlingOrder: idsFor(innings.bowlingTeamId), target: innings.target, inningsNumber: innings.inningsNumber, sequence: match.currentSequence });
  fresh.score = innings.runs; fresh.wickets = Math.min(innings.wickets, 10); fresh.legalBalls = Math.min(innings.legalBalls, 120);
  const legacy = saved?.batters || [];
  if (legacy[0]?.id && fresh.batters[legacy[0].id]) fresh.strikerId = legacy[0].id;
  if (legacy[1]?.id && fresh.batters[legacy[1].id]) fresh.nonStrikerId = legacy[1].id;
  fresh.nextBatterIndex = Math.min(11, 2 + fresh.wickets);
  return fresh;
};

export function serializeBall(ball) {
  return { matchId: ball.matchId, cycle: ball.matchCycle.cycleNumber, seq: ball.seq, persistedAt: ball.createdAt instanceof Date ? ball.createdAt.getTime() : null, innings: ball.innings.inningsNumber,
    over: ball.over, ball: `${ball.over}.${ball.ballNumber}`, ballNumber: ball.ballNumber, batsman: ball.batter.name,
    nonStriker: ball.nonStriker?.name || null, bowler: ball.bowler.name, batRuns: ball.batterRuns, runs: ball.totalRuns,
    extraType: ball.deliveryType === 'LEGAL' ? null : ball.deliveryType.toLowerCase().replace('_', '-'), isWicket: ball.isWicket,
    wicketType: ball.wicketType, dismissedPlayer: ball.dismissedPlayer?.name || null, isLegal: ball.isLegal, totalRuns: ball.scoreAfterBall.runs,
    totalWickets: ball.wicketsAfterBall, wideRuns: ball.wideRuns, noBallRuns: ball.noBallRuns, byeRuns: ball.byeRuns,
    legByeRuns: ball.legByeRuns, completedRuns: ball.completedRuns, freeHitBefore: ball.freeHitBefore, freeHitAfter: ball.freeHitAfter,
    score: ball.scoreAfterBall };
}

export async function getScore(prisma, matchId = 'demo') {
  const match = await prisma.match.findUnique({ where: { id: matchId }, include: { homeTeam: true, awayTeam: true } });
  if (!match) return null;
  const cycle = await prisma.matchCycle.findUnique({ where: { matchId_cycleNumber: { matchId, cycleNumber: match.currentCycle } }, include: { innings: { where: { inningsNumber: match.currentInnings } } } });
  const innings = cycle?.innings[0]; if (!cycle || !innings) throw Object.assign(new Error('Match state is initializing.'), { code: 'DEMO_NOT_READY' });
  const [recentRows, commentaryRows, previousCycles, inningsBalls] = await Promise.all([
    prisma.ball.findMany({ where: { inningsId: innings.id }, orderBy: { seq: 'desc' }, take: 12, include: { batter: true, nonStriker: true, bowler: true, dismissedPlayer: true, matchCycle: { select: { cycleNumber: true } }, innings: { select: { inningsNumber: true } } } }),
    prisma.commentary.findMany({ where: { inningsId: innings.id }, orderBy: { ball: { seq: 'desc' } }, take: 8, include: { ball: { select: { seq: true, over: true, ballNumber: true } } } }),
    prisma.matchCycle.findMany({ where: { matchId, status: 'COMPLETED' }, orderBy: { cycleNumber: 'desc' }, take: 1 }),
    prisma.ball.findMany({ where: { inningsId: innings.id }, orderBy: { seq: 'asc' }, select: { seq: true, over: true, bowlerId: true, isLegal: true, totalRuns: true, byeRuns: true, legByeRuns: true } }),
  ]);
  const raw = innings.simulatorState || {};
  const batting = raw.battingOrder ? summarizeInnings(raw) : null;
  const idNames = new Map([...match.homeTeam ? playersFor(match.homeTeam.id) : [], ...playersFor(match.awayTeam.id)].map((p) => [p.id, p.name]));
  const stateBatters = batting ? batting.batting.filter((p) => p.id === raw.strikerId || p.id === raw.nonStrikerId).map((p) => ({ ...p, name: idNames.get(p.id) || p.id, onStrike: p.id === raw.strikerId })) : (raw.batters || []);
  const maidens = maidenOvers(inningsBalls);
  const scorecard = batting ? { ...batting, batting: batting.batting.map((p) => ({ ...p, name: idNames.get(p.id) || p.id })), bowling: batting.bowling.map((p) => ({ ...p, maidens: maidens.filter((m) => m.bowlerId === p.id).length, name: idNames.get(p.id) || p.id })) } : null;
  return { matchId, cycle: match.currentCycle, innings: match.currentInnings, battingTeam: innings.battingTeamId, bowlingTeam: innings.bowlingTeamId,
    runs: innings.runs, wickets: innings.wickets, legalBalls: innings.legalBalls, overs: `${Math.floor(innings.legalBalls / 6)}.${innings.legalBalls % 6}`,
    runRate: innings.legalBalls ? (innings.runs * 6 / innings.legalBalls).toFixed(2) : '0.00', target: innings.target,
    requiredRunRate: innings.target != null && innings.legalBalls < 120 ? (Math.max(0, innings.target - innings.runs) * 6 / (120 - innings.legalBalls)).toFixed(2) : null,
    ballsRemaining: Math.max(0, 120 - innings.legalBalls), extras: scorecard?.extras || null, batters: stateBatters,
    scorecard, striker: idNames.get(raw.strikerId) || null, nonStriker: idNames.get(raw.nonStrikerId) || null,
    currentBowler: idNames.get(raw.currentBowlerId) || null, overRuns: raw.currentOverRuns ?? raw.overRuns ?? 0,
    currentOver: raw.currentOver?.length ? raw.currentOver : (raw.previousOver || []), previousOverRuns: raw.previousOverRuns ?? raw.lastOverRuns ?? 0,
    partnership: scorecard?.currentPartnership || null, fallOfWickets: scorecard?.fallOfWickets || [], lastWicket: scorecard?.lastWicket || null,
    matchPhase: scorecard?.matchPhase || (innings.legalBalls < 36 ? 'POWERPLAY' : innings.legalBalls < 90 ? 'MIDDLE' : 'DEATH'),
    matchResult: previousCycles[0] ? { result: previousCycles[0].result, margin: previousCycles[0].resultMargin, winnerTeamId: previousCycles[0].winnerTeamId } : null,
    seq: match.currentSequence, home: { id: match.homeTeam.id, name: match.homeTeam.name, shortName: match.homeTeam.shortName }, away: { id: match.awayTeam.id, name: match.awayTeam.name, shortName: match.awayTeam.shortName },
    commentary: commentaryRows.reverse().map((entry) => ({ seq: entry.ball.seq, ball: `${entry.ball.over}.${entry.ball.ballNumber}`, text: entry.text })), lastBalls: recentRows.reverse().map(serializeBall) };
}

async function advanceLifecycle(tx, match, cycle, innings) {
  const now = new Date(); await tx.innings.update({ where: { id: innings.id }, data: { status: 'COMPLETED' } });
  if (match.currentInnings === 1) {
    const firstBattingTeamId = innings.battingTeamId; const secondBattingTeamId = innings.bowlingTeamId;
    const created = await tx.innings.create({ data: { id: `demo-cycle-${match.currentCycle}-innings-2`, matchCycleId: cycle.id, inningsNumber: 2,
      battingTeamId: secondBattingTeamId, bowlingTeamId: firstBattingTeamId, target: innings.runs + 1,
      simulatorState: createInningsState({ battingOrder: idsFor(secondBattingTeamId), bowlingOrder: idsFor(firstBattingTeamId), target: innings.runs + 1, inningsNumber: 2, sequence: match.currentSequence }) } });
    await tx.match.update({ where: { id: match.id }, data: { currentInnings: 2 } }); return { created, cycle, match: { ...match, currentInnings: 2 }, completedCycle: null };
  }
  const first = await tx.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: 1 } } });
  const result = matchResult(first.runs, innings.runs, innings.wickets);
  const winnerTeamId = result.winnerTeamId === 'chasing' ? innings.battingTeamId : result.winnerTeamId === 'defending' ? first.battingTeamId : null;
  await tx.matchCycle.update({ where: { id: cycle.id }, data: { status: 'COMPLETED', winnerTeamId, result: result.result, resultMargin: result.margin, completedAt: now } });
  const nextCycleNumber = match.currentCycle + 1; const nextCycle = await tx.matchCycle.create({ data: { id: `demo-cycle-${nextCycleNumber}`, matchId: match.id, cycleNumber: nextCycleNumber } });
  const tossWinnerTeamId = match.currentSequence % 2 ? 'india' : 'australia'; const tossDecision = match.currentSequence % 3 ? 'BAT' : 'BOWL';
  const battingTeamId = tossDecision === 'BAT' ? tossWinnerTeamId : tossWinnerTeamId === 'india' ? 'australia' : 'india';
  await tx.matchCycle.update({ where: { id: nextCycle.id }, data: { tossWinnerTeamId, tossDecision } });
  const bowlingTeamId = battingTeamId === 'india' ? 'australia' : 'india';
  const created = await tx.innings.create({ data: { id: `demo-cycle-${nextCycleNumber}-innings-1`, matchCycleId: nextCycle.id, inningsNumber: 1, battingTeamId, bowlingTeamId,
    simulatorState: createInningsState({ battingOrder: idsFor(battingTeamId), bowlingOrder: idsFor(bowlingTeamId), sequence: match.currentSequence }) } });
  await tx.match.update({ where: { id: match.id }, data: { currentCycle: nextCycleNumber, currentInnings: 1 } });
  return { created, cycle: nextCycle, match: { ...match, currentCycle: nextCycleNumber, currentInnings: 1 }, completedCycle: { cycle: cycle.cycleNumber, result: result.result, winnerTeamId, margin: result.margin } };
}

export async function generateBall(prisma, instanceId, matchId = 'demo', onSkip = () => {}) {
  const generatedAt = Date.now();
  const committed = await prisma.$transaction(async (tx) => {
    const [{ locked }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(hashtextextended(${`${databaseSchema}:krikbuzz-simulator:${matchId}`}, 0)) AS locked`;
    if (!locked) { onSkip('ADVISORY_LOCK_BUSY'); return null; }
    const schemaIdentifier = `"${databaseSchema.replaceAll('"', '""')}"`;
    const stateRows = await tx.$queryRawUnsafe(`
      SELECT row_to_json(m) AS match, row_to_json(c) AS cycle, row_to_json(i) AS innings
      FROM ${schemaIdentifier}."Match" m
      JOIN ${schemaIdentifier}."MatchCycle" c ON c."matchId" = m."id" AND c."cycleNumber" = m."currentCycle"
      JOIN ${schemaIdentifier}."Innings" i ON i."matchCycleId" = c."id" AND i."inningsNumber" = m."currentInnings"
      WHERE m."id" = $1
      LIMIT 1`, matchId);
    if (!stateRows.length) throw new Error(`Match ${matchId} has not been seeded.`);
    let { match, cycle, innings } = stateRows[0];
    match = { ...match, simulatorLeaseUntil: match.simulatorLeaseUntil ? new Date(match.simulatorLeaseUntil) : null };
    const now = new Date(); if (match.simulatorLeaseUntil > now && match.simulatorLeaseOwner !== instanceId) { onSkip('SIMULATOR_LEASE_HELD'); return null; }
    if (innings.status === 'COMPLETED') { const advanced = await advanceLifecycle(tx, match, cycle, innings); return { lifecycle: true, seq: match.currentSequence, cycle: advanced.match.currentCycle, innings: advanced.match.currentInnings, completedCycle: advanced.completedCycle }; }
    let state = stateFor(innings, match);
    if (state.complete) { await tx.innings.update({ where: { id: innings.id }, data: { status: 'COMPLETED', simulatorState: state } }); const advanced = await advanceLifecycle(tx, match, cycle, innings); return { lifecycle: true, seq: match.currentSequence, cycle: advanced.match.currentCycle, innings: advanced.match.currentInnings, completedCycle: advanced.completedCycle }; }
    const overCompleteBefore = state.legalBalls > 0 && state.legalBalls % 6 === 0 && state.currentBowlerId;
    if (overCompleteBefore) { state = { ...state, currentOver: [], currentOverRuns: 0 }; }
    if (state.legalBalls % 6 === 0) {
      const choices = state.bowlingOrder.filter((id) => state.bowlers[id].legalBalls < 24 && id !== state.previousBowlerId);
      if (!choices.length) throw new Error('No legal bowler is available for this over.');
      const chosen = choices[state.legalBalls / 6 % choices.length]; state = startNextOver(state, chosen);
    }
    const batterProfile = playersFor(innings.battingTeamId).find((player) => player.id === state.strikerId);
    const bowlerProfile = playersFor(innings.bowlingTeamId).find((player) => player.id === state.currentBowlerId);
    const batterAbility = batterProfile?.role === 'Batter' ? 1.08 : batterProfile?.role === 'Wicket-keeper' ? 1.04 : 1;
    const batterAggression = state.legalBalls < 36 || state.legalBalls >= 90 ? 1.08 : 1;
    const bowlerAbility = bowlerProfile?.role === 'Bowler' ? 1.08 : bowlerProfile?.role === 'All-rounder' ? 1.02 : .96;
    const rng = seededRandom(match.currentSequence + 1); const outcome = generateOutcome({ legalBalls: state.legalBalls, target: state.target, score: state.score, wickets: state.wickets, freeHit: state.freeHit, batterAbility, batterAggression, bowlerAbility, random: rng });
    const applied = applyDelivery(state, { ...outcome, bowlerId: state.currentBowlerId }); state = applied.state;
    const nextSequence = match.currentSequence + 1;
    const batter = playersFor(innings.battingTeamId).find((p) => p.id === applied.delivery.batterId);
    const bowler = playersFor(innings.bowlingTeamId).find((p) => p.id === applied.delivery.bowlerId);
    const allPlayers = new Map([...playersFor('india'), ...playersFor('australia')].map((p) => [p.id, p]));
    const dismissed = applied.delivery.dismissedPlayerId ? allPlayers.get(applied.delivery.dismissedPlayerId) : null;
    const totalRuns = applied.delivery.totalRuns;
    const data = { matchId, matchCycleId: cycle.id, inningsId: innings.id, seq: nextSequence, over: applied.delivery.over, ballNumber: applied.delivery.ballNumber,
      batterId: applied.delivery.batterId, nonStrikerId: applied.delivery.nonStrikerId, bowlerId: applied.delivery.bowlerId, batterRuns: applied.delivery.batRuns,
      extras: totalRuns - applied.delivery.batRuns, totalRuns, wideRuns: applied.delivery.wideRuns, noBallRuns: applied.delivery.noBallRuns,
      byeRuns: applied.delivery.byeRuns, legByeRuns: applied.delivery.legByeRuns, completedRuns: applied.delivery.completedRuns,
      deliveryType: applied.delivery.type, isLegal: applied.delivery.isLegal, isWicket: Boolean(applied.delivery.wicketType), wicketType: applied.delivery.wicketType,
      dismissedPlayerId: dismissed?.id || null, freeHitBefore: applied.delivery.freeHitBefore, freeHitAfter: applied.delivery.freeHitAfter,
      scoreAfterBall: { runs: state.score, legalBalls: state.legalBalls, overRuns: state.currentOverRuns, extras: state.extras, freeHit: state.freeHit }, wicketsAfterBall: state.wickets };
    const row = await tx.ball.create({ data });
    const text = commentaryFor({ batsman: batter.name, bowler: bowler.name, batRuns: applied.delivery.batRuns, runs: totalRuns, isWicket: Boolean(applied.delivery.wicketType) });
    await tx.commentary.create({ data: { ballId: row.id, inningsId: innings.id, text } });
    const updateResult = await tx.$queryRawUnsafe(`
      WITH settled_predictions AS (
        UPDATE ${schemaIdentifier}."Prediction"
        SET "actualRuns" = $2, "settlementStatus" = 'SETTLED',
            "awardedPoints" = CASE WHEN "bucket" = 'RUNS_0_5' AND $2 <= 5 THEN 10
              WHEN "bucket" = 'RUNS_6_10' AND $2 BETWEEN 6 AND 10 THEN 10
              WHEN "bucket" = 'RUNS_11_PLUS' AND $2 >= 11 THEN 10 ELSE 0 END
        WHERE $1::boolean AND "matchCycleId" = $3 AND "inningsNumber" = $4
          AND "overNumber" = $5 AND "settlementStatus" = 'PENDING'
        RETURNING 1
      ), updated_innings AS (
        UPDATE ${schemaIdentifier}."Innings"
        SET "runs" = $6, "wickets" = $7, "legalBalls" = $8,
            "status" = $9::${schemaIdentifier}."InningsStatus", "simulatorState" = $10::jsonb
        WHERE "id" = $11 RETURNING 1
      ), updated_match AS (
        UPDATE ${schemaIdentifier}."Match"
        SET "currentSequence" = $12, "simulatorLeaseOwner" = $13,
            "simulatorLeaseUntil" = $14, "updatedAt" = NOW()
        WHERE "id" = $15 RETURNING 1
      )
      SELECT (SELECT count(*)::int FROM updated_innings) AS innings_updated,
             (SELECT count(*)::int FROM updated_match) AS match_updated`,
    applied.overComplete, state.previousOverRuns, cycle.id, innings.inningsNumber, applied.delivery.over + 1,
    state.score, state.wickets, state.legalBalls, state.complete ? 'COMPLETED' : 'IN_PROGRESS', JSON.stringify(state), innings.id,
    nextSequence, instanceId, new Date(Date.now() + 5_000), matchId);
    if (updateResult[0]?.innings_updated !== 1 || updateResult[0]?.match_updated !== 1) throw Object.assign(new Error('Simulator state update was incomplete.'), { code: 'SIMULATOR_UPDATE_INCOMPLETE' });
    const serialized = serializeBall({ ...row, matchCycle: { cycleNumber: cycle.cycleNumber }, innings: { inningsNumber: innings.inningsNumber }, batter: { name: batter.name }, nonStriker: state.batters[applied.delivery.nonStrikerId] ? { name: allPlayers.get(applied.delivery.nonStrikerId)?.name } : null, bowler: { name: bowler.name }, dismissedPlayer: dismissed ? { name: dismissed.name } : null });
    return { ball: serialized, commentary: { seq: nextSequence, ball: `${applied.delivery.over}.${applied.delivery.ballNumber}`, text }, wicket: applied.delivery.wicketType ? { player: dismissed?.name, type: applied.delivery.wicketType } : null, overComplete: applied.overComplete, overRuns: state.previousOverRuns, inningsComplete: state.complete, inningsNumber: innings.inningsNumber, seq: nextSequence };
  }, { maxWait: 10_000, timeout: 30_000 });
  if (!committed) return null;
  return { ...committed, generatedAt, committedAt: Date.now() };
}

export const predictionBucketFromIndex = (index) => ['RUNS_0_5', 'RUNS_6_10', 'RUNS_11_PLUS'][index];
export const createInitialEngineState = (teamId, bowlingTeamId, sequence = 0) => createInningsState({ battingOrder: idsFor(teamId), bowlingOrder: idsFor(bowlingTeamId), sequence });

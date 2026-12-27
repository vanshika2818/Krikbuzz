import { demoTeams, commentaryFor, initialSimulatorState } from '../demo-data.js';
import { databaseSchema } from '../database-config.js';
import { applyDelivery, createInningsState, matchResult, startNextOver } from './engine.js';
import { generateOutcome, seededRandom } from './outcomes.js';
import { summarizeInnings } from './stats.js';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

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

async function normalizeBowlingStats(queryable, rawState, inningsId, schemaName = databaseSchema) {
  const state = rawState || {};
  if (!state.bowlers || Object.values(state.bowlers).every((player) => Number.isInteger(player.maidens) && Number.isInteger(player.currentOverRuns))) return state;
  const schemaIdentifier = `"${schemaName.replaceAll('"', '""')}"`;
  const grouped = await queryable.$queryRawUnsafe(`
    SELECT "bowlerId", "over", COUNT(*) FILTER (WHERE "isLegal")::int AS legal,
      COALESCE(SUM("totalRuns" - "byeRuns" - "legByeRuns"), 0)::int AS conceded
    FROM ${schemaIdentifier}."Ball" WHERE "inningsId" = $1
    GROUP BY "bowlerId", "over"`, inningsId);
  const bowlers = Object.fromEntries(Object.entries(state.bowlers).map(([id, player]) => {
    const completedMaidens = grouped.filter((over) => over.bowlerId === id && over.legal === 6 && over.conceded === 0).length;
    const currentOverRuns = (state.currentOver || []).reduce((total, ball) => total + Math.max(0, (ball.totalRuns || 0) - (ball.byeRuns || 0) - (ball.legByeRuns || 0)), 0);
    return [id, { ...player, maidens: Number.isInteger(player.maidens) ? player.maidens : completedMaidens, currentOverRuns: Number.isInteger(player.currentOverRuns) ? player.currentOverRuns : (id === state.currentBowlerId ? currentOverRuns : 0) }];
  }));
  return { ...state, bowlers };
}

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
  const [recentRows, commentaryRows, previousCycles] = await Promise.all([
    prisma.ball.findMany({ where: { inningsId: innings.id }, orderBy: { seq: 'desc' }, take: 12, include: { batter: true, nonStriker: true, bowler: true, dismissedPlayer: true, matchCycle: { select: { cycleNumber: true } }, innings: { select: { inningsNumber: true } } } }),
    prisma.commentary.findMany({ where: { inningsId: innings.id }, orderBy: { ball: { seq: 'desc' } }, take: 8, include: { ball: { select: { seq: true, over: true, ballNumber: true } } } }),
    prisma.matchCycle.findMany({ where: { matchId, status: 'COMPLETED' }, orderBy: { cycleNumber: 'desc' }, take: 1 }),
  ]);
  const raw = await normalizeBowlingStats(prisma, innings.simulatorState || {}, innings.id);
  const batting = raw.battingOrder ? summarizeInnings(raw) : null;
  const idNames = new Map([...match.homeTeam ? playersFor(match.homeTeam.id) : [], ...playersFor(match.awayTeam.id)].map((p) => [p.id, p.name]));
  const stateBatters = batting ? batting.batting.filter((p) => p.id === raw.strikerId || p.id === raw.nonStrikerId).map((p) => ({ ...p, name: idNames.get(p.id) || p.id, onStrike: p.id === raw.strikerId })) : (raw.batters || []);
  const scorecard = batting ? { ...batting, batting: batting.batting.map((p) => ({ ...p, name: idNames.get(p.id) || p.id })), bowling: batting.bowling.map((p) => ({ ...p, name: idNames.get(p.id) || p.id })) } : null;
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

async function advanceLifecycle(tx, match, cycle, innings, schemaName = databaseSchema) {
  const now = new Date();
  if (match.currentInnings === 1) {
    const firstBattingTeamId = innings.battingTeamId; const secondBattingTeamId = innings.bowlingTeamId;
    const nextInningsId = `demo-cycle-${match.currentCycle}-innings-2`;
    const target = innings.runs + 1;
    const simulatorState = createInningsState({ battingOrder: idsFor(secondBattingTeamId), bowlingOrder: idsFor(firstBattingTeamId), target, inningsNumber: 2, sequence: match.currentSequence });
    const schemaIdentifier = `"${schemaName.replaceAll('"', '""')}"`;
    const transition = await tx.$queryRawUnsafe(`
      WITH completed_innings AS (
        UPDATE ${schemaIdentifier}."Innings" SET "status" = 'COMPLETED', "updatedAt" = NOW()
        WHERE "id" = $1 RETURNING 1
      ), next_innings AS (
        INSERT INTO ${schemaIdentifier}."Innings" (
          "id", "matchCycleId", "inningsNumber", "battingTeamId", "bowlingTeamId", "target", "simulatorState", "updatedAt"
        )
        SELECT $2, $3, 2, $4, $5, $6, $7::jsonb, NOW()
        WHERE EXISTS (SELECT 1 FROM completed_innings)
        RETURNING 1
      ), advanced_match AS (
        UPDATE ${schemaIdentifier}."Match" SET "currentInnings" = 2, "updatedAt" = NOW()
        WHERE "id" = $8 AND EXISTS (SELECT 1 FROM next_innings)
        RETURNING 1
      )
      SELECT (SELECT count(*)::int FROM completed_innings) AS completed,
             (SELECT count(*)::int FROM next_innings) AS created,
             (SELECT count(*)::int FROM advanced_match) AS advanced`, innings.id, nextInningsId, cycle.id,
    secondBattingTeamId, firstBattingTeamId, target, JSON.stringify(simulatorState), match.id);
    if (transition[0]?.completed !== 1 || transition[0]?.created !== 1 || transition[0]?.advanced !== 1) {
      throw Object.assign(new Error('First innings transition persistence was incomplete.'), { code: 'INNINGS_TRANSITION_INCOMPLETE' });
    }
    return { cycle, match: { ...match, currentInnings: 2 }, completedCycle: null };
  }
  await tx.innings.update({ where: { id: innings.id }, data: { status: 'COMPLETED' } });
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

export async function generateBall(prisma, instanceId, matchId = 'demo', onSkip = () => {}, onProfile = () => {}, schemaName = databaseSchema) {
  const generatedAt = Date.now();
  const profile = { lockAcquisitionMs: 0, matchStateReadMs: 0, lockAndStateRoundTripMs: 0, engineAndPlayerStatsMs: 0, deliveryAndCommentaryInsertMs: 0, predictionSettlementAndScoreboardPersistenceMs: 0, persistenceRoundTripMs: 0 };
  let transactionCallbackMs = 0;
  const transactionStartedAt = performance.now();
  const committed = await prisma.$transaction(async (tx) => {
    const callbackStartedAt = performance.now();
    let stageStartedAt = performance.now();
    const schemaIdentifier = `"${schemaName.replaceAll('"', '""')}"`;
    const stateRows = await tx.$queryRawUnsafe(`
      WITH lock_started AS MATERIALIZED (
        SELECT clock_timestamp() AS started_at
      ), lock_result AS MATERIALIZED (
        SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked,
               EXTRACT(EPOCH FROM (clock_timestamp() - lock_started.started_at)) * 1000 AS lock_ms
        FROM lock_started
      ), state_started AS MATERIALIZED (
        SELECT clock_timestamp() AS started_at FROM lock_result WHERE locked
      ), state_rows AS MATERIALIZED (
        SELECT row_to_json(m) AS match, row_to_json(c) AS cycle, row_to_json(i) AS innings,
               state_started.started_at
        FROM state_started
        JOIN ${schemaIdentifier}."Match" m ON m."id" = $2
        JOIN ${schemaIdentifier}."MatchCycle" c ON c."matchId" = m."id" AND c."cycleNumber" = m."currentCycle"
        JOIN ${schemaIdentifier}."Innings" i ON i."matchCycleId" = c."id" AND i."inningsNumber" = m."currentInnings"
        LIMIT 1
      )
      SELECT lock_result.locked, lock_result.lock_ms AS "lockAcquisitionMs",
             CASE WHEN state_rows.match IS NULL THEN NULL
                  ELSE EXTRACT(EPOCH FROM (clock_timestamp() - state_rows.started_at)) * 1000 END AS "matchStateReadMs",
             state_rows.match, state_rows.cycle, state_rows.innings
      FROM lock_result LEFT JOIN state_rows ON TRUE`, `${schemaName}:krikbuzz-simulator:${matchId}`, matchId);
    profile.lockAndStateRoundTripMs = performance.now() - stageStartedAt;
    const stateRow = stateRows[0];
    profile.lockAcquisitionMs = Number(stateRow?.lockAcquisitionMs || 0);
    profile.matchStateReadMs = Number(stateRow?.matchStateReadMs || 0);
    if (!stateRow?.locked) { onSkip('ADVISORY_LOCK_BUSY'); return null; }
    if (!stateRow.match) throw new Error(`Match ${matchId} has not been seeded.`);
    let { match, cycle, innings } = stateRow;
    match = { ...match, simulatorLeaseUntil: match.simulatorLeaseUntil ? new Date(match.simulatorLeaseUntil) : null };
    const now = new Date(); if (match.simulatorLeaseUntil > now && match.simulatorLeaseOwner !== instanceId) { onSkip('SIMULATOR_LEASE_HELD'); return null; }
    if (innings.status === 'COMPLETED') { const advanced = await advanceLifecycle(tx, match, cycle, innings, schemaName); transactionCallbackMs = performance.now() - callbackStartedAt; return { lifecycle: true, seq: match.currentSequence, cycle: advanced.match.currentCycle, innings: advanced.match.currentInnings, completedCycle: advanced.completedCycle }; }
    stageStartedAt = performance.now();
    let state = await normalizeBowlingStats(tx, stateFor(innings, match), innings.id, schemaName);
    if (state.complete) { await tx.innings.update({ where: { id: innings.id }, data: { status: 'COMPLETED', simulatorState: state } }); const advanced = await advanceLifecycle(tx, match, cycle, innings, schemaName); transactionCallbackMs = performance.now() - callbackStartedAt; return { lifecycle: true, seq: match.currentSequence, cycle: advanced.match.currentCycle, innings: advanced.match.currentInnings, completedCycle: advanced.completedCycle }; }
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
    const inningsComplete = state.complete;
    const nextSequence = match.currentSequence + 1;
    const batter = playersFor(innings.battingTeamId).find((p) => p.id === applied.delivery.batterId);
    const bowler = playersFor(innings.bowlingTeamId).find((p) => p.id === applied.delivery.bowlerId);
    const allPlayers = new Map([...playersFor('india'), ...playersFor('australia')].map((p) => [p.id, p]));
    const dismissed = applied.delivery.dismissedPlayerId ? allPlayers.get(applied.delivery.dismissedPlayerId) : null;
    const totalRuns = applied.delivery.totalRuns;
    const shouldSettleOver = applied.overComplete || inningsComplete;
    const settledRuns = applied.overComplete ? state.previousOverRuns : state.currentOverRuns;
    const data = { matchId, matchCycleId: cycle.id, inningsId: innings.id, seq: nextSequence, over: applied.delivery.over, ballNumber: applied.delivery.ballNumber,
      batterId: applied.delivery.batterId, nonStrikerId: applied.delivery.nonStrikerId, bowlerId: applied.delivery.bowlerId, batterRuns: applied.delivery.batRuns,
      extras: totalRuns - applied.delivery.batRuns, totalRuns, wideRuns: applied.delivery.wideRuns, noBallRuns: applied.delivery.noBallRuns,
      byeRuns: applied.delivery.byeRuns, legByeRuns: applied.delivery.legByeRuns, completedRuns: applied.delivery.completedRuns,
      deliveryType: applied.delivery.type, isLegal: applied.delivery.isLegal, isWicket: Boolean(applied.delivery.wicketType), wicketType: applied.delivery.wicketType,
      dismissedPlayerId: dismissed?.id || null, freeHitBefore: applied.delivery.freeHitBefore, freeHitAfter: applied.delivery.freeHitAfter,
      scoreAfterBall: { runs: state.score, legalBalls: state.legalBalls, overRuns: state.currentOverRuns, extras: state.extras, freeHit: state.freeHit }, wicketsAfterBall: state.wickets };
    profile.engineAndPlayerStatsMs = performance.now() - stageStartedAt;
    const text = commentaryFor({ batsman: batter.name, bowler: bowler.name, batRuns: applied.delivery.batRuns, runs: totalRuns, isWicket: Boolean(applied.delivery.wicketType) });
    const ballId = randomUUID();
    const commentaryId = randomUUID();
    const startsSecondInnings = state.complete && match.currentInnings === 1;
    const secondInningsTeamId = innings.bowlingTeamId;
    const secondInningsBowlingTeamId = innings.battingTeamId;
    const secondInningsTarget = state.score + 1;
    const secondInningsId = `demo-cycle-${match.currentCycle}-innings-2`;
    const secondInningsState = startsSecondInnings ? createInningsState({ battingOrder: idsFor(secondInningsTeamId), bowlingOrder: idsFor(secondInningsBowlingTeamId), target: secondInningsTarget, inningsNumber: 2, sequence: nextSequence }) : null;
    stageStartedAt = performance.now();
    const persisted = await tx.$queryRawUnsafe(`
      WITH write_started AS MATERIALIZED (
        SELECT clock_timestamp() AS started_at
      ), inserted_ball AS (
        INSERT INTO ${schemaIdentifier}."Ball" (
          "id", "matchId", "matchCycleId", "inningsId", "seq", "over", "ballNumber",
          "batterId", "nonStrikerId", "bowlerId", "batterRuns", "extras", "wideRuns",
          "noBallRuns", "byeRuns", "legByeRuns", "completedRuns", "dismissedPlayerId",
          "freeHitBefore", "freeHitAfter", "totalRuns", "deliveryType", "isLegal",
          "isWicket", "wicketType", "scoreAfterBall", "wicketsAfterBall"
        ) SELECT
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,
          $22::${schemaIdentifier}."DeliveryType",$23,$24,$25,$26::jsonb,$27
        FROM write_started RETURNING "id", "createdAt"
      ), inserted_commentary AS (
        INSERT INTO ${schemaIdentifier}."Commentary" ("id", "ballId", "inningsId", "text")
        SELECT $28, inserted_ball."id", $29, $30 FROM inserted_ball
        RETURNING 1
      ), insert_done AS MATERIALIZED (
        SELECT clock_timestamp() AS finished_at FROM inserted_commentary
      ), state_started AS MATERIALIZED (
        SELECT clock_timestamp() AS started_at FROM insert_done
      ), settled_predictions AS (
        UPDATE ${schemaIdentifier}."Prediction"
        SET "actualRuns" = $32, "settlementStatus" = 'SETTLED',
            "awardedPoints" = CASE
              WHEN "bucket" = 'RUNS_0_5' AND $32 <= 5 THEN 10
              WHEN "bucket" = 'RUNS_0_5' AND $32 BETWEEN 6 AND 10 THEN 3
              WHEN "bucket" = 'RUNS_6_10' AND $32 BETWEEN 6 AND 10 THEN 10
              WHEN "bucket" = 'RUNS_6_10' AND ($32 <= 5 OR $32 >= 11) THEN 3
              WHEN "bucket" = 'RUNS_11_PLUS' AND $32 >= 11 THEN 10
              WHEN "bucket" = 'RUNS_11_PLUS' AND $32 BETWEEN 6 AND 10 THEN 3 ELSE 0 END
        FROM state_started
        WHERE $31::boolean AND "matchCycleId" = $33 AND "inningsNumber" = $34
          AND "overNumber" = $35 AND "settlementStatus" = 'PENDING'
        RETURNING 1
      ), updated_innings AS (
        UPDATE ${schemaIdentifier}."Innings"
        SET "runs" = $36, "wickets" = $37, "legalBalls" = $38,
            "status" = $39::${schemaIdentifier}."InningsStatus", "simulatorState" = $40::jsonb
        FROM state_started
        WHERE "id" = $41 RETURNING 1
      ), next_innings AS (
        INSERT INTO ${schemaIdentifier}."Innings" (
          "id", "matchCycleId", "inningsNumber", "battingTeamId", "bowlingTeamId", "target", "simulatorState", "updatedAt"
        )
        SELECT $47, $48, 2, $49, $50, $51, $52::jsonb, NOW()
        FROM updated_innings WHERE $46::boolean
        RETURNING 1
      ), updated_match AS (
        UPDATE ${schemaIdentifier}."Match"
        SET "currentSequence" = $42, "currentInnings" = CASE WHEN $46::boolean THEN 2 ELSE "currentInnings" END,
            "simulatorLeaseOwner" = $43,
            "simulatorLeaseUntil" = $44, "updatedAt" = NOW()
        FROM updated_innings
        WHERE "id" = $45 RETURNING 1
      ), state_done AS MATERIALIZED (
        SELECT clock_timestamp() AS finished_at, state_started.started_at,
               (SELECT count(*)::int FROM settled_predictions) AS predictions_settled,
               (SELECT count(*)::int FROM updated_innings) AS innings_updated,
               (SELECT count(*)::int FROM updated_match) AS match_updated
        FROM state_started
      )
      SELECT inserted_ball."id" AS id, inserted_ball."createdAt" AS "createdAt",
             (SELECT count(*)::int FROM inserted_commentary) AS commentary_inserted,
             state_done.predictions_settled, state_done.innings_updated, state_done.match_updated,
             EXTRACT(EPOCH FROM (insert_done.finished_at - write_started.started_at)) * 1000 AS delivery_commentary_ms,
             EXTRACT(EPOCH FROM (state_done.finished_at - state_done.started_at)) * 1000 AS state_persistence_ms
      FROM inserted_ball CROSS JOIN write_started CROSS JOIN insert_done CROSS JOIN state_done`,
    ballId, data.matchId, data.matchCycleId, data.inningsId, data.seq, data.over, data.ballNumber,
    data.batterId, data.nonStrikerId, data.bowlerId, data.batterRuns, data.extras, data.wideRuns,
    data.noBallRuns, data.byeRuns, data.legByeRuns, data.completedRuns, data.dismissedPlayerId,
    data.freeHitBefore, data.freeHitAfter, data.totalRuns, data.deliveryType, data.isLegal,
    data.isWicket, data.wicketType, JSON.stringify(data.scoreAfterBall), data.wicketsAfterBall,
    commentaryId, innings.id, text, shouldSettleOver, settledRuns, cycle.id, innings.inningsNumber,
    applied.delivery.over + 1, state.score, state.wickets, state.legalBalls, state.complete ? 'COMPLETED' : 'IN_PROGRESS',
    JSON.stringify(state), innings.id, nextSequence, instanceId, new Date(Date.now() + 5_000), matchId,
    startsSecondInnings, secondInningsId, cycle.id, secondInningsTeamId, secondInningsBowlingTeamId, secondInningsTarget, JSON.stringify(secondInningsState));
    profile.persistenceRoundTripMs = performance.now() - stageStartedAt;
    const row = persisted[0];
    if (!row || row.commentary_inserted !== 1 || row.innings_updated !== 1 || row.match_updated !== 1) throw Object.assign(new Error('Delivery and match state persistence was incomplete.'), { code: 'DELIVERY_PERSISTENCE_INCOMPLETE' });
    profile.deliveryAndCommentaryInsertMs = Number(row.delivery_commentary_ms || 0);
    profile.predictionSettlementAndScoreboardPersistenceMs = Number(row.state_persistence_ms || 0);
    const serialized = serializeBall({ ...data, id: row.id, createdAt: row.createdAt, matchCycle: { cycleNumber: cycle.cycleNumber }, innings: { inningsNumber: innings.inningsNumber }, batter: { name: batter.name }, nonStriker: state.batters[applied.delivery.nonStrikerId] ? { name: allPlayers.get(applied.delivery.nonStrikerId)?.name } : null, bowler: { name: bowler.name }, dismissedPlayer: dismissed ? { name: dismissed.name } : null });
    transactionCallbackMs = performance.now() - callbackStartedAt;
    return { ball: serialized, commentary: { seq: nextSequence, ball: `${applied.delivery.over}.${applied.delivery.ballNumber}`, text }, wicket: applied.delivery.wicketType ? { player: dismissed?.name, type: applied.delivery.wicketType } : null, overComplete: applied.overComplete, overRuns: state.previousOverRuns, inningsComplete: state.complete, inningsNumber: innings.inningsNumber, lifecycle: startsSecondInnings, cycle: match.currentCycle, innings: startsSecondInnings ? 2 : innings.inningsNumber, seq: nextSequence };
  }, { maxWait: 10_000, timeout: 30_000 });
  if (!committed) return null;
  const transactionMs = performance.now() - transactionStartedAt;
  onProfile({ seq: committed.seq, ...profile, transactionMs, transactionCommitMs: Math.max(0, transactionMs - transactionCallbackMs) });
  return { ...committed, generatedAt, committedAt: Date.now() };
}

export const predictionBucketFromIndex = (index) => ['RUNS_0_5', 'RUNS_6_10', 'RUNS_11_PLUS'][index];
export const createInitialEngineState = (teamId, bowlingTeamId, sequence = 0) => createInningsState({ battingOrder: idsFor(teamId), bowlingOrder: idsFor(bowlingTeamId), sequence });

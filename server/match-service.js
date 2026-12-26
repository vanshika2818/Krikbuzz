import { demoTeams, initialSimulatorState, commentaryFor } from './demo-data.js';
const demoPlayerById = new Map(demoTeams.flatMap((team) => team.players.map(([id, name]) => [id, { id, name, teamId: team.id }])));

const deliveryOptions = [
  { batRuns: 0, extras: 0, deliveryType: 'LEGAL', isWicket: false, weight: 24 },
  { batRuns: 1, extras: 0, deliveryType: 'LEGAL', isWicket: false, weight: 29 },
  { batRuns: 2, extras: 0, deliveryType: 'LEGAL', isWicket: false, weight: 13 },
  { batRuns: 3, extras: 0, deliveryType: 'LEGAL', isWicket: false, weight: 2 },
  { batRuns: 4, extras: 0, deliveryType: 'LEGAL', isWicket: false, weight: 15 },
  { batRuns: 6, extras: 0, deliveryType: 'LEGAL', isWicket: false, weight: 8 },
  { batRuns: 0, extras: 0, deliveryType: 'LEGAL', isWicket: true, weight: 5 },
  { batRuns: 0, extras: 1, deliveryType: 'WIDE', isWicket: false, weight: 3 },
  { batRuns: 0, extras: 1, deliveryType: 'NO_BALL', isWicket: false, weight: 1 },
];

const chooseDelivery = () => {
  let roll = Math.random() * deliveryOptions.reduce((total, option) => total + option.weight, 0);
  for (const option of deliveryOptions) {
    roll -= option.weight;
    if (roll < 0) return option;
  }
  return deliveryOptions[0];
};

const teamAt = (inningsNumber) => inningsNumber === 1 ? demoTeams[0] : demoTeams[1];
const enumBucket = (bucket) => ['RUNS_0_5', 'RUNS_6_10', 'RUNS_11_PLUS'][bucket];

export function serializeBall(ball) {
  return {
    matchId: ball.matchId,
    cycle: ball.matchCycle.cycleNumber,
    seq: ball.seq,
    innings: ball.innings.inningsNumber,
    over: ball.over,
    ball: `${ball.over}.${ball.ballNumber}`,
    ballNumber: ball.ballNumber,
    batsman: ball.batter.name,
    nonStriker: ball.nonStriker?.name || null,
    bowler: ball.bowler.name,
    batRuns: ball.batterRuns,
    runs: ball.totalRuns,
    extraType: ball.deliveryType === 'LEGAL' ? null : ball.deliveryType.toLowerCase().replace('_', '-'),
    isWicket: ball.isWicket,
    isLegal: ball.isLegal,
    totalRuns: ball.scoreAfterBall.runs,
    totalWickets: ball.wicketsAfterBall,
  };
}

export async function getScore(prisma, matchId = 'demo') {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    include: { homeTeam: true, awayTeam: true },
  });
  if (!match) return null;
  const cycle = await prisma.matchCycle.findUnique({
    where: { matchId_cycleNumber: { matchId, cycleNumber: match.currentCycle } },
    include: { innings: { where: { inningsNumber: match.currentInnings } } },
  });
  const innings = cycle?.innings[0];
  if (!cycle || !innings) throw new Error(`Demo match ${matchId} has no active innings.`);
  const [recentRows, commentaryRows] = await Promise.all([
    prisma.ball.findMany({
      where: { matchId, inningsId: innings.id },
      orderBy: { seq: 'desc' }, take: 12,
      include: { batter: true, nonStriker: true, bowler: true, matchCycle: { select: { cycleNumber: true } }, innings: { select: { inningsNumber: true } } },
    }),
    prisma.commentary.findMany({
      where: { inningsId: innings.id },
      orderBy: { ball: { seq: 'desc' } }, take: 8,
      include: { ball: { select: { seq: true, over: true, ballNumber: true } } },
    }),
  ]);
  const simulatorState = innings.simulatorState || {};
  return {
    matchId, cycle: match.currentCycle, innings: match.currentInnings,
    battingTeam: innings.battingTeamId,
    runs: innings.runs, wickets: innings.wickets, legalBalls: innings.legalBalls,
    overs: `${Math.floor(innings.legalBalls / 6)}.${innings.legalBalls % 6}`,
    runRate: innings.legalBalls ? (innings.runs * 6 / innings.legalBalls).toFixed(2) : '0.00',
    batters: simulatorState.batters || [], overRuns: simulatorState.overRuns || 0,
    seq: match.currentSequence,
    home: { id: match.homeTeam.id, name: match.homeTeam.name, shortName: match.homeTeam.shortName },
    away: { id: match.awayTeam.id, name: match.awayTeam.name, shortName: match.awayTeam.shortName },
    commentary: commentaryRows.reverse().map((entry) => ({ seq: entry.ball.seq, ball: `${entry.ball.over}.${entry.ball.ballNumber}`, text: entry.text })),
    lastBalls: recentRows.reverse().map(serializeBall),
  };
}

export async function generateBall(prisma, instanceId, matchId = 'demo') {
  const committed = await prisma.$transaction(async (tx) => {
    const [{ locked }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(hashtext(${`krikbuzz-simulator:${matchId}`})) AS locked`;
    if (!locked) return null;
    let match = await tx.match.findUnique({ where: { id: matchId } });
    if (!match) throw new Error(`Demo match ${matchId} has not been seeded.`);
    const now = new Date();
    if (match.simulatorLeaseUntil && match.simulatorLeaseUntil > now && match.simulatorLeaseOwner !== instanceId) return null;
    let cycle = await tx.matchCycle.findUnique({ where: { matchId_cycleNumber: { matchId, cycleNumber: match.currentCycle } } });
    let innings = await tx.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: match.currentInnings } } });
    if (!innings) throw new Error(`Demo match ${matchId} is missing its current innings.`);

    if (innings.legalBalls >= 120 || innings.wickets >= 10) {
      await tx.innings.update({ where: { id: innings.id }, data: { status: 'COMPLETED' } });
      if (match.currentInnings === 1) {
        const nextInnings = 2;
        const battingTeam = teamAt(nextInnings);
        innings = await tx.innings.create({ data: {
          id: `demo-cycle-${match.currentCycle}-innings-${nextInnings}`,
          matchCycleId: cycle.id, inningsNumber: nextInnings,
          battingTeamId: battingTeam.id, bowlingTeamId: teamAt(1).id,
          target: innings.runs + 1, simulatorState: initialSimulatorState(battingTeam.id),
        } });
        match = { ...match, currentInnings: nextInnings };
      } else {
        const first = await tx.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: 1 } } });
        const winnerTeamId = innings.runs > first.runs ? 'australia' : first.runs > innings.runs ? 'india' : null;
        cycle = await tx.matchCycle.update({ where: { id: cycle.id }, data: { status: 'COMPLETED', winnerTeamId, completedAt: now } });
        const nextCycleNumber = match.currentCycle + 1;
        cycle = await tx.matchCycle.create({ data: { id: `demo-cycle-${nextCycleNumber}`, matchId, cycleNumber: nextCycleNumber } });
        const battingTeam = teamAt(1);
        innings = await tx.innings.create({ data: {
          id: `demo-cycle-${nextCycleNumber}-innings-1`, matchCycleId: cycle.id,
          inningsNumber: 1, battingTeamId: battingTeam.id, bowlingTeamId: teamAt(2).id,
          simulatorState: initialSimulatorState(battingTeam.id),
        } });
        match = { ...match, currentCycle: nextCycleNumber, currentInnings: 1 };
      }
    }

    const simulatorState = structuredClone(innings.simulatorState || initialSimulatorState(innings.battingTeamId));
    const delivery = chooseDelivery();
    const striker = simulatorState.batters[0];
    if (!striker) throw new Error(`No batter available in innings ${innings.id}.`);
    const nonStriker = simulatorState.batters[1] || null;
    const totalRuns = delivery.batRuns + delivery.extras;
    const nextLegalBalls = innings.legalBalls + (delivery.deliveryType === 'LEGAL' ? 1 : 0);
    const nextRuns = innings.runs + totalRuns;
    const nextWickets = innings.wickets + (delivery.isWicket ? 1 : 0);
    const deliveryOver = Math.floor(innings.legalBalls / 6);
    const ballNumber = (innings.legalBalls % 6) + 1;
    striker.runs += delivery.batRuns;
    if (delivery.deliveryType === 'LEGAL' || delivery.deliveryType === 'NO_BALL') striker.balls += 1;
    simulatorState.overRuns = (simulatorState.overRuns || 0) + totalRuns;

    if (delivery.isWicket) {
      const nextPlayerId = simulatorState.battingOrder[simulatorState.nextBatterIndex];
      simulatorState.nextBatterIndex += 1;
      if (nextPlayerId) {
        const player = demoPlayerById.get(nextPlayerId);
        if (player) simulatorState.batters[0] = { ...player, runs: 0, balls: 0 };
      } else simulatorState.batters.shift();
    }
    if (totalRuns % 2 === 1) simulatorState.batters.reverse();

    const overCompleted = delivery.deliveryType === 'LEGAL' && nextLegalBalls > 0 && nextLegalBalls % 6 === 0;
    if (overCompleted) {
      simulatorState.batters.reverse();
      simulatorState.lastOverRuns = simulatorState.overRuns;
      await tx.$executeRaw`
        UPDATE "Prediction"
        SET "actualRuns" = ${simulatorState.overRuns},
            "awardedPoints" = CASE
              WHEN "bucket" = 'RUNS_0_5' AND ${simulatorState.overRuns} <= 5 THEN 10
              WHEN "bucket" = 'RUNS_0_5' AND ${simulatorState.overRuns} <= 10 THEN 3
              WHEN "bucket" = 'RUNS_6_10' AND ${simulatorState.overRuns} BETWEEN 6 AND 10 THEN 10
              WHEN "bucket" = 'RUNS_6_10' AND (${simulatorState.overRuns} <= 5 OR ${simulatorState.overRuns} >= 11) THEN 3
              WHEN "bucket" = 'RUNS_11_PLUS' AND ${simulatorState.overRuns} >= 11 THEN 10
              WHEN "bucket" = 'RUNS_11_PLUS' AND ${simulatorState.overRuns} >= 6 THEN 3
              ELSE 0
            END,
            "settlementStatus" = 'SETTLED'
        WHERE "matchCycleId" = ${cycle.id}
          AND "inningsNumber" = ${innings.inningsNumber}
          AND "overNumber" = ${deliveryOver + 1}
          AND "settlementStatus" = 'PENDING'
      `;
      simulatorState.overRuns = 0;
    }

    const bowlerName = innings.battingTeamId === 'india' ? 'Mitchell Starc' : 'Jasprit Bumrah';
    const bowlerId = innings.battingTeamId === 'india' ? 'mitchell-starc' : 'jasprit-bumrah';
    const nextSequence = match.currentSequence + 1;
    const scoreAfterBall = { runs: nextRuns, legalBalls: nextLegalBalls, overRuns: simulatorState.overRuns };
    const row = await tx.ball.create({
      data: {
        matchId, matchCycleId: cycle.id, inningsId: innings.id, seq: nextSequence,
        over: deliveryOver, ballNumber, batterId: striker.id, nonStrikerId: nonStriker?.id || null,
        bowlerId, batterRuns: delivery.batRuns, extras: delivery.extras, totalRuns,
        deliveryType: delivery.deliveryType, isLegal: delivery.deliveryType === 'LEGAL',
        isWicket: delivery.isWicket, wicketType: delivery.isWicket ? 'unspecified' : null,
        scoreAfterBall, wicketsAfterBall: nextWickets,
      },
      include: { batter: true, nonStriker: true, bowler: true, matchCycle: { select: { cycleNumber: true } }, innings: { select: { inningsNumber: true } } },
    });
    const text = commentaryFor({ batsman: striker.name, bowler: bowlerName, batRuns: delivery.batRuns, runs: totalRuns, isWicket: delivery.isWicket });
    await tx.commentary.create({ data: { ballId: row.id, inningsId: innings.id, text } });
    await tx.innings.update({ where: { id: innings.id }, data: { runs: nextRuns, wickets: nextWickets, legalBalls: nextLegalBalls, simulatorState } });
    await tx.match.update({ where: { id: matchId }, data: {
      currentCycle: match.currentCycle, currentInnings: match.currentInnings,
      currentSequence: nextSequence, simulatorLeaseOwner: instanceId, simulatorLeaseUntil: new Date(Date.now() + 5_000),
    } });
    return { ball: serializeBall(row), commentary: { seq: nextSequence, ball: `${deliveryOver}.${ballNumber}`, text } };
  }, { maxWait: 10_000, timeout: 30_000 });

  if (!committed) return null;
  return { ...committed, score: await getScore(prisma, matchId) };
}

export function predictionBucketFromIndex(index) {
  return enumBucket(index);
}

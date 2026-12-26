import 'dotenv/config';
import { copyFile, readFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { demoTeams, initialSimulatorState } from '../server/demo-data.js';
import { ensureDemo } from '../server/demo-seed.js';

const sourcePath = path.resolve('data/demo.json');
const backupPath = path.resolve('data/demo.json.backup');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required. JSON import will not fall back to file storage.');

const legacy = JSON.parse(await readFile(sourcePath, 'utf8'));
if (!Array.isArray(legacy.balls) || !Number.isInteger(legacy.seq)) throw new Error('Legacy JSON is missing a valid balls array or sequence.');
const balls = [...legacy.balls].sort((a, b) => a.seq - b.seq);
if (balls.some((ball) => !Number.isInteger(ball.seq) || !Number.isInteger(ball.cycle) || ![1, 2].includes(ball.innings))) throw new Error('Legacy delivery contains invalid sequence, cycle, or innings data.');
const uniqueSequences = new Set(balls.map((ball) => ball.seq));
if (uniqueSequences.size !== balls.length) throw new Error('Legacy file contains duplicate delivery sequence numbers; import stopped without changing the database.');

try {
  await copyFile(sourcePath, backupPath, fsConstants.COPYFILE_EXCL);
  console.log('Created a one-time backup at data/demo.json.backup.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('Existing JSON backup kept; import is idempotent and will not overwrite it.');
}

const teamForInnings = (number) => number === 1 ? demoTeams[0] : demoTeams[1];
const otherTeam = (team) => demoTeams.find((entry) => entry.id !== team.id);
const playerById = new Map(demoTeams.flatMap((team) => team.players.map(([id, name]) => [id, { id, name, teamId: team.id }])));
const playerByName = new Map(demoTeams.flatMap((team) => team.players.map(([id, name]) => [name.toLowerCase(), { id, name, teamId: team.id }])));
const stableCycleId = (number) => `demo-cycle-${number}`;
const stableInningsId = (cycle, number) => `demo-cycle-${cycle}-innings-${number}`;
const prisma = new PrismaClient();

try {
  await prisma.$connect();
  await ensureDemo(prisma);
  const legacyUserIds = new Map();

  const counts = await prisma.$transaction(async (tx) => {
    const matchAtStart = await tx.match.findUnique({ where: { id: 'demo' } });
    const safeToApplyRuntimeSnapshot = matchAtStart.currentSequence <= legacy.seq;
    const latestKnownCycle = Math.max(matchAtStart.currentCycle, legacy.cycle);
    for (const team of demoTeams) {
      await tx.team.upsert({ where: { id: team.id }, create: { id: team.id, name: team.name, shortName: team.shortName }, update: {} });
      for (const [id, name, role] of team.players) {
        const battingOrder = team.players.findIndex((player) => player[0] === id) + 1;
        await tx.player.upsert({ where: { id }, create: { id, name, teamId: team.id, battingOrder, role }, update: {} });
      }
    }

    for (const user of legacy.users || []) {
      const email = String(user.email || '').trim().toLowerCase();
      if (!email || !user.hash || !user.id) continue;
      const existing = await tx.user.findUnique({ where: { email }, select: { id: true } });
      if (existing) { legacyUserIds.set(user.id, existing.id); continue; }
      await tx.user.create({ data: {
        id: user.id, name: String(user.name || 'Fan').trim().slice(0, 40), email,
        passwordHash: user.hash, role: user.role === 'admin' ? 'ADMIN' : 'FAN',
      } });
      legacyUserIds.set(user.id, user.id);
    }

    const cycleNumbers = new Set([1, legacy.cycle, matchAtStart.currentCycle, ...balls.map((ball) => ball.cycle)]);
    for (const cycleNumber of [...cycleNumbers].filter(Number.isInteger).sort((a, b) => a - b)) {
      const status = cycleNumber < latestKnownCycle ? 'COMPLETED' : 'IN_PROGRESS';
      await tx.matchCycle.upsert({
        where: { matchId_cycleNumber: { matchId: 'demo', cycleNumber } },
        create: { id: stableCycleId(cycleNumber), matchId: 'demo', cycleNumber, status },
        update: { status },
      });
    }

    const groups = new Map();
    for (const ball of balls) {
      const key = `${ball.cycle}:${ball.innings}`;
      const group = groups.get(key) || [];
      group.push(ball);
      groups.set(key, group);
    }
    const expectedInnings = new Set(groups.keys());
    if (!expectedInnings.has(`${legacy.cycle}:${legacy.innings}`)) expectedInnings.add(`${legacy.cycle}:${legacy.innings}`);

    for (const key of expectedInnings) {
      const [cycleNumber, inningsNumber] = key.split(':').map(Number);
      const group = groups.get(key) || [];
      const last = group.at(-1);
      const current = safeToApplyRuntimeSnapshot && cycleNumber === legacy.cycle && inningsNumber === legacy.innings;
      const battingTeam = teamForInnings(inningsNumber);
      const bowlingTeam = otherTeam(battingTeam);
      const firstInningsRuns = groups.get(`${cycleNumber}:1`)?.at(-1)?.totalRuns ?? null;
      const state = current ? {
        battingOrder: (legacy.battingOrder || battingTeam.players.map(([id]) => id)).filter((id) => playerById.has(id)),
        nextBatterIndex: legacy.nextBatterIndex ?? 2,
        batters: (legacy.batters || []).map((batter) => ({
          id: playerByName.get(String(batter.name).toLowerCase())?.id,
          name: batter.name, runs: batter.runs || 0, balls: batter.balls || 0,
        })).filter((batter) => batter.id),
        overRuns: legacy.overRuns || 0, lastOverRuns: legacy.lastOverRuns || 0,
      } : initialSimulatorState(battingTeam.id);
      const status = cycleNumber < latestKnownCycle || (cycleNumber === latestKnownCycle && inningsNumber < (safeToApplyRuntimeSnapshot ? legacy.innings : matchAtStart.currentInnings)) ? 'COMPLETED' : 'IN_PROGRESS';
      const importedInningsData = {
        runs: current ? legacy.runs : last?.totalRuns || 0,
        wickets: current ? legacy.wickets : last?.totalWickets || 0,
        legalBalls: current ? legacy.legalBalls : group.filter((ball) => ball.isLegal).length,
        target: inningsNumber === 2 && firstInningsRuns !== null ? firstInningsRuns + 1 : null,
        status, simulatorState: state,
      };
      await tx.innings.upsert({
        where: { matchCycleId_inningsNumber: { matchCycleId: stableCycleId(cycleNumber), inningsNumber } },
        create: {
          id: stableInningsId(cycleNumber, inningsNumber), matchCycleId: stableCycleId(cycleNumber), inningsNumber,
          battingTeamId: battingTeam.id, bowlingTeamId: bowlingTeam.id,
          ...importedInningsData,
        },
        update: safeToApplyRuntimeSnapshot ? importedInningsData : {},
      });
    }

    const legalCountByInnings = new Map();
    const ballRows = balls.map((ball) => {
      const battingTeam = teamForInnings(ball.innings);
      const bowlingTeam = otherTeam(battingTeam);
      const batter = playerByName.get(String(ball.batsman || '').toLowerCase());
      const bowler = playerByName.get(String(ball.bowler || '').toLowerCase());
      if (!batter || !bowler) throw new Error(`Unknown player in delivery sequence ${ball.seq}; import stopped.`);
      const inningsKey = `${ball.cycle}:${ball.innings}`;
      const legalBall = (legalCountByInnings.get(inningsKey) || 0) + (ball.isLegal ? 1 : 0);
      legalCountByInnings.set(inningsKey, legalBall);
      const labelParts = String(ball.ball || '').split('.');
      const ballNumber = Math.min(6, Math.max(1, Number(labelParts[1]) || ((legalBall - 1) % 6) + 1));
      return {
        id: `legacy-demo-${ball.seq}`, matchId: 'demo', matchCycleId: stableCycleId(ball.cycle),
        inningsId: stableInningsId(ball.cycle, ball.innings), seq: ball.seq,
        over: Number.isInteger(ball.over) ? ball.over : Math.floor((legalBall - 1) / 6), ballNumber,
        batterId: batter.id, nonStrikerId: null, bowlerId: bowler.id,
        batterRuns: ball.batRuns || 0, extras: Math.max(0, (ball.runs || 0) - (ball.batRuns || 0)), totalRuns: ball.runs || 0,
        deliveryType: ball.extraType === 'wide' ? 'WIDE' : ball.extraType === 'no-ball' ? 'NO_BALL' : 'LEGAL',
        isLegal: Boolean(ball.isLegal), isWicket: Boolean(ball.isWicket), wicketType: null,
        scoreAfterBall: { runs: ball.totalRuns, legalBalls: legalBall }, wicketsAfterBall: ball.totalWickets || 0,
      };
    });

    for (let offset = 0; offset < ballRows.length; offset += 200) {
      await tx.ball.createMany({ data: ballRows.slice(offset, offset + 200), skipDuplicates: true });
    }

    const commentaryBySeq = new Map((legacy.commentary || []).map((entry) => [entry.seq, entry]));
    const commentaryRows = [...commentaryBySeq.entries()].flatMap(([seq, entry]) => {
      const ball = balls.find((item) => item.seq === seq);
      return ball ? [{ id: `legacy-commentary-${seq}`, ballId: `legacy-demo-${seq}`, inningsId: stableInningsId(ball.cycle, ball.innings), text: entry.text }] : [];
    });
    for (let offset = 0; offset < commentaryRows.length; offset += 200) {
      await tx.commentary.createMany({ data: commentaryRows.slice(offset, offset + 200), skipDuplicates: true });
    }

    const predictions = (legacy.predictions || []).flatMap((prediction, index) => {
      const userId = legacyUserIds.get(prediction.userId);
      if (!userId) return [];
      const bucket = ['RUNS_0_5', 'RUNS_6_10', 'RUNS_11_PLUS'][prediction.bucket];
      if (!bucket || !Number.isInteger(prediction.cycle) || !Number.isInteger(prediction.innings) || !Number.isInteger(prediction.over)) return [];
      return [{
        id: `legacy-prediction-${prediction.userId}-${prediction.cycle}-${prediction.innings}-${prediction.over}-${index}`,
        userId, matchCycleId: stableCycleId(prediction.cycle), inningsNumber: prediction.innings,
        overNumber: prediction.over, bucket,
        actualRuns: null,
        awardedPoints: prediction.points || 0,
        settlementStatus: prediction.points === null ? 'PENDING' : 'SETTLED',
      }];
    });
    for (let offset = 0; offset < predictions.length; offset += 200) {
      await tx.prediction.createMany({ data: predictions.slice(offset, offset + 200), skipDuplicates: true });
    }

    const nameToLegacyUsers = new Map();
    for (const user of legacy.users || []) {
      const mappedId = legacyUserIds.get(user.id);
      if (!mappedId) continue;
      const key = String(user.name || '').toLowerCase();
      nameToLegacyUsers.set(key, [...(nameToLegacyUsers.get(key) || []), mappedId]);
    }
    const chatRows = (legacy.chat || []).flatMap((message, index) => {
      const possibleUserIds = nameToLegacyUsers.get(String(message.name || '').toLowerCase()) || [];
      if (possibleUserIds.length !== 1 || !message.message) return [];
      return [{ id: message.id || `legacy-chat-${index}`, matchId: 'demo', matchCycleId: stableCycleId(legacy.cycle), userId: possibleUserIds[0], message: String(message.message).slice(0, 240), createdAt: message.at ? new Date(message.at) : new Date() }];
    });
    for (let offset = 0; offset < chatRows.length; offset += 200) {
      await tx.chatMessage.createMany({ data: chatRows.slice(offset, offset + 200), skipDuplicates: true });
    }

    await tx.match.updateMany({
      where: { id: 'demo', currentSequence: { lt: legacy.seq } },
      data: { currentCycle: legacy.cycle, currentInnings: legacy.innings, currentSequence: legacy.seq },
    });
    const persistedBalls = await tx.ball.count({ where: { matchId: 'demo', seq: { in: [...uniqueSequences] } } });
    if (persistedBalls !== uniqueSequences.size) throw new Error(`Ball import verification failed: expected ${uniqueSequences.size}, found ${persistedBalls}.`);
    const persistedCycles = await tx.matchCycle.count({ where: { matchId: 'demo', cycleNumber: { in: [...cycleNumbers] } } });
    if (persistedCycles !== cycleNumbers.size) throw new Error(`Cycle import verification failed: expected ${cycleNumbers.size}, found ${persistedCycles}.`);
    const persistedUsers = legacyUserIds.size ? await tx.user.count({ where: { id: { in: [...new Set(legacyUserIds.values())] } } }) : 0;
    const persistedPredictions = predictions.length ? await tx.prediction.count({ where: { id: { in: predictions.map((row) => row.id) } } }) : 0;
    const persistedChat = chatRows.length ? await tx.chatMessage.count({ where: { id: { in: chatRows.map((row) => row.id) } } }) : 0;
    const persistedCommentary = commentaryRows.length ? await tx.commentary.count({ where: { id: { in: commentaryRows.map((row) => row.id) } } }) : 0;
    if (persistedUsers !== new Set(legacyUserIds.values()).size) throw new Error(`User import verification failed: expected ${new Set(legacyUserIds.values()).size}, found ${persistedUsers}.`);
    if (persistedPredictions !== predictions.length) throw new Error(`Prediction import verification failed: expected ${predictions.length}, found ${persistedPredictions}.`);
    if (persistedChat !== chatRows.length) throw new Error(`Chat import verification failed: expected ${chatRows.length}, found ${persistedChat}.`);
    if (persistedCommentary !== commentaryRows.length) throw new Error(`Commentary import verification failed: expected ${commentaryRows.length}, found ${persistedCommentary}.`);
    return { balls: persistedBalls, cycles: persistedCycles, users: persistedUsers, predictions: persistedPredictions, chat: persistedChat, commentary: persistedCommentary };
  }, { maxWait: 10_000, timeout: 60_000 });

  console.log(`Legacy JSON import verified: ${counts.balls} deliveries, ${counts.cycles} cycles, ${counts.users} users, ${counts.predictions} predictions, ${counts.chat} chat messages, ${counts.commentary} commentary rows.`);
  console.log('The source JSON and its backup were kept unchanged.');
} finally {
  await prisma.$disconnect();
}

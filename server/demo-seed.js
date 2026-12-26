import { demoTeams } from './demo-data.js';
import { createInitialEngineState } from './cricket/match-service.js';

export async function ensureDemo(prisma) {
  for (const team of demoTeams) {
    await prisma.team.upsert({
      where: { id: team.id },
      create: { id: team.id, name: team.name, shortName: team.shortName },
      update: { name: team.name, shortName: team.shortName },
    });
    for (const [id, name, role] of team.players) {
      await prisma.player.upsert({
        where: { id },
        create: { id, name, teamId: team.id, battingOrder: team.players.findIndex((item) => item[0] === id) + 1, role },
        update: { name, teamId: team.id, battingOrder: team.players.findIndex((item) => item[0] === id) + 1, role },
      });
    }
  }

  const match = await prisma.match.upsert({
    where: { id: 'demo' },
    create: { id: 'demo', title: 'India vs Australia', format: 'T20', status: 'LIVE', currentCycle: 1, currentInnings: 1, currentSequence: 0, simulatorLeaseOwner: null, simulatorLeaseUntil: null, homeTeamId: 'india', awayTeamId: 'australia' },
    update: {},
  });
  let cycle = await prisma.matchCycle.findUnique({ where: { matchId_cycleNumber: { matchId: 'demo', cycleNumber: match.currentCycle } } });
  if (!cycle) cycle = await prisma.matchCycle.create({ data: { id: `demo-cycle-${match.currentCycle}`, matchId: 'demo', cycleNumber: match.currentCycle, status: 'IN_PROGRESS', tossWinnerTeamId: 'india', tossDecision: 'BAT' } });
  const existingInnings = await prisma.innings.findUnique({ where: { matchCycleId_inningsNumber: { matchCycleId: cycle.id, inningsNumber: match.currentInnings } } });
  if (!existingInnings) {
    const battingTeamId = match.currentInnings === 1 ? (cycle.tossDecision === 'BOWL' ? 'australia' : cycle.tossWinnerTeamId || 'india') : (cycle.tossDecision === 'BOWL' ? cycle.tossWinnerTeamId || 'india' : cycle.tossWinnerTeamId === 'australia' ? 'india' : 'australia');
    const bowlingTeamId = battingTeamId === 'india' ? 'australia' : 'india';
    await prisma.innings.create({ data: {
      id: `demo-cycle-${match.currentCycle}-innings-${match.currentInnings}`,
      matchCycleId: cycle.id, inningsNumber: match.currentInnings, battingTeamId, bowlingTeamId,
      simulatorState: createInitialEngineState(battingTeamId, bowlingTeamId, match.currentSequence),
    } });
  }
  return match;
}

import { economy, formatOvers, requiredRunRate, runRate, strikeRate } from './engine.js';

export function summarizeInnings(state) {
  const extrasTotal = Object.values(state.extras).reduce((sum, value) => sum + value, 0);
  const batting = Object.values(state.batters).map((player) => ({ ...player, strikeRate: strikeRate(player.runs, player.balls), status: player.dismissed ? player.dismissal : player.id === state.strikerId || player.id === state.nonStrikerId ? 'not out' : player.balls || player.runs ? 'retired not out' : 'yet to bat' }));
  const bowling = Object.values(state.bowlers).map((player) => ({ ...player, overs: formatOvers(player.legalBalls), economy: economy(player.runsConceded, player.legalBalls), maidens: player.maidens || 0 }));
  return { runs: state.score, wickets: state.wickets, legalBalls: state.legalBalls, overs: formatOvers(state.legalBalls), runRate: runRate(state.score, state.legalBalls), requiredRunRate: state.target == null ? null : requiredRunRate(state.target - state.score, 120 - state.legalBalls), target: state.target, runsRequired: state.target == null ? null : Math.max(0, state.target - state.score), ballsRemaining: Math.max(0, 120 - state.legalBalls), extras: { ...state.extras, total: extrasTotal }, batting, bowling, currentPartnership: state.currentPartnership, partnerships: state.partnerships, fallOfWickets: state.fallOfWickets, lastWicket: state.fallOfWickets.at(-1) || null, lastBalls: state.lastBalls, currentOver: state.currentOver, previousOverRuns: state.previousOverRuns, matchPhase: state.legalBalls < 36 ? 'POWERPLAY' : state.legalBalls < 90 ? 'MIDDLE' : 'DEATH', strikerId: state.strikerId, nonStrikerId: state.nonStrikerId, currentBowlerId: state.currentBowlerId };
}

export function maidenOvers(deliveries) {
  const grouped = new Map();
  for (const ball of deliveries) {
    if (!ball.isLegal) continue;
    const key = `${ball.bowlerId}:${ball.over}`;
    const row = grouped.get(key) || { bowlerId: ball.bowlerId, over: ball.over, legal: 0, conceded: 0 };
    row.legal += 1; row.conceded += Math.max(0, ball.totalRuns - (ball.byeRuns || 0) - (ball.legByeRuns || 0)); grouped.set(key, row);
  }
  return [...grouped.values()].filter((over) => over.legal === 6 && over.conceded === 0);
}

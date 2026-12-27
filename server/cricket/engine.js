export const MAX_LEGAL_BALLS = 120;
export const MAX_WICKETS = 10;
export const formatOvers = (balls) => `${Math.floor(Math.max(0, balls) / 6)}.${Math.max(0, balls) % 6}`;
export const runRate = (runs, balls) => balls ? runs * 6 / balls : 0;
export const requiredRunRate = (runsRequired, ballsRemaining) => ballsRemaining > 0 ? Math.max(0, runsRequired) * 6 / ballsRemaining : 0;
export const strikeRate = (runs, balls) => balls ? runs * 100 / balls : 0;
export const economy = (runs, balls) => balls ? runs * 6 / balls : 0;

export function createInningsState({ battingOrder, bowlingOrder, target = null, inningsNumber = 1, sequence = 0 }) {
  if (!Array.isArray(battingOrder) || battingOrder.length !== 11 || !Array.isArray(bowlingOrder) || bowlingOrder.length !== 11) throw new Error('An innings requires eleven batters and eleven bowlers.');
  return { inningsNumber, target, battingOrder: [...battingOrder], bowlingOrder: [...bowlingOrder], nextBatterIndex: 2,
    strikerId: battingOrder[0], nonStrikerId: battingOrder[1], currentBowlerId: null, previousBowlerId: null,
    score: 0, wickets: 0, legalBalls: 0, sequence, freeHit: false,
    extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0 },
    batters: Object.fromEntries(battingOrder.map((id) => [id, { id, runs: 0, balls: 0, fours: 0, sixes: 0, dismissed: false, dismissal: null }])),
    bowlers: Object.fromEntries(bowlingOrder.map((id) => [id, { id, legalBalls: 0, runsConceded: 0, wickets: 0, wides: 0, noBalls: 0, dots: 0, overRuns: 0, currentOverRuns: 0, maidens: 0 }])),
    partnerships: [], currentPartnership: { batterIds: [battingOrder[0], battingOrder[1]], runs: 0, balls: 0 }, fallOfWickets: [], lastBalls: [], currentOver: [], previousOver: [], previousOverRuns: 0, currentOverRuns: 0, complete: false };
}

const dismissalBowlerCredit = (kind) => ['BOWLED', 'CAUGHT', 'LBW', 'STUMPED'].includes(kind);
export function applyDelivery(state, event) {
  if (state.complete) throw new Error('Cannot score a delivery after innings completion.');
  const type = event.type || 'LEGAL';
  const isWide = type === 'WIDE'; const isNoBall = type === 'NO_BALL';
  const isLegal = !isWide && !isNoBall;
  const batRuns = event.batRuns || 0, wideRuns = isWide ? (event.wideRuns ?? 1) : 0;
  const noBallRuns = isNoBall ? (event.noBallRuns ?? 1) : 0;
  const byeRuns = event.byeRuns || 0, legByeRuns = event.legByeRuns || 0;
  const completedRuns = event.completedRuns ?? (batRuns <= 3 ? batRuns : 0);
  if (![batRuns, wideRuns, noBallRuns, byeRuns, legByeRuns, completedRuns].every((v) => Number.isInteger(v) && v >= 0)) throw new Error('Delivery runs must be non-negative integers.');
  if (isWide && (batRuns || noBallRuns || byeRuns || legByeRuns || wideRuns < 1)) throw new Error('Invalid wide combination.');
  if (isNoBall && (wideRuns || (byeRuns && legByeRuns) || (batRuns && (byeRuns || legByeRuns)))) throw new Error('Invalid no-ball combination.');
  if (!isWide && !isNoBall && wideRuns + noBallRuns) throw new Error('Penalty extras require an illegal delivery.');
  if (byeRuns && legByeRuns) throw new Error('A delivery cannot be both a bye and leg bye.');
  if ((byeRuns || legByeRuns) && batRuns) throw new Error('Byes and leg byes cannot be batter runs.');
  const wicketType = event.wicketType || null;
  if (wicketType && !['BOWLED', 'CAUGHT', 'LBW', 'RUN_OUT', 'STUMPED'].includes(wicketType)) throw new Error('Unsupported dismissal.');
  if (state.freeHit && wicketType && wicketType !== 'RUN_OUT') throw new Error('Only a run out is supported on a free hit.');
  if (isWide && wicketType && !['RUN_OUT', 'STUMPED'].includes(wicketType)) throw new Error('Invalid dismissal on a wide.');
  if (isNoBall && wicketType && wicketType !== 'RUN_OUT') throw new Error('Only a run out is supported on a no-ball.');
  const totalRuns = batRuns + wideRuns + noBallRuns + byeRuns + legByeRuns;
  const batterId = state.strikerId, bowlerId = event.bowlerId || state.currentBowlerId || state.bowlingOrder[0];
  const dismissedPlayerId = event.dismissedPlayerId || batterId;
  if (wicketType && ![state.strikerId, state.nonStrikerId].includes(dismissedPlayerId)) throw new Error('Dismissed player must be at the crease.');
  const next = structuredClone(state); const batter = next.batters[batterId]; const bowler = next.bowlers[bowlerId];
  if (!batter || !bowler) throw new Error('Delivery references an unknown player.');
  const legalBallNumber = state.legalBalls + (isLegal ? 1 : 0);
  const over = Math.floor(state.legalBalls / 6), ballNumber = state.legalBalls % 6 + 1;
  batter.runs += batRuns;
  if (!isWide) batter.balls += 1;
  if (batRuns === 4) batter.fours += 1;
  if (batRuns === 6) batter.sixes += 1;
  if (isLegal) bowler.legalBalls += 1;
  const conceded = totalRuns - byeRuns - legByeRuns;
  bowler.runsConceded += conceded; bowler.overRuns += conceded; bowler.currentOverRuns = (bowler.currentOverRuns || 0) + conceded;
  if (isWide) { bowler.wides += wideRuns; next.extras.wides += wideRuns; }
  if (isNoBall) { bowler.noBalls += noBallRuns; next.extras.noBalls += noBallRuns; }
  next.extras.byes += byeRuns; next.extras.legByes += legByeRuns;
  if (isLegal && conceded === 0) bowler.dots += 1;
  next.score += totalRuns; next.legalBalls = legalBallNumber; next.currentBowlerId = bowlerId;
  next.currentOverRuns += totalRuns; next.currentOver.push({ type, totalRuns, batRuns, wideRuns, noBallRuns, byeRuns, legByeRuns, completedRuns, wicketType, over, ballNumber });
  next.currentPartnership.runs += totalRuns; if (isLegal) next.currentPartnership.balls += 1;
  const oldFreeHit = state.freeHit;
  if (wicketType) {
    next.wickets += 1; next.batters[dismissedPlayerId].dismissed = true; next.batters[dismissedPlayerId].dismissal = wicketType;
    if (dismissalBowlerCredit(wicketType)) bowler.wickets += 1;
    next.fallOfWickets.push({ wicket: next.wickets, score: next.score, legalBalls: next.legalBalls, playerId: dismissedPlayerId, type: wicketType });
  }
  const running = (completedRuns % 2) === 1;
  if (running) [next.strikerId, next.nonStrikerId] = [next.nonStrikerId, next.strikerId];
  if (wicketType) {
    next.partnerships.push({ ...next.currentPartnership, endedAtWicket: next.wickets });
    const incoming = next.battingOrder[next.nextBatterIndex++];
    if (incoming && next.wickets < 10) {
      if (next.strikerId === dismissedPlayerId) next.strikerId = incoming; else next.nonStrikerId = incoming;
      next.currentPartnership = { batterIds: [next.strikerId, next.nonStrikerId], runs: 0, balls: 0 };
    } else next.currentPartnership = { batterIds: [], runs: 0, balls: 0 };
  }
  const overComplete = isLegal && legalBallNumber > 0 && legalBallNumber % 6 === 0;
  if (overComplete) {
    if ((bowler.currentOverRuns || 0) === 0) bowler.maidens = (bowler.maidens || 0) + 1;
    bowler.currentOverRuns = 0;
    [next.strikerId, next.nonStrikerId] = [next.nonStrikerId, next.strikerId];
    next.previousOverRuns = next.currentOverRuns; next.currentOverRuns = 0; next.previousOver = next.currentOver; next.currentOver = [];
    next.previousBowlerId = bowlerId;
  }
  next.freeHit = isNoBall || (oldFreeHit && !isLegal);
  next.complete = next.wickets >= MAX_WICKETS || next.legalBalls >= MAX_LEGAL_BALLS || (next.target != null && next.score >= next.target);
  const row = { seq: state.sequence + 1, over, ballNumber, batterId, nonStrikerId: state.nonStrikerId, bowlerId, batRuns, totalRuns, wideRuns, noBallRuns, byeRuns, legByeRuns, completedRuns, type, isLegal, wicketType, dismissedPlayerId: wicketType ? dismissedPlayerId : null, freeHitBefore: oldFreeHit, freeHitAfter: next.freeHit };
  next.sequence = row.seq; next.lastBalls.push(row); next.lastBalls = next.lastBalls.slice(-6);
  return { state: next, delivery: row, overComplete, inningsComplete: next.complete };
}

export function startNextOver(state, bowlerId) {
  const bowler = state.bowlers[bowlerId];
  if (!bowler || bowler.legalBalls >= 24 || state.previousBowlerId === bowlerId) throw new Error('Bowler allocation violates T20 limits.');
  return { ...state, currentBowlerId: bowlerId };
}

export function matchResult(firstRuns, secondRuns, secondWickets) {
  if (secondRuns === firstRuns) return { result: 'TIED', winnerTeamId: null, margin: null };
  if (secondRuns > firstRuns) return { result: 'WON_BY_WICKETS', winnerTeamId: 'chasing', margin: 10 - secondWickets };
  return { result: 'WON_BY_RUNS', winnerTeamId: 'defending', margin: firstRuns - secondRuns };
}

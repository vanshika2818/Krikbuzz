const phaseWeights = {
  powerplay: [23, 31, 14, 2, 14, 7, 5, 3, 1, 0],
  middle:    [30, 34, 15, 2, 10, 4, 4, 3, 1, 1],
  death:     [22, 28, 13, 2, 17, 11, 4, 2, 1, 4],
};
export function seededRandom(seed) {
  let value = seed >>> 0;
  return () => { value += 0x6D2B79F5; let t = value; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
export function generateOutcome({ legalBalls, target, score, wickets, freeHit = false, batterAbility = 1, batterAggression = 1, bowlerAbility = 1, random = Math.random }) {
  const over = Math.floor(legalBalls / 6); const phase = over < 6 ? 'powerplay' : over < 15 ? 'middle' : 'death';
  const weights = [...phaseWeights[phase]];
  const remaining = Math.max(1, 120 - legalBalls);
  if (target != null) {
    const needed = Math.max(0, target - score); const pressure = needed / remaining;
    weights[0] *= Math.max(.35, 1 - pressure * .15); weights[1] *= 1 + pressure * .14; weights[4] *= 1 + pressure * .18; weights[5] *= 1 + pressure * .22;
  }
  weights[4] *= Math.max(.65, Math.min(1.5, batterAbility)); weights[5] *= Math.max(.6, Math.min(1.7, batterAbility));
  weights[1] *= Math.max(.7, Math.min(1.3, batterAggression)); weights[4] *= Math.max(.7, Math.min(1.5, batterAggression)); weights[5] *= Math.max(.65, Math.min(1.7, batterAggression));
  weights[6] *= Math.max(.6, Math.min(1.8, bowlerAbility)) * Math.max(.55, 1 - Math.max(0, 6 - wickets) * .035);
  let n = random() * weights.reduce((a, b) => a + b, 0); let index = weights.findIndex((weight) => (n -= weight) < 0); if (index < 0) index = 0;
  const map = [
    { type: 'LEGAL', batRuns: 0 }, { type: 'LEGAL', batRuns: 1 }, { type: 'LEGAL', batRuns: 2 },
    { type: 'LEGAL', batRuns: 3 }, { type: 'LEGAL', batRuns: 4 }, { type: 'LEGAL', batRuns: 6 },
    { type: 'LEGAL', batRuns: 0, wicketType: 'CAUGHT' }, { type: 'WIDE', wideRuns: 1, completedRuns: random() < .12 ? 1 : 0 },
    { type: 'NO_BALL', noBallRuns: 1, completedRuns: random() < .22 ? 1 : 0 },
    { type: 'LEGAL', byeRuns: 1, completedRuns: 1 },
  ];
  const event = map[index]; if (event.wicketType && random() < .25) event.wicketType = 'BOWLED';
  if (freeHit && event.wicketType) event.wicketType = 'RUN_OUT';
  return { ...event, phase };
}
export const probabilityConfiguration = phaseWeights;

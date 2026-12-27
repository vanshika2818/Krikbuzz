export const PREDICTION_BUCKETS = Object.freeze(['0-5', '6-10', '11+']);

const toDatabaseBucket = new Map(PREDICTION_BUCKETS.map((label, index) => [label, ['RUNS_0_5', 'RUNS_6_10', 'RUNS_11_PLUS'][index]]));
const fromDatabaseBucket = new Map([...toDatabaseBucket].map(([label, value]) => [value, label]));

export function normalizePredictionBucket(value) {
  if (Number.isInteger(value) && value >= 0 && value < PREDICTION_BUCKETS.length) return [...toDatabaseBucket.values()][value];
  return toDatabaseBucket.get(value) || null;
}

export function displayPredictionBucket(value) {
  return fromDatabaseBucket.get(value) || null;
}

export function predictionAwardPoints(bucket, actualRuns) {
  const value = typeof bucket === 'number' ? PREDICTION_BUCKETS[bucket] : displayPredictionBucket(bucket) || bucket;
  if (!PREDICTION_BUCKETS.includes(value) || !Number.isInteger(actualRuns) || actualRuns < 0) return 0;
  const index = PREDICTION_BUCKETS.indexOf(value);
  const actualIndex = actualRuns <= 5 ? 0 : actualRuns <= 10 ? 1 : 2;
  return index === actualIndex ? 10 : Math.abs(index - actualIndex) === 1 ? 3 : 0;
}

export function nextEligibleOver(legalBalls, currentOverStarted) {
  const overIndex = Math.floor(Math.max(0, legalBalls) / 6);
  return overIndex + (currentOverStarted ? 2 : 1);
}


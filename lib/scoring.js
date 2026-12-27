const RUN_BUCKETS = ['0-5', '6-10', '11+'];
const MAX_OVERS_PER_INNINGS = 50;
const MAX_LEGAL_BALLS_PER_INNINGS = MAX_OVERS_PER_INNINGS * 6;
const MAX_WICKETS_PER_INNINGS = 10;

function bucketForRuns(runs) {
  if (!Number.isInteger(runs) || runs < 0) {
    throw new TypeError('runs must be a non-negative integer');
  }
  if (runs <= 5) return RUN_BUCKETS[0];
  if (runs <= 10) return RUN_BUCKETS[1];
  return RUN_BUCKETS[2];
}

function pointsForPrediction(predictedBucket, runs) {
  const actualBucket = bucketForRuns(runs);
  const predictedIndex = RUN_BUCKETS.indexOf(predictedBucket);
  const actualIndex = RUN_BUCKETS.indexOf(actualBucket);
  if (predictedIndex < 0) {
    throw new TypeError('prediction bucket is invalid');
  }
  if (predictedIndex === actualIndex) return 10;
  return Math.abs(predictedIndex - actualIndex) === 1 ? 3 : 0;
}

function summarizeInnings(balls) {
  const runs = balls.reduce((total, ball) => total + ball.runs, 0);
  const wickets = balls.reduce((total, ball) => total + ball.wickets, 0);
  const legalBalls = balls.filter((ball) => ball.extra_type === 'none').length;
  const overs = `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
  const runRate = legalBalls ? (runs * 6) / legalBalls : 0;
  return { runs, wickets, legalBalls, overs, runRate: Number(runRate.toFixed(2)) };
}

function isInningsComplete(summary) {
  return summary.legalBalls >= MAX_LEGAL_BALLS_PER_INNINGS ||
    summary.wickets >= MAX_WICKETS_PER_INNINGS;
}

function getMatchProgress(balls, currentCycle = null) {
  const activeCycle = currentCycle ?? balls.reduce(
    (latest, ball) => Math.max(latest, ball.cycle || 1),
    1
  );
  const cycleBalls = balls.filter((ball) => (ball.cycle || 1) === activeCycle);
  const innings = [1, 2].map((inningsNumber) => ({
    innings: inningsNumber,
    ...summarizeInnings(cycleBalls.filter((ball) => ball.innings === inningsNumber))
  }));
  const firstInningsComplete = isInningsComplete(innings[0]);
  const secondInningsComplete = isInningsComplete(innings[1]);
  const matchComplete = firstInningsComplete && secondInningsComplete;
  const currentInnings = firstInningsComplete ? 2 : 1;
  const currentOver = cycleBalls.reduce(
    (latest, ball) => ball.innings === currentInnings ?
      Math.max(latest, ball.over_number + 1) : latest,
    0
  );
  const nextOver = matchComplete || currentOver >= MAX_OVERS_PER_INNINGS ?
    null : currentOver + 1;

  return { cycle: activeCycle, innings, currentInnings, currentOver, nextOver, matchComplete };
}

module.exports = {
  RUN_BUCKETS,
  MAX_OVERS_PER_INNINGS,
  MAX_LEGAL_BALLS_PER_INNINGS,
  MAX_WICKETS_PER_INNINGS,
  bucketForRuns,
  pointsForPrediction,
  summarizeInnings,
  isInningsComplete,
  getMatchProgress
};

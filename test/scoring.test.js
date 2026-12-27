const test = require('node:test');
const assert = require('node:assert/strict');
const {
  bucketForRuns,
  summarizeInnings,
  getMatchProgress,
  isInningsComplete
} = require('../lib/scoring');

test('run buckets include both boundary values', () => {
  assert.equal(bucketForRuns(0), '0-5');
  assert.equal(bucketForRuns(5), '0-5');
  assert.equal(bucketForRuns(6), '6-10');
  assert.equal(bucketForRuns(10), '6-10');
  assert.equal(bucketForRuns(11), '11+');
});

test('innings summary excludes wides and no-balls from legal overs', () => {
  const summary = summarizeInnings([
    { runs: 1, wickets: 0, extra_type: 'none' },
    { runs: 1, wickets: 0, extra_type: 'wide' },
    { runs: 4, wickets: 0, extra_type: 'none' },
    { runs: 1, wickets: 1, extra_type: 'no_ball' },
    { runs: 0, wickets: 0, extra_type: 'none' }
  ]);
  assert.deepEqual(summary, {
    runs: 7,
    wickets: 1,
    legalBalls: 3,
    overs: '0.3',
    runRate: 14
  });
});

test('match progress switches innings after 50 overs and completes after two innings', () => {
  const inningsBalls = (innings) => Array.from({ length: 300 }, (_, index) => ({
    innings,
    over_number: Math.floor(index / 6),
    ball_number: (index % 6) + 1,
    runs: 0,
    wickets: 0,
    extra_type: 'none'
  }));
  const firstInnings = inningsBalls(1);
  const breakProgress = getMatchProgress(firstInnings);
  assert.equal(breakProgress.currentInnings, 2);
  assert.equal(breakProgress.nextOver, 1);
  assert.equal(breakProgress.matchComplete, false);

  const fullMatch = getMatchProgress([...firstInnings, ...inningsBalls(2)]);
  assert.equal(fullMatch.currentInnings, 2);
  assert.equal(fullMatch.nextOver, null);
  assert.equal(fullMatch.matchComplete, true);
});

test('ten wickets can end an innings before 50 overs', () => {
  const balls = Array.from({ length: 10 }, (_, index) => ({
    innings: 1,
    over_number: 0,
    ball_number: index + 1,
    runs: 0,
    wickets: 1,
    extra_type: 'none'
  }));
  assert.equal(isInningsComplete(summarizeInnings(balls)), true);
  assert.equal(getMatchProgress(balls).currentInnings, 2);
});

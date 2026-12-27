const test = require('node:test');
const assert = require('node:assert/strict');
const { pointsForPrediction } = require('../lib/scoring');

test('prediction scoring awards 10 for an exact bucket', () => {
  assert.equal(pointsForPrediction('0-5', 5), 10);
  assert.equal(pointsForPrediction('6-10', 10), 10);
  assert.equal(pointsForPrediction('11+', 17), 10);
});

test('prediction scoring awards 3 for an adjacent bucket and zero otherwise', () => {
  assert.equal(pointsForPrediction('0-5', 8), 3);
  assert.equal(pointsForPrediction('6-10', 3), 3);
  assert.equal(pointsForPrediction('0-5', 14), 0);
});

test('prediction scoring rejects invalid buckets and run totals', () => {
  assert.throws(() => pointsForPrediction('5-10', 6), TypeError);
  assert.throws(() => pointsForPrediction('0-5', -1), TypeError);
});

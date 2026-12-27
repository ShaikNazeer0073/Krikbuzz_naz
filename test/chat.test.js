const test = require('node:test');
const assert = require('node:assert/strict');
const { reserveChatSlot, releaseChatSlot } = require('../server');

test('chat rate limit reserves at most five message slots per user', () => {
  const userId = `rate-test-${Date.now()}`;
  const reservations = Array.from({ length: 5 }, () => reserveChatSlot(userId));
  assert.ok(reservations.every(Boolean));
  assert.equal(reserveChatSlot(userId), null);

  releaseChatSlot(userId, reservations[0]);
  assert.ok(reserveChatSlot(userId));
});

test('failed chat moderation can release its pending rate-limit slot', () => {
  const userId = `release-test-${Date.now()}`;
  const reservation = reserveChatSlot(userId);
  assert.ok(reservation);
  releaseChatSlot(userId, reservation);
  assert.ok(reserveChatSlot(userId));
});

const { MongoClient, ObjectId } = require('mongodb');
const { pointsForPrediction, getMatchProgress } = require('../lib/scoring');

let client;
let database;
let matches;
let balls;
let counters;
let users;
let sessions;
let overStates;
let chatMessages;

async function connect(uri) {
  if (!uri) {
    throw new Error('MONGODB_URI is required. Set it in .env locally or in your Vercel project Environment Variables.');
  }

  if (client && database) {
    try {
      await database.command({ ping: 1 });
      return;
    } catch {
      await close().catch(() => {});
    }
  }

  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  database = client.db();
  matches = database.collection('matches');
  balls = database.collection('balls');
  counters = database.collection('counters');
  users = database.collection('users');
  sessions = database.collection('sessions');
  overStates = database.collection('over_states');
  chatMessages = database.collection('chat_messages');

  await Promise.all([
    matches.createIndex({ created_at: 1, _id: 1 }),
    balls.createIndex({ seq: 1 }, { unique: true }),
    balls.createIndex({ match_id: 1, seq: 1 }),
    balls.createIndex({ match_id: 1, innings: 1, over_number: 1 }),
    users.createIndex({ email: 1 }, { unique: true }),
    sessions.createIndex({ token_hash: 1 }, { unique: true }),
    sessions.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }),
    chatMessages.createIndex({ match_id: 1, created_at: -1 })
  ]);
}

async function initializeDemoMatch(id, name) {
  await matches.updateOne(
    { _id: id },
    { $setOnInsert: { name, status: 'live', cycle: 1, created_at: new Date() } },
    { upsert: true }
  );

  const latestBall = await balls.find().sort({ seq: -1 }).limit(1).next();
  await counters.updateOne(
    { _id: 'ball_seq' },
    { $max: { value: latestBall?.seq ?? 0 } },
    { upsert: true }
  );

  const matchDoc = await matches.findOne({ _id: id }, { projection: { cycle: 1 } });
  const activeCycle = Math.max(matchDoc?.cycle || 1, latestBall?.cycle || 1);
  if (matchDoc?.cycle !== activeCycle) {
    await matches.updateOne({ _id: id }, { $set: { cycle: activeCycle } });
  }

  const existingOvers = await balls.aggregate([
    { $match: { match_id: id } },
    {
      $group: {
        _id: {
          cycle: { $ifNull: ['$cycle', 1] },
          innings: '$innings',
          over_number: '$over_number'
        }
      }
    }
  ]).toArray();
  for (const { _id } of existingOvers) {
    await markOverStarted(id, _id.innings, _id.over_number + 1, _id.cycle);
  }
}

async function getMatchCycle(matchId) {
  const doc = await matches.findOne({ _id: matchId }, { projection: { cycle: 1 } });
  return doc?.cycle || 1;
}

async function startNextMatchCycle(matchId, currentCycle) {
  const nextCycle = currentCycle + 1;
  await matches.updateOne(
    { _id: matchId, cycle: currentCycle },
    { $set: { cycle: nextCycle, status: 'live', updated_at: new Date() } }
  );
  return getMatchCycle(matchId);
}

async function tryAcquireBallSlot(matchId, intervalMs) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - intervalMs);
  const result = await matches.findOneAndUpdate(
    {
      _id: matchId,
      $or: [
        { last_ball_at: { $lte: cutoff } },
        { last_ball_at: { $exists: false } }
      ]
    },
    { $set: { last_ball_at: now } },
    { returnDocument: 'after' }
  );
  return Boolean(result);
}

async function touchLastBallAt(matchId) {
  await matches.updateOne(
    { _id: matchId },
    { $set: { last_ball_at: new Date() } }
  );
}

async function ping() {
  await database.command({ ping: 1 });
}

async function getMatches() {
  const documents = await matches.find().sort({ created_at: 1, _id: 1 }).toArray();
  return Promise.all(documents.map(async ({ _id, name }) => {
    const scoreboard = await getScoreboard(_id);
    return {
      id: _id,
      name,
      status: scoreboard.matchComplete ? 'completed' : 'live',
      ...scoreboard
    };
  }));
}

async function getScoreboard(matchId) {
  const cycle = await getMatchCycle(matchId);
  const matchBalls = await balls.find(
    { match_id: matchId },
    { projection: { _id: 0, cycle: 1, innings: 1, over_number: 1, runs: 1, wickets: 1, extra_type: 1 } }
  ).sort({ seq: 1 }).toArray();
  return getMatchProgress(matchBalls, cycle);
}

async function setMatchStatus(matchId, status) {
  await matches.updateOne({ _id: matchId }, { $set: { status } });
}

async function getBalls(matchId, since) {
  return balls.find(
    { match_id: matchId, seq: { $gt: since } },
    { projection: { _id: 0 } }
  ).sort({ seq: 1 }).toArray();
}

async function insertBall(ball) {
  const counter = await counters.findOneAndUpdate(
    { _id: 'ball_seq' },
    { $inc: { value: 1 } },
    { returnDocument: 'after' }
  );
  const savedBall = {
    ...ball,
    seq: counter.value,
    match_id: ball.match_id || 'demo',
    cycle: ball.cycle || 1,
    commentary: ball.commentary || '',
    created_at: new Date()
  };
  await balls.insertOne(savedBall);
  return savedBall;
}

async function updateCommentary(seq, commentary) {
  await balls.updateOne({ seq }, { $set: { commentary } });
}

async function markOverStarted(matchId, innings, over, cycle = 1) {
  await overStates.updateOne(
    { _id: overStateId(matchId, innings, over, cycle) },
    {
      $set: { started: true },
      $setOnInsert: {
        match_id: matchId,
        cycle,
        innings,
        over,
        predictions: [],
        created_at: new Date()
      }
    },
    { upsert: true }
  );
}

async function cancelUnstartedOver(matchId, innings, over, cycle = 1) {
  await overStates.updateOne(
    { _id: overStateId(matchId, innings, over, cycle), started: { $ne: true } },
    { $set: { started: true, cancelled: true } }
  );
}

async function submitPrediction({ matchId, innings, over, userId, bucket, cycle = 1 }) {
  const prediction = { user_id: userId, bucket, created_at: new Date(), points: 0 };
  const stateId = overStateId(matchId, innings, over, cycle);
  try {
    const result = await overStates.findOneAndUpdate(
      {
        _id: stateId,
        started: { $ne: true },
        predictions: { $not: { $elemMatch: { user_id: userId } } }
      },
      {
        $setOnInsert: {
          match_id: matchId,
          cycle,
          innings,
          over,
          started: false
        },
        $push: { predictions: prediction }
      },
      { upsert: true, returnDocument: 'after' }
    );
    if (result) {
      return { prediction: publicPrediction(result.predictions.at(-1), innings, over, cycle) };
    }
  } catch (error) {
    if (error.code !== 11000) throw error;
  }

  const state = await overStates.findOne({ _id: stateId });
  if (state?.predictions?.some((entry) => entry.user_id === userId)) {
    return { error: 'You already predicted for this over.', code: 'duplicate' };
  }
  return { error: 'Predictions are locked because this over has started.', code: 'locked' };
}

function publicPrediction(prediction, innings, over, cycle = 1) {
  return {
    cycle,
    innings,
    over,
    bucket: prediction.bucket,
    created_at: prediction.created_at,
    points: prediction.points
  };
}

function overStateId(matchId, innings, over, cycle = 1) {
  return cycle > 1 ? `${matchId}:${cycle}:${innings}:${over}` : `${matchId}:${innings}:${over}`;
}

async function settleOver(matchId, innings, over, cycle = 1) {
  const stateId = overStateId(matchId, innings, over, cycle);
  const state = await overStates.findOne({ _id: stateId, settled: { $ne: true } });
  if (!state) return false;

  const cycleFilter = cycle > 1
    ? { cycle }
    : { $or: [{ cycle: 1 }, { cycle: { $exists: false } }] };
  const deliveries = await balls.find(
    { match_id: matchId, innings, over_number: over - 1, ...cycleFilter },
    { projection: { runs: 1 } }
  ).toArray();
  const runs = deliveries.reduce((total, delivery) => total + delivery.runs, 0);
  const predictions = (state.predictions || []).map((prediction) => ({
    ...prediction,
    actual_runs: runs,
    points: pointsForPrediction(prediction.bucket, runs)
  }));
  await overStates.updateOne(
    { _id: stateId, settled: { $ne: true } },
    { $set: { settled: true, actual_runs: runs, predictions } }
  );
  return true;
}

async function getLeaderboard(matchId) {
  const states = await overStates.find(
    { match_id: matchId, cancelled: { $ne: true } },
    { projection: { predictions: 1 } }
  ).toArray();
  const totals = new Map();
  for (const state of states) {
    for (const prediction of state.predictions || []) {
      const current = totals.get(prediction.user_id) || {
        points: 0,
        predictions: 0,
        settled: 0
      };
      current.predictions += 1;
      if (Number.isInteger(prediction.points)) current.points += prediction.points;
      if (Number.isInteger(prediction.actual_runs)) current.settled += 1;
      totals.set(prediction.user_id, current);
    }
  }

  const userIds = [...totals.keys()]
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id));
  const people = userIds.length
    ? await users.find({ _id: { $in: userIds } }, { projection: { name: 1 } }).toArray()
    : [];
  const names = new Map(people.map((person) => [String(person._id), person.name]));
  return [...totals].map(([userId, score]) => ({
    userId,
    name: names.get(userId) || 'Fan',
    ...score
  })).sort((left, right) => right.points - left.points || right.settled - left.settled);
}

async function findUserByEmail(email) {
  return users.findOne({ email });
}

async function findUserById(id) {
  if (!ObjectId.isValid(id)) return null;
  return users.findOne({ _id: new ObjectId(id) });
}

async function createUser({ email, name, passwordHash, role = 'fan' }) {
  const now = new Date();
  const result = await users.insertOne({
    email,
    name,
    password_hash: passwordHash,
    role,
    created_at: now,
    updated_at: now
  });
  return users.findOne({ _id: result.insertedId });
}

async function provisionAdmin({ email, name, passwordHash }) {
  await users.updateOne(
    { email },
    {
      $set: { name, password_hash: passwordHash, role: 'admin', updated_at: new Date() },
      $setOnInsert: { created_at: new Date() }
    },
    { upsert: true }
  );
  return findUserByEmail(email);
}

async function demoteOtherAdmins(email) {
  const filter = { role: 'admin' };
  if (email) filter.email = { $ne: email };
  await users.updateMany(filter, { $set: { role: 'fan' } });
}

async function createSession(userId, tokenHash, expiresAt) {
  await sessions.insertOne({
    user_id: new ObjectId(userId),
    token_hash: tokenHash,
    expires_at: expiresAt,
    created_at: new Date()
  });
}

async function findSessionUser(tokenHash) {
  const session = await sessions.findOne({
    token_hash: tokenHash,
    expires_at: { $gt: new Date() }
  });
  return session ? findUserById(String(session.user_id)) : null;
}

async function createChatMessage({ matchId, userId, name, text }) {
  const document = {
    match_id: matchId,
    user_id: userId,
    name,
    text,
    created_at: new Date()
  };
  const result = await chatMessages.insertOne(document);
  return { id: String(result.insertedId), ...document };
}

async function getChatMessages(matchId, limit = 50) {
  const documents = await chatMessages.find({ match_id: matchId })
    .sort({ created_at: -1, _id: -1 })
    .limit(limit)
    .toArray();
  return documents.reverse().map(({ _id, match_id, user_id, name, text, created_at }) => ({
    id: String(_id),
    match_id,
    user_id,
    name,
    text,
    created_at
  }));
}

async function getChatMessagesSince(matchId, afterDate, limit = 50) {
  const filter = { match_id: matchId };
  if (afterDate instanceof Date) filter.created_at = { $gte: afterDate };
  const documents = await chatMessages.find(filter)
    .sort({ created_at: 1, _id: 1 })
    .limit(limit)
    .toArray();
  return documents.map(({ _id, match_id, user_id, name, text, created_at }) => ({
    id: String(_id),
    match_id,
    user_id,
    name,
    text,
    created_at
  }));
}

async function close() {
  if (client) {
    await client.close();
    client = undefined;
    database = undefined;
  }
}

module.exports = {
  connect,
  initializeDemoMatch,
  getMatchCycle,
  startNextMatchCycle,
  tryAcquireBallSlot,
  touchLastBallAt,
  ping,
  getMatches,
  getScoreboard,
  setMatchStatus,
  getBalls,
  insertBall,
  updateCommentary,
  markOverStarted,
  cancelUnstartedOver,
  settleOver,
  submitPrediction,
  getLeaderboard,
  findUserByEmail,
  findUserById,
  createUser,
  provisionAdmin,
  demoteOtherAdmins,
  createSession,
  findSessionUser,
  createChatMessage,
  getChatMessages,
  getChatMessagesSince,
  close
};

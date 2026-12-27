require('dotenv').config();

const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const bcrypt = require('bcryptjs');
const { WebSocketServer, WebSocket } = require('ws');
const database = require('./db/mongo');
const {
  commentaryTemplate,
  generateCommentary,
  moderateChat,
  classifyQuestion
} = require('./lib/gemini');
const {
  RUN_BUCKETS,
  MAX_LEGAL_BALLS_PER_INNINGS,
  MAX_WICKETS_PER_INNINGS,
  getMatchProgress
} = require('./lib/scoring');

const DEMO_MATCH_ID = 'demo';
const BALL_INTERVAL_MS = Number(process.env.BALL_INTERVAL_MS || 2500);
const IS_VERCEL = Boolean(process.env.VERCEL);
const IS_STANDALONE = require.main === module;
const SESSION_DAYS = 30;
const CHAT_WINDOW_MS = 10_000;
const CHAT_MAX_MESSAGES = 5;
const DEMO_OUTCOMES = [
  { runs: 0 },
  { runs: 1 },
  { runs: 4 },
  { runs: 0 },
  { runs: 2 },
  { runs: 1 },
  { runs: 1, extra_type: 'wide' },
  { runs: 0 },
  { runs: 6 },
  { runs: 0, wickets: 1 },
  { runs: 1, extra_type: 'no_ball' },
  { runs: 2 }
];

const app = express();
const server = http.createServer(app);
const webSocketServer = new WebSocketServer({ noServer: true });
const subscribers = new Map();
const chatAttempts = new Map();

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.CORS_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '16kb' }));

app.get('/api/health', asyncRoute(async (_req, res) => {
  try {
    await ensureReady();
    await database.ping();
    res.json({ status: 'ok' });
  } catch (error) {
    console.error('Health check failed:', error.message);
    const reason = !process.env.MONGODB_URI
      ? 'MONGODB_URI is not configured.'
      : 'MongoDB is unavailable.';
    throw httpError(503, reason);
  }
}));

app.use('/api', asyncRoute(async (_req, _res, next) => {
  try {
    await ensureReady();
    next();
  } catch (error) {
    console.error('App initialization failed:', error.message);
    const reason = !process.env.MONGODB_URI
      ? 'MONGODB_URI is not configured on the server.'
      : 'Database is currently unavailable.';
    throw httpError(503, reason);
  }
}));

app.post('/api/auth/signup', asyncRoute(async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  validateCredentials({ name, email, password });

  if (process.env.ADMIN_EMAIL && email === normalizeEmail(process.env.ADMIN_EMAIL)) {
    throw httpError(409, 'This address is reserved for the configured admin account.');
  }

  const passwordHash = await bcrypt.hash(password, 12);
  let user;
  try {
    user = await database.createUser({ email, name, passwordHash });
  } catch (error) {
    if (error.code === 11000) throw httpError(409, 'An account with this email already exists.');
    throw error;
  }

  res.status(201).json(await createLoginResponse(user));
}));

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  if (!email || typeof password !== 'string') {
    throw httpError(400, 'Email and password are required.');
  }

  const user = await database.findUserByEmail(email);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    throw httpError(401, 'Email or password is incorrect.');
  }
  res.json(await createLoginResponse(user));
}));

app.get('/api/auth/me', authenticate, asyncRoute(async (req, res) => {
  res.json({ user: publicUser(req.user) });
}));

app.get('/api/matches', asyncRoute(async (_req, res) => {
  await maybeAdvanceDemoBall();
  res.json(await database.getMatches());
}));

app.get('/api/matches/:id/balls', asyncRoute(async (req, res) => {
  assertDemoMatch(req.params.id);
  const since = req.query.since ?? '0';
  const sinceNumber = Number(since);
  if (!/^\d+$/.test(String(since)) || !Number.isSafeInteger(sinceNumber)) {
    throw httpError(400, 'since must be a non-negative integer.');
  }
  await maybeAdvanceDemoBall();
  res.json({ balls: await database.getBalls(req.params.id, sinceNumber) });
}));

app.post('/api/matches/:id/predictions', authenticate, requireFan, asyncRoute(async (req, res) => {
  assertDemoMatch(req.params.id);
  const { innings, over, bucket } = req.body || {};
  if (!Number.isInteger(innings) || innings < 1 || innings > 2 ||
      !Number.isInteger(over) || over < 1 || !RUN_BUCKETS.includes(bucket)) {
    throw httpError(400, 'Use innings 1 or 2, a positive over number, and one of 0-5, 6-10, or 11+.');
  }

  const scoreboard = await database.getScoreboard(req.params.id);
  if (scoreboard.matchComplete || scoreboard.nextOver === null) {
    throw httpError(409, 'Predictions are closed for this innings.');
  }
  if (innings !== scoreboard.currentInnings) {
    throw httpError(409, `Predictions are open for innings ${scoreboard.currentInnings}.`);
  }
  if (over !== scoreboard.nextOver) {
    throw httpError(409, `Predictions are only open for over ${scoreboard.nextOver}.`);
  }

  const result = await database.submitPrediction({
    matchId: req.params.id,
    cycle: scoreboard.cycle,
    innings,
    over,
    userId: String(req.user._id),
    bucket
  });
  if (result.error) {
    throw httpError(409, result.error);
  }
  res.status(201).json({ prediction: result.prediction });
}));

app.get('/api/matches/:id/leaderboard', asyncRoute(async (req, res) => {
  assertDemoMatch(req.params.id);
  res.json({ leaderboard: await database.getLeaderboard(req.params.id) });
}));

app.get('/api/matches/:id/chat', asyncRoute(async (req, res) => {
  assertDemoMatch(req.params.id);
  res.json({ messages: await database.getChatMessages(req.params.id) });
}));

app.post('/api/matches/:id/chat', authenticate, asyncRoute(async (req, res) => {
  assertDemoMatch(req.params.id);
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 280) {
    throw httpError(400, 'Chat messages must contain 1 to 280 characters.');
  }
  const userId = String(req.user._id);
  const reservation = reserveChatSlot(userId);
  if (!reservation) {
    throw httpError(429, 'You can send at most 5 messages every 10 seconds.');
  }
  try {
    if (await moderateChat(text)) {
      throw httpError(422, 'That message was blocked by the abuse filter.');
    }

    acceptChatSlot(reservation);
    const message = await database.createChatMessage({
      matchId: req.params.id,
      userId,
      name: req.user.name,
      text
    });
    lastSyncedChatAt = message.created_at;
    publishedChatIds.add(message.id);
    if (publishedChatIds.size > 200) {
      const oldest = publishedChatIds.values().next().value;
      publishedChatIds.delete(oldest);
    }
    publishEvent({ type: 'chat', message });
    res.status(201).json({ message });
  } catch (error) {
    releaseChatSlot(userId, reservation);
    throw error;
  }
}));

app.post('/api/matches/:id/ask', asyncRoute(async (req, res) => {
  assertDemoMatch(req.params.id);
  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  if (!question || question.length > 500) {
    throw httpError(400, 'Question must contain 1 to 500 characters.');
  }
  const balls = await database.getBalls(req.params.id, 0);
  if (!balls.length) {
    return res.json({ answer: "I can't answer that from the match data yet." });
  }

  const intent = await classifyQuestion(question);
  const activeCycle = await database.getMatchCycle(req.params.id);
  const progress = getMatchProgress(balls, activeCycle);
  const cycleBalls = balls.filter((ball) => (ball.cycle || 1) === activeCycle);
  const inningsBalls = cycleBalls.filter((ball) => ball.innings === progress.currentInnings);
  const summary = progress.innings[progress.currentInnings - 1];
  const latest = cycleBalls[cycleBalls.length - 1] || balls[balls.length - 1];
  const fours = inningsBalls.filter((ball) => ball.extra_type === 'none' && ball.runs === 4).length;
  const sixes = inningsBalls.filter((ball) => ball.extra_type === 'none' && ball.runs === 6).length;
  const dotBalls = inningsBalls.filter((ball) => ball.extra_type === 'none' && ball.runs === 0 && ball.wickets === 0).length;
  const wides = inningsBalls.filter((ball) => ball.extra_type === 'wide').length;
  const noBalls = inningsBalls.filter((ball) => ball.extra_type === 'no_ball').length;
  const extras = inningsBalls
    .filter((ball) => ball.extra_type !== 'none')
    .reduce((total, ball) => total + ball.runs, 0);

  const answers = {
    score: `Innings ${progress.currentInnings} is ${summary.runs}/${summary.wickets} in ${summary.overs} overs.`,
    overs: `Innings ${progress.currentInnings} has bowled ${summary.overs} overs.`,
    run_rate: `The run rate is ${summary.runRate.toFixed(2)} runs per over.`,
    wickets: `${summary.wickets} wicket${summary.wickets === 1 ? '' : 's'} have fallen in innings ${progress.currentInnings}.`,
    last_ball: latest ? describeBall(latest) : null,
    recent: `The last ${Math.min(6, cycleBalls.length)} deliveries, oldest first, added ${cycleBalls.slice(-6).map((ball) => ball.runs).join(', ')} runs.`,
    fours: `There ${fours === 1 ? 'has been' : 'have been'} ${fours} four${fours === 1 ? '' : 's'} in innings ${progress.currentInnings}.`,
    sixes: `There ${sixes === 1 ? 'has been' : 'have been'} ${sixes} six${sixes === 1 ? '' : 'es'} in innings ${progress.currentInnings}.`,
    dot_balls: `There ${dotBalls === 1 ? 'has been' : 'have been'} ${dotBalls} dot ball${dotBalls === 1 ? '' : 's'} in innings ${progress.currentInnings}.`,
    wides: `There ${wides === 1 ? 'has been' : 'have been'} ${wides} wide${wides === 1 ? '' : 's'} in innings ${progress.currentInnings}.`,
    no_balls: `There ${noBalls === 1 ? 'has been' : 'have been'} ${noBalls} no-ball${noBalls === 1 ? '' : 's'} in innings ${progress.currentInnings}.`,
    extras: `Extras total ${extras} run${extras === 1 ? '' : 's'} in innings ${progress.currentInnings} (${wides} wide${wides === 1 ? '' : 's'}, ${noBalls} no-ball${noBalls === 1 ? '' : 's'}).`,
    innings_summary: progress.innings.map((inn) =>
      `Innings ${inn.innings}: ${inn.runs}/${inn.wickets} in ${inn.overs} overs (RR ${inn.runRate.toFixed(2)})`
    ).join('. ') + '.'
  };
  if (intent === 'highest_over') {
    const overTotals = new Map();
    for (const ball of inningsBalls) {
      const overNum = ball.over_number + 1;
      overTotals.set(overNum, (overTotals.get(overNum) || 0) + ball.runs);
    }
    if (overTotals.size) {
      const [bestOver, bestRuns] = [...overTotals.entries()].sort((a, b) => b[1] - a[1])[0];
      answers.highest_over = `The highest-scoring over in innings ${progress.currentInnings} is over ${bestOver} with ${bestRuns} run${bestRuns === 1 ? '' : 's'}.`;
    }
  }
  if (intent === 'over_runs') {
    const requestedOver = question.toLowerCase().match(/\bover\s*(\d+)\b/);
    if (requestedOver) {
      const overNumber = Number(requestedOver[1]);
      const overBalls = inningsBalls.filter((ball) => ball.over_number + 1 === overNumber);
      if (overBalls.length) {
        const overRuns = overBalls.reduce((total, ball) => total + ball.runs, 0);
        answers.over_runs = `Over ${overNumber} has ${overRuns} recorded run${overRuns === 1 ? '' : 's'}.`;
      }
    }
  }
  res.json({ answer: answers[intent] || "I can't answer that from the match data." });
}));

app.post('/api/matches/:id/simulate', authenticate, requireAdmin, asyncRoute(async (req, res) => {
  assertDemoMatch(req.params.id);
  res.status(201).json({ ball: await insertDemoBall() });
}));

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

app.use((error, _req, res, _next) => {
  const status = Number.isInteger(error.statusCode) ? error.statusCode :
    Number.isInteger(error.status) ? error.status : 500;
  if (status >= 500) console.error('Request failed:', error.message);
  const message = error.type === 'entity.parse.failed' ?
    'Request body must be valid JSON.' :
    status === 500 ? 'Internal server error.' : error.message;
  res.status(status).json({ error: message });
});

server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, 'http://localhost');
  const since = url.searchParams.get('since') ?? '0';
  const sinceNumber = Number(since);
  if (url.pathname !== '/ws' ||
      url.searchParams.get('matchId') !== DEMO_MATCH_ID ||
      !/^\d+$/.test(since) ||
      !Number.isSafeInteger(sinceNumber)) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  ensureReady().then(() => {
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      webSocketServer.emit('connection', webSocket, sinceNumber);
    });
  }).catch((error) => {
    console.error('WebSocket upgrade failed:', error.message);
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    socket.destroy();
  });
});

webSocketServer.on('connection', (webSocket, since) => {
  const state = { lastSent: since, replaying: true, pending: [] };
  subscribers.set(webSocket, state);
  scheduleNextBall();

  webSocket.on('close', () => subscribers.delete(webSocket));
  webSocket.on('error', (error) => {
    console.error('WebSocket error:', error.message);
    subscribers.delete(webSocket);
  });

  maybeAdvanceDemoBall()
    .then(() => replayBalls(webSocket, state))
    .catch((error) => {
      console.error('Could not replay demo match balls:', error.message);
      webSocket.close(1011, 'Unable to load ball history');
    });
});

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function validateCredentials({ name, email, password }) {
  if (!name || name.length > 80) throw httpError(400, 'Name must contain 1 to 80 characters.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw httpError(400, 'Enter a valid email address.');
  }
  if (typeof password !== 'string' ||
      Buffer.byteLength(password, 'utf8') < 8 ||
      Buffer.byteLength(password, 'utf8') > 72) {
    throw httpError(400, 'Password must be 8 to 72 bytes long.');
  }
}

function publicUser(user) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role
  };
}

async function createLoginResponse(user) {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await database.createSession(String(user._id), tokenHash, expiresAt);
  return { token, user: publicUser(user) };
}

async function authenticate(req, _res, next) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer ([A-Za-z0-9_-]+)$/);
  if (!match) return next(httpError(401, 'A valid bearer token is required.'));

  try {
    const tokenHash = crypto.createHash('sha256').update(match[1]).digest('hex');
    const user = await database.findSessionUser(tokenHash);
    if (!user) return next(httpError(401, 'Session is invalid or expired.'));
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

function requireFan(req, _res, next) {
  if (req.user.role !== 'fan') return next(httpError(403, 'Only fan accounts can submit predictions.'));
  next();
}

function requireAdmin(req, _res, next) {
  if (req.user.role !== 'admin') return next(httpError(403, 'Admin access is required.'));
  next();
}

function assertDemoMatch(matchId) {
  if (matchId !== DEMO_MATCH_ID) throw httpError(404, 'Match not found.');
}

function reserveChatSlot(userId) {
  const now = Date.now();
  const recent = (chatAttempts.get(userId) || [])
    .filter((reservation) => reservation.pending || now - reservation.timestamp < CHAT_WINDOW_MS);
  if (recent.length >= CHAT_MAX_MESSAGES) return null;
  const reservation = { timestamp: now, pending: true };
  recent.push(reservation);
  chatAttempts.set(userId, recent);
  return reservation;
}

function acceptChatSlot(reservation) {
  reservation.timestamp = Date.now();
  reservation.pending = false;
}

function releaseChatSlot(userId, reservation) {
  const recent = chatAttempts.get(userId);
  if (!recent) return;
  const index = recent.indexOf(reservation);
  if (index >= 0) recent.splice(index, 1);
  if (!recent.length) chatAttempts.delete(userId);
}

function describeBall(ball) {
  const wicket = ball.wickets ? `, ${ball.wickets} wicket${ball.wickets === 1 ? '' : 's'}` : '';
  const extra = ball.extra_type === 'none' ? 'legal delivery' : ball.extra_type.replace('_', ' ');
  return `The last delivery added ${ball.runs} run${ball.runs === 1 ? '' : 's'}${wicket}; it was a ${extra}.`;
}

async function replayBalls(webSocket, state) {
  const balls = await database.getBalls(DEMO_MATCH_ID, state.lastSent);
  for (const ball of balls) sendEvent(webSocket, state, { type: 'ball', seq: ball.seq, ball });

  state.replaying = false;
  const seqEvents = [];
  const otherEvents = [];
  for (const event of state.pending) {
    if (event.type === 'ball' || event.type === 'commentary') seqEvents.push(event);
    else otherEvents.push(event);
  }
  seqEvents.sort((left, right) => {
    const leftSeq = left.seq ?? left.ball.seq;
    const rightSeq = right.seq ?? right.ball.seq;
    if (leftSeq !== rightSeq) return leftSeq - rightSeq;
    return left.type === 'ball' ? -1 : right.type === 'ball' ? 1 : 0;
  });
  for (const event of seqEvents) sendEvent(webSocket, state, event);
  for (const event of otherEvents) sendEvent(webSocket, state, event);
  state.pending.length = 0;
}

function sendEvent(webSocket, state, event) {
  if (webSocket.readyState !== WebSocket.OPEN) return;
  if (event.type === 'ball') {
    const seq = event.seq ?? event.ball.seq;
    if (seq <= state.lastSent) return;
    state.lastSent = seq;
  }
  webSocket.send(JSON.stringify(event));
}

function publishEvent(event) {
  for (const [webSocket, state] of subscribers) {
    if (state.replaying) state.pending.push(event);
    else sendEvent(webSocket, state, event);
  }
}

let currentCycle = 1;
let currentInnings = 1;
let legalBallCount = 0n;
let wicketsInCurrentInnings = 0;
let outcomeIndex = 0;
let highestPublishedSeq = 0;
let lastSyncedChatAt = new Date();
const publishedChatIds = new Set();
let demoBallQueue = Promise.resolve();
let simulationTimer;
let shuttingDown = false;
let initPromise = null;
let adminProvisioned = false;

function insertDemoBall({ skipThrottle = true, syncFromDb = IS_VERCEL } = {}) {
  const pending = demoBallQueue.then(() => insertNextDemoBall({ skipThrottle, syncFromDb }));
  demoBallQueue = pending.catch(() => {});
  return pending;
}

async function syncProgressFromDb() {
  const existingBalls = await database.getBalls(DEMO_MATCH_ID, 0);
  const storedCycle = await database.getMatchCycle(DEMO_MATCH_ID);
  const progress = getMatchProgress(existingBalls, storedCycle);
  currentCycle = progress.cycle;
  if (progress.matchComplete) {
    currentCycle = await database.startNextMatchCycle(DEMO_MATCH_ID, currentCycle);
    currentInnings = 1;
    legalBallCount = 0n;
    wicketsInCurrentInnings = 0;
  } else {
    currentInnings = progress.currentInnings;
    legalBallCount = BigInt(progress.innings[currentInnings - 1].legalBalls);
    wicketsInCurrentInnings = progress.innings[currentInnings - 1].wickets;
  }
  const latestSeq = existingBalls.length ? existingBalls[existingBalls.length - 1].seq : 0;
  highestPublishedSeq = Math.max(highestPublishedSeq, latestSeq);
  outcomeIndex = latestSeq;
}

async function maybeAdvanceDemoBall() {
  if (!initPromise) return;
  try {
    const acquired = await database.tryAcquireBallSlot(DEMO_MATCH_ID, Math.max(500, BALL_INTERVAL_MS - 150));
    if (acquired) {
      await insertDemoBall({ skipThrottle: true, syncFromDb: IS_VERCEL });
    }
  } catch (error) {
    console.error('Could not advance demo ball:', error.message);
  }
}

async function syncCrossInstanceEvents() {
  if (!subscribers.size) return;
  try {
    const newBalls = await database.getBalls(DEMO_MATCH_ID, highestPublishedSeq);
    for (const ball of newBalls) {
      highestPublishedSeq = Math.max(highestPublishedSeq, ball.seq);
      publishEvent({ type: 'ball', seq: ball.seq, ball });
    }
    const newMessages = await database.getChatMessagesSince(DEMO_MATCH_ID, lastSyncedChatAt);
    for (const message of newMessages) {
      if (message.created_at > lastSyncedChatAt) lastSyncedChatAt = message.created_at;
      if (publishedChatIds.has(message.id)) continue;
      publishedChatIds.add(message.id);
      if (publishedChatIds.size > 200) {
        const oldest = publishedChatIds.values().next().value;
        publishedChatIds.delete(oldest);
      }
      publishEvent({ type: 'chat', message });
    }
  } catch (error) {
    console.error('Cross-instance sync failed:', error.message);
  }
}

async function insertNextDemoBall({ skipThrottle = true, syncFromDb = false } = {}) {
  if (!skipThrottle) {
    const acquired = await database.tryAcquireBallSlot(DEMO_MATCH_ID, Math.max(500, BALL_INTERVAL_MS - 150));
    if (!acquired) return null;
  }
  if (syncFromDb) {
    await syncProgressFromDb();
  }
  const outcome = DEMO_OUTCOMES[outcomeIndex % DEMO_OUTCOMES.length];
  outcomeIndex += 1;
  const ball = {
    cycle: currentCycle,
    innings: currentInnings,
    over_number: Number(legalBallCount / 6n),
    ball_number: Number(legalBallCount % 6n) + 1,
    runs: outcome.runs,
    wickets: outcome.wickets ?? 0,
    extra_type: outcome.extra_type ?? 'none'
  };

  await database.markOverStarted(DEMO_MATCH_ID, ball.innings, ball.over_number + 1, currentCycle);
  ball.commentary = commentaryTemplate(ball);
  const savedBall = await database.insertBall(ball);
  if (skipThrottle) {
    await database.touchLastBallAt(DEMO_MATCH_ID).catch(() => {});
  }
  highestPublishedSeq = Math.max(highestPublishedSeq, savedBall.seq);
  if (savedBall.extra_type === 'none') legalBallCount += 1n;
  wicketsInCurrentInnings += savedBall.wickets;
  publishEvent({ type: 'ball', seq: savedBall.seq, ball: savedBall });

  const inningsEnded = legalBallCount >= BigInt(MAX_LEGAL_BALLS_PER_INNINGS) ||
    wicketsInCurrentInnings >= MAX_WICKETS_PER_INNINGS;
  const overEnded = savedBall.extra_type === 'none' && savedBall.ball_number === 6;
  if (overEnded || inningsEnded) {
    const settled = await database.settleOver(
      DEMO_MATCH_ID,
      savedBall.innings,
      savedBall.over_number + 1,
      currentCycle
    ).catch((error) => {
      console.error('Could not settle over predictions:', error.message);
      return false;
    });
    if (settled) publishEvent({ type: 'leaderboard' });
  }
  if (inningsEnded) {
    await database.cancelUnstartedOver(
      DEMO_MATCH_ID,
      savedBall.innings,
      savedBall.over_number + 2,
      currentCycle
    );
    if (currentInnings === 1) {
      currentInnings = 2;
      legalBallCount = 0n;
      wicketsInCurrentInnings = 0;
    } else {
      currentCycle = await database.startNextMatchCycle(DEMO_MATCH_ID, currentCycle);
      currentInnings = 1;
      legalBallCount = 0n;
      wicketsInCurrentInnings = 0;
      publishEvent({ type: 'cycle_started', cycle: currentCycle });
      publishEvent({ type: 'leaderboard' });
    }
  }
  void generateCommentary(savedBall).then(async (commentary) => {
    if (commentary === savedBall.commentary) return;
    await database.updateCommentary(savedBall.seq, commentary);
    publishEvent({ type: 'commentary', seq: savedBall.seq, commentary });
  }).catch((error) => {
    console.error('Could not save AI commentary:', error.message);
  });
  return savedBall;
}

function scheduleNextBall() {
  if (shuttingDown || simulationTimer) return;
  if (!IS_STANDALONE && subscribers.size === 0) return;
  simulationTimer = setTimeout(async () => {
    simulationTimer = undefined;
    try {
      if (IS_STANDALONE) {
        await insertDemoBall({ skipThrottle: true, syncFromDb: false });
      } else {
        await insertDemoBall({ skipThrottle: false, syncFromDb: true });
        await syncCrossInstanceEvents();
      }
    } catch (error) {
      console.error('Could not save demo ball:', error.message);
    }
    scheduleNextBall();
  }, BALL_INTERVAL_MS);
}

async function provisionAdminFromEnv() {
  const email = normalizeEmail(process.env.ADMIN_EMAIL);
  const password = process.env.ADMIN_PASSWORD;
  if (!email && !password) {
    await database.demoteOtherAdmins('');
    return;
  }
  if (!email || !password) {
    throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD to provision the admin account.');
  }
  await database.demoteOtherAdmins(email);
  validateCredentials({
    name: process.env.ADMIN_NAME?.trim() || 'Krikbuzz Admin',
    email,
    password
  });
  const passwordHash = await bcrypt.hash(password, 12);
  await database.provisionAdmin({
    email,
    name: process.env.ADMIN_NAME?.trim() || 'Krikbuzz Admin',
    passwordHash
  });
  console.log('Admin account provisioned from environment.');
}

async function ensureReady() {
  if (!initPromise) {
    initPromise = (async () => {
      await database.connect(process.env.MONGODB_URI);
      await database.initializeDemoMatch(DEMO_MATCH_ID, 'Krikbuzz Demo Match');
      await syncProgressFromDb();
      const recentChat = await database.getChatMessages(DEMO_MATCH_ID, 10);
      if (recentChat.length) {
        lastSyncedChatAt = recentChat[recentChat.length - 1].created_at;
        for (const msg of recentChat) publishedChatIds.add(msg.id);
      }
      if (!adminProvisioned) {
        await provisionAdminFromEnv();
        adminProvisioned = true;
      }
      if (IS_STANDALONE) {
        const existingBalls = await database.getBalls(DEMO_MATCH_ID, 0);
        for (const ball of existingBalls) {
          if (!ball.commentary) {
            await database.updateCommentary(ball.seq, commentaryTemplate(ball));
          }
        }
        await database.setMatchStatus(DEMO_MATCH_ID, 'live');
      }
    })().catch((error) => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

async function start() {
  await ensureReady();

  const port = Number(process.env.PORT || 3000);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  console.log(`Krikbuzz Live server listening on http://localhost:${port}`);
  console.log(`Demo match "${DEMO_MATCH_ID}" (cycle ${currentCycle}) is looping every ${BALL_INTERVAL_MS}ms.`);
  if (!process.env.GEMINI_API_KEY) {
    console.warn('GEMINI_API_KEY is unset; commentary uses templates and chat uses local moderation.');
  }
  scheduleNextBall();
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearTimeout(simulationTimer);
  console.log(`${signal} received; shutting down.`);

  for (const webSocket of subscribers.keys()) {
    webSocket.close(1001, 'Server shutting down');
  }

  server.close(async () => {
    await database.close();
    process.exit(0);
  });
}

if (IS_STANDALONE) {
  start().catch(async (error) => {
    console.error('Server startup failed:', error.message);
    await database.close();
    process.exit(1);
  });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Export the http.Server instance directly so Vercel Functions (Fluid Compute)
// can handle both Express HTTP routes and native WebSocket upgrades.
Object.assign(server, {
  app,
  server,
  start,
  ensureReady,
  insertDemoBall,
  reserveChatSlot,
  acceptChatSlot,
  releaseChatSlot,
  config: { maxDuration: 300 }
});

module.exports = server;

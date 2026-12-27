const state = {
  token: localStorage.getItem('krikbuzz.token') || '',
  user: readStoredUser(),
  authMode: 'login',
  balls: [],
  seenSeqs: new Set(),
  seenChatIds: new Set(),
  currentCycle: 1,
  lastSeq: 0,
  socket: null,
  reconnectTimer: null,
  reconnectDelay: 1000,
  chatTimer: null,
  leaderboardTimer: null,
  chatLoaded: false,
  predictedCycle: null,
  predictedInnings: null,
  predictedOver: null
};

const byId = (id) => document.getElementById(id);

function readStoredUser() {
  try {
    return JSON.parse(localStorage.getItem('krikbuzz.user') || 'null');
  } catch {
    return null;
  }
}

async function api(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.token) headers.set('Authorization', `Bearer ${state.token}`);
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(url, {
    ...options,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  let data;
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) {
    if (response.status === 401 && state.token) clearSession();
    throw new Error(data.error || `Request failed (${response.status}).`);
  }
  return data;
}

function setMessage(id, message, isError = false) {
  const element = byId(id);
  element.textContent = message;
  element.classList.toggle('is-error', isError);
}

function clearSession() {
  state.token = '';
  state.user = null;
  localStorage.removeItem('krikbuzz.token');
  localStorage.removeItem('krikbuzz.user');
  updateAccount();
}

function updateAccount() {
  const signedIn = Boolean(state.user && state.token);
  if (signedIn) byId('account-panel').hidden = true;
  byId('account-toggle').textContent = signedIn ? state.user.name : 'Sign in';
  byId('account-details').hidden = !signedIn;
  byId('auth-content').hidden = signedIn;
  byId('account-greeting').textContent = signedIn ?
    `${state.user.name} · ${state.user.role}` : '';
  byId('chat-login-hint').textContent = signedIn ?
    'Keep it friendly. Messages are moderated and limited to 5 every 10 seconds. A basic local filter is used when Gemini is unavailable.' :
    'Sign in to join the conversation. Messages are moderated before posting.';
  byId('chat-text').disabled = !signedIn;
  byId('chat-form').querySelector('button').disabled = !signedIn;
  byId('simulate-button').hidden = !signedIn || state.user.role !== 'admin';
  byId('simulate-button').disabled = getMatchProgress().matchComplete;
  updatePredictionControls();
}

function computeScore(balls) {
  const runs = balls.reduce((total, ball) => total + ball.runs, 0);
  const wickets = balls.reduce((total, ball) => total + ball.wickets, 0);
  const legalBalls = balls.filter((ball) => ball.extra_type === 'none').length;
  return {
    runs,
    wickets,
    legalBalls,
    overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
    runRate: legalBalls ? ((runs * 6) / legalBalls).toFixed(2) : '0.00'
  };
}

function getCycleBalls() {
  return state.balls.filter((ball) => (ball.cycle || 1) === state.currentCycle);
}

function renderScore() {
  const cycleBalls = getCycleBalls();
  const inningsScores = [1, 2].map((innings) =>
    computeScore(cycleBalls.filter((ball) => ball.innings === innings))
  );
  const progress = getMatchProgress();
  const score = inningsScores[progress.currentInnings - 1];
  byId('simulate-button').disabled = progress.matchComplete;
  byId('score-main').textContent = `${score.runs}/${score.wickets}`;
  byId('score-overs').textContent = score.overs;
  byId('score-rate').textContent = score.runRate;
  byId('score-innings').textContent = `${progress.currentInnings} / 2`;
  byId('innings-summary').textContent = inningsScores.map((inningsScore, index) =>
    `Innings ${index + 1}: ${inningsScore.runs}/${inningsScore.wickets} (${inningsScore.overs} ov)`
  ).join(' · ');
  byId('match-status').textContent = progress.matchComplete ? 'NEW MATCH…' :
    progress.currentInnings === 2 && inningsScores[1].legalBalls === 0 ? 'INNINGS BREAK' : 'LIVE';
  updatePredictionControls();
}

function getMatchProgress() {
  const cycleBalls = getCycleBalls();
  const inningsScores = [1, 2].map((innings) =>
    computeScore(cycleBalls.filter((ball) => ball.innings === innings))
  );
  const inningsFinished = inningsScores.map((score) =>
    score.legalBalls >= 300 || score.wickets >= 10
  );
  const currentInnings = inningsFinished[0] ? 2 : 1;
  const matchComplete = inningsFinished[0] && inningsFinished[1];
  const currentOver = cycleBalls.reduce(
    (max, ball) => ball.innings === currentInnings ?
      Math.max(max, ball.over_number + 1) : max,
    0
  );
  const nextOver = matchComplete || currentOver >= 50 ? null : currentOver + 1;
  return { currentInnings, currentOver, nextOver, matchComplete };
}

function updatePredictionControls() {
  const progress = getMatchProgress();
  const target = progress.nextOver === null ? null : {
    cycle: state.currentCycle,
    innings: progress.currentInnings,
    over: progress.nextOver
  };
  const isFan = Boolean(state.token && state.user && state.user.role === 'fan');
  const alreadyPredicted = target &&
    state.predictedCycle === target.cycle &&
    state.predictedInnings === target.innings &&
    state.predictedOver === target.over;
  byId('prediction-over-label').textContent = target ?
    `Innings ${target.innings} · Over ${target.over}` : 'Predictions closed';
  byId('prediction-over-text').textContent = target ?
    `innings ${target.innings}, over ${target.over}` : 'no upcoming over';
  byId('prediction-submit').disabled = !isFan || !target || alreadyPredicted;
  if (!state.user) {
    byId('prediction-help').textContent = 'Sign in or create a fan account to submit a prediction.';
  } else if (!isFan) {
    byId('prediction-help').textContent = 'Predictions are for fan accounts. Sign out and create a fan account to play.';
  } else if (alreadyPredicted) {
    byId('prediction-help').textContent = `Your prediction for innings ${target.innings}, over ${target.over} is saved.`;
  } else if (progress.matchComplete) {
    byId('prediction-help').textContent = 'The match is complete; predictions are closed.';
  } else if (!target) {
    byId('prediction-help').textContent = `The 50-over limit has been reached in innings ${progress.currentInnings}.`;
  } else {
    byId('prediction-help').textContent =
      `Choose a bucket for innings ${target.innings}, over ${target.over} before it starts.`;
  }
}

function renderBalls() {
  const list = byId('ball-list');
  list.replaceChildren();
  const cycleBalls = getCycleBalls();
  const latest = cycleBalls.slice(-30).reverse();
  byId('ball-count').textContent = `${cycleBalls.length} balls`;
  byId('feed-message').textContent = cycleBalls.length ?
    'Latest deliveries appear first.' : 'Waiting for the first ball…';

  for (const ball of latest) {
    const item = document.createElement('li');
    item.className = 'ball-item';
    const over = document.createElement('span');
    over.className = 'ball-over';
    over.textContent = `${ball.over_number + 1}.${ball.ball_number}`;
    const runs = document.createElement('strong');
    runs.className = `ball-runs${ball.wickets ? ' is-wicket' : ''}`;
    runs.textContent = ball.wickets ? 'W' : String(ball.runs);
    const commentary = document.createElement('span');
    commentary.className = 'ball-commentary';
    commentary.textContent = ball.commentary || 'Delivery recorded.';
    const meta = document.createElement('span');
    meta.className = 'ball-meta';
    meta.textContent = ball.extra_type === 'none' ?
      `Sequence ${ball.seq}` : `${ball.extra_type.replace('_', ' ')} · Sequence ${ball.seq}`;
    commentary.append(meta);
    item.append(over, runs, commentary);
    list.append(item);
  }
}

function applyBall(ball) {
  if (!ball || state.seenSeqs.has(ball.seq)) return;
  state.seenSeqs.add(ball.seq);
  const ballCycle = ball.cycle || 1;
  if (ballCycle > state.currentCycle) {
    state.currentCycle = ballCycle;
  }
  state.balls.push(ball);
  state.balls.sort((left, right) => left.seq - right.seq);
  state.lastSeq = Math.max(state.lastSeq, ball.seq);
  renderScore();
  renderBalls();
  const score = computeScore(getCycleBalls().filter((entry) => entry.innings === ball.innings));
  byId('ball-announcement').textContent =
    `Innings ${ball.innings}, over ${ball.over_number + 1}, ball ${ball.ball_number}: ${ball.commentary}. Score ${score.runs} for ${score.wickets}.`;
}

function appendChatMessage(message, announce = false) {
  if (!message || state.seenChatIds.has(message.id)) return;
  state.seenChatIds.add(message.id);
  const list = byId('chat-list');
  const item = document.createElement('li');
  item.className = 'chat-item';
  item.dataset.id = message.id;
  const name = document.createElement('strong');
  name.textContent = message.name;
  const text = document.createElement('span');
  text.textContent = message.text;
  item.append(name, text);
  list.append(item);
  while (list.children.length > 50) {
    const first = list.firstElementChild;
    if (first?.dataset?.id) state.seenChatIds.delete(first.dataset.id);
    first?.remove();
  }
  list.scrollTop = list.scrollHeight;
  if (announce) {
    byId('chat-announcement').textContent = `${message.name}: ${message.text}`;
  }
}

function applyCommentary(seq, commentary) {
  const ball = state.balls.find((saved) => saved.seq === seq);
  if (!ball) return;
  ball.commentary = commentary;
  renderBalls();
}

function connectSocket() {
  if (state.socket &&
      (state.socket.readyState === WebSocket.CONNECTING ||
       state.socket.readyState === WebSocket.OPEN)) return;
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(
    `${scheme}//${location.host}/ws?matchId=demo&since=${state.lastSeq}`
  );
  state.socket = socket;
  socket.addEventListener('open', () => {
    state.reconnectDelay = 1000;
    byId('connection-status').textContent = 'Live updates connected';
    byId('connection-status').classList.remove('is-offline');
  });
  socket.addEventListener('message', (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'ball') applyBall(message.ball || message);
      if (message.type === 'commentary') applyCommentary(message.seq, message.commentary);
      if (message.type === 'chat') appendChatMessage(message.message, true);
      if (message.type === 'leaderboard') loadLeaderboard();
      if (message.type === 'cycle_started' && Number.isInteger(message.cycle)) {
        state.currentCycle = Math.max(state.currentCycle, message.cycle);
        renderScore();
        renderBalls();
      }
    } catch {
      byId('connection-status').textContent = 'Received an unreadable live update';
      byId('connection-status').classList.add('is-offline');
    }
  });
  socket.addEventListener('close', (event) => {
    const cleanRecycle = event.code === 1000 || event.code === 1001;
    const delay = cleanRecycle ? 300 : state.reconnectDelay;
    byId('connection-status').textContent = 'Connection lost; reconnecting…';
    byId('connection-status').classList.add('is-offline');
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(connectSocket, delay);
    state.reconnectDelay = cleanRecycle ? 1000 : Math.min(state.reconnectDelay * 2, 15000);
  });
  socket.addEventListener('error', () => socket.close());
}

async function loadMatch() {
  try {
    const [matchesResponse, ballsResponse] = await Promise.all([
      api('/api/matches'),
      api('/api/matches/demo/balls?since=0')
    ]);
    const match = matchesResponse.find((item) => item.id === 'demo');
    if (!match) throw new Error('The demo match is not available.');
    byId('match-name').textContent = match.name;
    state.currentCycle = match.cycle || 1;
    state.balls = ballsResponse.balls;
    state.seenSeqs = new Set(state.balls.map((ball) => ball.seq));
    state.lastSeq = state.balls.reduce((max, ball) => Math.max(max, ball.seq), 0);
    renderScore();
    renderBalls();
    setMessage('score-error', '');
  } catch (error) {
    setMessage('score-error', error.message, true);
    byId('feed-message').textContent = 'Could not load the match. Check MongoDB and refresh.';
  }
  connectSocket();
}

async function loadLeaderboard() {
  try {
    const result = await api('/api/matches/demo/leaderboard');
    const list = byId('leaderboard-list');
    list.replaceChildren();
    byId('leaderboard-message').textContent = result.leaderboard.length ?
      'Points from settled over predictions.' : 'No predictions yet. Be the first to play.';
    result.leaderboard.slice(0, 10).forEach((entry, index) => {
      const item = document.createElement('li');
      item.className = 'leaderboard-item';
      const rank = document.createElement('span');
      rank.className = 'leader-rank';
      rank.textContent = String(index + 1);
      const name = document.createElement('span');
      name.className = 'leader-name';
      name.textContent = entry.name;
      const score = document.createElement('span');
      score.className = 'leader-score';
      score.textContent = `${entry.points} pts`;
      const sub = document.createElement('span');
      sub.className = 'leader-sub';
      sub.textContent = `${entry.settled}/${entry.predictions} settled`;
      item.append(rank, name, score, sub);
      list.append(item);
    });
  } catch (error) {
    byId('leaderboard-list').replaceChildren();
    byId('leaderboard-message').textContent = error.message;
  }
}

async function loadChat() {
  try {
    const result = await api('/api/matches/demo/chat');
    const list = byId('chat-list');
    const newMessages = state.chatLoaded
      ? result.messages.filter((message) => !state.seenChatIds.has(message.id))
      : [];
    if (!state.chatLoaded) {
      list.replaceChildren();
      state.seenChatIds.clear();
    }
    for (const message of result.messages) {
      appendChatMessage(message, false);
    }
    if (newMessages.length) {
      const latest = newMessages[newMessages.length - 1];
      byId('chat-announcement').textContent =
        `${newMessages.length} new chat message${newMessages.length === 1 ? '' : 's'}. ${latest.name}: ${latest.text}`;
    }
    state.chatLoaded = true;
  } catch (error) {
    setMessage('chat-message', error.message, true);
  }
}

function showAuth() {
  byId('account-panel').hidden = false;
  byId('auth-email').focus();
}

function setAuthMode(mode) {
  state.authMode = mode;
  const signup = mode === 'signup';
  byId('name-field').hidden = !signup;
  byId('auth-name').required = signup;
  byId('auth-password').autocomplete = signup ? 'new-password' : 'current-password';
  byId('auth-title').textContent = signup ? 'Create your fan account' : 'Welcome to the match';
  byId('auth-submit').textContent = signup ? 'Create account' : 'Sign in';
  byId('login-mode').classList.toggle('is-active', !signup);
  byId('signup-mode').classList.toggle('is-active', signup);
  byId('login-mode').setAttribute('aria-pressed', String(!signup));
  byId('signup-mode').setAttribute('aria-pressed', String(signup));
  setMessage('auth-message', '');
}

async function submitAuth(event) {
  event.preventDefault();
  const signup = state.authMode === 'signup';
  const payload = {
    email: byId('auth-email').value,
    password: byId('auth-password').value
  };
  if (signup) payload.name = byId('auth-name').value;
  const button = byId('auth-submit');
  button.disabled = true;
  setMessage('auth-message', signup ? 'Creating account…' : 'Signing in…');
  try {
    const result = await api(`/api/auth/${signup ? 'signup' : 'login'}`, {
      method: 'POST',
      body: payload
    });
    state.token = result.token;
    state.user = result.user;
    localStorage.setItem('krikbuzz.token', state.token);
    localStorage.setItem('krikbuzz.user', JSON.stringify(state.user));
    byId('account-panel').hidden = true;
    byId('auth-form').reset();
    updateAccount();
    setMessage('chat-message', `Signed in as ${state.user.name}.`);
    await Promise.all([loadLeaderboard(), loadChat()]);
  } catch (error) {
    setMessage('auth-message', error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function submitPrediction(event) {
  event.preventDefault();
  if (!state.user) {
    showAuth();
    setMessage('prediction-message', 'Sign in as a fan to submit a prediction.', true);
    return;
  }
  const target = getMatchProgress();
  if (target.nextOver === null) {
    setMessage('prediction-message', 'Predictions are closed for this innings.', true);
    return;
  }
  const payload = {
    innings: target.currentInnings,
    over: target.nextOver,
    bucket: byId('prediction-bucket').value
  };
  byId('prediction-submit').disabled = true;
  setMessage('prediction-message', 'Submitting prediction…');
  try {
    await api('/api/matches/demo/predictions', { method: 'POST', body: payload });
    state.predictedCycle = state.currentCycle;
    state.predictedInnings = payload.innings;
    state.predictedOver = payload.over;
    setMessage('prediction-message', `Your pick for innings ${payload.innings}, over ${payload.over} is saved.`);
    updatePredictionControls();
    await loadLeaderboard();
  } catch (error) {
    setMessage('prediction-message', error.message, true);
    if (error.message === 'You already predicted for this over.') {
      state.predictedCycle = state.currentCycle;
      state.predictedInnings = payload.innings;
      state.predictedOver = payload.over;
      updatePredictionControls();
    }
  } finally {
    updateAccount();
  }
}

async function submitChat(event) {
  event.preventDefault();
  if (!state.user) {
    showAuth();
    setMessage('chat-message', 'Sign in to send a chat message.', true);
    return;
  }
  const input = byId('chat-text');
  const button = byId('chat-form').querySelector('button');
  button.disabled = true;
  setMessage('chat-message', 'Checking message…');
  try {
    const sent = await api('/api/matches/demo/chat', {
      method: 'POST',
      body: { text: input.value }
    });
    input.value = '';
    if (sent?.message) appendChatMessage(sent.message, false);
    setMessage('chat-message', 'Message sent.');
  } catch (error) {
    setMessage('chat-message', error.message, true);
  } finally {
    updateAccount();
  }
}

async function submitQuestion(event) {
  event.preventDefault();
  const question = byId('ask-question').value.trim();
  const button = byId('ask-form').querySelector('button');
  button.disabled = true;
  byId('ask-answer').textContent = 'Checking the recorded match data…';
  try {
    const result = await api('/api/matches/demo/ask', {
      method: 'POST',
      body: { question }
    });
    byId('ask-answer').textContent = result.answer;
  } catch (error) {
    byId('ask-answer').textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function simulateBall() {
  byId('simulate-button').disabled = true;
  try {
    await api('/api/matches/demo/simulate', { method: 'POST', body: {} });
  } catch (error) {
    setMessage('score-error', error.message, true);
  } finally {
    updateAccount();
  }
}

byId('account-toggle').addEventListener('click', () => {
  if (state.user) {
    byId('account-panel').hidden = !byId('account-panel').hidden;
  } else {
    showAuth();
  }
});
byId('account-close').addEventListener('click', () => { byId('account-panel').hidden = true; });
byId('login-mode').addEventListener('click', () => setAuthMode('login'));
byId('signup-mode').addEventListener('click', () => setAuthMode('signup'));
byId('auth-form').addEventListener('submit', submitAuth);
byId('signout-button').addEventListener('click', clearSession);
byId('prediction-form').addEventListener('submit', submitPrediction);
byId('chat-form').addEventListener('submit', submitChat);
byId('ask-form').addEventListener('submit', submitQuestion);
byId('simulate-button').addEventListener('click', simulateBall);

updateAccount();
loadMatch();
loadLeaderboard();
loadChat();
state.chatTimer = setInterval(loadChat, 30000);
state.leaderboardTimer = setInterval(loadLeaderboard, 30000);

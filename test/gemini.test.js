const test = require('node:test');
const assert = require('node:assert/strict');
const {
  commentaryTemplate,
  generateCommentary,
  moderateChat,
  classifyQuestion
} = require('../lib/gemini');

test('commentary falls back to a line derived from the ball when Gemini is not configured', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const ball = { innings: 1, over_number: 0, ball_number: 1, runs: 4, wickets: 0, extra_type: 'none' };
    assert.equal(commentaryTemplate(ball), '4 runs from the delivery.');
    assert.equal(await generateCommentary(ball), '4 runs from the delivery.');
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test('Gemini moderation reads a structured abuse decision', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousFetch = global.fetch;
  process.env.GEMINI_API_KEY = 'test-key';
  global.fetch = async (_url, options) => {
    assert.equal(options.headers['x-goog-api-key'], 'test-key');
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"blocked":true}' }] } }]
    }), { status: 200 });
  };
  try {
    assert.equal(await moderateChat('abusive test message'), true);
  } finally {
    global.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test('local moderation permits ordinary chat and blocks direct insults without a Gemini key', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousFetch = global.fetch;
  delete process.env.GEMINI_API_KEY;
  global.fetch = async () => {
    throw new Error('Local moderation must not make a network request.');
  };
  try {
    assert.equal(await moderateChat('Good over, nice batting!'), false);
    assert.equal(await moderateChat("You're an idiot."), true);
  } finally {
    global.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test('Ask fallback does not claim unsupported player data', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    assert.equal(await classifyQuestion('Who scored the most runs?'), 'unsupported');
    assert.equal(await classifyQuestion('Who is the top scorer?'), 'unsupported');
    assert.equal(await classifyQuestion('What is the current score?'), 'score');
    assert.equal(await classifyQuestion('How many runs in over 2?'), 'over_runs');
    assert.equal(await classifyQuestion('How many fours have been hit?'), 'fours');
    assert.equal(await classifyQuestion('How many sixes so far?'), 'sixes');
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test('Gemini moderation falls back to local filter when API fails', async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  const previousFetch = global.fetch;
  process.env.GEMINI_API_KEY = 'test-key';
  global.fetch = async () => new Response('rate limited', { status: 429 });
  try {
    assert.equal(await moderateChat('Nice boundary!'), false);
    assert.equal(await moderateChat("You're an idiot."), true);
  } finally {
    global.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

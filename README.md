# Krikbuzz Live

Krikbuzz Live is a mobile-friendly cricket match page backed by MongoDB. It
includes a looping demo match, live ball feed, accounts, fan predictions, chat,
and Gemini-assisted features.

## Requirements

- Node.js 20.19 or newer
- A MongoDB server (local or hosted)
- An optional Gemini API key for AI commentary and chat moderation

MongoDB Compass is the GUI client. Use the same connection URI in `MONGODB_URI`
that Compass uses to connect to your MongoDB server. With a local MongoDB
service, the example URI is `mongodb://127.0.0.1:27017/krikbuzz`.

## Configure and run

1. Copy the example environment file and edit it:

   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```

2. Set `MONGODB_URI`. Set `GEMINI_API_KEY` to a key from
   [Google AI Studio](https://aistudio.google.com/apikey) to enable AI
   commentary and chat moderation. The server still runs without the key:
   commentary uses a factual template, chat uses a basic local moderation
   filter, and Ask the Match uses local question classification.
3. Optional: set both `ADMIN_EMAIL` and `ADMIN_PASSWORD` to provision the admin
   account from server configuration. Choose a strong password. Admin role is
   never accepted from signup.
4. Install and start:

   ```powershell
   npm install
   npm test
   npm start
   ```

Open [http://localhost:3100](http://localhost:3100). Change `PORT` in `.env` if
that port is already in use. Stop with `Ctrl+C`.

The server creates the `matches`, `balls`, `counters`, `users`, `sessions`,
`over_states`, and `chat_messages` collections and indexes as needed. In
Compass, refresh the `krikbuzz` database after the first write.

## Deploy on Vercel

This app supports **Vercel Functions with Fluid Compute and native WebSockets**
via `vercel.json` and `module.exports = server` in `server.js`:

1. Import `ShaikNazeer0073/Krikbuzz_naz` in Vercel (keep Fluid Compute enabled,
   which is the default).
2. In **Project Settings → Environment Variables**, set:
   - `MONGODB_URI`: a publicly reachable **MongoDB Atlas** URI
     (`mongodb+srv://...`, Network Access allowing `0.0.0.0/0`). Do **not** use
     `127.0.0.1` on Vercel.
   - `GEMINI_API_KEY` (optional): if unset or slow, commentary, Q&A, and chat
     moderation fall back cleanly to local logic.
   - `ADMIN_EMAIL` and `ADMIN_PASSWORD` (optional): provisions the admin account
     for `POST /api/matches/demo/simulate`.
3. Redeploy. Vercel serves `public/` from the CDN and routes `/api/*` and `/ws`
   to `server.js`. Clients automatically reconnect with `since=<lastSeq>` when
   a Fluid Compute WebSocket instance recycles after `maxDuration` (300s).

You can also run the same app on a persistent Node.js host such as Render
(using the included `render.yaml`).

## Features and API

- `GET /api/health` checks the MongoDB connection.
- `POST /api/auth/signup` and `POST /api/auth/login` return a bearer token.
  Passwords are bcrypt-hashed; sessions expire after 30 days.
- `GET /api/matches` shows both innings, the active innings, and eligible next
  over; `GET /api/matches/demo/balls?since=0` provides ordered ball history.
- `ws://localhost:3100/ws?matchId=demo&since=0` replays saved balls then streams
  new balls; the browser reconnects automatically.
- The demo saves one ball every 2.5 seconds (configurable via
  `BALL_INTERVAL_MS`). It plays two innings (max 50 overs or 10 wickets each)
  and loops continuously into the next match cycle while keeping ball `seq`
  numbers strictly increasing.
- WebSocket messages include top-level `type` and `seq` (`{ type: "ball", seq, ball }`)
  plus live `commentary`, `chat`, `leaderboard`, and `cycle_started` events.
- Fans can make one prediction for the next over in the active innings. Picks
  lock when that over starts; exact buckets score 10 points and adjacent
  buckets score 3.
- `GET /api/matches/demo/leaderboard` returns prediction points.
- Authenticated chat is limited to five accepted messages per user per ten
  seconds. With Gemini configured, it moderates chat; without it, a basic local
  filter blocks clear targeted insults and threats. The local filter is less
  comprehensive. Blocked messages return `422`; rate limits return `429`.
- Commentary generation runs after the ball is saved and broadcast. The
  fallback line uses only that delivery's data.
- Ask the Match derives answers from stored ball data. Unsupported questions
  receive a clear “can't answer from match data” response.
- `POST /api/matches/demo/simulate` adds one ball and is admin-only.

When configured, Gemini receives delivery facts for commentary, chat text for
moderation, and question text for intent classification. Ask answers
themselves are calculated only from MongoDB ball records. Avoid putting
private information in chat or Ask the Match.

## Quick checks

In PowerShell, while the server is running:

```powershell
Invoke-RestMethod http://localhost:3100/api/health
Invoke-RestMethod http://localhost:3100/api/matches
Invoke-RestMethod 'http://localhost:3100/api/matches/demo/balls?since=0'
```

The website shows loading, empty, and error states. Forms have labels, status
announcements, and keyboard-visible focus.

## Try a prediction

1. In the website, choose **Sign in** → **Create account** to make a fan
   account. Admin accounts cannot make predictions.
2. In **Predict the next over**, select a run bucket and submit it before that
   over starts. The page shows the eligible over number and confirms when the
   pick is saved; each fan can pick only once per over.
3. After the over is complete, check the leaderboard. An exact bucket earns 10
   points, an adjacent bucket earns 3, and a non-adjacent bucket earns 0.

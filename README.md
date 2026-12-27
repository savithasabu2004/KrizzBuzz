# Krikbuzz Live

A mobile-first live cricket match centre with an always-on demo innings, sequenced WebSocket delivery, predictions, fan chat, and grounded match Q&A.

## Run locally

Requires Node.js 20 or newer.

```sh
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000). The `demo` match starts automatically and produces a delivery every 2.5 seconds. Match state, accounts, predictions, and chat are stored in `data/store.json`.

To configure an administrator account, set `ADMIN_EMAIL` before starting the server and sign up with that email. Only that account can call the manual simulation endpoint. Passwords are scrypt-hashed; bearer tokens are signed and expire after seven days. Set `TOKEN_SECRET` to a stable secret when running more than one process or preserving sessions across restarts.

AI commentary, supported ask-the-match answers, and chat moderation use an OpenAI-compatible chat-completions provider when `AI_API_KEY` is configured. Generated answers are checked against their source fact and rejected if they introduce words or numeric values. `AI_BASE_URL` defaults to Groq's API and `AI_MODEL` defaults to `llama-3.3-70b-versatile`. Without a key, commentary uses delivery-only templates, chat uses a local profanity filter, and Q&A uses direct data-backed answers while declining unsupported questions.

## API contract

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` with `{ "email", "password", "name" }`
- `POST /api/auth/login` with `{ "email", "password" }`
- `GET /api/matches` and `GET /api/matches/:id`
- `GET /api/matches/:id/balls?since=<seq>`
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/predictions` with `{ "innings", "over", "bucket" }`; bucket is `0-5`, `6-10`, or `11+`
- `GET /api/matches/:id/chat` and authenticated `POST /api/matches/:id/chat` with `{ "text" }`
- `POST /api/matches/:id/ask` with `{ "question" }`
- Admin-only `POST /api/matches/:id/simulate`
- WebSocket `/ws?matchId=demo&since=<seq>` replays all later balls in sequence before subscribing to live deliveries. Commentary updates arrive separately as `{ "type": "commentary", "seq", "commentary" }`.

## Predictions and live delivery

Each ball is assigned a monotonically increasing match sequence before it is stored or broadcast. A reconnecting socket supplies its last applied sequence; the server synchronously sends every later stored ball before registering the socket for future broadcasts. Over predictions become immutable once the requested over begins. When an over ends, matching picks score 10 points and picks one adjacent run bucket score 3.

## Scaling boundary

The demo uses a single Node process and a JSON file for persistence. At high concurrency, per-ball fan-out and serializing the full store become the first bottlenecks. A production multi-instance deployment should move records to a shared database, publish sequenced balls through Redis pub/sub, and put WebSocket connections behind horizontally scaled gateway instances with backpressure and load testing.

## Tests

```sh
npm test
```

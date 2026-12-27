# Krikbuzz Live --- Architecture

## 1. Overview

Krikbuzz Live is a mobile-first cricket match centre built with Node.js.
It provides a continuously running simulated match, live score updates,
ball-by-ball history, user predictions, fan chat, and AI-assisted
commentary and match questions.

The current implementation is a single-process demo application. It
serves the frontend, exposes HTTP APIs, manages WebSocket connections,
runs the match simulator, and persists application data to a JSON file.

## 2. Technology Stack

  -----------------------------------------------------------------------
  Layer                   Technology              Responsibility
  ----------------------- ----------------------- -----------------------
  Frontend                HTML, CSS, JavaScript   Responsive interface
                                                  and browser
                                                  interactions

  Runtime / backend       Node.js                 Application runtime and
                                                  server-side logic

  HTTP server             Node.js `http` module   Static files and
                                                  REST-style API routes

  Real-time transport     `ws`                    WebSocket connections
                                                  and event broadcasting

  Persistence             JSON file               Users, match state,
                          (`data/store.json`)     balls, predictions, and
                                                  chat

  Authentication          Custom HMAC-signed      Authenticated API
                          bearer tokens           access and roles

  Password hashing        Node.js                 Password hashing and
                          `crypto.scryptSync`     verification

  AI provider interface   OpenAI-compatible Chat  Commentary, moderation,
                          Completions API         and answer rephrasing

  Tests                   Node.js built-in test   Automated server and
                          runner                  feature tests
  -----------------------------------------------------------------------

The only declared runtime dependency is `ws`. Node.js 20 or newer is
required.

## 3. High-Level Architecture

``` mermaid
flowchart TD
    FAN[Fan / Admin Browser]
    UI[HTML + CSS + Browser JavaScript]
    HTTP[Node.js HTTP Server]
    API[HTTP API Routes]
    WS[WebSocket Server - ws]
    SIM[Demo Match Simulator]
    LOGIC[Match and Prediction Logic]
    AUTH[Authentication Module]
    AI[AI Module]
    STORE[Store Module]
    JSON[(data/store.json)]
    LLM[OpenAI-compatible AI Provider]

    FAN --> UI
    UI -->|HTTP requests| HTTP
    UI <-->|WebSocket events| WS
    HTTP --> API
    API --> AUTH
    API --> LOGIC
    SIM --> LOGIC
    LOGIC --> STORE
    API --> STORE
    STORE <--> JSON
    LOGIC --> WS
    LOGIC --> AI
    AI <-->|Chat Completions API| LLM
    AI --> WS
```

## 4. Project Structure

``` text
krizz/
├── public/
│   ├── index.html       # Page structure
│   ├── styles.css       # Visual design and responsive styles
│   └── app.js           # Browser logic, API calls, and WebSocket client
├── src/
│   ├── server.js        # HTTP server, API routes, simulator, WebSockets
│   ├── auth.js          # Password hashing and bearer-token functions
│   ├── ai.js            # AI commentary, chat moderation, and Q&A
│   └── store.js         # JSON-file persistence and initial state
├── data/
│   └── store.json       # Persistent application data
├── test/
│   └── server.test.js   # Automated tests
├── package.json
├── package-lock.json
├── README.md
└── ARCHITECTURE.md
```

## 5. Backend Modules

### `src/server.js`

This is the main application module. It:

-   Creates the Node.js HTTP server.
-   Serves files from `public/`.
-   Routes requests under `/api/`.
-   Validates request data.
-   Authenticates protected actions.
-   Maintains match score and ball history.
-   Runs the demo simulator.
-   Creates the WebSocket server and broadcasts match events.
-   Coordinates persistence and AI operations.

### `src/auth.js`

Authentication is implemented with Node.js crypto utilities:

-   Passwords are hashed using `scryptSync` with a random salt.
-   Password verification uses `timingSafeEqual`.
-   Bearer tokens contain a user ID, role, and expiry.
-   Tokens are signed and verified with HMAC-SHA256.
-   Tokens expire after seven days.
-   `publicUser()` returns user details without the password hash.

The admin role is assigned during signup when the normalized email
matches the `ADMIN_EMAIL` environment variable. Other users receive the
`fan` role. The server checks the role before allowing the admin-only
simulation endpoint.

### `src/store.js`

The store module loads application state from `data/store.json`. If the
file does not exist, it creates an initial state containing the `demo`
match.

The store persists:

-   Users
-   Matches
-   Match score and innings state
-   Ball history
-   Prediction records
-   Chat messages

Writes are serialized through a pending-write promise. Data is written
to a temporary file and then renamed to the store file.

### `src/ai.js`

The AI module provides three operations:

1.  `generateCommentary(ball)` --- creates one short commentary line
    from delivery data.
2.  `moderateText(text)` --- checks a chat message and returns whether
    it should be blocked.
3.  `generateAnswer(question, facts)` --- asks the model to rephrase a
    supplied match fact.

The provider is configured with `AI_API_KEY`, `AI_BASE_URL`, and
`AI_MODEL`. The default base URL is Groq's OpenAI-compatible endpoint,
and the default model is `llama-3.3-70b-versatile`.

AI calls use a short timeout. When no API key is configured, the
application uses local fallback behavior: - Commentary uses
delivery-based templates. - Chat moderation uses a local profanity
pattern. - Match Q&A returns the direct answer generated from stored
match data.

For AI Q&A, `isGroundedRephrase()` checks that the generated response
does not introduce tokens or numeric values absent from the supplied
fact. If validation fails, the original fact is returned.

## 6. HTTP API

  -------------------------------------------------------------------------------------
  Method                  Endpoint                              Purpose
  ----------------------- ------------------------------------- -----------------------
  GET                     `/api/health`                         Health check

  POST                    `/api/auth/signup`                    Create a fan or
                                                                configured admin
                                                                account

  POST                    `/api/auth/login`                     Authenticate and return
                                                                a bearer token

  GET                     `/api/matches`                        List match summaries

  GET                     `/api/matches/:id`                    Get a match summary

  GET                     `/api/matches/:id/balls?since=:seq`   Retrieve balls after a
                                                                sequence number

  GET                     `/api/matches/:id/leaderboard`        Get prediction
                                                                leaderboard

  POST                    `/api/matches/:id/predictions`        Submit an over
                                                                prediction

  GET                     `/api/matches/:id/chat`               Get recent chat
                                                                messages

  POST                    `/api/matches/:id/chat`               Submit a moderated chat
                                                                message

  POST                    `/api/matches/:id/ask`                Ask a question about
                                                                stored match data

  POST                    `/api/matches/:id/simulate`           Admin-only manual
                                                                delivery simulation
  -------------------------------------------------------------------------------------

Protected requests use:

``` http
Authorization: Bearer <token>
```

The server validates JSON request bodies and applies input checks before
processing actions.

## 7. Live Match Simulation and Score Calculation

The `demo` match is initialized by the store. When the application
starts, the simulator generates a delivery every 2.5 seconds by default.
The interval can be changed with `BALL_INTERVAL_MS`.

The simulator uses a predefined run pattern and demo batter/bowler
names. It is a simulated match, not a feed from a real cricket data
provider.

Each generated ball receives a monotonically increasing `seq` value. The
server updates the match state, appends the ball to history, settles
completed predictions, broadcasts the ball, requests commentary
asynchronously, and persists the updated state.

The score tracks: - Total runs - Wickets - Legal balls

Overs are calculated from legal balls only. Run rate is calculated as
total runs divided by completed overs expressed as legal balls divided
by six. The simulator includes wides, which add an extra run but do not
increase the legal-ball count.

The current demo innings ends at 120 legal balls or 10 wickets, after
which the next innings begins.

## 8. WebSocket Events and Reconnection

The WebSocket endpoint is:

``` text
/ws?matchId=demo&since=<last-sequence-number>
```

The browser connects using the last ball sequence it has applied.

### Ball delivery flow

``` mermaid
sequenceDiagram
    participant SIM as Simulator
    participant SERVER as Node.js Server
    participant STORE as JSON Store
    participant WS as WebSocket Clients
    participant UI as Browser UI

    SIM->>SERVER: Generate delivery
    SERVER->>SERVER: Assign increasing sequence
    SERVER->>STORE: Persist updated match state
    SERVER->>WS: Broadcast type=ball
    WS->>UI: Deliver ball event
    UI->>UI: Update score and ball feed
    SERVER-->>SERVER: Generate commentary asynchronously
    SERVER->>STORE: Save commentary
    SERVER->>WS: Broadcast type=commentary
    WS->>UI: Deliver commentary update
```

### Reconnection and missed-ball replay

1.  The browser remembers the latest sequence number it has applied.
2.  On reconnect, it sends that number as the `since` query parameter.
3.  The server validates the match ID and sequence number.
4.  The server sends every stored ball with a greater sequence number in
    ascending stored order.
5.  After replaying missed balls, the server registers the socket for
    future live broadcasts.

This replay-before-subscribe order is used to avoid a gap between
historical replay and live delivery in the current single-process
implementation.

WebSocket message types include:

-   `ball` --- a new delivery and its score snapshot.
-   `commentary` --- a later commentary update containing the ball
    sequence and commentary text.
-   `chat` --- a newly accepted fan chat message.

## 9. Predictions and Leaderboard

Fans can submit one prediction for an innings and over using one of
three buckets:

-   `0-5`
-   `6-10`
-   `11+`

The server checks that: - The user is authenticated. - The innings is
the current innings. - The requested over has not started or been
locked. - The user has not already predicted that innings and over.

When an over ends, the server totals the runs from its deliveries and
determines the actual bucket.

Scoring: - Exact bucket: 10 points. - Adjacent bucket: 3 points. - Other
bucket: 0 points.

The leaderboard aggregates prediction points by user and sorts by
points, then correct predictions, then name.

## 10. Fan Chat and Moderation

Chat is scoped to a match. A user must be authenticated to send a
message.

The server: - Trims and validates the message. - Enforces a maximum of
500 characters. - Limits each user to five messages per ten-second
window. - Checks the message with the moderation module. - Returns HTTP
422 when moderation blocks the message. - Stores accepted messages and
broadcasts them to connected clients.

The current rate-limit timestamps are held in process memory. They are
not shared across multiple server instances.

## 11. Ask the Match

The backend first derives an answer from the stored match data.
Supported topics include:

-   Current score, wickets, overs, and run rate
-   Top scorer in the current innings
-   Last delivery
-   Match venue

Questions about future outcomes or predictions are declined. Questions
outside the supported stored facts receive a message explaining what the
application can answer.

The AI module may rephrase the fact, but the fact is produced by backend
logic from the match state. If the AI response fails grounding
validation, the backend returns the original fact.

## 12. Frontend Responsibilities

The frontend is a static HTML/CSS/JavaScript application served by the
Node.js server.

-   `index.html` defines the page sections and dialogs.
-   `styles.css` provides the dark visual theme, responsive layout,
    focus styles, and reduced-motion support.
-   `app.js` handles API requests, sign-in state, predictions, chat,
    match rendering, and WebSocket events.

The browser uses `fetch()` for HTTP requests and the WebSocket API for
live events. The authentication token and user display data are stored
in browser `localStorage`.

## 13. Environment Configuration

  ---------------------------------------------------------------------------
  Variable                Purpose                 Default / behavior
  ----------------------- ----------------------- ---------------------------
  `PORT`                  HTTP listening port     `3000`

  `BALL_INTERVAL_MS`      Simulator interval      `2500` milliseconds

  `ADMIN_EMAIL`           Email assigned the      No admin email unless
                          admin role at signup    configured

  `TOKEN_SECRET`          HMAC signing secret     Random per process if not
                                                  configured

  `AI_API_KEY`            AI provider API key     AI provider disabled when
                                                  absent

  `AI_BASE_URL`           OpenAI-compatible API   Groq API
                          base URL                

  `AI_MODEL`              AI model name           `llama-3.3-70b-versatile`
  ---------------------------------------------------------------------------

For repeatable sessions across restarts, configure a stable
`TOKEN_SECRET`. Keep API keys and secrets out of source control.

## 14. Running the Application

Requirements: Node.js 20 or newer.

``` bash
npm install
npm start
```

Open:

``` text
http://localhost:3000
```

Run the automated tests:

``` bash
npm test
```

## 15. Current Limitations and Scaling Path

This architecture is intended for a functional demo and is not yet a
horizontally scaled production architecture.

Current boundaries: - One Node.js server process manages all WebSocket
clients. - Match and user data are stored in one JSON file. - Store
persistence serializes the current state for writes. - Chat rate-limit
state is process-local. - There is no Redis pub/sub layer or shared
database. - AI commentary and moderation depend on the configured
provider when enabled; local fallbacks are used when no key is
configured. - The existing test suite does not by itself demonstrate
performance for 50 or 100,000 concurrent users.

A production scaling path would be:

1.  Move users, balls, predictions, and chat to a shared database such
    as PostgreSQL.
2.  Keep sequence assignment atomic so every delivery has a unique
    increasing sequence per match.
3.  Use Redis Pub/Sub or a message broker to distribute match events
    between WebSocket gateway instances.
4.  Put WebSocket gateways behind a load balancer.
5.  Add backpressure, connection limits, observability, and load
    testing.
6.  Move rate-limit state to a shared store.
7.  Keep AI work asynchronous and separate from the critical
    score-broadcast path.

The key reliability principle is that a ball is sequenced and stored
independently of AI commentary. Reconnecting clients use the stored
sequence history to recover missed deliveries.

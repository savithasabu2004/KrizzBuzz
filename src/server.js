const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { WebSocketServer, WebSocket } = require("ws");
const { createStore } = require("./store");
const { hashPassword, verifyPassword, signToken, verifyToken, publicUser } = require("./auth");
const { generateCommentary, moderateText, generateAnswer } = require("./ai");

const BUCKETS = ["0-5", "6-10", "11+"];
const BALL_PATTERN = [0, 1, 1, 4, 0, 2, 1, 0, 6, 1, 0, 1, 2, 4, 0, 1, 3, 0, 1, 2, 0, 1, 4, 1];
const BATTERS = ["R. Sharma", "V. Kohli", "S. Gill", "S. Iyer", "H. Pandya"];
const BOWLERS = ["P. Cummins", "M. Starc", "A. Zampa", "J. Hazlewood"];
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml"
};

function sendJson(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      const error = new Error("Request body is too large");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON");
    error.status = 400;
    throw error;
  }
}

function getMatch(state, id) {
  return state.matches.find((match) => match.id === id);
}

function oversFromBalls(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function getMatchSummary(match) {
  const legalBalls = match.score.legalBalls;
  const previousInnings = match.inningsScores[String(match.currentInnings - 1)];
  return {
    id: match.id,
    title: match.title,
    competition: match.competition,
    venue: match.venue,
    format: match.format,
    status: match.status,
    innings: match.currentInnings,
    battingTeam: match.currentInnings % 2 === 1 ? "India" : "Australia",
    bowlingTeam: match.currentInnings % 2 === 1 ? "Australia" : "India",
    opponentScore: previousInnings ? {
      runs: previousInnings.runs,
      wickets: previousInnings.wickets,
      overs: oversFromBalls(previousInnings.legalBalls)
    } : null,
    score: {
      runs: match.score.runs,
      wickets: match.score.wickets,
      legalBalls,
      overs: oversFromBalls(legalBalls),
      runRate: legalBalls ? Number((match.score.runs / (legalBalls / 6)).toFixed(2)) : 0
    },
    lastSeq: match.nextSeq - 1
  };
}

function bucketFor(runs) {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

function rankForBucket(predicted, actual) {
  if (predicted === actual) return 10;
  return Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual)) === 1 ? 3 : 0;
}

function createApplication(options = {}) {
  const store = createStore(options.dataFile || path.join(__dirname, "..", "data", "store.json"));
  const state = store.state;
  const tokenSecret = options.tokenSecret || process.env.TOKEN_SECRET || crypto.randomBytes(32).toString("hex");
  const adminEmail = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const clients = new Map();
  const chatTimestamps = new Map();
  let simulatorTimer = null;
  let closing = false;

  function persist() {
    return store.save();
  }

  function broadcast(matchId, message) {
    const connections = clients.get(matchId);
    if (!connections) return;
    const payload = JSON.stringify(message);
    for (const socket of connections) {
      if (socket.readyState === WebSocket.OPEN) socket.send(payload);
    }
  }

  function authenticate(request) {
    const authorization = request.headers.authorization || "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const claims = verifyToken(token, tokenSecret);
    if (!claims) return null;
    const user = state.users.find((entry) => entry.id === claims.sub);
    return user && user.role === claims.role ? user : null;
  }

  async function handleApi(request, response, url) {
    const pathname = url.pathname;
    if (request.method === "GET" && pathname === "/api/health") {
      return sendJson(response, 200, { status: "ok" });
    }
    if (request.method === "POST" && (pathname === "/api/auth/signup" || pathname === "/api/auth/login")) {
      const body = await readJson(request);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendJson(response, 400, { error: "Enter a valid email address." });
      }
      if (password.length < 8 || password.length > 200) {
        return sendJson(response, 400, { error: "Password must be between 8 and 200 characters." });
      }
      let user;
      if (pathname.endsWith("/signup")) {
        const name = typeof body.name === "string" ? body.name.trim().slice(0, 60) : "";
        if (!name) return sendJson(response, 400, { error: "Name is required." });
        if (state.users.some((entry) => entry.email === email)) {
          return sendJson(response, 409, { error: "An account with this email already exists." });
        }
        user = {
          id: crypto.randomUUID(),
          name,
          email,
          role: adminEmail && email === adminEmail ? "admin" : "fan",
          passwordHash: hashPassword(password),
          createdAt: new Date().toISOString()
        };
        state.users.push(user);
        await persist();
      } else {
        user = state.users.find((entry) => entry.email === email);
        if (!user || !verifyPassword(password, user.passwordHash)) {
          return sendJson(response, 401, { error: "Email or password is incorrect." });
        }
      }
      return sendJson(response, 200, { token: signToken(user, tokenSecret), user: publicUser(user) });
    }

    if (!pathname.startsWith("/api/matches")) {
      return sendJson(response, 404, { error: "Route not found." });
    }
    const user = authenticate(request);
    const segments = pathname.split("/").filter(Boolean);
    const matchId = segments[2];
    if (segments.length === 2 && request.method === "GET") {
      return sendJson(response, 200, { matches: state.matches.map(getMatchSummary) });
    }
    const match = getMatch(state, matchId);
    if (!match) return sendJson(response, 404, { error: "Match not found." });
    if (segments.length === 3 && request.method === "GET") {
      return sendJson(response, 200, { match: getMatchSummary(match) });
    }
    if (segments[3] === "balls" && request.method === "GET") {
      const since = url.searchParams.get("since") || "0";
      if (!/^\d+$/.test(since) || !Number.isSafeInteger(Number(since))) {
        return sendJson(response, 400, { error: "since must be a non-negative sequence number." });
      }
      return sendJson(response, 200, {
        balls: match.balls.filter((ball) => ball.seq > Number(since))
      });
    }
    if (segments[3] === "leaderboard" && request.method === "GET") {
      const totals = new Map();
      for (const prediction of match.predictions) {
        const current = totals.get(prediction.userId) || {
          userId: prediction.userId,
          name: prediction.name,
          points: 0,
          predictions: 0,
          correct: 0
        };
        current.points += prediction.points || 0;
        current.predictions += 1;
        if (prediction.points === 10) current.correct += 1;
        totals.set(prediction.userId, current);
      }
      const leaderboard = [...totals.values()]
        .sort((left, right) => right.points - left.points || right.correct - left.correct || left.name.localeCompare(right.name))
        .map((entry, index) => ({ rank: index + 1, ...entry }));
      return sendJson(response, 200, { leaderboard });
    }
    if (segments[3] === "predictions" && request.method === "POST") {
      if (!user) return sendJson(response, 401, { error: "Sign in to make a prediction." });
      const body = await readJson(request);
      const innings = Number(body.innings);
      const over = Number(body.over);
      const bucket = body.bucket;
      if (!Number.isInteger(innings) || innings < 1 || !Number.isInteger(over) || over < 1 || !BUCKETS.includes(bucket)) {
        return sendJson(response, 400, { error: "Provide a valid innings, over, and bucket (0-5, 6-10, or 11+)." });
      }
      if (innings !== match.currentInnings) {
        return sendJson(response, 409, { error: "Predictions are only open for the current innings." });
      }
      const currentOver = Math.floor(match.score.legalBalls / 6) + 1;
      if (over < currentOver || match.lockedOvers.includes(`${innings}:${over}`)) {
        return sendJson(response, 409, { error: "That over has already started; predictions are locked." });
      }
      if (match.predictions.some((item) => item.userId === user.id && item.innings === innings && item.over === over)) {
        return sendJson(response, 409, { error: "You already predicted this over." });
      }
      const prediction = {
        id: crypto.randomUUID(),
        userId: user.id,
        name: user.name,
        innings,
        over,
        bucket,
        points: null,
        createdAt: new Date().toISOString()
      };
      match.predictions.push(prediction);
      await persist();
      return sendJson(response, 201, { prediction });
    }
    if (segments[3] === "chat" && request.method === "POST") {
      if (!user) return sendJson(response, 401, { error: "Sign in to join the chat." });
      const body = await readJson(request);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text || text.length > 500) {
        return sendJson(response, 400, { error: "Message must be between 1 and 500 characters." });
      }
      const now = Date.now();
      const recent = (chatTimestamps.get(user.id) || []).filter((timestamp) => now - timestamp < 10_000);
      if (recent.length >= 5) return sendJson(response, 429, { error: "You can send up to 5 messages every 10 seconds." });
      let blocked;
      try {
        blocked = await moderateText(text);
      } catch (error) {
        console.error("Chat moderation failed:", error);
        return sendJson(response, 503, { error: "Chat moderation is temporarily unavailable. Please try again." });
      }
      if (blocked) return sendJson(response, 422, { error: "That message was blocked by chat moderation." });
      recent.push(now);
      chatTimestamps.set(user.id, recent);
      const message = {
        id: crypto.randomUUID(),
        userId: user.id,
        name: user.name,
        text,
        createdAt: new Date(now).toISOString()
      };
      match.chat.push(message);
      if (match.chat.length > 500) match.chat.splice(0, match.chat.length - 500);
      await persist();
      broadcast(match.id, { type: "chat", message });
      return sendJson(response, 201, { message });
    }
    if (segments[3] === "chat" && request.method === "GET") {
      return sendJson(response, 200, { messages: match.chat.slice(-100) });
    }
    if (segments[3] === "ask" && request.method === "POST") {
      const body = await readJson(request);
      const question = typeof body.question === "string" ? body.question.trim().slice(0, 300) : "";
      if (!question) return sendJson(response, 400, { error: "Ask a question about this match." });
      try {
        const facts = answerFromMatch(question, match);
        return sendJson(response, 200, { answer: await generateAnswer(question, facts) });
      } catch (error) {
        console.error("Match Q&A failed:", error);
        return sendJson(response, 503, { error: "Match answers are temporarily unavailable. Please try again." });
      }
    }
    if (segments[3] === "simulate" && request.method === "POST") {
      if (!user || user.role !== "admin") return sendJson(response, 403, { error: "Admin access is required." });
      const ball = createBall(match);
      await persist();
      broadcast(match.id, { type: "ball", ...ball });
      requestCommentary(match, ball);
      return sendJson(response, 201, { ball });
    }
    return sendJson(response, 404, { error: "Route not found." });
  }

  function answerFromMatch(question, match) {
    const normalized = question.toLowerCase();
    const summary = getMatchSummary(match);
    if (/\b(final|predict|prediction|will|going to|expect)\b/.test(normalized)) {
      return "That information is not available yet. I can only report facts already recorded in the match data, not predict future events.";
    }
    if (/\b(top scorer|leading batter|highest scorer|most runs)\b/.test(normalized)) {
      const scores = new Map();
      for (const ball of match.balls) {
        if (ball.innings !== match.currentInnings) continue;
        scores.set(ball.batter, (scores.get(ball.batter) || 0) + ball.batterRuns);
      }
      const top = [...scores.entries()].sort((left, right) => right[1] - left[1])[0];
      return top ? `${top[0]} is the top scorer with ${top[1]} runs in the current innings.` : "There are no batter runs recorded in the current innings yet.";
    }
    if (/\b(score|runs|wickets|overs|run rate|current total)\b/.test(normalized)) {
      return `${summary.battingTeam} are ${summary.score.runs}/${summary.score.wickets} after ${summary.score.overs} overs (run rate ${summary.score.runRate}).`;
    }
    if (/\b(last ball|last delivery|what happened)\b/.test(normalized)) {
      const lastBall = match.balls[match.balls.length - 1];
      return lastBall ? lastBall.commentary : "No deliveries have been recorded yet.";
    }
    if (/\b(venue|where)\b/.test(normalized)) return `The match is being played at ${match.venue}.`;
    return "I can answer questions about the stored score, run rate, leading batter, last delivery, or venue. That information is not available for this question.";
  }

  function completeInningsIfNeeded(match) {
    if (match.score.legalBalls < 120 && match.score.wickets < 10) return;
    match.inningsScores[String(match.currentInnings)] = { ...match.score };
    match.currentInnings += 1;
    match.score = { runs: 0, wickets: 0, legalBalls: 0 };
  }

  function createBall(match) {
    const seq = match.nextSeq++;
    const patternIndex = (seq - 1) % BALL_PATTERN.length;
    const batter = BATTERS[Math.floor((seq - 1) / 4) % BATTERS.length];
    const over = Math.floor(match.score.legalBalls / 6) + 1;
    const overKey = `${match.currentInnings}:${over}`;
    if (!match.lockedOvers.includes(overKey)) match.lockedOvers.push(overKey);
    const isWide = seq % 19 === 0;
    const ballInOver = match.score.legalBalls % 6 + 1;
    const batterRuns = isWide ? 0 : BALL_PATTERN[patternIndex];
    const wicket = !isWide && seq % 31 === 0;
    const runs = batterRuns + (isWide ? 1 : 0);
    match.score.runs += runs;
    if (wicket) match.score.wickets += 1;
    if (!isWide) match.score.legalBalls += 1;
    const ball = {
      type: "ball",
      seq,
      innings: match.currentInnings,
      over,
      ballInOver,
      batter,
      bowler: BOWLERS[Math.floor((seq - 1) / 6) % BOWLERS.length],
      runs,
      batterRuns,
      wickets: wicket ? 1 : 0,
      isLegal: !isWide,
      extras: isWide ? 1 : 0,
      score: {
        runs: match.score.runs,
        wickets: match.score.wickets,
        legalBalls: match.score.legalBalls,
        overs: oversFromBalls(match.score.legalBalls),
        runRate: match.score.legalBalls
          ? Number((match.score.runs / (match.score.legalBalls / 6)).toFixed(2))
          : 0
      },
      commentary: "",
      timestamp: new Date().toISOString()
    };
    ball.commentary = fallbackCommentaryForBall(ball);
    match.balls.push(ball);
    settlePredictions(match, ball);
    completeInningsIfNeeded(match);
    return ball;
  }

  function fallbackCommentaryForBall(ball) {
    if (ball.wickets) return `WICKET! ${ball.batter} is out — ${ball.score.runs}/${ball.score.wickets}.`;
    if (ball.batterRuns === 6) return `SIX! ${ball.batter} launches it into the stands.`;
    if (ball.batterRuns === 4) return `FOUR! ${ball.batter} finds the boundary.`;
    if (!ball.runs) return `Dot ball. ${ball.bowler} keeps the pressure on.`;
    if (ball.runs === 1) return `A quick single for ${ball.batter}.`;
    return `${ball.batter} adds ${ball.runs} runs to the total.`;
  }

  function settlePredictions(match, ball) {
    const overClosed = ball.isLegal && match.score.legalBalls > 0 && match.score.legalBalls % 6 === 0;
    const inningsClosed = match.score.wickets >= 10 || match.score.legalBalls >= 120;
    if (!overClosed && !inningsClosed) return;
    const innings = ball.innings;
    const over = ball.over;
    const overBalls = match.balls.filter((item) => item.innings === innings && item.over === over);
    const runs = overBalls.reduce((total, item) => total + item.runs, 0);
    const actual = bucketFor(runs);
    for (const prediction of match.predictions) {
      if (prediction.innings === innings && prediction.over === over && prediction.points === null) {
        prediction.actualBucket = actual;
        prediction.points = rankForBucket(prediction.bucket, actual);
      }
    }
  }

  function requestCommentary(match, ball) {
    generateCommentary(ball).then(async (commentary) => {
      const storedBall = match.balls.find((entry) => entry.seq === ball.seq);
      if (!storedBall) return;
      storedBall.commentary = commentary;
      await persist();
      broadcast(match.id, { type: "commentary", seq: ball.seq, commentary });
    }).catch((error) => {
      console.error(`Commentary generation failed for ${match.id} ball ${ball.seq}:`, error);
    });
  }

  const publicRoot = path.join(__dirname, "..", "public");
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      try {
        await handleApi(request, response, url);
      } catch (error) {
        if (response.headersSent) return response.end();
        console.error("API request failed:", error);
        sendJson(response, error.status || 500, { error: error.status ? error.message : "An unexpected server error occurred." });
      }
      return;
    }
    if (url.pathname === "/ws") return;
    const requestedPath = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    const filePath = path.resolve(publicRoot, requestedPath);
    if (!filePath.startsWith(`${publicRoot}${path.sep}`) && filePath !== path.join(publicRoot, "index.html")) {
      response.writeHead(403);
      return response.end("Forbidden");
    }
    fs.readFile(filePath, (error, content) => {
      if (error) {
        response.writeHead(404);
        return response.end("Not found");
      }
      response.writeHead(200, { "content-type": MIME_TYPES[path.extname(filePath)] || "application/octet-stream" });
      response.end(content);
    });
  });

  const websocketServer = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname !== "/ws" || !url.searchParams.get("matchId")) {
      socket.destroy();
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      websocketServer.emit("connection", websocket, request);
    });
  });
  websocketServer.on("connection", (socket, request) => {
    const url = new URL(request.url, "http://localhost");
    const matchId = url.searchParams.get("matchId");
    const match = getMatch(state, matchId);
    const sinceText = url.searchParams.get("since") || "0";
    if (!match || !/^\d+$/.test(sinceText) || !Number.isSafeInteger(Number(sinceText))) {
      socket.close(1008, "Invalid match or sequence");
      return;
    }
    const since = Number(sinceText);
    for (const ball of match.balls) {
      if (ball.seq > since) socket.send(JSON.stringify({ type: "ball", ...ball }));
    }
    if (!clients.has(matchId)) clients.set(matchId, new Set());
    clients.get(matchId).add(socket);
    socket.on("close", () => {
      clients.get(matchId).delete(socket);
      if (!clients.get(matchId).size) clients.delete(matchId);
    });
  });

  function startSimulator(interval = 2500) {
    if (simulatorTimer) return;
    simulatorTimer = setInterval(() => {
      const match = getMatch(state, "demo");
      if (!match || closing) return;
      const ball = createBall(match);
      broadcast(match.id, { type: "ball", ...ball });
      requestCommentary(match, ball);
      void persist().catch((error) => console.error("Could not persist simulator delivery:", error));
    }, interval);
    simulatorTimer.unref();
  }

  function listen(port = 0, host = "127.0.0.1") {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve(server.address());
      });
    });
  }

  async function close() {
    closing = true;
    if (simulatorTimer) clearInterval(simulatorTimer);
    for (const sockets of clients.values()) {
      for (const socket of sockets) socket.close();
    }
    websocketServer.close();
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    await persist();
    await store.flush();
  }

  if (options.simulatorEnabled !== false) startSimulator();
  return { server, state, listen, close, createBall, startSimulator };
}

if (require.main === module) {
  const app = createApplication({ simulatorEnabled: false });
  const port = Number(process.env.PORT || 3000);
  app.listen(port, "0.0.0.0").then((address) => {
    console.log(`Krikbuzz Live is running at http://localhost:${address.port}`);
    app.startSimulator(Number(process.env.BALL_INTERVAL_MS || 2500));
  }).catch((error) => {
    console.error("Could not start Krikbuzz Live:", error);
    process.exitCode = 1;
  });
}

module.exports = { createApplication, getMatchSummary, bucketFor, rankForBucket };

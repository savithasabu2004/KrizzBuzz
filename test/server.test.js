const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const WebSocket = require("ws");
const { createApplication, bucketFor, rankForBucket } = require("../src/server");
const { isGroundedRephrase } = require("../src/ai");

async function withApp(run) {
  const directory = path.join(os.tmpdir(), `krikbuzz-test-${crypto.randomUUID()}`);
  const app = createApplication({
    dataFile: path.join(directory, "store.json"),
    tokenSecret: "test-secret",
    simulatorEnabled: false
  });
  const address = await app.listen(0);
  try {
    await run(`http://127.0.0.1:${address.port}`, app);
  } finally {
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function jsonRequest(baseUrl, route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  return { response, body: await response.json() };
}

async function signup(baseUrl, email = "fan@example.com") {
  const result = await jsonRequest(baseUrl, "/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({ email, password: "correct-horse", name: "Match Fan" })
  });
  assert.equal(result.response.status, 200);
  return result.body;
}

test("health, signup, login, and protected fan actions follow the API contract", async () => {
  await withApp(async (baseUrl) => {
    const health = await jsonRequest(baseUrl, "/api/health");
    assert.deepEqual(health.body, { status: "ok" });
    const account = await signup(baseUrl);
    assert.equal(account.user.role, "fan");
    const login = await jsonRequest(baseUrl, "/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "fan@example.com", password: "correct-horse" })
    });
    assert.equal(login.body.user.id, account.user.id);
    assert.equal(login.response.status, 200);
    const unauthorized = await jsonRequest(baseUrl, "/api/matches/demo/predictions", {
      method: "POST",
      body: JSON.stringify({ innings: 1, over: 1, bucket: "0-5" })
    });
    assert.equal(unauthorized.response.status, 401);
  });
});

test("balls have ordered sequences, replay after since, and grounded answers refuse unknown data", async () => {
  await withApp(async (baseUrl, app) => {
    const match = app.state.matches[0];
    const first = app.createBall(match);
    const second = app.createBall(match);
    const all = await jsonRequest(baseUrl, "/api/matches/demo/balls?since=0");
    assert.deepEqual(all.body.balls.map((ball) => ball.seq), [first.seq, second.seq]);
    const replay = await jsonRequest(baseUrl, `/api/matches/demo/balls?since=${first.seq}`);
    assert.deepEqual(replay.body.balls.map((ball) => ball.seq), [second.seq]);
    const ask = await jsonRequest(baseUrl, "/api/matches/demo/ask", {
      method: "POST",
      body: JSON.stringify({ question: "Who is the top scorer?" })
    });
    assert.match(ask.body.answer, /top scorer with \d+ runs/);
    const unsupported = await jsonRequest(baseUrl, "/api/matches/demo/ask", {
      method: "POST",
      body: JSON.stringify({ question: "What will the final score be?" })
    });
    assert.match(unsupported.body.answer, /not available/);
  });
});

test("scorecard uses legal balls and settles the over prediction with the correct bucket", async () => {
  await withApp(async (baseUrl, app) => {
    const account = await signup(baseUrl);
    const headers = { authorization: `Bearer ${account.token}` };
    const prediction = await jsonRequest(baseUrl, "/api/matches/demo/predictions", {
      method: "POST",
      headers,
      body: JSON.stringify({ innings: 1, over: 1, bucket: "6-10" })
    });
    assert.equal(prediction.response.status, 201);
    for (let index = 0; index < 6; index += 1) app.createBall(app.state.matches[0]);
    const summary = await jsonRequest(baseUrl, "/api/matches/demo");
    assert.equal(summary.body.match.score.runs, 8);
    assert.equal(summary.body.match.score.legalBalls, 6);
    assert.equal(summary.body.match.score.overs, "1.0");
    assert.equal(summary.body.match.score.runRate, 8);
    const leaderboard = await jsonRequest(baseUrl, "/api/matches/demo/leaderboard");
    assert.equal(leaderboard.body.leaderboard[0].points, 10);
  });
});

test("websocket sends every missed ball in order before live deliveries", async () => {
  await withApp(async (baseUrl, app) => {
    const match = app.state.matches[0];
    const first = app.createBall(match);
    const second = app.createBall(match);
    const address = new URL(baseUrl);
    const socket = new WebSocket(`ws://${address.host}/ws?matchId=demo&since=${first.seq}`);
    try {
      const messages = await new Promise((resolve, reject) => {
        const received = [];
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for replay")), 1500);
        socket.on("message", (message) => {
          received.push(JSON.parse(message.toString()));
          if (received.length === 1) {
            clearTimeout(timeout);
            resolve(received);
          }
        });
        socket.on("error", reject);
      });
      assert.deepEqual(messages.map((message) => message.seq), [second.seq]);
      assert.ok(messages.every((message) => message.type === "ball"));
      const liveMessage = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for live ball")), 1500);
        socket.once("message", (message) => {
          clearTimeout(timeout);
          resolve(JSON.parse(message.toString()));
        });
        socket.once("error", reject);
      });
      app.startSimulator(10);
      const liveBall = await liveMessage;
      assert.equal(liveBall.type, "ball");
      assert.equal(liveBall.seq, second.seq + 1);
    } finally {
      socket.close();
    }
  });
});

test("predictions are unique per over, lock when it starts, and chat enforces moderation and rate limits", async () => {
  await withApp(async (baseUrl, app) => {
    const account = await signup(baseUrl);
    const headers = { authorization: `Bearer ${account.token}` };
    const forbiddenSimulation = await jsonRequest(baseUrl, "/api/matches/demo/simulate", {
      method: "POST",
      headers,
      body: "{}"
    });
    assert.equal(forbiddenSimulation.response.status, 403);
    const pick = await jsonRequest(baseUrl, "/api/matches/demo/predictions", {
      method: "POST",
      headers,
      body: JSON.stringify({ innings: 1, over: 1, bucket: "6-10" })
    });
    assert.equal(pick.response.status, 201);
    const duplicate = await jsonRequest(baseUrl, "/api/matches/demo/predictions", {
      method: "POST",
      headers,
      body: JSON.stringify({ innings: 1, over: 1, bucket: "0-5" })
    });
    assert.equal(duplicate.response.status, 409);
    app.createBall(app.state.matches[0]);
    const locked = await jsonRequest(baseUrl, "/api/matches/demo/predictions", {
      method: "POST",
      headers,
      body: JSON.stringify({ innings: 1, over: 1, bucket: "0-5" })
    });
    assert.equal(locked.response.status, 409);
    const abusive = await jsonRequest(baseUrl, "/api/matches/demo/chat", {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "You are a shit player" })
    });
    assert.equal(abusive.response.status, 422);
    for (let index = 0; index < 5; index += 1) {
      const sent = await jsonRequest(baseUrl, "/api/matches/demo/chat", {
        method: "POST",
        headers,
        body: JSON.stringify({ text: `Great shot ${index}` })
      });
      assert.equal(sent.response.status, 201);
    }
    const limited = await jsonRequest(baseUrl, "/api/matches/demo/chat", {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "One more message" })
    });
    assert.equal(limited.response.status, 429);
  });
});

test("only configured admin email can simulate and scoring helpers use adjacent buckets", async () => {
  const priorAdmin = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = "admin@example.com";
  try {
    await withApp(async (baseUrl) => {
      const admin = await signup(baseUrl, "admin@example.com");
      assert.equal(admin.user.role, "admin");
      const result = await jsonRequest(baseUrl, "/api/matches/demo/simulate", {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}` },
        body: "{}"
      });
      assert.equal(result.response.status, 201);
      assert.equal(bucketFor(10), "6-10");
      assert.equal(rankForBucket("0-5", "6-10"), 3);
      assert.equal(rankForBucket("0-5", "11+"), 0);
    });
  } finally {
    if (priorAdmin === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = priorAdmin;
  }
});

test("AI answer guard rejects added words and fabricated numeric values", () => {
  const fact = "India are 8/0 after 1.0 overs (run rate 8).";
  assert.equal(isGroundedRephrase("India are 8/0 after 1.0 overs (run rate 8).", fact), true);
  assert.equal(isGroundedRephrase("India are 80/0 after 1.0 overs (run rate 80).", fact), false);
  assert.equal(isGroundedRephrase("India are flying at 8/0 after 1.0 overs.", fact), false);
});

const fs = require("node:fs");
const path = require("node:path");

function createInitialState() {
  return {
    users: [],
    matches: [
      {
        id: "demo",
        title: "India vs Australia",
        competition: "KRIKBUZZ PREMIER LEAGUE",
        venue: "Wankhede Stadium, Mumbai",
        format: "T20",
        status: "live",
        currentInnings: 1,
        nextSeq: 1,
        lockedOvers: [],
        score: { runs: 0, wickets: 0, legalBalls: 0 },
        inningsScores: {},
        balls: [],
        predictions: [],
        chat: [],
        createdAt: new Date().toISOString()
      }
    ]
  };
}

function createStore(filePath) {
  const resolvedPath = path.resolve(filePath);
  let state = createInitialState();

  try {
    const saved = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
    if (saved && Array.isArray(saved.users) && Array.isArray(saved.matches)) {
      state = saved;
      if (!state.matches.some((match) => match.id === "demo")) {
        state.matches.push(createInitialState().matches[0]);
      }
      for (const match of state.matches) {
        if (!Array.isArray(match.lockedOvers)) match.lockedOvers = [];
        if (!match.inningsScores || typeof match.inningsScores !== "object") match.inningsScores = {};
        if (!Array.isArray(match.balls)) match.balls = [];
        if (!Array.isArray(match.predictions)) match.predictions = [];
        if (!Array.isArray(match.chat)) match.chat = [];
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new Error(`Could not load persistent data at ${resolvedPath}: ${error.message}`);
    }
  }

  let pendingWrite = Promise.resolve();
  function save() {
    const snapshot = JSON.stringify(state, null, 2);
    pendingWrite = pendingWrite.catch(() => {}).then(async () => {
      await fs.promises.mkdir(path.dirname(resolvedPath), { recursive: true });
      const temporaryPath = `${resolvedPath}.${process.pid}.tmp`;
      await fs.promises.writeFile(temporaryPath, snapshot, "utf8");
      await fs.promises.rename(temporaryPath, resolvedPath);
    });
    return pendingWrite;
  }

  return {
    state,
    save,
    flush: () => pendingWrite
  };
}

module.exports = { createStore };

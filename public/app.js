const matchId = "demo";
const tokenKey = "krikbuzz-token";
const userKey = "krikbuzz-user";
const ballLimit = 18;
let token = localStorage.getItem(tokenKey);
let currentUser = readStoredUser();
let match = null;
let lastSeq = 0;
let allBalls = [];
let currentOverBalls = [];
let websocket = null;
let reconnectTimer = null;
let reconnectDelay = 750;
let authMode = "login";
let selectedBucket = "";
let toastTimer = null;
let lastLeaderboardRefresh = 0;

const byId = (id) => document.getElementById(id);
const authDialog = byId("auth-dialog");
const ballNumbers = (ball) => ball.wickets ? "W" : ball.runs === 0 ? "•" : `+${ball.runs}`;
const escapeText = (value) => {
  const node = document.createElement("span");
  node.textContent = value;
  return node.innerHTML;
};

function readStoredUser() {
  try {
    return JSON.parse(localStorage.getItem(userKey) || "null");
  } catch {
    return null;
  }
}

async function api(path, options = {}) {
  const headers = { "content-type": "application/json", ...(options.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(path, { ...options, headers });
  let body;
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  if (!response.ok) {
    const error = new Error(body.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return body;
}

function showToast(message) {
  const toast = byId("toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 3200);
}

function renderUser() {
  byId("auth-open").hidden = Boolean(currentUser);
  byId("user-menu").hidden = !currentUser;
  byId("user-name").textContent = currentUser ? currentUser.name : "";
  byId("chat-input").disabled = !currentUser;
  byId("chat-input").placeholder = currentUser ? "Say something to the fans..." : "Sign in to join the fan zone";
}

function setConnection(status) {
  const dot = byId("connection-dot");
  dot.classList.toggle("connected", status === "connected");
  dot.classList.toggle("disconnected", status === "disconnected");
  byId("connection-label").textContent = status === "connected"
    ? "Live · reconnect catches you up"
    : status === "disconnected" ? "Reconnecting to live score" : "Connecting to live score";
}

function updateScoreboard() {
  if (!match) return;
  const ordinal = match.innings % 100 >= 11 && match.innings % 100 <= 13
    ? `${match.innings}TH`
    : `${match.innings}${({ 1: "ST", 2: "ND", 3: "RD" })[match.innings % 10] || "TH"}`;
  byId("competition").textContent = match.competition;
  byId("venue").textContent = match.venue;
  byId("batting-team").textContent = match.battingTeam.toUpperCase();
  byId("bowling-team").textContent = match.bowlingTeam.toUpperCase();
  byId("score-total").innerHTML = `${match.score.runs}<span>/${match.score.wickets}</span>`;
  byId("opponent-score").textContent = match.opponentScore
    ? `${match.opponentScore.runs}/${match.opponentScore.wickets}`
    : "—";
  byId("opponent-overs").textContent = match.opponentScore
    ? `${match.opponentScore.overs} OVERS`
    : "YET TO BAT";
  byId("score-overs").textContent = `${match.score.overs} OVERS`;
  byId("run-rate").textContent = Number(match.score.runRate).toFixed(2);
  byId("innings-label").textContent = `${ordinal} INNINGS`;
}

function renderOverStrip() {
  const strip = byId("over-strip");
  const latest = allBalls[allBalls.length - 1];
  const over = latest ? latest.over : match ? Math.floor(match.score.legalBalls / 6) + 1 : 1;
  const innings = latest ? latest.innings : match ? match.innings : 1;
  currentOverBalls = allBalls.filter((ball) => ball.innings === innings && ball.over === over).slice(-6);
  strip.replaceChildren();
  const label = document.createElement("span");
  label.className = "over-label";
  label.textContent = "THIS OVER";
  strip.append(label);
  if (!currentOverBalls.length) {
    const empty = document.createElement("span");
    empty.className = "over-empty";
    empty.textContent = "First ball coming up";
    strip.append(empty);
    return;
  }
  currentOverBalls.forEach((ball) => {
    const item = document.createElement("span");
    item.className = `over-ball${ball.wickets ? " wicket" : ball.runs >= 4 ? " boundary" : ""}`;
    item.textContent = ballNumbers(ball);
    item.setAttribute("aria-label", `${ball.over}.${ball.ballInOver}: ${ball.wickets ? "wicket" : `${ball.runs} runs`}`);
    strip.append(item);
  });
}

function renderFeed() {
  const feed = byId("feed-list");
  const recent = allBalls.slice(-ballLimit).reverse();
  feed.replaceChildren();
  if (!recent.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = '<span class="empty-ball">◉</span><strong>Settling in...</strong><span>The live feed will appear here as the action unfolds.</span>';
    feed.append(empty);
    byId("batter-meta").textContent = "Waiting for first ball";
    byId("bowler-meta").textContent = "—";
    byId("last-ball-meta").textContent = "Match is about to begin";
    renderOverStrip();
    return;
  }
  for (const ball of recent) {
    const row = document.createElement("article");
    row.className = "ball-row";
    row.dataset.seq = ball.seq;
    const resultClass = ball.wickets ? "wicket" : ball.runs >= 4 ? "boundary" : "";
    row.innerHTML = `<span class="ball-over">${ball.over}.${ball.ballInOver}</span><span class="ball-result ${resultClass}">${escapeText(ballNumbers(ball))}</span><span class="ball-commentary"><span class="ball-text">${escapeText(ball.commentary || `${ball.batter} — ${ball.runs} run${ball.runs === 1 ? "" : "s"}.`)}</span><small>${escapeText(ball.batter)}${ball.wickets ? " · WICKET" : ball.extras ? " · WIDE" : ""}</small></span>`;
    feed.append(row);
  }
  const latest = allBalls[allBalls.length - 1];
  byId("batter-meta").textContent = latest.batter;
  byId("bowler-meta").textContent = latest.bowler;
  byId("last-ball-meta").textContent = latest.wickets ? "Wicket" : `${latest.runs} run${latest.runs === 1 ? "" : "s"} · ${latest.over}.${latest.ballInOver}`;
  renderOverStrip();
}

function addBall(ball) {
  if (!ball || !Number.isInteger(ball.seq) || ball.seq <= lastSeq) return;
  const inningsChanged = Boolean(match && ball.innings !== match.innings);
  lastSeq = ball.seq;
  allBalls.push(ball);
  match = match || {};
  if (match.score && ball.innings === match.innings) {
    match.score = { ...ball.score };
  }
  updateScoreboard();
  renderFeed();
  if (Date.now() - lastLeaderboardRefresh >= 10_000) void refreshLeaderboard();
  if (inningsChanged || ball.score.legalBalls >= 120 || ball.score.wickets >= 10) {
    void refreshMatchSummary();
  }
}

async function refreshMatchSummary() {
  try {
    const result = await api(`/api/matches/${matchId}`);
    match = result.match;
    updateScoreboard();
    updatePredictionCopy();
  } catch (error) {
    console.warn("Could not refresh match summary:", error.message);
  }
}

function connectWebsocket() {
  clearTimeout(reconnectTimer);
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  websocket = new WebSocket(`${protocol}//${location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${lastSeq}`);
  websocket.addEventListener("open", () => {
    reconnectDelay = 750;
    setConnection("connected");
  });
  websocket.addEventListener("message", (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }
    if (data.type === "ball") addBall(data);
    if (data.type === "commentary") {
      const ball = allBalls.find((entry) => entry.seq === data.seq);
      if (ball) {
        ball.commentary = data.commentary;
        const row = document.querySelector(`.ball-row[data-seq="${data.seq}"] .ball-text`);
        if (row) row.textContent = data.commentary;
      }
    }
    if (data.type === "chat") addChatMessage(data.message);
  });
  websocket.addEventListener("close", () => {
    setConnection("disconnected");
    reconnectTimer = setTimeout(connectWebsocket, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.8, 10000);
  });
  websocket.addEventListener("error", () => websocket.close());
}

async function refreshLeaderboard() {
  try {
    lastLeaderboardRefresh = Date.now();
    const result = await api(`/api/matches/${matchId}/leaderboard`);
    const list = byId("leaderboard-list");
    list.replaceChildren();
    if (!result.leaderboard.length) {
      const empty = document.createElement("li");
      empty.className = "leaderboard-empty";
      empty.textContent = "Make a prediction to get on the board.";
      list.append(empty);
      return;
    }
    result.leaderboard.slice(0, 5).forEach((fan) => {
      const item = document.createElement("li");
      const initials = fan.name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
      item.innerHTML = `<span class="leader-rank${fan.rank === 1 ? " first" : ""}">${String(fan.rank).padStart(2, "0")}</span><span class="leader-fan"><span class="leader-avatar">${escapeText(initials)}</span><strong>${escapeText(fan.name)}</strong></span><span class="leader-points">${fan.points}</span>`;
      list.append(item);
    });
  } catch (error) {
    console.warn("Could not refresh leaderboard:", error.message);
  }
}

function addChatMessage(message) {
  if (!message || document.querySelector(`[data-chat-id="${CSS.escape(message.id)}"]`)) return;
  const feed = byId("chat-messages");
  feed.querySelector(".chat-empty")?.remove();
  const row = document.createElement("article");
  row.className = "chat-message-row";
  row.dataset.chatId = message.id;
  const initials = message.name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
  const timestamp = new Date(message.createdAt);
  row.innerHTML = `<span class="chat-message-avatar">${escapeText(initials)}</span><div class="chat-message-copy"><strong>${escapeText(message.name)}</strong><time>${timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time><p>${escapeText(message.text)}</p></div>`;
  feed.append(row);
  while (feed.children.length > 60) feed.firstElementChild.remove();
  feed.scrollTop = feed.scrollHeight;
  byId("chat-count").textContent = `${feed.querySelectorAll(".chat-message-row").length} messages`;
}

async function loadChat() {
  try {
    const result = await api(`/api/matches/${matchId}/chat`);
    result.messages.forEach(addChatMessage);
  } catch (error) {
    console.warn("Could not load fan chat:", error.message);
  }
}

async function loadMatch() {
  try {
    const result = await api(`/api/matches/${matchId}`);
    match = result.match;
    updateScoreboard();
    const feed = await api(`/api/matches/${matchId}/balls?since=0`);
    allBalls = feed.balls.slice(-ballLimit);
    lastSeq = allBalls.length ? allBalls[allBalls.length - 1].seq : 0;
    renderFeed();
    byId("match-status").textContent = match.status === "live" ? "MATCH IN PROGRESS" : match.status.toUpperCase();
    updatePredictionCopy();
    connectWebsocket();
  } catch (error) {
    byId("feed-error").hidden = false;
    byId("feed-error").textContent = `${error.message} — refresh to try again.`;
    setConnection("disconnected");
  }
}

function updatePredictionCopy() {
  if (!match) return;
  let over = Math.floor(match.score.legalBalls / 6) + 1;
  if (match.score.legalBalls % 6 !== 0) over += 1;
  byId("prediction-copy").textContent = `How many runs will ${match.battingTeam} score in over ${over}?`;
  byId("prediction-form").dataset.innings = match.innings;
  byId("prediction-form").dataset.over = over;
}

function setAuthMode(mode) {
  authMode = mode;
  document.querySelectorAll(".auth-tabs button").forEach((button) => {
    button.setAttribute("aria-selected", String(button.dataset.mode === mode));
  });
  const signup = mode === "signup";
  byId("auth-name-wrap").hidden = !signup;
  byId("auth-name").hidden = !signup;
  byId("auth-name").required = signup;
  byId("auth-password").autocomplete = signup ? "new-password" : "current-password";
  byId("auth-title").textContent = signup ? "Join the stands" : "Welcome to the stands";
  byId("auth-submit").firstChild.textContent = signup ? "Create account " : "Sign in ";
  byId("auth-message").textContent = "";
}

function requestAuth() {
  authDialog.showModal();
  setAuthMode("login");
}

byId("auth-open").addEventListener("click", requestAuth);
document.querySelectorAll(".auth-tabs button").forEach((button) => {
  button.addEventListener("click", () => setAuthMode(button.dataset.mode));
});
byId("auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = byId("auth-submit");
  button.disabled = true;
  byId("auth-message").textContent = "";
  const body = Object.fromEntries(new FormData(event.currentTarget));
  try {
    const result = await api(`/api/auth/${authMode === "signup" ? "signup" : "login"}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {}
    });
    token = result.token;
    currentUser = result.user;
    localStorage.setItem(tokenKey, token);
    localStorage.setItem(userKey, JSON.stringify(currentUser));
    renderUser();
    authDialog.close();
    showToast(`You're in, ${currentUser.name.split(" ")[0]}. Enjoy the match!`);
  } catch (error) {
    byId("auth-message").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
byId("sign-out").addEventListener("click", () => {
  token = null;
  currentUser = null;
  localStorage.removeItem(tokenKey);
  localStorage.removeItem(userKey);
  renderUser();
  showToast("You've signed out.");
});
byId("auth-dialog").addEventListener("click", (event) => {
  if (event.target === authDialog) authDialog.close();
});

document.querySelectorAll(".bucket-button").forEach((button) => {
  button.addEventListener("click", () => {
    selectedBucket = button.dataset.bucket;
    byId("prediction-bucket").value = selectedBucket;
    document.querySelectorAll(".bucket-button").forEach((choice) => choice.classList.toggle("selected", choice === button));
    byId("prediction-message").textContent = "";
  });
});
byId("prediction-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = byId("prediction-message");
  if (!currentUser) {
    requestAuth();
    message.textContent = "Sign in to lock in your prediction.";
    return;
  }
  if (!selectedBucket) {
    message.textContent = "Choose a run range first.";
    return;
  }
  const submit = byId("prediction-submit");
  submit.disabled = true;
  try {
    const result = await api(`/api/matches/${matchId}/predictions`, {
      method: "POST",
      body: JSON.stringify({
        innings: Number(byId("prediction-form").dataset.innings),
        over: Number(byId("prediction-form").dataset.over),
        bucket: selectedBucket
      })
    });
    message.textContent = `Locked for over ${result.prediction.over}. Good luck!`;
    selectedBucket = "";
    document.querySelectorAll(".bucket-button").forEach((button) => button.classList.remove("selected"));
    await refreshLeaderboard();
  } catch (error) {
    message.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

byId("chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentUser) {
    requestAuth();
    byId("chat-message").textContent = "Sign in to join the fan zone.";
    return;
  }
  const input = byId("chat-input");
  const status = byId("chat-message");
  const text = input.value.trim();
  if (!text) return;
  status.classList.remove("error");
  try {
    const result = await api(`/api/matches/${matchId}/chat`, { method: "POST", body: JSON.stringify({ text }) });
    addChatMessage(result.message);
    input.value = "";
    status.textContent = "Message sent. Keep it fun!";
  } catch (error) {
    status.textContent = error.message;
    status.classList.add("error");
  }
});

async function askQuestion(question) {
  const answer = byId("ask-answer");
  answer.hidden = false;
  answer.textContent = "Checking the match data...";
  try {
    const result = await api(`/api/matches/${matchId}/ask`, {
      method: "POST",
      body: JSON.stringify({ question })
    });
    answer.textContent = result.answer;
  } catch (error) {
    answer.textContent = error.message;
  }
}
byId("ask-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = byId("ask-input");
  const question = input.value.trim();
  if (!question) return;
  input.value = "";
  void askQuestion(question);
});
document.querySelectorAll(".suggested-questions button").forEach((button) => {
  button.addEventListener("click", () => {
    byId("ask-input").value = button.dataset.question;
    void askQuestion(button.dataset.question);
  });
});
byId("refresh-feed").addEventListener("click", loadMatch);
byId("leaderboard-refresh").addEventListener("click", refreshLeaderboard);

renderUser();
void loadMatch();
void loadChat();
void refreshLeaderboard();

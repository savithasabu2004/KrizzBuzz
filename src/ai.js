const ABUSE_TERMS = /\b(?:fuck(?:er|ing)?|shit(?:ty)?|bitch|bastard|cunt|asshole|slur)\b/i;
const NUMBER_WORDS = new Set([
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty",
  "sixty", "seventy", "eighty", "ninety", "hundred", "thousand"
]);

const configured = Boolean(process.env.AI_API_KEY);

async function askModel(messages, maxTokens = 100) {
  const baseUrl = (process.env.AI_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.AI_API_KEY}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: process.env.AI_MODEL || "llama-3.3-70b-versatile",
      messages,
      temperature: 0.2,
      max_tokens: maxTokens
    }),
    signal: AbortSignal.timeout(3000)
  });
  if (!response.ok) {
    throw new Error(`AI provider returned HTTP ${response.status}`);
  }
  const result = await response.json();
  const content = result.choices && result.choices[0] && result.choices[0].message
    ? result.choices[0].message.content
    : "";
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("AI provider returned an empty response");
  }
  return content.trim();
}

function fallbackCommentary(ball) {
  if (ball.wickets) return `WICKET! ${ball.batter} is out — ${ball.score.runs}/${ball.score.wickets}.`;
  if (ball.batterRuns === 6) return `SIX! ${ball.batter} launches it into the stands.`;
  if (ball.batterRuns === 4) return `FOUR! ${ball.batter} finds the boundary.`;
  if (!ball.runs) return `Dot ball. ${ball.bowler} keeps the pressure on.`;
  if (ball.runs === 1) return `A quick single for ${ball.batter}.`;
  return `${ball.batter} adds ${ball.runs} runs to the total.`;
}

async function generateCommentary(ball) {
  if (!configured) return fallbackCommentary(ball);
  const line = await askModel([
    {
      role: "system",
      content: "Write one short, lively cricket commentary line using only the supplied delivery data. Never add facts, predictions, or statistics not present in it."
    },
    { role: "user", content: JSON.stringify(ball) }
  ], 60);
  return line.replace(/\s+/g, " ").slice(0, 220);
}

async function moderateText(text) {
  if (!configured) return ABUSE_TERMS.test(text);
  const result = await askModel([
    {
      role: "system",
      content: "Moderate one cricket fan chat message. Return only JSON: {\"blocked\":true} for profanity, slurs, targeted harassment, threats, or hateful abuse; otherwise {\"blocked\":false}."
    },
    { role: "user", content: text }
  ], 30);
  let parsed;
  try {
    parsed = JSON.parse(result);
  } catch {
    throw new Error("AI moderation returned an invalid response");
  }
  if (typeof parsed.blocked !== "boolean") {
    throw new Error("AI moderation response is missing its blocked decision");
  }
  return parsed.blocked;
}

function tokenize(text) {
  return text.toLowerCase().match(/[a-z]+|\d+(?:\.\d+)?/g) || [];
}

function isGroundedRephrase(candidate, facts) {
  if (typeof candidate !== "string" || candidate.length > 300) return false;
  const available = new Map();
  for (const token of tokenize(facts)) available.set(token, (available.get(token) || 0) + 1);
  const used = new Map();
  for (const token of tokenize(candidate)) used.set(token, (used.get(token) || 0) + 1);
  const numbersIn = (tokens) => tokens.filter((token) => /^\d/.test(token) || NUMBER_WORDS.has(token)).sort();
  if (JSON.stringify(numbersIn([...used.keys()].flatMap((token) => Array(used.get(token)).fill(token))))
    !== JSON.stringify(numbersIn([...available.keys()].flatMap((token) => Array(available.get(token)).fill(token))))) {
    return false;
  }
  for (const [token, count] of used) {
    if (count > (available.get(token) || 0)) return false;
  }
  return true;
}

async function generateAnswer(question, facts) {
  if (!configured || /not available yet|can answer questions about/i.test(facts)) return facts;
  const answer = await askModel([
    {
      role: "system",
      content: "Answer the question using only the provided match fact. Rephrase it briefly without adding words, names, or numbers that are not in that fact. Keep every numeric value exactly as written. If the fact does not answer the question, return it unchanged."
    },
    { role: "user", content: JSON.stringify({ question, fact: facts }) }
  ], 100);
  return isGroundedRephrase(answer, facts) ? answer : facts;
}

module.exports = { generateCommentary, moderateText, generateAnswer, isGroundedRephrase };

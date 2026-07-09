// server.js
// -----------------------------------------------------------------------
// Local demo server for: Plivo call recording -> download -> Sarvam AI
// transcription -> Claude tone analysis -> results.json "mini database".
// -----------------------------------------------------------------------

require("dotenv").config();

const express = require("express");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const axios = require("axios");
const FormData = require("form-data");
const multer = require("multer");
const cron = require("node-cron");
const session = require("express-session");

const app = express();
const PORT = process.env.PORT || 3000;

// Parse JSON and urlencoded bodies (Plivo posts urlencoded form data).
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
  session({
    secret: process.env.SESSION_SECRET || "demo-secret-change-me",
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 24 * 60 * 60 * 1000 }, // 1 day
  })
);

// Routes Plivo itself hits directly (no browser session, so no login) -
// everything else (dashboard, APIs, uploads) requires an admin login.
const PUBLIC_PATHS = ["/login.html", "/login", "/answer-xml", "/recording-callback"];

function requireAuth(req, res, next) {
  if (PUBLIC_PATHS.includes(req.path) || req.session.loggedIn) return next();
  if (req.path.startsWith("/api/")) {
    return res.status(401).json({ error: "Not logged in" });
  }
  res.redirect("/login.html");
}
app.use(requireAuth);

// Serve the frontend from /public and expose recordings so <audio> tags
// in the browser can play the saved mp3 files directly.
app.use(express.static(path.join(__dirname, "public")));
app.use("/recordings", express.static(path.join(__dirname, "recordings")));

app.post("/login", (req, res) => {
  const { username, password } = req.body;
  if (username === process.env.ADMIN_USERNAME && password === process.env.ADMIN_PASSWORD) {
    req.session.loggedIn = true;
    return res.redirect("/");
  }
  res.redirect("/login.html?error=1");
});

app.get("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/login.html"));
});

const AUDIO_DIR = path.join(__dirname, "recordings", "audio");
const TRANSCRIPT_DIR = path.join(__dirname, "recordings", "transcripts");
const RESULTS_FILE = path.join(__dirname, "results.json");
const WEEKLY_REPORTS_FILE = path.join(__dirname, "weekly_reports.json");

// Used by the "Add MP3" button on the dashboard - accepts a file upload
// straight from the browser instead of needing curl / a local file path.
const upload = multer({ dest: path.join(__dirname, "recordings", "uploads") });

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

// Read results.json (returns [] if missing/corrupt so the demo never crashes).
async function readResults() {
  try {
    const raw = await fsp.readFile(RESULTS_FILE, "utf-8");
    return JSON.parse(raw);
  } catch (err) {
    return [];
  }
}

// Append one entry to results.json (read -> push -> write back).
async function saveResult(entry) {
  const results = await readResults();
  results.push(entry);
  await fsp.writeFile(RESULTS_FILE, JSON.stringify(results, null, 2));
  console.log(`[${entry.call_uuid}] Saved to results.json`);
}

// Read weekly_reports.json (returns [] if missing/corrupt).
async function readWeeklyReports() {
  try {
    const raw = await fsp.readFile(WEEKLY_REPORTS_FILE, "utf-8");
    return JSON.parse(raw);
  } catch (err) {
    return [];
  }
}

// Append one weekly report to weekly_reports.json.
async function saveWeeklyReport(report) {
  const reports = await readWeeklyReports();
  reports.push(report);
  await fsp.writeFile(WEEKLY_REPORTS_FILE, JSON.stringify(reports, null, 2));
}

// Monday 00:00:00 through right-now of the current work week (Mon-Sat).
function getCurrentWeekRange() {
  const now = new Date();
  const day = now.getDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const daysSinceMonday = day === 0 ? 6 : day - 1;

  const weekStart = new Date(now);
  weekStart.setHours(0, 0, 0, 0);
  weekStart.setDate(weekStart.getDate() - daysSinceMonday);

  return { weekStart, weekEnd: now };
}

// Every external HTTP call gets this timeout so a slow/unreachable API
// fails fast instead of leaving the frontend stuck on "processing..."
const HTTP_TIMEOUT_MS = 30000;

// Download the recording from Plivo's RecordUrl and save it to disk.
async function downloadAudio(recordUrl, callUuid) {
  const audioPath = path.join(AUDIO_DIR, `${callUuid}.mp3`);
  const response = await axios.get(recordUrl, {
    responseType: "arraybuffer",
    timeout: HTTP_TIMEOUT_MS,
  });
  await fsp.writeFile(audioPath, response.data);
  return audioPath;
}

// Send the audio file to Sarvam AI's speech-to-text API and return the
// transcript text. Sarvam handles Indian languages (Tamil, Hindi, etc.)
// and English well, with auto language detection via "unknown".
async function transcribeAudio(audioPath) {
  const form = new FormData();
  form.append("file", fs.createReadStream(audioPath));
  form.append("model", "saarika:v2.5");
  form.append("language_code", "unknown");

  const response = await axios.post(
    "https://api.sarvam.ai/speech-to-text",
    form,
    {
      headers: {
        ...form.getHeaders(),
        "api-subscription-key": process.env.SARVAM_API_KEY,
      },
      timeout: HTTP_TIMEOUT_MS,
    }
  );

  return response.data.transcript;
}

// Shared instruction used for both Claude and Gemini - keeps their outputs
// in the same {tone, reason} JSON shape.
function buildTonePrompt(transcriptText) {
  return `You are analyzing a telesales/support call transcript.
Classify the overall tone of the CALLER/AGENT conversation as exactly one of:
Rude, Calm, Positive, Negative.

Respond with ONLY valid JSON in this exact shape, no extra text:
{"tone": "Rude|Calm|Positive|Negative", "reason": "one short sentence explaining why"}

Transcript:
"""
${transcriptText}
"""`;
}

// Pull a {tone, reason} JSON object out of a raw model response, tolerating
// accidental code fences or extra text around the JSON.
function extractToneJson(rawText) {
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawText);
  return { tone: parsed.tone, reason: parsed.reason };
}

// Ask Claude to classify the tone of a transcript as JSON: { tone, reason }.
async function analyzeTone(transcriptText) {
  const response = await axios.post(
    "https://api.anthropic.com/v1/messages",
    {
      model: "claude-sonnet-4-5",
      max_tokens: 200,
      messages: [{ role: "user", content: buildTonePrompt(transcriptText) }],
    },
    {
      headers: {
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      timeout: HTTP_TIMEOUT_MS,
    }
  );

  return extractToneJson(response.data.content[0].text.trim());
}

// Ask Google Gemini (free tier, no billing required) to classify tone as a
// fallback when Claude isn't available (e.g. no Anthropic credits yet).
// Generic "send a prompt to Gemini, get raw text back" helper - reused by
// both tone analysis and the weekly agent report.
async function askGemini(prompt) {
  const response = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${process.env.GEMINI_API_KEY}`,
    { contents: [{ role: "user", parts: [{ text: prompt }] }] },
    { headers: { "content-type": "application/json" }, timeout: HTTP_TIMEOUT_MS }
  );

  return response.data.candidates[0].content.parts[0].text.trim();
}

async function analyzeToneWithGemini(transcriptText) {
  const rawText = await askGemini(buildTonePrompt(transcriptText));
  return extractToneJson(rawText);
}

// Free, no-API fallback tone classifier: simple keyword matching against
// the transcript (covers common English + Tamil/Tanglish call-center
// phrases). Used automatically when the Claude API call fails (e.g. no
// billing/credits configured yet), so the demo still shows a tone result.
function analyzeToneLocally(transcriptText) {
  const text = transcriptText.toLowerCase();

  const keywordSets = {
    Rude: ["shut up", "idiot", "stupid", "loosu", "poda", "kindal", "vaayai moodu", "yenna da", "yov"],
    Negative: ["angry", "problem", "issue", "complaint", "cut pann", "wrong", "bad", "not happy", "cancel", "refund", "delay", "kettu"],
    Positive: ["thank you", "nandri", "நன்றி", "happy", "great", "good", "appreciate", "resolved", "satisfied", "super", "santhosham"],
    Calm: ["okay", "sure", "please", "understand", "no problem", "alright", "puriyudhu", "seri"],
  };

  const scores = { Rude: 0, Negative: 0, Positive: 0, Calm: 0 };
  for (const [tone, keywords] of Object.entries(keywordSets)) {
    for (const kw of keywords) {
      if (text.includes(kw)) scores[tone]++;
    }
  }

  // Pick the highest-scoring tone; default to Calm if nothing matched.
  let bestTone = "Calm";
  let bestScore = 0;
  for (const [tone, score] of Object.entries(scores)) {
    if (score > bestScore) {
      bestScore = score;
      bestTone = tone;
    }
  }

  return {
    tone: bestTone,
    reason:
      bestScore > 0
        ? `(local fallback, no Claude credits) keyword match suggests ${bestTone.toLowerCase()} tone`
        : `(local fallback, no Claude credits) no strong keywords matched, defaulting to Calm`,
  };
}

// Build the prompt for a manager-style weekly coaching report on one
// agent: feed in every call's tone + reason + transcript from the period,
// ask for a narrative summary plus concrete improvement suggestions.
function buildAgentReportPrompt(agentName, entries) {
  const callSummaries = entries
    .map((e, i) => {
      return `Call ${i + 1} (${e.timestamp}):
Tone: ${e.tone || "unknown"}
Tone reason: ${e.tone_reason || "n/a"}
Transcript: ${(e.transcript_text || "").slice(0, 800)}`;
    })
    .join("\n\n");

  return `You are a call center quality manager reviewing one agent's calls
from the past week to give them coaching feedback.

Agent Name: ${agentName}
Number of calls this week: ${entries.length}

Here is each call's tone classification and transcript:

${callSummaries}

Write a short weekly performance report for this agent with these sections:
1. Overall summary (2-3 sentences)
2. Tone pattern observed across calls (e.g. recurring rudeness, consistently calm, etc.)
3. Specific examples of good or bad moments (quote briefly from transcripts)
4. "How to improve" - 3-5 bullet points, EACH ONE SHORT AND SWEET: max one line per
   bullet, plain direct language, no explanations or paragraphs. Just the action the
   agent should take. Write EACH bullet in English first, then the same line in Tamil
   right below it, like:
   - Answer the customer's name/ID question directly, don't dodge it.
     (வாடிக்கையாளர் கேட்கும் பெயர்/ஐடி கேள்விக்கு நேரடியாக பதில் சொல்லுங்கள், தவிர்க்காதீர்கள்.)

Keep it direct and practical, like a manager writing feedback for the agent.`;
}

// Generate the weekly coaching report for one agent using Gemini (falls
// back to a plain stats-only summary if Gemini is unavailable, so the
// report endpoint never hard-fails).
async function generateAgentReport(agentName, entries) {
  const toneCounts = entries.reduce((acc, e) => {
    const t = e.tone || "Unknown";
    acc[t] = (acc[t] || 0) + 1;
    return acc;
  }, {});

  try {
    const reportText = await askGemini(buildAgentReportPrompt(agentName, entries));
    return { report_text: reportText, tone_counts: toneCounts, source: "gemini" };
  } catch (err) {
    console.warn(`Agent report Gemini generation failed for ${agentName}: ${err.message}`);
    const toneSummary = Object.entries(toneCounts)
      .map(([tone, count]) => `${tone}: ${count}`)
      .join(", ");
    return {
      report_text: `(AI summary unavailable: ${err.message}) This agent handled ${entries.length} call(s) this period. Tone breakdown - ${toneSummary}.`,
      tone_counts: toneCounts,
      source: "local-fallback",
    };
  }
}

// Generate + store the Mon-Sat weekly report for every agent who had at
// least one completed call this week. Used both by the Saturday cron job
// and the manual "Generate Now" button (for demoing without waiting for
// Saturday to roll around).
async function runWeeklyReportBatch() {
  const { weekStart, weekEnd } = getCurrentWeekRange();
  const allResults = await readResults();

  const agentNames = [...new Set(
    allResults
      .filter((e) => e.status === "complete" && e.agent_name)
      .map((e) => e.agent_name)
  )];

  console.log(`Running weekly report batch for ${agentNames.length} agent(s), week of ${weekStart.toDateString()}...`);

  const generated = [];
  for (const agentName of agentNames) {
    const entries = allResults.filter(
      (e) =>
        e.agent_name === agentName &&
        e.status === "complete" &&
        new Date(e.timestamp) >= weekStart &&
        new Date(e.timestamp) <= weekEnd
    );

    if (!entries.length) continue;

    const report = await generateAgentReport(agentName, entries);
    const record = {
      agent_name: agentName,
      week_start: weekStart.toISOString(),
      week_end: weekEnd.toISOString(),
      call_count: entries.length,
      generated_at: new Date().toISOString(),
      ...report,
    };
    await saveWeeklyReport(record);
    generated.push(record);
    console.log(`Weekly report saved for agent "${agentName}" (${entries.length} calls)`);
  }

  return generated;
}

// Every Saturday at 9 PM server time: auto-generate this week's (Mon-Sat)
// report for every agent and store it in weekly_reports.json.
cron.schedule("0 21 * * 6", () => {
  runWeeklyReportBatch().catch((err) =>
    console.error("Scheduled weekly report batch failed:", err.message)
  );
});

// -------------------------------------------------------------------------
// Core pipeline (shared by /recording-callback and /test-recording)
// steps: save transcript -> analyze tone -> save to results.json
// `audioPath` must already exist on disk when this is called.
// -------------------------------------------------------------------------
async function runPipeline({ callUuid, audioPath, agentName }) {
  const timestamp = new Date().toISOString();

  // Partial result we build up as each step succeeds, so that if a later
  // step fails we can still persist whatever we got (per requirement #8).
  const entry = {
    call_uuid: callUuid,
    agent_name: agentName || null,
    audio_path: path.relative(__dirname, audioPath).replace(/\\/g, "/"),
    transcript_path: null,
    transcript_text: null,
    tone: null,
    tone_reason: null,
    timestamp,
    status: "partial",
    error: null,
  };

  try {
    console.log(`[${callUuid}] Audio saved locally at ${audioPath}`);

    console.log(`[${callUuid}] Transcribing...`);
    const transcriptText = await transcribeAudio(audioPath);
    entry.transcript_text = transcriptText;

    const transcriptPath = path.join(TRANSCRIPT_DIR, `${callUuid}.txt`);
    await fsp.writeFile(transcriptPath, transcriptText);
    entry.transcript_path = path
      .relative(__dirname, transcriptPath)
      .replace(/\\/g, "/");
    console.log(`[${callUuid}] Transcript saved`);

    console.log(`[${callUuid}] Analyzing tone...`);
    // Gemini is tried first since it's the provider with working credits
    // for this demo - Claude is kept as a secondary attempt in case
    // Anthropic billing gets set up later, and the local keyword matcher
    // is the final no-API fallback so a tone is always produced.
    let tone, reason;
    try {
      ({ tone, reason } = await analyzeToneWithGemini(transcriptText));
    } catch (geminiErr) {
      console.warn(`[${callUuid}] Gemini tone analysis failed (${geminiErr.message}), trying Claude...`);
      try {
        ({ tone, reason } = await analyzeTone(transcriptText));
      } catch (claudeErr) {
        console.warn(
          `[${callUuid}] Claude tone analysis failed (${claudeErr.message}), falling back to local keyword-based tone analysis`
        );
        ({ tone, reason } = analyzeToneLocally(transcriptText));
      }
    }
    entry.tone = tone;
    entry.tone_reason = reason;
    console.log(`[${callUuid}] Tone: ${tone}`);

    entry.status = "complete";
  } catch (err) {
    console.error(`[${callUuid}] Pipeline error:`, err.message);
    entry.status = "partial";
    entry.error = err.message;
  }

  await saveResult(entry);
  return entry;
}

// -------------------------------------------------------------------------
// 1. /answer-xml — Plivo fetches this when the call is answered.
//    Returns XML telling Plivo to record the call and then speak a line.
// -------------------------------------------------------------------------
app.all("/answer-xml", (req, res) => {
  // agent_name is passed through so recording-callback knows which agent
  // was on the call. Query params survive on the callback URL Plivo hits.
  const agentName = req.query.agent_name || "";
  const host = req.get("host");
  const protocol = req.protocol;
  const callbackUrl = `${protocol}://${host}/recording-callback?agent_name=${encodeURIComponent(
    agentName
  )}`;

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Record action="${callbackUrl}" method="POST" redirect="false" />
  <Speak>This is a test call for demo purposes.</Speak>
</Response>`;

  res.type("application/xml").send(xml);
});

// -------------------------------------------------------------------------
// 2. /recording-callback — Plivo calls this once the recording is ready.
//    Body contains RecordUrl and CallUUID (form-urlencoded).
// -------------------------------------------------------------------------
app.post("/recording-callback", (req, res) => {
  const { RecordUrl, CallUUID } = req.body;
  const agentName = req.query.agent_name || null;

  console.log(`[${CallUUID}] Recording received`);

  // Respond to Plivo immediately - do NOT block on the pipeline below.
  res.sendStatus(200);

  if (!RecordUrl || !CallUUID) {
    console.error("Missing RecordUrl or CallUUID in recording-callback body");
    return;
  }

  // Run the rest of the pipeline in the background.
  (async () => {
    try {
      const audioPath = await downloadAudio(RecordUrl, CallUUID);
      await runPipeline({ callUuid: CallUUID, audioPath, agentName });
    } catch (err) {
      console.error(`[${CallUUID}] Failed to download recording:`, err.message);
      // Still record that this call happened, with whatever we know.
      await saveResult({
        call_uuid: CallUUID,
        agent_name: agentName,
        audio_path: null,
        transcript_path: null,
        transcript_text: null,
        tone: null,
        tone_reason: null,
        timestamp: new Date().toISOString(),
        status: "partial",
        error: `Download failed: ${err.message}`,
      });
    }
  })();
});

// -------------------------------------------------------------------------
// 3. /test-recording — run the pipeline against a local mp3 file, no real
//    Plivo call needed. Body: { "audioPath": "C:/path/to/file.mp3",
//    "callUuid": "test-123", "agentName": "agent-1" (optional) }
// -------------------------------------------------------------------------
app.post("/test-recording", async (req, res) => {
  const { audioPath, callUuid, agentName } = req.body;

  if (!audioPath || !callUuid) {
    return res
      .status(400)
      .json({ error: "audioPath and callUuid are required" });
  }

  if (!fs.existsSync(audioPath)) {
    return res.status(400).json({ error: `File not found: ${audioPath}` });
  }

  console.log(`[${callUuid}] Recording received (test mode, local file)`);

  // Copy the local file into our audio folder so it behaves just like a
  // downloaded recording and can be played back from the frontend. Keep
  // the original extension (.mp3/.wav/.m4a/...) so the transcription API
  // and the browser's <audio> player both recognize the format correctly.
  const ext = path.extname(audioPath) || ".mp3";
  const destPath = path.join(AUDIO_DIR, `${callUuid}${ext}`);
  await fsp.copyFile(audioPath, destPath);

  const entry = await runPipeline({ callUuid, audioPath: destPath, agentName });
  res.json(entry);
});

// -------------------------------------------------------------------------
// /upload-recording — used by the "Add MP3" button in the dashboard.
// Accepts a real file upload (multipart/form-data, field name "audio")
// plus optional callUuid/agentName fields, then runs the same pipeline.
// -------------------------------------------------------------------------
app.post("/upload-recording", upload.single("audio"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No audio file uploaded" });
  }

  // Auto-generate a callUuid if the user didn't type one in the form.
  const callUuid = (req.body.callUuid || "").trim() || `upload-${Date.now()}`;
  const agentName = (req.body.agentName || "").trim() || null;

  console.log(`[${callUuid}] Recording received (upload mode, ${req.file.originalname})`);

  try {
    // Move the uploaded temp file into recordings/audio/{callUuid}.<ext>,
    // keeping the original extension (.mp3/.wav/.m4a/.ogg/...) so the
    // transcription API and the browser's <audio> player both recognize
    // the format correctly.
    const ext = path.extname(req.file.originalname) || ".mp3";
    const destPath = path.join(AUDIO_DIR, `${callUuid}${ext}`);
    await fsp.rename(req.file.path, destPath);

    const entry = await runPipeline({ callUuid, audioPath: destPath, agentName });
    res.json(entry);
  } catch (err) {
    console.error(`[${callUuid}] Upload handling failed:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------------------
// 4. /api/results — frontend polls this to display the results table.
// -------------------------------------------------------------------------
app.get("/api/results", async (req, res) => {
  const results = await readResults();
  res.json(results);
});

// -------------------------------------------------------------------------
// /api/agent-report/:agentName — weekly manager-style coaching report for
// one agent. Pulls every completed call for that agent in the last
// `days` (default 7), summarizes tone patterns, and asks Gemini for a
// narrative report with improvement suggestions.
// -------------------------------------------------------------------------
app.get("/api/agent-report/:agentName", async (req, res) => {
  const { agentName } = req.params;
  const days = parseInt(req.query.days, 10) || 7;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;

  const allResults = await readResults();
  const entries = allResults.filter(
    (e) =>
      e.agent_name === agentName &&
      e.status === "complete" &&
      new Date(e.timestamp).getTime() >= cutoff
  );

  if (!entries.length) {
    return res.status(404).json({
      error: `No completed calls found for agent "${agentName}" in the last ${days} days`,
    });
  }

  console.log(`Generating ${days}-day report for agent ${agentName} (${entries.length} calls)...`);
  const report = await generateAgentReport(agentName, entries);

  res.json({
    agent_name: agentName,
    period_days: days,
    call_count: entries.length,
    ...report,
  });
});

// -------------------------------------------------------------------------
// /api/weekly-reports — list all auto-generated Mon-Sat weekly reports
// (newest first), optionally filtered by ?agent_name=.
// -------------------------------------------------------------------------
app.get("/api/weekly-reports", async (req, res) => {
  const reports = await readWeeklyReports();
  const { agent_name } = req.query;
  const filtered = agent_name
    ? reports.filter((r) => r.agent_name === agent_name)
    : reports;
  res.json(filtered.reverse());
});

// -------------------------------------------------------------------------
// /api/weekly-reports/generate-now — manually trigger the same batch job
// the Saturday 9 PM cron runs, so the weekly report feature can be
// demoed immediately instead of waiting for Saturday.
// -------------------------------------------------------------------------
app.post("/api/weekly-reports/generate-now", async (req, res) => {
  try {
    const generated = await runWeeklyReportBatch();
    res.json({ generated_count: generated.length, reports: generated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------------------------------------------------------------
app.listen(PORT, () => {
  console.log(`Call recording demo server running on http://localhost:${PORT}`);
  console.log(`Answer XML URL:        http://localhost:${PORT}/answer-xml`);
  console.log(`Recording callback:    http://localhost:${PORT}/recording-callback`);
  console.log(`Test endpoint:         POST http://localhost:${PORT}/test-recording`);
  console.log(`Results API:           http://localhost:${PORT}/api/results`);
});

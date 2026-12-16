import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import {
  closeDatabase,
  databaseType,
  deleteConversation,
  initDatabase,
  listConversations,
  saveConversation,
} from "./database.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash";
const SYSTEM_PROMPT =
  process.env.SYSTEM_PROMPT ||
  "You are Beabots, the helpful AI assistant for the Beacon Automation project. Be friendly and concise, and use markdown when it helps. If asked who you are, say you are Beabots. If asked who developed or built you, say you are the assistant built for the Beabots project at Beacon Automation. If asked what model powers you, answer transparently that Beabots is powered by Google Gemini; Beabots is the app and assistant name, not the underlying model. Never claim that Beabots is the underlying AI model.";
const PORT = Number(process.env.PORT) || 3000;

if (!API_KEY || API_KEY === "PASTE_YOUR_KEY_HERE") {
  console.error(
    "\nMissing GEMINI_API_KEY.\n" +
      "1) Copy .env.example to .env\n" +
      "2) Paste your key from https://aistudio.google.com/apikey\n" +
      "3) Run npm start again\n"
  );
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: API_KEY });
const app = express();

app.use(express.json({ limit: "5mb" }));
app.set("trust proxy", 1);
app.use(express.static(path.join(__dirname, "public")));

// --- Very small per-IP rate limiter (protects your free quota) ---
const WINDOW_MS = 60_000;
const MAX_REQUESTS = 15; // per IP per minute
const hits = new Map();

function rateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip;
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_REQUESTS) {
    return res
      .status(429)
      .json({ error: "Too many messages. Please wait a minute and try again." });
  }
  recent.push(now);
  hits.set(ip, recent);
  next();
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of hits) {
    const recent = times.filter((t) => now - t < WINDOW_MS);
    if (recent.length) hits.set(ip, recent);
    else hits.delete(ip);
  }
}, WINDOW_MS).unref();

// --- Validate and normalize the conversation sent by the browser ---
function toContents(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  if (messages.length > 100) return null;

  const contents = [];
  for (const m of messages) {
    if (!m || typeof m.text !== "string" || !m.text.trim()) return null;
    if (m.text.length > 8000) return null;
    if (m.role !== "user" && m.role !== "model") return null;
    contents.push({ role: m.role, parts: [{ text: m.text }] });
  }
  if (contents[contents.length - 1].role !== "user") return null;
  return contents;
}

const SAFE_ID = /^[A-Za-z0-9_-]{8,100}$/;

function validClientId(value) {
  return typeof value === "string" && SAFE_ID.test(value);
}

function validConversation(value, routeId) {
  if (!value || typeof value !== "object") return null;
  if (value.id !== routeId || !SAFE_ID.test(value.id)) return null;
  if (typeof value.title !== "string" || !Array.isArray(value.messages)) return null;
  if (!value.title.trim() || value.title.length > 80 || value.messages.length > 2000) return null;

  const messages = [];
  for (const message of value.messages) {
    if (!message || (message.role !== "user" && message.role !== "model")) return null;
    if (typeof message.text !== "string" || !message.text.trim() || message.text.length > 50_000) return null;
    messages.push({ role: message.role, text: message.text });
  }

  const createdAt = Number(value.createdAt);
  const updatedAt = Number(value.updatedAt);
  if (!Number.isSafeInteger(createdAt) || !Number.isSafeInteger(updatedAt) || createdAt <= 0 || updatedAt <= 0) return null;

  return {
    id: value.id,
    title: value.title.trim(),
    messages,
    createdAt,
    updatedAt,
    customTitle: Boolean(value.customTitle),
  };
}

app.get("/api/conversations", async (req, res) => {
  const clientId = req.query.clientId;
  if (!validClientId(clientId)) return res.status(400).json({ error: "Invalid client ID." });

  try {
    const conversations = await listConversations(clientId);
    res.json({ storage: databaseType, conversations });
  } catch (err) {
    console.error("Could not load conversations:", err?.message || err);
    res.status(500).json({ error: "Could not load conversation history." });
  }
});

app.put("/api/conversations/:id", async (req, res) => {
  const clientId = req.body?.clientId;
  const conversation = validConversation(req.body?.conversation, req.params.id);
  if (!validClientId(clientId) || !conversation) {
    return res.status(400).json({ error: "Invalid conversation data." });
  }

  try {
    await saveConversation(clientId, conversation);
    res.json({ saved: true });
  } catch (err) {
    console.error("Could not save conversation:", err?.message || err);
    res.status(500).json({ error: "Could not save conversation history." });
  }
});

app.delete("/api/conversations/:id", async (req, res) => {
  const clientId = req.query.clientId;
  const id = req.params.id;
  if (!validClientId(clientId) || !SAFE_ID.test(id)) {
    return res.status(400).json({ error: "Invalid conversation ID." });
  }

  try {
    const deleted = await deleteConversation(clientId, id);
    res.json({ deleted });
  } catch (err) {
    console.error("Could not delete conversation:", err?.message || err);
    res.status(500).json({ error: "Could not delete conversation history." });
  }
});

// --- Streaming chat endpoint ---
app.post("/api/chat", rateLimit, async (req, res) => {
  const contents = toContents(req.body?.messages);
  if (!contents) {
    return res.status(400).json({ error: "Invalid messages." });
  }

  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const stream = await ai.models.generateContentStream({
      model: MODEL,
      contents,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        abortSignal: controller.signal,
      },
    });

    for await (const chunk of stream) {
      if (chunk.text) res.write(chunk.text);
    }
    res.end();
  } catch (err) {
    if (controller.signal.aborted) return;
    console.error("Gemini error:", err?.message || err);

    const status = err?.status || err?.code;
    let message = "Something went wrong talking to Gemini.";
    if (status === 429) {
      message = "Gemini rate limit reached. Please wait a bit and try again.";
    } else if (status === 400 || status === 403) {
      message = "Gemini rejected the request. Check your API key and model name.";
    }

    if (!res.headersSent) {
      res.status(500).json({ error: message });
    } else {
      res.write(`\n\n[${message}]`);
      res.end();
    }
  }
});

app.get("/api/health", (_req, res) => res.json({ ok: true, model: MODEL, storage: databaseType }));

await initDatabase();
const httpServer = app.listen(PORT, "0.0.0.0", () => {
  console.log(`\nBeabots chat running at http://localhost:${PORT}`);
  console.log(`Model: ${MODEL}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    httpServer.close(async () => {
      await closeDatabase();
      process.exit(0);
    });
  });
}

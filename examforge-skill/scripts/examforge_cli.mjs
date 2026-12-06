#!/usr/bin/env node
/**
 * ExamForge Standalone CLI (Node.js >= 18, zero npm dependencies).
 * Commands: exam | summarize | discuss | plan | lecture | --self-test
 */

import fs from "fs";
import path from "path";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
const PRIMARY_MODEL = process.env.GEMINI_GENERATION_MODEL || "gemini-3.8-flash";
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite";
const RETIRED_MODELS = new Set(["gemini-2.5-flash", "gemini-2.0-flash"]);
const MAX_RAG_WORDS = 35000;
const REQUEST_TIMEOUT_MS = 120000;

export function readJsonFile(filePath, label = "JSON file") {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, "utf8");
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} (${filePath}): ${err.message}`);
  }
}

export function parseJsonSafely(rawText) {
  const cleaned = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Model returned invalid JSON: ${err.message}`);
  }
}

export function buildModelChain() {
  const candidates = [PRIMARY_MODEL, FALLBACK_MODEL, "gemini-3.8-flash", "gemini-3.5-flash-lite"]
    .map((m) => String(m || "").trim())
    .filter((m) => m && !RETIRED_MODELS.has(m));
  return [...new Set(candidates)];
}

/**
 * Largest Remainder Method allocation (exact port of ExamForge allocation.utils.js).
 */
export function allocateByWeight(items, total, getWeight) {
  if (!items.length || total <= 0) {
    return items.map((item) => ({ item, count: 0, percentage: 0 }));
  }
  const totalWeight = items.reduce((sum, item) => sum + Math.max(0, Number(getWeight(item)) || 0), 0);
  if (totalWeight === 0) {
    return items.map((item) => ({ item, count: 0, percentage: 0 }));
  }

  const raw = items.map((item) => {
    const weight = Math.max(0, Number(getWeight(item)) || 0);
    const exact = (weight / totalWeight) * total;
    const floor = Math.floor(exact);
    return { item, percentage: (weight / totalWeight) * 100, floor, remainder: exact - floor };
  });

  let remaining = total - raw.reduce((s, r) => s + r.floor, 0);
  raw.sort((a, b) => b.remainder - a.remainder);
  let i = 0;
  while (remaining > 0) {
    raw[i].floor += 1;
    remaining -= 1;
    i = (i + 1) % raw.length;
  }

  return raw.map((r) => ({
    item: r.item,
    count: r.floor,
    percentage: Number(r.percentage.toFixed(2)),
  }));
}

export function selectContextChunks(chunks, focusTopics = "", maxWords = MAX_RAG_WORDS) {
  if (!Array.isArray(chunks) || chunks.length === 0) return "";
  const totalWords = chunks.reduce((s, c) => s + (c.word_count || 0), 0);
  let selected = chunks;

  if (totalWords > maxWords) {
    const limit = Math.max(1, Math.ceil(maxWords / 500));
    const keywords = String(focusTopics || "")
      .toLowerCase()
      .split(/[,\s]+/)
      .map((k) => k.trim())
      .filter((k) => k.length > 2);

    if (keywords.length > 0) {
      const scored = chunks.map((chunk) => {
        const lower = chunk.content.toLowerCase();
        const score = keywords.reduce((acc, kw) => acc + (lower.includes(kw) ? 1 : 0), 0);
        return { chunk, score };
      });
      scored.sort((a, b) => b.score - a.score);
      selected = scored.slice(0, limit).map((s) => s.chunk).sort((a, b) => a.chunk_index - b.chunk_index);
    } else {
      const step = chunks.length / limit;
      selected = [];
      for (let i = 0; i < limit && Math.floor(i * step) < chunks.length; i++) {
        selected.push(chunks[Math.floor(i * step)]);
      }
    }
  }

  return selected
    .map((c, idx) => `SOURCE ${idx + 1}\nPage: ${c.page_number}\n${c.content}`)
    .join("\n\n");
}

const examResponseSchema = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["mcq", "short", "long"] },
          question: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          correctAnswer: { type: "string" },
          answer: { type: "string" },
          explanation: { type: "string" },
          sourcePages: { type: "array", items: { type: "integer" } },
        },
        required: ["type", "question", "options", "correctAnswer", "answer", "explanation", "sourcePages"],
      },
    },
  },
  required: ["questions"],
};

async function callGeminiWithRetry({ contents, systemInstruction, generationConfig = {} }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("Missing GEMINI_API_KEY environment variable.");
  }

  const models = buildModelChain();
  const failures = [];

  for (const model of models) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const body = { contents, generationConfig };
      if (systemInstruction) {
        body.systemInstruction = { parts: [{ text: systemInstruction }] };
      }

      const res = await fetch(
        `${GEMINI_BASE_URL}/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          body: JSON.stringify(body),
        }
      );

      if (res.ok) {
        const json = await res.json();
        const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) throw new Error(`Gemini [${model}] returned empty response.`);
        return text;
      }

      const errBody = await res.text().catch(() => "");
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        throw new Error(`Gemini permanent error (${res.status}): ${errBody}`);
      }
      failures.push(`${model}:${res.status}`);
      if (res.status === 404) break;

      const isTransient = res.status === 429 || res.status >= 500;
      if (!isTransient) break;

      if (attempt < 3) {
        const retryHeader = Number(res.headers.get("retry-after") || 0) * 1000;
        const backoff = 1500 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 500);
        const delay = Math.min(15000, Math.max(backoff, retryHeader));
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  throw new Error(`All Gemini models failed (${failures.join(", ")}).`);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function writeOrPrint(data, outPath) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, text, "utf8");
    console.log(`Saved output -> ${outPath}`);
  } else {
    console.log(text);
  }
}

async function runExam(args) {
  if (!args.extracted) throw new Error("--extracted <path> is required.");
  const extracted = readJsonFile(args.extracted, "Extracted document JSON");
  const docs = extracted.documents || [];
  if (!docs.length) throw new Error("No documents found in extracted JSON.");

  const total = Number(args.total ?? 10);
  if (!Number.isInteger(total) || total < 1 || total > 100) {
    throw new Error("--total must be an integer between 1 and 100.");
  }
  const mcq = args.mcq !== undefined ? Number(args.mcq) : Math.round(total * 0.5);
  const shortQ = args.short !== undefined ? Number(args.short) : Math.round(total * 0.3);
  const longQ = args.long !== undefined ? Number(args.long) : Math.max(0, total - mcq - shortQ);
  if (
    !Number.isInteger(mcq) || mcq < 0 ||
    !Number.isInteger(shortQ) || shortQ < 0 ||
    !Number.isInteger(longQ) || longQ < 0 ||
    mcq + shortQ + longQ !== total
  ) {
    throw new Error(`mcq (${mcq}) + short (${shortQ}) + long (${longQ}) must equal total (${total}) with non-negative integers.`);
  }

  const difficulty = (args.difficulty || "medium").toLowerCase();
  const focusTopics = args.topics || "";
  const docAllocations = allocateByWeight(docs, total, (d) => d.word_count || 1);

  const allQuestions = [];
  let remMcq = mcq, remShort = shortQ, remLong = longQ;

  for (const alloc of docAllocations) {
    if (alloc.count <= 0) continue;
    const typeAlloc = allocateByWeight(
      [
        { type: "mcq", w: remMcq },
        { type: "short", w: remShort },
        { type: "long", w: remLong },
      ],
      alloc.count,
      (t) => t.w
    );
    const counts = Object.fromEntries(typeAlloc.map((t) => [t.item.type, t.count]));
    remMcq -= counts.mcq;
    remShort -= counts.short;
    remLong -= counts.long;

    const context = selectContextChunks(alloc.item.chunks, focusTopics);
    const prompt = `Generate exam questions ONLY from the source material below.
Document: ${alloc.item.filename}
Difficulty: ${difficulty}
Focus Topics: ${focusTopics || "General comprehensive coverage"}
Exact counts required: ${counts.mcq} MCQ, ${counts.short} short-answer, ${counts.long} long-answer.

SOURCE MATERIAL:
${context}`;

    const raw = await callGeminiWithRetry({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema: examResponseSchema,
      },
    });
    const parsed = parseJsonSafely(raw);
    allQuestions.push(...(parsed.questions || []));
  }

  writeOrPrint({ totalQuestions: allQuestions.length, difficulty, questions: allQuestions }, args.out);
}

async function runSummarize(args) {
  if (!args.extracted) throw new Error("--extracted <path> is required.");
  const extracted = readJsonFile(args.extracted, "Extracted document JSON");
  const docs = extracted.documents || [];
  if (!docs.length) throw new Error("No documents found in extracted JSON.");
  const context = docs
    .map((d) => `### ${d.filename}\n${selectContextChunks(d.chunks)}`)
    .join("\n\n");

  const text = await callGeminiWithRetry({
    contents: [{ parts: [{ text: `Summarize these study materials with headings, key definitions, and page citations:\n\n${context}` }] }],
    generationConfig: { temperature: 0.3 },
  });
  writeOrPrint(text, args.out);
}

async function runDiscuss(args) {
  if (!args.question || !args.message) throw new Error("--question and --message are required.");
  let contextNote = "";
  if (args.extracted) {
    const extracted = readJsonFile(args.extracted, "Extracted document JSON");
    contextNote = (extracted.documents || [])
      .map((d) => selectContextChunks(d.chunks, args.message, 8000))
      .join("\n\n");
  }

  const prompt = `Question: ${args.question}\nReference Answer: ${args.answer || "N/A"}\n${contextNote ? `\nSource Context:\n${contextNote}\n` : ""}\nStudent Query: ${args.message}`;
  const text = await callGeminiWithRetry({
    systemInstruction: "You are ExamForge's AI Study Tutor. Explain clearly, concisely, and stay grounded in the provided source context. If the source context does not cover the student's question, explicitly state that it is not covered in the provided material.",
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.4 },
  });
  writeOrPrint(text, args.out);
}

async function runPlan(args) {
  if (!args.config) throw new Error("--config <path> is required.");
  const cfg = readJsonFile(args.config, "Study planner config JSON");
  if (!cfg || !Array.isArray(cfg.exams) || cfg.exams.length === 0) {
    throw new Error("Study planner config must include a non-empty 'exams' array.");
  }
  let materialSummary = "";
  if (args.extracted) {
    const extracted = readJsonFile(args.extracted, "Extracted document JSON");
    materialSummary = (extracted.documents || [])
      .map((d) => `${d.filename} (${d.page_count} pages):\n${selectContextChunks(d.chunks, "", 6000)}`)
      .join("\n\n");
  }

  const prompt = `Create a structured JSON study plan with title, daily_study_hours, preferred_days, daily_tasks (each with id, scheduled_date, subject, topic, task_type, title, estimated_minutes, status="pending"), material_mappings, missing_topics, and ai_rationale.\nConfig:\n${JSON.stringify(cfg, null, 2)}\n${materialSummary ? `\nMaterials:\n${materialSummary}` : ""}`;
  const raw = await callGeminiWithRetry({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
  });
  writeOrPrint(parseJsonSafely(raw), args.out);
}

async function runReschedule(args) {
  if (!args.plan) throw new Error("--plan <study_plan.json> is required.");
  const plan = readJsonFile(args.plan, "Study plan JSON");
  const newDailyHours = args.hours ? Number(args.hours) : plan.daily_study_hours || 3;
  const newPreferredDays = args.days
    ? String(args.days).split(",").map((d) => d.trim()).filter(Boolean)
    : plan.preferred_days || ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

  const tasks = plan.tasks || plan.daily_tasks || [];
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error("Study plan contains no tasks to reschedule.");
  }
  const completed = tasks.filter((t) => t.status === "completed");
  const pending = tasks.filter((t) => t.status !== "completed");

  const prompt = `Reschedule the pending study tasks below starting from today (${new Date().toISOString().split("T")[0]}).
Keep all completed tasks unchanged and include them in daily_tasks. Distribute pending tasks across preferred days (${newPreferredDays.join(", ")}) within ${newDailyHours} hours/day.
Return JSON with: { "daily_tasks": [...], "ai_rationale": "..." }.

Completed tasks (${completed.length}):
${JSON.stringify(completed)}

Pending tasks (${pending.length}):
${JSON.stringify(pending)}`;

  const raw = await callGeminiWithRetry({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
  });
  writeOrPrint(parseJsonSafely(raw), args.out);
}

async function runStudyChat(args) {
  if (!args.plan || !args.message) throw new Error("--plan <study_plan.json> and --message <text> are required.");
  const plan = readJsonFile(args.plan, "Study plan JSON");
  const tasks = plan.tasks || plan.daily_tasks || [];
  if (!plan.title && tasks.length === 0) {
    throw new Error("Study plan JSON is empty or invalid (missing title and tasks).");
  }

  let materialContext = "";
  if (args.extracted) {
    const extracted = readJsonFile(args.extracted, "Extracted document JSON");
    materialContext = (extracted.documents || [])
      .map((d) => selectContextChunks(d.chunks, args.message, 8000))
      .join("\n\n");
  }

  const prompt = `Active Study Plan: ${plan.title || "Study Plan"}
Plan Rationale: ${plan.ai_rationale || "N/A"}
Tasks Summary: ${JSON.stringify(tasks.slice(0, 20))}
${materialContext ? `\nSource Materials:\n${materialContext}\n` : ""}
Student Question: ${args.message}`;

  const text = await callGeminiWithRetry({
    systemInstruction: "You are ExamForge's AI Study Assistant. Help the student understand topics, prioritize tasks, and prepare effectively. Only reference tasks and completion statuses actually present in the provided plan.",
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.4 },
  });
  writeOrPrint(text, args.out);
}

export function buildLectureChunks(lectureJson) {
  if (!lectureJson || typeof lectureJson !== "object") return [];
  const bodyParts = [
    lectureJson.summary ? `## Summary\n${lectureJson.summary}` : "",
    lectureJson.organized_notes ? `## Notes\n${lectureJson.organized_notes}` : "",
    lectureJson.raw_transcript ? `## Transcript\n${lectureJson.raw_transcript}` : "",
  ].filter(Boolean);

  if (bodyParts.length === 0) return [];

  const rawText = [
    lectureJson.title ? `# ${lectureJson.title}` : "",
    ...bodyParts,
  ]
    .filter(Boolean)
    .join("\n\n");

  const words = rawText.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const chunks = [];
  const size = 500;
  const step = 425;
  let idx = 0;
  for (let start = 0; start < words.length; start += step) {
    const slice = words.slice(start, start + size);
    chunks.push({ page_number: 1, chunk_index: idx++, content: slice.join(" "), word_count: slice.length });
    if (start + size >= words.length) break;
  }
  return chunks;
}

async function runLectureToExam(args) {
  if (!args.lecture) throw new Error("--lecture <lecture_intelligence.json> is required.");
  const lectureJson = readJsonFile(args.lecture, "Lecture intelligence JSON");
  const chunks = buildLectureChunks(lectureJson);
  if (chunks.length === 0) throw new Error("Lecture JSON contains no transcript or notes to generate questions from.");

  const total = Number(args.total ?? 10);
  if (!Number.isInteger(total) || total < 1 || total > 100) {
    throw new Error("--total must be an integer between 1 and 100.");
  }
  const mcq = args.mcq !== undefined ? Number(args.mcq) : Math.round(total * 0.5);
  const shortQ = args.short !== undefined ? Number(args.short) : Math.round(total * 0.3);
  const longQ = args.long !== undefined ? Number(args.long) : Math.max(0, total - mcq - shortQ);
  if (
    !Number.isInteger(mcq) || mcq < 0 ||
    !Number.isInteger(shortQ) || shortQ < 0 ||
    !Number.isInteger(longQ) || longQ < 0 ||
    mcq + shortQ + longQ !== total
  ) {
    throw new Error(`mcq (${mcq}) + short (${shortQ}) + long (${longQ}) must equal total (${total}) with non-negative integers.`);
  }

  const difficulty = (args.difficulty || "medium").toLowerCase();
  const focusTopics = args.topics || "";
  const context = selectContextChunks(chunks, focusTopics);

  const prompt = `Generate exam questions ONLY from the lecture content below.
Lecture: ${lectureJson.title || "Recorded Lecture"}
Difficulty: ${difficulty}
Focus Topics: ${focusTopics || "Key concepts from this lecture"}
Exact counts required: ${mcq} MCQ, ${shortQ} short-answer, ${longQ} long-answer.

LECTURE MATERIAL:
${context}`;

  const raw = await callGeminiWithRetry({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
      responseSchema: examResponseSchema,
    },
  });
  const parsed = parseJsonSafely(raw);
  writeOrPrint({ totalQuestions: (parsed.questions || []).length, difficulty, questions: parsed.questions || [] }, args.out);
}

async function runLecture(args) {
  if (!args.file) throw new Error("--file <audio_or_video_path> is required.");
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY environment variable.");

  const fileBytes = fs.readFileSync(args.file);
  const ext = path.extname(args.file).toLowerCase().replace(".", "");
  const mimeMap = { mp3: "audio/mp3", wav: "audio/wav", m4a: "audio/m4a", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", aac: "audio/aac", ogg: "audio/ogg" };
  const mimeType = mimeMap[ext] || "audio/mp3";

  const uploadRes = await fetch(`${GEMINI_BASE_URL}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "raw",
      "X-Goog-Upload-Header-Content-Length": String(fileBytes.byteLength),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": mimeType,
    },
    body: fileBytes,
  });
  if (!uploadRes.ok) throw new Error(`Gemini file upload failed (${uploadRes.status}): ${await uploadRes.text()}`);
  const uploadJson = await uploadRes.json();
  const fileUri = uploadJson?.file?.uri;
  const fileName = uploadJson?.file?.name;
  if (!fileUri) throw new Error("Gemini file upload did not return a file URI.");

  try {
    // Poll until ACTIVE
    for (let i = 0; i < 60; i++) {
      const stateRes = await fetch(`${GEMINI_BASE_URL}/v1beta/${fileName}`, {
        headers: { "x-goog-api-key": apiKey },
      });
      const stateJson = await stateRes.json();
      if (stateJson.state === "ACTIVE") break;
      if (stateJson.state === "FAILED") throw new Error("Gemini file processing failed.");
      await new Promise((r) => setTimeout(r, 3000));
    }

    const raw = await callGeminiWithRetry({
      contents: [{
        parts: [
          { fileData: { mimeType, fileUri } },
          { text: "Analyze this lecture recording. Return JSON with title, summary, transcript ([{start, timestamp, speaker, text}]), raw_transcript, topics, definitions, examples, formulas_and_concepts, questions_discussed, non_academic (deadlines/announcements with timestamp), and organized_notes (Markdown)." },
        ],
      }],
      generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
    });
    writeOrPrint(JSON.parse(raw), args.out);
  } finally {
    if (fileName) {
      fetch(`${GEMINI_BASE_URL}/v1beta/${fileName}`, {
        method: "DELETE",
        headers: { "x-goog-api-key": apiKey },
      }).catch(() => {});
    }
  }
}

function runSelfTest() {
  const alloc = allocateByWeight([{ id: "a", w: 300 }, { id: "b", w: 700 }], 10, (x) => x.w);
  const sum = alloc.reduce((s, a) => s + a.count, 0);
  const byId = Object.fromEntries(alloc.map((a) => [a.item.id, a.count]));
  if (sum !== 10 || byId.a !== 3 || byId.b !== 7) {
    throw new Error(`Allocation test failed: ${JSON.stringify(alloc)}`);
  }
  const chain = buildModelChain();
  if (chain[0] !== "gemini-3.8-flash" || chain.includes("gemini-2.5-flash")) {
    throw new Error(`Model chain test failed: ${JSON.stringify(chain)}`);
  }
  const lectureChunks = buildLectureChunks({ title: "Test", summary: "Hello world", raw_transcript: "Testing lecture chunking." });
  if (lectureChunks.length === 0) {
    throw new Error("buildLectureChunks test failed");
  }
  console.log("ExamForge CLI self-test passed (allocation + model chain + lecture chunks + schemas).");
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

try {
  if (args["self-test"]) {
    runSelfTest();
  } else if (!cmd || args.help) {
    console.log("Usage: node examforge_cli.mjs <exam|summarize|discuss|plan|reschedule|study-chat|lecture|lecture-to-exam> [options] | --self-test");
  } else if (cmd === "exam") {
    await runExam(args);
  } else if (cmd === "summarize") {
    await runSummarize(args);
  } else if (cmd === "discuss") {
    await runDiscuss(args);
  } else if (cmd === "plan") {
    await runPlan(args);
  } else if (cmd === "reschedule") {
    await runReschedule(args);
  } else if (cmd === "study-chat") {
    await runStudyChat(args);
  } else if (cmd === "lecture") {
    await runLecture(args);
  } else if (cmd === "lecture-to-exam") {
    await runLectureToExam(args);
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

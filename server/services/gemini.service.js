import { GoogleGenAI } from "@google/genai";
import { env } from "../config/env.js";

const DEFAULT_PRIMARY_MODEL = "gemini-3.8-flash";
const DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash-lite";
const RETIRED_MODELS = new Set(["gemini-2.5-flash", "gemini-2.0-flash"]);

const MAX_CONCURRENT_GEMINI_REQUESTS = Math.max(
  1,
  Number(env.maxConcurrentGeminiRequests || 2)
);
const MAX_ATTEMPTS_PER_MODEL = 3;
const BASE_BACKOFF_MS = 1500;
const MAX_RETRY_AFTER_MS = 15000;

let aiClient = new GoogleGenAI({
  apiKey: env.geminiApiKey,
});

let sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Test hooks for unit testing retry/fallback/concurrency without network calls.
 */
export function setGeminiClientForTesting(mockClient) {
  aiClient = mockClient || new GoogleGenAI({ apiKey: env.geminiApiKey });
}

export function setSleepForTesting(mockSleep) {
  sleepFn = mockSleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
}

/**
 * ============================================================
 * IN-PROCESS GEMINI CONCURRENCY LIMITER
 * ============================================================
 */
let activeGeminiRequests = 0;
const geminiWaitQueue = [];

export async function runWithGeminiLimit(task) {
  if (activeGeminiRequests >= MAX_CONCURRENT_GEMINI_REQUESTS) {
    await new Promise((resolve) => geminiWaitQueue.push(resolve));
  }

  activeGeminiRequests += 1;
  try {
    return await task();
  } finally {
    activeGeminiRequests -= 1;
    const nextResolve = geminiWaitQueue.shift();
    if (nextResolve) {
      nextResolve();
    }
  }
}

/**
 * Build deduplicated model fallback chain excluding retired/inaccessible models.
 */
export function buildModelChain() {
  const candidates = [
    env.geminiGenerationModel || DEFAULT_PRIMARY_MODEL,
    env.geminiFallbackModel || DEFAULT_FALLBACK_MODEL,
    DEFAULT_PRIMARY_MODEL,
    DEFAULT_FALLBACK_MODEL,
  ]
    .map((m) => (typeof m === "string" ? m.trim() : ""))
    .filter((m) => m && !RETIRED_MODELS.has(m));

  const unique = [...new Set(candidates)];
  return unique.length > 0 ? unique : [DEFAULT_PRIMARY_MODEL, DEFAULT_FALLBACK_MODEL];
}

/**
 * Extract Retry-After delay (in ms) from HTTP headers, Gemini RetryInfo details, or error message.
 */
export function extractRetryAfterMs(error) {
  if (!error) return 0;

  const rawHeader =
    (typeof error.headers?.get === "function" ? error.headers.get("retry-after") : null) ??
    error.headers?.["retry-after"] ??
    error.response?.headers?.["retry-after"];

  if (rawHeader !== undefined && rawHeader !== null) {
    const asNumber = Number(rawHeader);
    if (!Number.isNaN(asNumber) && asNumber > 0) {
      return Math.min(Math.round(asNumber * 1000), MAX_RETRY_AFTER_MS);
    }
    const parsedDate = Date.parse(String(rawHeader));
    if (!Number.isNaN(parsedDate)) {
      const diff = parsedDate - Date.now();
      if (diff > 0) {
        return Math.min(diff, MAX_RETRY_AFTER_MS);
      }
    }
  }

  const details = error?.error?.details || error?.details;
  if (Array.isArray(details)) {
    for (const detail of details) {
      if (detail?.retryDelay) {
        const match = String(detail.retryDelay).match(/([\d.]+)\s*s/i);
        if (match) {
          const sec = Number(match[1]);
          if (!Number.isNaN(sec) && sec > 0) {
            return Math.min(Math.round(sec * 1000), MAX_RETRY_AFTER_MS);
          }
        }
      }
    }
  }

  const msg = String(error?.message || "");
  const msgMatch = msg.match(/retry\s*(?:in|after)\s*([\d.]+)\s*s/i);
  if (msgMatch) {
    const sec = Number(msgMatch[1]);
    if (!Number.isNaN(sec) && sec > 0) {
      return Math.min(Math.round(sec * 1000), MAX_RETRY_AFTER_MS);
    }
  }

  return 0;
}

/**
 * Classify Gemini API errors into permanent vs transient retryable failures.
 */
export function classifyGeminiError(error) {
  const rawStatus = error?.status ?? error?.statusCode;
  const rawCode = error?.code ?? error?.error?.code;
  const statusNum = Number(rawStatus || rawCode) || 0;
  const statusStr = String(
    error?.error?.status || error?.statusText || rawStatus || ""
  ).toUpperCase();
  const errMsg = String(error?.message || "").toLowerCase();

  const isNotFound =
    statusNum === 404 ||
    statusStr === "NOT_FOUND" ||
    errMsg.includes("404") ||
    errMsg.includes("not found");

  const isBadRequestOrAuth =
    statusNum === 400 ||
    statusNum === 401 ||
    statusNum === 403 ||
    statusStr === "INVALID_ARGUMENT" ||
    statusStr === "PERMISSION_DENIED" ||
    statusStr === "UNAUTHENTICATED";

  const isTransient =
    !isNotFound &&
    !isBadRequestOrAuth &&
    (statusNum === 429 ||
      statusNum === 500 ||
      statusNum === 502 ||
      statusNum === 503 ||
      statusNum === 504 ||
      statusStr === "UNAVAILABLE" ||
      statusStr === "RESOURCE_EXHAUSTED" ||
      errMsg.includes("503") ||
      errMsg.includes("429") ||
      errMsg.includes("unavailable") ||
      errMsg.includes("high demand") ||
      errMsg.includes("resource has been exhausted") ||
      errMsg.includes("rate limit"));

  return {
    statusNum,
    statusStr,
    isNotFound,
    isBadRequestOrAuth,
    isTransient,
  };
}

/**
 * Core resilient Gemini generator with:
 * 1. In-process concurrency limiting
 * 2. Exponential backoff with jitter & Retry-After support for 503/429
 * 3. Immediate fail-fast on 400/401/403 and no retries on 404
 * 4. Automatic fallback across modelChain preserving full config & schema
 */
export async function generateContentWithRetry({
  systemInstruction,
  prompt,
  temperature = 0.2,
  responseSchema,
  responseMimeType,
}) {
  const config = { temperature };
  if (systemInstruction) config.systemInstruction = systemInstruction;
  if (responseMimeType) config.responseMimeType = responseMimeType;
  if (responseSchema) config.responseSchema = responseSchema;

  const modelChain = buildModelChain();
  const failures = [];

  for (let mIdx = 0; mIdx < modelChain.length; mIdx++) {
    const currentModel = modelChain[mIdx];

    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt++) {
      try {
        console.log(
          `Gemini generation attempt ${attempt}/${MAX_ATTEMPTS_PER_MODEL} using model [${currentModel}]...`
        );

        const response = await runWithGeminiLimit(() =>
          aiClient.models.generateContent({
            model: currentModel,
            contents: prompt,
            config,
          })
        );

        const text = response?.text;
        if (!text) {
          throw new Error("Gemini returned an empty response");
        }

        return text;
      } catch (error) {
        const { statusNum, statusStr, isNotFound, isBadRequestOrAuth, isTransient } =
          classifyGeminiError(error);

        console.error(
          `Gemini [${currentModel}] failed on attempt ${attempt} (${statusNum || statusStr || "ERR"}):`,
          error.message
        );

        // Permanent request/auth errors (400/401/403): fail immediately without retrying or falling back
        if (isBadRequestOrAuth) {
          throw error;
        }

        failures.push({
          model: currentModel,
          status: statusNum || statusStr || "ERROR",
          message: error.message || "Unknown Gemini error",
        });

        // 404 / NOT_FOUND: do not retry this model; move immediately to fallback model if available
        if (isNotFound) {
          break;
        }

        // Non-transient unknown error: do not retry this model; move to fallback if available
        if (!isTransient) {
          break;
        }

        // Transient (503/429/5xx): retry with exponential backoff + jitter + Retry-After
        if (attempt < MAX_ATTEMPTS_PER_MODEL) {
          const baseDelay = BASE_BACKOFF_MS * Math.pow(2, attempt - 1);
          const jitter = Math.floor(Math.random() * 500);
          const retryAfterMs = extractRetryAfterMs(error);
          const delay = Math.max(baseDelay + jitter, retryAfterMs);

          console.log(
            `Retrying [${currentModel}] in ${(delay / 1000).toFixed(1)}s...`
          );
          await sleepFn(delay);
        }
      }
    }
  }

  const lastFailure = failures[failures.length - 1];
  const allHighDemand =
    failures.length > 0 &&
    failures.every((f) => f.status === 503 || f.status === 429 || f.status === "UNAVAILABLE" || f.status === "RESOURCE_EXHAUSTED");

  if (allHighDemand) {
    throw new Error(
      `AI models (${modelChain.join(", ")}) are currently experiencing high demand. Please try again in a few moments.`
    );
  }

  throw new Error(
    `All Gemini models (${modelChain.join(", ")}) failed. Last error (${lastFailure?.status || "unknown"}): ${lastFailure?.message || "Generation failed."}`
  );
}

/**
 * ============================================================
 * STRUCTURED JSON GENERATION
 * ============================================================
 */
export async function generateStructuredContent({
  systemInstruction,
  prompt,
  responseSchema,
}) {
  const text = await generateContentWithRetry({
    systemInstruction,
    prompt,
    temperature: 0.2,
    responseMimeType: "application/json",
    responseSchema,
  });

  const cleanedText = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleanedText);
  } catch (parseError) {
    console.error("Gemini raw response:", text);
    throw new Error(`Gemini returned invalid JSON: ${parseError.message}`);
  }
}

/**
 * ============================================================
 * PLAIN TEXT GENERATION
 * ============================================================
 */
export async function generateTextContent({
  systemInstruction,
  prompt,
  temperature = 0.3,
}) {
  return await generateContentWithRetry({
    systemInstruction,
    prompt,
    temperature,
  });
}

/**
 * ============================================================
 * STREAMING TEXT GENERATION
 * ============================================================
 */
export async function* streamTextContent({
  systemInstruction,
  prompt,
  temperature = 0.4,
  signal,
}) {
  const modelChain = buildModelChain();
  let responseStream = null;
  let lastError = null;

  for (let mIdx = 0; mIdx < modelChain.length && !responseStream; mIdx++) {
    const currentModel = modelChain[mIdx];

    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt++) {
      try {
        console.log(
          `[Gemini Stream] Initializing attempt ${attempt}/${MAX_ATTEMPTS_PER_MODEL} using model [${currentModel}]...`
        );

        const config = { temperature };
        if (systemInstruction) config.systemInstruction = systemInstruction;
        if (signal) config.abortSignal = signal;

        responseStream = await runWithGeminiLimit(() =>
          aiClient.models.generateContentStream({
            model: currentModel,
            contents: prompt,
            config,
          })
        );
        break;
      } catch (error) {
        lastError = error;
        const { isNotFound, isBadRequestOrAuth, isTransient } = classifyGeminiError(error);

        if (isBadRequestOrAuth) {
          throw error;
        }
        if (isNotFound || !isTransient) {
          break;
        }
        if (attempt < MAX_ATTEMPTS_PER_MODEL) {
          const baseDelay = BASE_BACKOFF_MS * Math.pow(2, attempt - 1);
          const jitter = Math.floor(Math.random() * 500);
          const retryAfterMs = extractRetryAfterMs(error);
          await sleepFn(Math.max(baseDelay + jitter, retryAfterMs));
        }
      }
    }
  }

  if (!responseStream) {
    throw lastError || new Error(`Failed to initialize Gemini stream across models (${modelChain.join(", ")}).`);
  }

  for await (const chunk of responseStream) {
    if (signal?.aborted) break;
    const text = chunk.text;
    if (text) {
      yield text;
    }
  }
}

/**
 * Generate vector embeddings for an array of texts using Gemini Embedding API.
 * Returns an array of float arrays (or nulls if embedding fails so callers can fall back).
 */
export async function generateEmbeddings(texts, taskType = "RETRIEVAL_DOCUMENT") {
  if (!Array.isArray(texts) || texts.length === 0) {
    return [];
  }

  const model = env.geminiEmbeddingModel || "gemini-embedding-2";
  const outputDimensionality = env.geminiEmbeddingDimensions || 768;
  const BATCH_SIZE = 50;
  const results = new Array(texts.length).fill(null);

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE).map((t) => String(t || "").slice(0, 8000));
    try {
      const response = await runWithGeminiLimit(() =>
        aiClient.models.embedContent({
          model,
          contents: batch,
          config: {
            taskType,
            outputDimensionality,
          },
        })
      );

      const embeddings = response?.embeddings || [];
      for (let j = 0; j < batch.length; j++) {
        if (Array.isArray(embeddings[j]?.values)) {
          results[i + j] = embeddings[j].values;
        }
      }
    } catch (err) {
      console.warn(
        `[Gemini Embeddings] Batch ${Math.floor(i / BATCH_SIZE) + 1} failed (${err.message}); continuing without vectors.`
      );
    }
  }

  return results;
}

/**
 * Generate a single query embedding for semantic RAG retrieval.
 */
export async function generateQueryEmbedding(queryText) {
  if (!queryText || !String(queryText).trim()) {
    return null;
  }
  const [embedding] = await generateEmbeddings([String(queryText).trim()], "RETRIEVAL_QUERY");
  return embedding || null;
}

import test from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-service-role-key";
process.env.GEMINI_API_KEY ||= "test-gemini-key";
process.env.ENCRYPTION_SECRET ||= "test-encryption-secret-32-chars-minimum";
process.env.JWT_SECRET ||= "test-jwt-secret";
process.env.INTERNAL_WORKER_SECRET ||= "test-internal-worker-secret";

const {
  buildModelChain,
  extractRetryAfterMs,
  runWithGeminiLimit,
  generateContentWithRetry,
  generateStructuredContent,
  setGeminiClientForTesting,
  setSleepForTesting,
} = await import("../services/gemini.service.js");

test("buildModelChain uses gemini-3.8-flash primary, gemini-3.5-flash-lite fallback, and excludes retired models", () => {
  const chain = buildModelChain();
  assert.equal(chain[0], "gemini-3.8-flash");
  assert.equal(chain[1], "gemini-3.5-flash-lite");
  assert.equal(chain.includes("gemini-2.5-flash"), false);
  assert.equal(chain.includes("gemini-2.0-flash"), false);
});

test("successful generation returns text from primary model without retries", async () => {
  const calls = [];
  setSleepForTesting(async () => {});
  setGeminiClientForTesting({
    models: {
      generateContent: async (args) => {
        calls.push(args);
        return { text: "Generated exam content" };
      },
    },
  });

  const result = await generateContentWithRetry({
    systemInstruction: "Be concise",
    prompt: "Create 1 question",
  });

  assert.equal(result, "Generated exam content");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "gemini-3.8-flash");
  setGeminiClientForTesting(null);
  setSleepForTesting(null);
});

test("503 errors trigger exponential backoff and fallback to gemini-3.5-flash-lite with identical config & schema", async () => {
  const calls = [];
  const delays = [];
  const schema = { type: "object", properties: { questions: { type: "array" } } };

  setSleepForTesting(async (ms) => {
    delays.push(ms);
  });
  setGeminiClientForTesting({
    models: {
      generateContent: async (args) => {
        calls.push(args);
        if (args.model === "gemini-3.8-flash") {
          const err = new Error("503 Service Unavailable: high demand");
          err.status = 503;
          throw err;
        }
        return {
          text: JSON.stringify({
            questions: [{ type: "mcq", question: "Q1", options: ["A", "B"], correctAnswer: "A", answer: "A", explanation: "Exp", sourcePages: [1] }],
          }),
        };
      },
    },
  });

  const parsed = await generateStructuredContent({
    systemInstruction: "System prompt",
    prompt: "Generate exam",
    responseSchema: schema,
  });

  assert.equal(parsed.questions.length, 1);
  // Primary model tried 3 times, then fallback succeeded on 1st attempt
  assert.equal(calls.length, 4);
  assert.deepEqual(
    calls.map((c) => c.model),
    ["gemini-3.8-flash", "gemini-3.8-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite"]
  );
  // Verify fallback received identical prompt, systemInstruction, and responseSchema
  assert.equal(calls[3].contents, "Generate exam");
  assert.equal(calls[3].config.systemInstruction, "System prompt");
  assert.deepEqual(calls[3].config.responseSchema, schema);
  assert.equal(calls[3].config.responseMimeType, "application/json");
  // Exponential backoff: 2 sleeps on primary (1500+jitter, 3000+jitter)
  assert.equal(delays.length, 2);
  assert.ok(delays[0] >= 1500 && delays[0] < 2000);
  assert.ok(delays[1] >= 3000 && delays[1] < 3500);

  setGeminiClientForTesting(null);
  setSleepForTesting(null);
});

test("429 errors respect Retry-After header and RetryInfo delay (capped)", async () => {
  assert.equal(
    extractRetryAfterMs({ headers: { "retry-after": "6" } }),
    6000
  );
  assert.equal(
    extractRetryAfterMs({ error: { details: [{ retryDelay: "4.5s" }] } }),
    4500
  );
  // Capped at 15000ms to prevent excessive waiting
  assert.equal(
    extractRetryAfterMs({ headers: { "retry-after": "120" } }),
    15000
  );

  const delays = [];
  let attempt = 0;
  setSleepForTesting(async (ms) => {
    delays.push(ms);
  });
  setGeminiClientForTesting({
    models: {
      generateContent: async () => {
        attempt += 1;
        if (attempt === 1) {
          const err = new Error("429 Too Many Requests");
          err.status = 429;
          err.headers = { "retry-after": "7" };
          throw err;
        }
        return { text: "Recovered after 429" };
      },
    },
  });

  const result = await generateContentWithRetry({ prompt: "Hello" });
  assert.equal(result, "Recovered after 429");
  assert.equal(delays[0], 7000);

  setGeminiClientForTesting(null);
  setSleepForTesting(null);
});

test("404 and 400 permanent errors are not retried", async () => {
  const calls = [];
  const delays = [];
  setSleepForTesting(async (ms) => delays.push(ms));

  // 404 on primary -> no retry on primary, immediately tries fallback; if fallback also 404, throws
  setGeminiClientForTesting({
    models: {
      generateContent: async (args) => {
        calls.push(args.model);
        const err = new Error("404 Model not found");
        err.status = 404;
        throw err;
      },
    },
  });

  await assert.rejects(
    () => generateContentWithRetry({ prompt: "Test 404" }),
    /All Gemini models .* failed/
  );
  assert.deepEqual(calls, ["gemini-3.8-flash", "gemini-3.5-flash-lite"]);
  assert.equal(delays.length, 0);

  // 400 Bad Request -> fails immediately on first call without retry or fallback
  calls.length = 0;
  setGeminiClientForTesting({
    models: {
      generateContent: async (args) => {
        calls.push(args.model);
        const err = new Error("400 Invalid schema");
        err.status = 400;
        throw err;
      },
    },
  });

  await assert.rejects(
    () => generateContentWithRetry({ prompt: "Test 400" }),
    /400 Invalid schema/
  );
  assert.deepEqual(calls, ["gemini-3.8-flash"]);
  assert.equal(delays.length, 0);

  setGeminiClientForTesting(null);
  setSleepForTesting(null);
});

test("runWithGeminiLimit caps simultaneous requests", async () => {
  let active = 0;
  let maxObserved = 0;

  const tasks = Array.from({ length: 6 }, () =>
    runWithGeminiLimit(async () => {
      active += 1;
      maxObserved = Math.max(maxObserved, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      return true;
    })
  );

  const results = await Promise.all(tasks);
  assert.equal(results.length, 6);
  assert.ok(maxObserved <= 2, `Expected max 2 concurrent requests, got ${maxObserved}`);
});

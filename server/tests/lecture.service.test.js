import test from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-service-role-key";
process.env.GEMINI_API_KEY ||= "test-gemini-key";
process.env.ENCRYPTION_SECRET ||= "test-encryption-secret-32-chars-minimum";
process.env.JWT_SECRET ||= "test-jwt-secret";
process.env.INTERNAL_WORKER_SECRET ||= "test-internal-worker-secret";
process.env.SUPABASE_LECTURE_MAX_FILE_SIZE_MB ||= "50";

const {
  parseStorageSegments,
  offsetTimestamp,
  combineSegmentAnalyses,
  getLectureUploadUrl,
  deleteLecturesBulk,
} = await import("../services/lecture.service.js");

test("parseStorageSegments handles single path and sorts multi-segment JSON paths", () => {
  const single = parseStorageSegments({
    storage_path: "user-1/lecture.mp3",
    filename: "lecture.mp3",
    mime_type: "audio/mpeg",
  });
  assert.equal(single.length, 1);
  assert.equal(single[0].path, "user-1/lecture.mp3");

  const multi = parseStorageSegments({
    storage_path: JSON.stringify([
      { path: "user-1/part_2.mp3", index: 1, durationSeconds: 1200 },
      { path: "user-1/part_1.mp3", index: 0, durationSeconds: 1200 },
    ]),
    filename: "part_1.mp3",
  });
  assert.equal(multi.length, 2);
  assert.equal(multi[0].path, "user-1/part_1.mp3");
  assert.equal(multi[1].path, "user-1/part_2.mp3");
});

test("offsetTimestamp shifts MM:SS and HH:MM:SS timestamps accurately", () => {
  assert.equal(offsetTimestamp("01:30", 600), "11:30");
  assert.equal(offsetTimestamp("55:00", 600), "01:05:00");
  assert.equal(offsetTimestamp("00:05", 0), "00:05");
});

test("combineSegmentAnalyses merges ordered segments and preserves teacher-mentioned dates", () => {
  const combined = combineSegmentAnalyses([
    {
      index: 1,
      durationSeconds: 600,
      analysis: {
        title: "Thermodynamics Part 2",
        summary: "Covered entropy.",
        transcript: [{ start: "00:10", timestamp: "00:10", speaker: "Teacher", text: "Second half." }],
        raw_transcript: "[00:10] Second half.",
        topics: [{ topic: "Entropy", subtopics: [], summary: "2nd law" }],
        definitions: [{ term: "Entropy", definition: "Disorder", timestamp: "01:00", context: "Intro" }],
        examples: [],
        formulas_and_concepts: [],
        questions_discussed: [],
        non_academic: [{ category: "deadline", text: "Exam on Friday", timestamp: "02:00" }],
        organized_notes: "### Entropy notes",
      },
    },
    {
      index: 0,
      durationSeconds: 600,
      analysis: {
        title: "Thermodynamics",
        summary: "Covered first law.",
        transcript: [{ start: "00:05", timestamp: "00:05", speaker: "Teacher", text: "First half." }],
        raw_transcript: "[00:05] First half.",
        topics: [{ topic: "First Law", subtopics: [], summary: "Energy conservation" }],
        definitions: [],
        examples: [{ concept: "Engine", example: "Car engine", timestamp: "03:00" }],
        formulas_and_concepts: [],
        questions_discussed: [],
        non_academic: [],
        organized_notes: "### First law notes",
      },
    },
  ]);

  assert.equal(combined.title, "Thermodynamics");
  assert.equal(combined.transcript.length, 2);
  assert.equal(combined.transcript[0].text, "First half.");
  assert.equal(combined.transcript[0].timestamp, "00:05");
  assert.equal(combined.transcript[1].text, "Second half.");
  assert.equal(combined.transcript[1].timestamp, "10:10");
  assert.equal(combined.definitions[0].timestamp, "11:00");
  assert.equal(combined.non_academic[0].text, "Exam on Friday");
  assert.equal(combined.non_academic[0].timestamp, "12:00");
});

test("getLectureUploadUrl rejects files exceeding configured Supabase limit", async () => {
  await assert.rejects(
    () =>
      getLectureUploadUrl({
        userId: "user-1",
        filename: "huge_recording.mp3",
        fileSize: 60 * 1024 * 1024, // 60 MB > 50 MB default
        mimeType: "audio/mpeg",
      }),
    /exceeds the configured Supabase upload limit/
  );
});

test("deleteLecturesBulk rejects invalid or empty parameters", async () => {
  await assert.rejects(
    () => deleteLecturesBulk({ userId: "user-1", lectureIds: [] }),
    /Either lectureIds or a non-negative olderThanDays value is required/
  );

  await assert.rejects(
    () => deleteLecturesBulk({ userId: "user-1", olderThanDays: -1 }),
    /Either lectureIds or a non-negative olderThanDays value is required/
  );
});

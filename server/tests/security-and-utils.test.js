import test from "node:test";
import assert from "node:assert/strict";

// Ensure required env vars exist for modules that import config/env.js
process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-service-role-key";
process.env.GEMINI_API_KEY ||= "test-gemini-key";
process.env.ENCRYPTION_SECRET ||= "test-encryption-secret-32-chars-minimum";
process.env.JWT_SECRET ||= "test-jwt-secret";
process.env.INTERNAL_WORKER_SECRET ||= "test-internal-worker-secret";

const {
  isSafeUserStoragePath,
  sanitizeFilename,
  getFileExtension,
  getFileType,
  isSupportedFile,
} = await import("../utils/file.utils.js");

const {
  generateExamSchema,
  discussQuestionSchema,
  summarizeDocumentSchema,
} = await import("../validators/exam.validator.js");

const { encrypt, decrypt } = await import("../utils/encryption.utils.js");
const { generateOtpCode } = await import("../services/auth.service.js");

test("isSafeUserStoragePath allows valid user-scoped paths and blocks traversal", () => {
  assert.equal(isSafeUserStoragePath("user-123/1700000_notes.pdf", "user-123"), true);
  assert.equal(isSafeUserStoragePath("user-123/../other-user/secret.pdf", "user-123"), false);
  assert.equal(isSafeUserStoragePath("user-123\\..\\other.pdf", "user-123"), false);
  assert.equal(isSafeUserStoragePath("/user-123/file.pdf", "user-123"), false);
  assert.equal(isSafeUserStoragePath("other-user/file.pdf", "user-123"), false);
  assert.equal(isSafeUserStoragePath("user-123/", "user-123"), false);
  assert.equal(isSafeUserStoragePath("", "user-123"), false);
  assert.equal(isSafeUserStoragePath("user-123/file.pdf", ""), false);
});

test("file.utils sanitizes filenames and validates supported extensions", () => {
  assert.equal(sanitizeFilename("../../evil<script>.pdf"), "evil_script_.pdf");
  assert.equal(getFileExtension("LECTURE.PDF"), ".pdf");
  assert.equal(getFileType("notes.docx"), "docx");
  assert.equal(getFileType("image.png"), null);
  assert.equal(isSupportedFile({ originalname: "exam.pdf" }), true);
  assert.equal(isSupportedFile({ originalname: "malware.exe" }), false);
});

test("exam.validator enforces question counts and required fields", () => {
  const valid = generateExamSchema.safeParse({
    documentIds: ["doc-1"],
    totalQuestions: 10,
    mcqCount: 5,
    shortCount: 3,
    longCount: 2,
    difficulty: "HARD",
  });
  assert.equal(valid.success, true);
  assert.equal(valid.data.difficulty, "hard");

  const mismatch = generateExamSchema.safeParse({
    documentIds: ["doc-1"],
    totalQuestions: 10,
    mcqCount: 5,
    shortCount: 2,
    longCount: 2,
  });
  assert.equal(mismatch.success, false);

  assert.equal(
    discussQuestionSchema.safeParse({
      question: "What is Big-O?",
      messages: [{ role: "user", content: "Explain this" }],
    }).success,
    true
  );

  assert.equal(summarizeDocumentSchema.safeParse({ documentId: "" }).success, false);
});

test("encryption.utils round-trips plaintext and isolates keys per user", () => {
  const secretPayload = JSON.stringify([{ question: "2+2?", answer: "4" }]);
  const encrypted = encrypt(secretPayload, "user-a");
  assert.notEqual(encrypted, secretPayload);
  assert.equal(decrypt(encrypted, "user-a"), secretPayload);
  assert.throws(() => decrypt(encrypted, "user-b"));
});

test("generateOtpCode produces 6-digit numeric strings", () => {
  for (let i = 0; i < 20; i++) {
    const code = generateOtpCode();
    assert.match(code, /^\d{6}$/);
    const num = Number(code);
    assert.ok(num >= 100000 && num <= 999999);
  }
});

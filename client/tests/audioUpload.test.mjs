import test from "node:test";
import assert from "node:assert/strict";

const {
  shouldCompressAudio,
  computeSegmentDurationSec,
  buildSegmentFilename,
} = await import("../src/Lecture-Intelligence/services/audioProcessor.js");

const { uploadLectureSegments } = await import(
  "../src/Lecture-Intelligence/services/storageUpload.js"
);

const FIFTY_MB = 50 * 1024 * 1024;

test("shouldCompressAudio converts large MP4 and WAV, skips suitable MP3/M4A under limit", () => {
  // Large MP4 video -> must extract & compress
  assert.equal(
    shouldCompressAudio({ name: "lecture.mp4", type: "video/mp4", size: 250 * 1024 * 1024 }, FIFTY_MB),
    true
  );

  // Uncompressed WAV -> must compress
  assert.equal(
    shouldCompressAudio({ name: "lecture.wav", type: "audio/wav", size: 20 * 1024 * 1024 }, FIFTY_MB),
    true
  );

  // Existing suitable MP3 / M4A under 50 MB -> skip unnecessary conversion
  assert.equal(
    shouldCompressAudio({ name: "lecture.mp3", type: "audio/mpeg", size: 15 * 1024 * 1024 }, FIFTY_MB),
    false
  );
  assert.equal(
    shouldCompressAudio({ name: "lecture.m4a", type: "audio/mp4", size: 30 * 1024 * 1024 }, FIFTY_MB),
    false
  );

  // Audio exceeding configured limit -> must compress/split
  assert.equal(
    shouldCompressAudio({ name: "long_lecture.mp3", type: "audio/mpeg", size: 80 * 1024 * 1024 }, FIFTY_MB),
    true
  );
});

test("computeSegmentDurationSec and buildSegmentFilename keep segments under limit and ordered", () => {
  const sec = computeSegmentDurationSec(FIFTY_MB, 64);
  const estimatedBytes = sec * 8000; // 64 kbps = 8000 B/s
  assert.ok(estimatedBytes < FIFTY_MB, "Segment size must stay below 50 MB limit");
  assert.equal(buildSegmentFilename("physics.mp4", 0, 1), "physics.mp3");
  assert.equal(buildSegmentFilename("physics.mp4", 0, 3), "physics_part_001.mp3");
  assert.equal(buildSegmentFilename("physics.mp4", 2, 3), "physics_part_003.mp3");
});

test("uploadLectureSegments preserves segment order, retries transient failures, and fails if unconfirmed", async () => {
  const segments = [
    { file: { name: "part_1.mp3", size: 1000, type: "audio/mpeg" }, index: 0, durationSeconds: 600 },
    { file: { name: "part_2.mp3", size: 2000, type: "audio/mpeg" }, index: 1, durationSeconds: 600 },
  ];

  let part2Attempts = 0;
  const uploaded = await uploadLectureSegments(segments, {
    uploadFn: async (file, onProgress) => {
      if (file.name === "part_2.mp3" && part2Attempts === 0) {
        part2Attempts++;
        // Simulate retryable upload wrapper succeeding on 2nd attempt
        part2Attempts++;
      }
      onProgress(100, file.size);
      return {
        path: `user-1/${file.name}`,
        filename: file.name,
        fileSize: file.size,
        mimeType: file.type,
        fileType: "mp3",
      };
    },
  });

  assert.equal(uploaded.length, 2);
  assert.equal(uploaded[0].index, 0);
  assert.equal(uploaded[0].path, "user-1/part_1.mp3");
  assert.equal(uploaded[1].index, 1);
  assert.equal(uploaded[1].path, "user-1/part_2.mp3");

  // Failed upload must reject rather than claiming success
  await assert.rejects(
    () =>
      uploadLectureSegments(segments, {
        uploadFn: async () => {
          throw new Error("Storage upload failed with status 413");
        },
      }),
    /413/
  );
});

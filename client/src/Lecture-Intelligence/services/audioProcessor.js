const VIDEO_EXTENSIONS = new Set(["mp4", "mov", "webm", "mkv", "avi"]);
const UNCOMPRESSED_AUDIO_EXTENSIONS = new Set(["wav", "wave", "aiff", "flac"]);
const SUITABLE_AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "aac", "ogg"]);

const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB Supabase free-tier default
const TARGET_BITRATE_KBPS = 64;
const FFMPEG_CORE_BASE_URL = "https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm";

function getExtension(filename = "") {
  return String(filename).split(".").pop()?.toLowerCase() || "";
}

/**
 * Determine whether a selected recording needs browser-side extraction/compression.
 * - Videos and uncompressed WAV/FLAC always convert to mono 64 kbps MP3.
 * - Suitable compressed audio (MP3, M4A, AAC, OGG) under maxUploadBytes skips conversion.
 */
export function shouldCompressAudio(file, maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES) {
  if (!file) return false;
  const ext = getExtension(file.name);
  const mime = String(file.type || "").toLowerCase();

  if (VIDEO_EXTENSIONS.has(ext) || mime.startsWith("video/")) {
    return true;
  }

  if (UNCOMPRESSED_AUDIO_EXTENSIONS.has(ext) || mime.includes("wav")) {
    return true;
  }

  if (SUITABLE_AUDIO_EXTENSIONS.has(ext) || mime.startsWith("audio/")) {
    return Number(file.size || 0) > maxUploadBytes;
  }

  return true;
}

/**
 * Compute segment duration (seconds) so each 64 kbps MP3 segment stays safely under maxUploadBytes.
 * Uses 85% of maxUploadBytes as a safety margin for MP3/ID3 framing overhead.
 */
export function computeSegmentDurationSec(
  maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
  bitrateKbps = TARGET_BITRATE_KBPS
) {
  const bytesPerSecond = (bitrateKbps * 1000) / 8; // 64 kbps = 8000 B/s
  const safeBudgetBytes = Math.max(1024 * 1024, Math.floor(maxUploadBytes * 0.85));
  const rawSeconds = Math.floor(safeBudgetBytes / bytesPerSecond);
  return Math.max(60, Math.min(rawSeconds, 3600));
}

export function buildSegmentFilename(originalName, index, total) {
  const base = String(originalName || "lecture").replace(/\.[^/.]+$/, "");
  if (total <= 1) {
    return `${base}.mp3`;
  }
  const padded = String(index + 1).padStart(3, "0");
  return `${base}_part_${padded}.mp3`;
}

/**
 * Extract/compress audio to mono 64 kbps MP3 using FFmpeg.wasm and split into ordered
 * segments if the compressed output still exceeds maxUploadBytes.
 *
 * Returns: Array<{ file: File, index: number, wasCompressed: boolean, durationSeconds?: number }>
 */
export async function prepareLectureAudioForUpload(
  file,
  {
    maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    onStage = () => {},
    onProgress = () => {},
    signal,
  } = {}
) {
  if (!file) {
    throw new Error("No recording file selected.");
  }

  if (signal?.aborted) {
    throw new DOMException("Audio preparation cancelled.", "AbortError");
  }

  onStage("preparing", "Preparing audio...");

  // Fast path: already-suitable compressed audio within Supabase limit
  if (!shouldCompressAudio(file, maxUploadBytes)) {
    return [
      {
        file,
        index: 0,
        wasCompressed: false,
      },
    ];
  }

  onStage("compressing", "Loading audio compressor...");

  const { FFmpeg } = await import("@ffmpeg/ffmpeg");
  const { fetchFile, toBlobURL } = await import("@ffmpeg/util");

  const ffmpeg = new FFmpeg();
  let aborted = false;

  const abortHandler = () => {
    aborted = true;
    try {
      ffmpeg.terminate();
    } catch {
      // ignore terminate errors
    }
  };

  if (signal) {
    signal.addEventListener("abort", abortHandler, { once: true });
  }

  ffmpeg.on("progress", ({ progress }) => {
    if (aborted) return;
    const pct = Math.max(0, Math.min(100, Math.round((progress || 0) * 100)));
    onProgress(pct);
  });

  const inputExt = getExtension(file.name) || "mp4";
  const outputName = "compressed.mp3";
  let mountedWorkerFs = false;
  let inputPath = `/input_file.${inputExt}`;

  try {
    const coreURL = await toBlobURL(`${FFMPEG_CORE_BASE_URL}/ffmpeg-core.js`, "text/javascript");
    const wasmURL = await toBlobURL(`${FFMPEG_CORE_BASE_URL}/ffmpeg-core.wasm`, "application/wasm");
    await ffmpeg.load({ coreURL, wasmURL });

    if (signal?.aborted || aborted) {
      throw new DOMException("Audio compression cancelled.", "AbortError");
    }

    onStage("compressing", "Extracting and compressing audio to 64 kbps mono MP3...");
    onProgress(0);

    // Prefer WORKERFS mount so large videos are streamed directly without duplicating into WASM heap
    try {
      await ffmpeg.createDir("/input");
      await ffmpeg.mount("WORKERFS", { files: [file] }, "/input");
      inputPath = `/input/${file.name}`;
      mountedWorkerFs = true;
    } catch {
      const data = await fetchFile(file);
      await ffmpeg.writeFile(inputPath, data);
    }

    await ffmpeg.exec([
      "-i",
      inputPath,
      "-vn",
      "-ac",
      "1",
      "-b:a",
      `${TARGET_BITRATE_KBPS}k`,
      "-f",
      "mp3",
      outputName,
    ]);

    if (signal?.aborted || aborted) {
      throw new DOMException("Audio compression cancelled.", "AbortError");
    }

    // Release input file immediately to free memory before reading/splitting output
    if (mountedWorkerFs) {
      await ffmpeg.unmount("/input").catch(() => {});
      await ffmpeg.deleteDir("/input").catch(() => {});
      mountedWorkerFs = false;
    } else {
      await ffmpeg.deleteFile(inputPath).catch(() => {});
    }

    const compressedData = await ffmpeg.readFile(outputName);
    const compressedBytes = compressedData.byteLength;

    // If compressed MP3 fits within Supabase limit, return single file
    if (compressedBytes <= maxUploadBytes) {
      await ffmpeg.deleteFile(outputName).catch(() => {});
      const outFile = new File(
        [compressedData],
        buildSegmentFilename(file.name, 0, 1),
        { type: "audio/mpeg" }
      );
      onProgress(100);
      return [
        {
          file: outFile,
          index: 0,
          wasCompressed: true,
        },
      ];
    }

    // Otherwise split compressed MP3 into ordered segments under maxUploadBytes
    onStage("compressing", "Splitting compressed audio into uploadable segments...");
    const segmentSec = computeSegmentDurationSec(maxUploadBytes, TARGET_BITRATE_KBPS);

    await ffmpeg.exec([
      "-i",
      outputName,
      "-f",
      "segment",
      "-segment_time",
      String(segmentSec),
      "-c",
      "copy",
      "part_%03d.mp3",
    ]);

    await ffmpeg.deleteFile(outputName).catch(() => {});

    const dirEntries = await ffmpeg.listDir("/");
    const partNames = dirEntries
      .map((entry) => entry.name)
      .filter((name) => /^part_\d+\.mp3$/.test(name))
      .sort();

    if (partNames.length === 0) {
      throw new Error("Failed to split compressed audio into segments.");
    }

    const segments = [];
    for (let i = 0; i < partNames.length; i++) {
      const partName = partNames[i];
      const partData = await ffmpeg.readFile(partName);
      await ffmpeg.deleteFile(partName).catch(() => {});

      if (partData.byteLength > maxUploadBytes) {
        throw new Error(
          `Audio segment ${i + 1} (${(partData.byteLength / (1024 * 1024)).toFixed(1)} MB) still exceeds the ${(maxUploadBytes / (1024 * 1024)).toFixed(0)} MB storage limit.`
        );
      }

      const segmentFile = new File(
        [partData],
        buildSegmentFilename(file.name, i, partNames.length),
        { type: "audio/mpeg" }
      );
      segments.push({
        file: segmentFile,
        index: i,
        wasCompressed: true,
        durationSeconds: segmentSec,
      });
    }

    onProgress(100);
    return segments;
  } catch (err) {
    if (aborted || signal?.aborted || err?.name === "AbortError") {
      throw new DOMException("Audio compression cancelled.", "AbortError");
    }
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener("abort", abortHandler);
    }
    if (mountedWorkerFs) {
      await ffmpeg.unmount("/input").catch(() => {});
      await ffmpeg.deleteDir("/input").catch(() => {});
    }
    try {
      ffmpeg.terminate();
    } catch {
      // ignore cleanup errors
    }
  }
}

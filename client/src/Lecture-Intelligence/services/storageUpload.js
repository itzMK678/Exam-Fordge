const API_URL = import.meta.env?.VITE_API_URL || "http://localhost:5000";
const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * Fetch actual configured Supabase storage limits from backend (no secrets exposed).
 */
export async function getLectureUploadConfig() {
  try {
    const res = await fetch(`${API_URL}/api/lectures/config`, {
      method: "GET",
      credentials: "include",
    });
    if (!res.ok) {
      throw new Error("Failed to load storage config");
    }
    const json = await res.json();
    const maxUploadBytes = Number(json?.data?.maxUploadBytes) || DEFAULT_MAX_UPLOAD_BYTES;
    return {
      maxUploadBytes,
      maxUploadMb: Math.round((maxUploadBytes / (1024 * 1024)) * 10) / 10,
    };
  } catch {
    return {
      maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES,
      maxUploadMb: 50,
    };
  }
}

/**
 * Direct-to-Supabase Storage uploader with progress tracking, abort, and retry support.
 * Bypasses Vercel's 4.5 MB request body limit entirely.
 */
export async function uploadFileDirectToStorage({
  file,
  bucket = "lecture-recordings", // "lecture-recordings" or "study-documents"
  getUrlEndpoint = "/api/lectures/upload-url",
  onProgress = () => {},
  maxRetries = 3,
  signal,
}) {
  let attempt = 0;
  let lastError = null;

  while (attempt < maxRetries) {
    if (signal?.aborted) {
      throw new DOMException("Upload cancelled.", "AbortError");
    }

    try {
      attempt++;
      // 1. Request signed upload URL from backend
      const res = await fetch(`${API_URL}${getUrlEndpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        signal,
        body: JSON.stringify({
          filename: file.name,
          fileSize: file.size,
          mimeType: file.type || "application/octet-stream",
        }),
      });

      const urlData = await res.json();
      if (!res.ok || !urlData.uploadUrl) {
        throw new Error(urlData.message || "Failed to get signed upload URL.");
      }

      const { uploadUrl, path, token } = urlData;

      // 2. Perform direct upload to Supabase Storage via XMLHttpRequest for exact progress
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const abortHandler = () => {
          xhr.abort();
          reject(new DOMException("Upload cancelled.", "AbortError"));
        };

        if (signal) {
          if (signal.aborted) {
            reject(new DOMException("Upload cancelled.", "AbortError"));
            return;
          }
          signal.addEventListener("abort", abortHandler, { once: true });
        }

        const cleanup = () => {
          if (signal) {
            signal.removeEventListener("abort", abortHandler);
          }
        };

        xhr.open("PUT", uploadUrl, true);
        xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");

        if (token) {
          xhr.setRequestHeader("x-upsert", "true");
        }

        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            const percent = Math.round((event.loaded / event.total) * 100);
            onProgress(percent, event.loaded, event.total);
          }
        };

        xhr.onload = () => {
          cleanup();
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve();
          } else {
            reject(
              new Error(`Storage upload failed with status ${xhr.status}: ${xhr.statusText}`)
            );
          }
        };

        xhr.onerror = () => {
          cleanup();
          reject(new Error("Network connection error during direct upload."));
        };

        xhr.ontimeout = () => {
          cleanup();
          reject(new Error("Storage upload timed out."));
        };

        xhr.send(file);
      });

      // Upload confirmed by Supabase 2xx response
      return {
        path,
        filename: file.name,
        fileSize: file.size,
        mimeType: file.type,
        fileType: file.name.split(".").pop()?.toLowerCase(),
      };
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        throw new DOMException("Upload cancelled.", "AbortError");
      }
      lastError = err;
      console.warn(`[Upload Attempt ${attempt}/${maxRetries} Failed]:`, err.message);
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, attempt * 1500));
      }
    }
  }

  throw lastError || new Error("Failed to upload file after maximum retries.");
}

/**
 * Direct upload for study documents (PDFs, DOCX) bypassing Vercel body limits
 */
export async function uploadDocumentDirect(file, onProgress, signal) {
  return uploadFileDirectToStorage({
    file,
    bucket: "study-documents",
    getUrlEndpoint: "/api/documents/upload-url",
    onProgress,
    signal,
  });
}

/**
 * Direct upload for audio/video lecture recordings (MP3, WAV, M4A, MP4)
 */
export async function uploadLectureDirect(file, onProgress, signal) {
  return uploadFileDirectToStorage({
    file,
    bucket: "lecture-recordings",
    getUrlEndpoint: "/api/lectures/upload-url",
    onProgress,
    signal,
  });
}

/**
 * Upload one or more ordered audio segments directly to Supabase Storage.
 * Only resolves once Supabase confirms every segment upload.
 */
export async function uploadLectureSegments(
  segments,
  { onProgress = () => {}, signal, uploadFn = uploadLectureDirect } = {}
) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error("No audio segments to upload.");
  }

  const totalBytes = segments.reduce((sum, seg) => sum + (seg.file?.size || 0), 0) || 1;
  let uploadedBytesBeforeCurrent = 0;
  const uploadedSegments = [];

  for (let i = 0; i < segments.length; i++) {
    if (signal?.aborted) {
      throw new DOMException("Upload cancelled.", "AbortError");
    }

    const seg = segments[i];
    const segSize = seg.file?.size || 0;

    const meta = await uploadFn(
      seg.file,
      (pct, loaded) => {
        const currentLoaded = typeof loaded === "number" ? loaded : Math.round((pct / 100) * segSize);
        const aggregatePct = Math.min(
          100,
          Math.round(((uploadedBytesBeforeCurrent + currentLoaded) / totalBytes) * 100)
        );
        onProgress(aggregatePct, i + 1, segments.length);
      },
      signal
    );

    uploadedBytesBeforeCurrent += segSize;
    uploadedSegments.push({
      ...meta,
      index: typeof seg.index === "number" ? seg.index : i,
      durationSeconds: seg.durationSeconds || null,
    });
  }

  return uploadedSegments;
}

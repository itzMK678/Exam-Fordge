import { useState, useRef, useEffect } from "react";
import {
  UploadCloud,
  FileAudio,
  FileVideo,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Sparkles,
  X,
} from "lucide-react";
import {
  getLectureUploadConfig,
  uploadLectureSegments,
} from "../services/storageUpload";
import {
  prepareLectureAudioForUpload,
  shouldCompressAudio,
} from "../services/audioProcessor";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

const ALLOWED_EXTENSIONS = ["mp3", "wav", "m4a", "mp4", "webm", "mov", "aac", "ogg"];
const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const STAGE_LABELS = {
  idle: "Ready",
  preparing: "Preparing audio",
  compressing: "Compressing",
  uploading: "Uploading",
  processing: "Processing",
  completed: "Completed",
  failed: "Failed",
};

export default function LectureUploadCard({ onLectureCreated }) {
  const [file, setFile] = useState(null);
  const [title, setTitle] = useState("");
  const [stage, setStage] = useState("idle"); // idle | preparing | compressing | uploading | processing | completed | failed
  const [compressionProgress, setCompressionProgress] = useState(0);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [statusText, setStatusText] = useState("");
  const [error, setError] = useState("");
  const [maxUploadBytes, setMaxUploadBytes] = useState(DEFAULT_MAX_UPLOAD_BYTES);

  const fileInputRef = useRef(null);
  const abortControllerRef = useRef(null);

  useEffect(() => {
    let active = true;
    getLectureUploadConfig().then((cfg) => {
      if (active && cfg?.maxUploadBytes) {
        setMaxUploadBytes(cfg.maxUploadBytes);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const isBusy =
    stage === "preparing" ||
    stage === "compressing" ||
    stage === "uploading" ||
    stage === "processing";

  const handleFileChange = (e) => {
    const selected = e.target.files?.[0];
    validateAndSelect(selected);
  };

  const validateAndSelect = (selected) => {
    setError("");
    if (!selected) return;

    const ext = selected.name.split(".").pop()?.toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      setStage("failed");
      setError(
        `Unsupported file type .${ext}. Please upload MP3, WAV, M4A, or MP4 recordings.`
      );
      return;
    }

    setStage("idle");
    setCompressionProgress(0);
    setUploadProgress(0);
    setStatusText("");
    setFile(selected);
    if (!title.trim()) {
      setTitle(selected.name.replace(/\.[^/.]+$/, "").replace(/[_-]/g, " "));
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    if (!isBusy && e.dataTransfer.files?.[0]) {
      validateAndSelect(e.dataTransfer.files[0]);
    }
  };

  const handleCancel = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setStage("idle");
    setCompressionProgress(0);
    setUploadProgress(0);
    setStatusText("Cancelled.");
  };

  const handleUpload = async () => {
    if (!file) {
      setError("Please select a recording to upload.");
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;

    setError("");
    setCompressionProgress(0);
    setUploadProgress(0);
    setStage("preparing");
    setStatusText("Preparing audio...");

    try {
      // 1. Extract/compress audio in browser (or pass through suitable audio) and split if needed
      const segments = await prepareLectureAudioForUpload(file, {
        maxUploadBytes,
        signal: controller.signal,
        onStage: (nextStage, message) => {
          setStage(nextStage);
          setStatusText(message);
        },
        onProgress: (pct) => {
          setCompressionProgress(pct);
        },
      });

      // 2. Direct-to-Supabase Storage upload (single or multi-segment)
      setStage("uploading");
      setStatusText(
        segments.length > 1
          ? `Uploading ${segments.length} compressed audio segments to secure storage...`
          : "Uploading compressed audio to secure storage..."
      );

      const uploadedSegments = await uploadLectureSegments(segments, {
        signal: controller.signal,
        onProgress: (pct, currentSeg, totalSegs) => {
          setUploadProgress(pct);
          if (pct >= 100) {
            setStatusText("Upload confirmed by storage. Starting lecture intelligence...");
          } else if (totalSegs > 1) {
            setStatusText(`Uploading segment ${currentSeg}/${totalSegs}: ${pct}%`);
          } else {
            setStatusText(`Uploading audio: ${pct}%`);
          }
        },
      });

      // 3. Notify backend to start transcription & intelligence processing
      setStage("processing");
      setStatusText("Transcribing speech and extracting lecture intelligence...");

      const primary = uploadedSegments[0];
      const res = await fetch(`${API_URL}/api/lectures/process-storage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        signal: controller.signal,
        body: JSON.stringify({
          path: primary.path,
          filename: primary.filename,
          fileSize: uploadedSegments.reduce((sum, s) => sum + (s.fileSize || 0), 0),
          fileType: primary.fileType,
          mimeType: primary.mimeType,
          segments: uploadedSegments,
          title: title.trim() || file.name.replace(/\.[^/.]+$/, ""),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || "Failed to start processing.");
      }

      setStage("completed");
      setStatusText("Upload complete! Lecture intelligence is processing in your history.");
      setFile(null);
      setTitle("");

      if (onLectureCreated) {
        onLectureCreated(data.lecture);
      }
    } catch (err) {
      if (err?.name === "AbortError") {
        setStage("idle");
        setStatusText("Upload cancelled.");
        return;
      }
      console.error(err);
      setStage("failed");
      setError(err.message || "Failed to upload or process recording.");
    } finally {
      abortControllerRef.current = null;
    }
  };

  const isVideo = file?.name?.toLowerCase().endsWith(".mp4") || file?.type?.startsWith("video");
  const willCompress = file ? shouldCompressAudio(file, maxUploadBytes) : false;
  const maxMbLabel = Math.round((maxUploadBytes / (1024 * 1024)) * 10) / 10;

  return (
    <div className="rounded-3xl border border-blue-100 bg-white p-6 shadow-sm sm:p-8">
      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-3 py-1 text-xs font-bold text-blue-700">
            <Sparkles size={14} /> Lecture Intelligence
          </span>
          <h2 className="mt-2 text-xl font-extrabold text-slate-900 sm:text-2xl">
            Upload Classroom Recording
          </h2>
          <p className="mt-1 text-xs text-slate-500 sm:text-sm">
            Select MP4, WAV, MP3, or M4A recordings. Videos and large audio are automatically compressed to 64 kbps mono MP3 in your browser before upload.
          </p>
        </div>

        {stage !== "idle" && (
          <span
            className={`inline-flex items-center gap-1.5 self-start rounded-full px-3 py-1 text-xs font-bold ${
              stage === "completed"
                ? "bg-emerald-50 text-emerald-700"
                : stage === "failed"
                ? "bg-rose-50 text-rose-700"
                : "bg-blue-50 text-blue-700"
            }`}
          >
            {STAGE_LABELS[stage]}
          </span>
        )}
      </div>

      {/* Drag & Drop Upload Zone */}
      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
        onClick={() => !isBusy && fileInputRef.current?.click()}
        className={`group relative flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed p-8 text-center transition ${
          file
            ? "border-blue-500 bg-blue-50/30"
            : "border-slate-300 bg-slate-50/60 hover:border-blue-400 hover:bg-blue-50/10"
        } ${isBusy ? "pointer-events-none opacity-80" : ""}`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".mp3,.wav,.m4a,.mp4,.webm,.mov,.aac,.ogg,audio/*,video/*"
          className="hidden"
          onChange={handleFileChange}
        />

        <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-blue-100 text-blue-600 transition group-hover:scale-110">
          {isVideo ? <FileVideo size={28} /> : file ? <FileAudio size={28} /> : <UploadCloud size={28} />}
        </div>

        {file ? (
          <div>
            <p className="font-bold text-slate-900">{file.name}</p>
            <p className="mt-1 text-xs text-slate-500">
              {(file.size / (1024 * 1024)).toFixed(2)} MB ·{" "}
              {willCompress
                ? "Will compress to 64 kbps mono MP3 before upload"
                : "Ready for direct audio upload"}
            </p>
            <p className="mt-2 text-xs font-semibold text-blue-600 hover:underline">
              Click or drag to choose a different recording
            </p>
          </div>
        ) : (
          <div>
            <p className="text-sm font-bold text-slate-800 sm:text-base">
              Choose or drag & drop lecture audio / video
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Supports MP4, WAV, MP3, and M4A (automatically compressed & split to fit {maxMbLabel} MB storage chunks)
            </p>
          </div>
        )}
      </div>

      {/* File details & Lecture Title */}
      {file && !isBusy && (
        <div className="mt-4 space-y-3">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-600">
              Lecture Title
            </label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Chapter 4 - Thermodynamics & Heat Engines"
              className="mt-1 w-full rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-medium text-slate-900 placeholder-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </div>
      )}

      {/* Preparing / Compressing Progress */}
      {(stage === "preparing" || stage === "compressing") && (
        <div className="mt-5 rounded-2xl border border-indigo-100 bg-indigo-50/60 p-4">
          <div className="flex items-center justify-between text-xs font-bold text-indigo-900">
            <span className="flex items-center gap-2">
              <Loader2 className="animate-spin" size={14} />
              {STAGE_LABELS[stage]}...
            </span>
            {stage === "compressing" && <span>{compressionProgress}%</span>}
          </div>
          {stage === "compressing" && (
            <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-indigo-200">
              <div
                className="h-full rounded-full bg-indigo-600 transition-all duration-300"
                style={{ width: `${compressionProgress}%` }}
              />
            </div>
          )}
          <p className="mt-2 text-xs text-indigo-700">{statusText}</p>
        </div>
      )}

      {/* Upload Progress Bar */}
      {stage === "uploading" && (
        <div className="mt-5 rounded-2xl border border-blue-100 bg-blue-50/60 p-4">
          <div className="flex items-center justify-between text-xs font-bold text-blue-900">
            <span>Direct Storage Uploading...</span>
            <span>{uploadProgress}%</span>
          </div>
          <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-blue-200">
            <div
              className="h-full rounded-full bg-blue-600 transition-all duration-300"
              style={{ width: `${uploadProgress}%` }}
            />
          </div>
          <p className="mt-2 text-xs text-blue-700">{statusText}</p>
        </div>
      )}

      {/* Processing Indicator */}
      {stage === "processing" && (
        <div className="mt-5 flex items-center gap-3 rounded-2xl border border-amber-200 bg-amber-50/60 p-4">
          <Loader2 className="animate-spin text-amber-600" size={20} />
          <div>
            <p className="text-xs font-bold text-amber-900">{statusText}</p>
            <p className="text-[11px] text-amber-700">
              Transcribing audio, identifying topics, definitions, and questions.
            </p>
          </div>
        </div>
      )}

      {/* Completed Banner */}
      {stage === "completed" && !error && (
        <div className="mt-5 flex items-center gap-3 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4">
          <CheckCircle2 className="text-emerald-600 shrink-0" size={20} />
          <p className="text-xs font-semibold text-emerald-800">{statusText}</p>
        </div>
      )}

      {/* Error Message */}
      {error && (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-4 text-xs font-semibold text-rose-700">
          <div className="flex items-center gap-2">
            <AlertCircle size={16} className="shrink-0" />
            <span>{error}</span>
          </div>
          {(error.includes("public.lectures") || error.includes("schema cache") || error.includes("Database setup")) && (
            <div className="mt-3 rounded-lg border border-rose-200/60 bg-white/80 p-3 text-slate-700 font-normal">
              <p className="font-bold text-rose-800">Quick Fix: Run Database Migration in Supabase</p>
              <p className="mt-1 text-[11px]">
                Open your Supabase SQL Editor and run the SQL script to create the <code>public.lectures</code> table and storage bucket.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Action Buttons */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <span className="text-xs text-slate-400">
          Powered by multimodal audio intelligence
        </span>

        <div className="flex items-center gap-2">
          {(stage === "preparing" || stage === "compressing" || stage === "uploading") && (
            <button
              type="button"
              onClick={handleCancel}
              className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 transition"
            >
              <X size={14} />
              <span>Cancel</span>
            </button>
          )}

          <button
            type="button"
            disabled={!file || isBusy}
            onClick={handleUpload}
            className="flex items-center gap-2 rounded-xl bg-blue-600 px-6 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-blue-700 disabled:opacity-50"
          >
            {stage === "preparing" || stage === "compressing" ? (
              <>
                <Loader2 className="animate-spin" size={16} />
                <span>{STAGE_LABELS[stage]}...</span>
              </>
            ) : stage === "uploading" ? (
              <>
                <Loader2 className="animate-spin" size={16} />
                <span>Uploading ({uploadProgress}%)...</span>
              </>
            ) : stage === "processing" ? (
              <>
                <Loader2 className="animate-spin" size={16} />
                <span>Processing...</span>
              </>
            ) : (
              <span>Process Recording</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

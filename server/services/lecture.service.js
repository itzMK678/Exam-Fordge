import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { GoogleGenAI, createPartFromUri } from "@google/genai";
import { supabase, ensureStorageBuckets } from "./supabase.service.js";
import { env } from "../config/env.js";
import { saveDocumentChunks, deleteDocumentChunks } from "./vector.service.js";

const ai = new GoogleGenAI({
  apiKey: env.geminiApiKey,
});

const lectureAnalysisSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    summary: { type: "string" },
    transcript: {
      type: "array",
      items: {
        type: "object",
        properties: {
          start: { type: "string" },
          timestamp: { type: "string" },
          speaker: { type: "string" },
          text: { type: "string" },
        },
        required: ["start", "timestamp", "speaker", "text"],
      },
    },
    raw_transcript: { type: "string" },
    topics: {
      type: "array",
      items: {
        type: "object",
        properties: {
          topic: { type: "string" },
          subtopics: { type: "array", items: { type: "string" } },
          summary: { type: "string" },
        },
        required: ["topic", "subtopics", "summary"],
      },
    },
    definitions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          term: { type: "string" },
          definition: { type: "string" },
          timestamp: { type: "string" },
          context: { type: "string" },
        },
        required: ["term", "definition", "timestamp", "context"],
      },
    },
    examples: {
      type: "array",
      items: {
        type: "object",
        properties: {
          concept: { type: "string" },
          example: { type: "string" },
          timestamp: { type: "string" },
        },
        required: ["concept", "example", "timestamp"],
      },
    },
    formulas_and_concepts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          concept: { type: "string" },
          formula: { type: "string" },
          explanation: { type: "string" },
          key_points: { type: "array", items: { type: "string" } },
        },
        required: ["concept", "formula", "explanation", "key_points"],
      },
    },
    questions_discussed: {
      type: "array",
      items: {
        type: "object",
        properties: {
          question: { type: "string" },
          answer_or_discussion: { type: "string" },
          timestamp: { type: "string" },
        },
        required: ["question", "answer_or_discussion", "timestamp"],
      },
    },
    non_academic: {
      type: "array",
      items: {
        type: "object",
        properties: {
          category: { type: "string" },
          text: { type: "string" },
          timestamp: { type: "string" },
        },
        required: ["category", "text", "timestamp"],
      },
    },
    organized_notes: { type: "string" },
  },
  required: [
    "title",
    "summary",
    "transcript",
    "raw_transcript",
    "topics",
    "definitions",
    "examples",
    "formulas_and_concepts",
    "questions_discussed",
    "non_academic",
    "organized_notes",
  ],
};

/**
 * Helper to parse JSON from model output safely
 */
function cleanAndParseJSON(rawText) {
  if (!rawText) return null;
  let text = rawText.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```[a-zA-Z]*\n?/, "").replace(/\n?```$/, "").trim();
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    console.warn("[Lecture Service] Direct JSON parse failed, attempting regex extraction...");
    const jsonMatch = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (jsonMatch) {
      try {
        return JSON.parse(jsonMatch[0]);
      } catch (innerErr) {
        console.error("[Lecture Service] Regex JSON parse error:", innerErr.message);
      }
    }
    throw new Error(`Failed to parse AI response into structured JSON: ${err.message}`);
  }
}

/**
 * Query the actual configured Supabase bucket file size limit (falling back to env config).
 */
export async function getLectureStorageConfig() {
  const envLimitBytes = (env.supabaseLectureMaxFileSizeMb || 50) * 1024 * 1024;
  let bucketLimitBytes = null;

  try {
    const { data, error } = await supabase.storage.getBucket("lecture-recordings");
    if (!error && data?.file_size_limit) {
      bucketLimitBytes = Number(data.file_size_limit);
    }
  } catch {
    // Non-fatal; fall back to configured env limit
  }

  const maxUploadBytes =
    bucketLimitBytes && bucketLimitBytes > 0
      ? Math.min(bucketLimitBytes, envLimitBytes)
      : envLimitBytes;

  return {
    bucket: "lecture-recordings",
    maxUploadBytes,
    maxUploadMb: Math.round((maxUploadBytes / (1024 * 1024)) * 10) / 10,
  };
}

/**
 * Parse single or multi-segment storage_path into an ordered list of segment descriptors.
 */
export function parseStorageSegments(lecture) {
  const rawPath = lecture?.storage_path;
  if (!rawPath) return [];

  if (typeof rawPath === "string" && rawPath.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(rawPath);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed
          .map((seg, idx) => ({
            path: seg.path,
            filename: seg.filename || lecture.filename || `part_${idx + 1}.mp3`,
            mimeType: seg.mimeType || lecture.mime_type || "audio/mpeg",
            index: typeof seg.index === "number" ? seg.index : idx,
            durationSeconds: Number(seg.durationSeconds) || 0,
          }))
          .sort((a, b) => a.index - b.index);
      }
    } catch {
      // Fall through to single-path mode
    }
  }

  return [
    {
      path: rawPath,
      filename: lecture?.filename || "lecture.mp3",
      mimeType: lecture?.mime_type || "audio/mpeg",
      index: 0,
      durationSeconds: Number(lecture?.duration_seconds) || 0,
    },
  ];
}

/**
 * Shift a MM:SS or HH:MM:SS timestamp by offsetSeconds.
 */
export function offsetTimestamp(tsStr, offsetSeconds = 0) {
  if (!tsStr || !offsetSeconds) return tsStr || "00:00";
  const parts = String(tsStr).trim().split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n))) return tsStr;

  let totalSec = 0;
  if (parts.length === 2) {
    totalSec = parts[0] * 60 + parts[1];
  } else if (parts.length === 3) {
    totalSec = parts[0] * 3600 + parts[1] * 60 + parts[2];
  } else {
    return tsStr;
  }

  totalSec += Math.max(0, Math.round(offsetSeconds));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Combine ordered segment analyses into a single unified lecture intelligence object.
 */
export function combineSegmentAnalyses(segmentResults) {
  if (!Array.isArray(segmentResults) || segmentResults.length === 0) {
    throw new Error("No segment analyses to combine.");
  }
  if (segmentResults.length === 1) {
    return segmentResults[0].analysis;
  }

  const ordered = [...segmentResults].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const first = ordered[0].analysis;

  const combined = {
    title: first.title || "Lecture Recording",
    summary: ordered
      .map((s, idx) => `Part ${idx + 1}: ${s.analysis.summary || ""}`.trim())
      .filter(Boolean)
      .join("\n\n"),
    transcript: [],
    raw_transcript: "",
    topics: [],
    definitions: [],
    examples: [],
    formulas_and_concepts: [],
    questions_discussed: [],
    non_academic: [],
    organized_notes: ordered
      .map((s, idx) => `## Part ${idx + 1}\n\n${s.analysis.organized_notes || ""}`.trim())
      .filter(Boolean)
      .join("\n\n---\n\n"),
  };

  let cumulativeOffsetSec = 0;
  const rawParts = [];

  for (const item of ordered) {
    const a = item.analysis || {};
    const offset = cumulativeOffsetSec;

    if (Array.isArray(a.transcript)) {
      for (const entry of a.transcript) {
        combined.transcript.push({
          ...entry,
          start: offsetTimestamp(entry.start, offset),
          timestamp: offsetTimestamp(entry.timestamp || entry.start, offset),
        });
      }
    }

    if (a.raw_transcript) {
      rawParts.push(a.raw_transcript.trim());
    }
    if (Array.isArray(a.topics)) combined.topics.push(...a.topics);

    if (Array.isArray(a.definitions)) {
      combined.definitions.push(
        ...a.definitions.map((d) => ({ ...d, timestamp: offsetTimestamp(d.timestamp, offset) }))
      );
    }
    if (Array.isArray(a.examples)) {
      combined.examples.push(
        ...a.examples.map((ex) => ({ ...ex, timestamp: offsetTimestamp(ex.timestamp, offset) }))
      );
    }
    if (Array.isArray(a.formulas_and_concepts)) {
      combined.formulas_and_concepts.push(...a.formulas_and_concepts);
    }
    if (Array.isArray(a.questions_discussed)) {
      combined.questions_discussed.push(
        ...a.questions_discussed.map((q) => ({ ...q, timestamp: offsetTimestamp(q.timestamp, offset) }))
      );
    }
    if (Array.isArray(a.non_academic)) {
      combined.non_academic.push(
        ...a.non_academic.map((n) => ({ ...n, timestamp: offsetTimestamp(n.timestamp, offset) }))
      );
    }

    cumulativeOffsetSec += Number(item.durationSeconds) || 0;
  }

  combined.raw_transcript = rawParts.join("\n\n");
  return combined;
}

/**
 * Generate signed upload URL for direct-to-Supabase upload into lecture-recordings bucket
 */
export async function getLectureUploadUrl({ userId, filename, fileSize, mimeType }) {
  if (!userId) throw new Error("Unauthorized");
  if (!filename) throw new Error("Filename is required");

  const ext = filename.split(".").pop()?.toLowerCase();
  const allowed = ["mp3", "wav", "m4a", "mp4", "webm", "ogg", "aac", "mov"];
  if (!allowed.includes(ext)) {
    throw new Error(`Unsupported audio/video format .${ext}. Supported: MP3, WAV, M4A, MP4, WEBM, MOV.`);
  }

  const { maxUploadBytes, maxUploadMb } = await getLectureStorageConfig();
  if (fileSize && fileSize > maxUploadBytes) {
    throw new Error(
      `File exceeds the configured Supabase upload limit of ${maxUploadMb} MB. Please compress or split the recording.`
    );
  }

  await ensureStorageBuckets();

  const sanitized = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const storagePath = `${userId}/${Date.now()}_${sanitized}`;

  const { data, error } = await supabase.storage
    .from("lecture-recordings")
    .createSignedUploadUrl(storagePath);

  if (error) {
    throw new Error(`Failed to create signed upload URL: ${error.message}`);
  }

  return {
    bucket: "lecture-recordings",
    path: storagePath,
    token: data.token,
    uploadUrl: data.signedUrl,
  };
}

/**
 * Create initial lecture record in database with status 'processing'
 */
export async function createLectureRecord({
  userId,
  title,
  filename,
  storagePath,
  fileType,
  mimeType,
  fileSize,
}) {
  const lectureId = randomUUID();

  const { data, error } = await supabase
    .from("lectures")
    .insert({
      id: lectureId,
      user_id: String(userId),
      title: title || filename.replace(/\.[^/.]+$/, ""),
      filename,
      storage_path: storagePath,
      file_type: fileType || filename.split(".").pop()?.toLowerCase() || "audio",
      mime_type: mimeType,
      file_size: fileSize || 0,
      status: "processing",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (error) {
    if (error.code === "PGRST205") {
      throw new Error(
        "Database setup required: The 'public.lectures' table has not been created yet in your Supabase project. Please run the migration script in your Supabase SQL Editor."
      );
    }
    throw new Error(`Failed to create lecture record: ${error.message}`);
  }

  return data;
}

/**
 * Download and analyze a single audio/video segment via Gemini File API.
 */
async function analyzeSingleSegment(lectureId, segment, systemPrompt) {
  let localTempFile = null;
  let uploadedGeminiFile = null;

  try {
    console.log(`[Lecture ${lectureId}] Downloading segment ${segment.index + 1}: ${segment.path}...`);
    const { data: blob, error: downloadErr } = await supabase.storage
      .from("lecture-recordings")
      .download(segment.path);

    if (downloadErr || !blob) {
      throw new Error(`Failed to download recording segment from storage: ${downloadErr?.message}`);
    }

    const ext = path.extname(segment.filename) || ".mp3";
    localTempFile = path.join(os.tmpdir(), `examforge_lecture_${Date.now()}_${lectureId}_p${segment.index}${ext}`);
    const buffer = Buffer.from(await blob.arrayBuffer());
    await fs.promises.writeFile(localTempFile, buffer);

    let detectedMime = segment.mimeType;
    if (!detectedMime || detectedMime === "application/octet-stream") {
      const e = ext.toLowerCase().replace(".", "");
      if (e === "mp3") detectedMime = "audio/mp3";
      else if (e === "wav") detectedMime = "audio/wav";
      else if (e === "m4a") detectedMime = "audio/m4a";
      else if (e === "mp4") detectedMime = "video/mp4";
      else detectedMime = "audio/mp3";
    }

    uploadedGeminiFile = await ai.files.upload({
      file: localTempFile,
      mimeType: detectedMime,
      config: { displayName: segment.filename },
    });

    let fileInfo = await ai.files.get({ name: uploadedGeminiFile.name });
    let attempts = 0;
    while (fileInfo.state === "PROCESSING" && attempts < 60) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      fileInfo = await ai.files.get({ name: uploadedGeminiFile.name });
      attempts++;
    }

    if (fileInfo.state === "FAILED") {
      throw new Error("Gemini file processing failed on audio/video ingestion.");
    }

    const part = createPartFromUri(uploadedGeminiFile.uri, uploadedGeminiFile.mimeType || detectedMime);
    const candidateModels = [
      env.geminiGenerationModel || "gemini-3.8-flash",
      env.geminiFallbackModel || "gemini-3.5-flash-lite",
    ];

    let result = null;
    let lastError = null;
    for (const model of candidateModels) {
      try {
        result = await ai.models.generateContent({
          model,
          contents: [part, { text: systemPrompt }],
          config: {
            responseMimeType: "application/json",
            responseSchema: lectureAnalysisSchema,
          },
        });
        if (result?.text) break;
      } catch (genErr) {
        lastError = genErr;
        console.warn(`[Lecture ${lectureId}] Model [${model}] failed (${genErr.message}). Retrying fallback...`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }

    if (!result?.text) {
      throw lastError || new Error("All Gemini models failed to generate lecture intelligence.");
    }

    const parsed = cleanAndParseJSON(result.text);
    if (!parsed) {
      throw new Error("Empty or invalid structured intelligence returned by model.");
    }

    return { analysis: parsed, detectedMime };
  } finally {
    if (localTempFile) {
      fs.promises.unlink(localTempFile).catch(() => {});
    }
    if (uploadedGeminiFile?.name) {
      ai.files.delete({ name: uploadedGeminiFile.name }).catch(() => {});
    }
  }
}

/**
 * Background processor for a single or multi-segment lecture recording
 */
export async function processLectureInBackground(lectureId, userId) {
  try {
    console.log(`[Lecture ${lectureId}] Starting background processing...`);

    const { data: lecture, error: fetchErr } = await supabase
      .from("lectures")
      .select("*")
      .eq("id", lectureId)
      .eq("user_id", String(userId))
      .single();

    if (fetchErr || !lecture) {
      throw new Error(`Lecture record not found: ${fetchErr?.message}`);
    }

    const segments = parseStorageSegments(lecture);
    if (segments.length === 0) {
      throw new Error("No audio segments found for lecture.");
    }

    const systemPrompt = `You are an expert academic lecture analyst and tutor.
You are given an audio/video recording of an educational classroom lecture.
Analyze the entire recording with extreme accuracy and academic rigor.

DO NOT invent or extrapolate information that was not taught in this lecture.
Grounded truth: If the teacher did not mention a concept, do not add it as lecture content.
Ensure exact timestamp preservation in [MM:SS] format.

Return ONLY a valid, parseable JSON object with the following structure:
{
  "title": "Clear, informative topic title for this lecture",
  "summary": "Concise 3-5 sentence summary of what was covered",
  "transcript": [
    {
      "start": "00:00",
      "timestamp": "00:00",
      "speaker": "Teacher",
      "text": "Exact or near-verbatim transcription of what was spoken."
    }
  ],
  "raw_transcript": "Continuous full text transcript with timestamps",
  "topics": [
    {
      "topic": "Main Topic Name",
      "subtopics": ["Subtopic 1", "Subtopic 2"],
      "summary": "Brief summary of this topic"
    }
  ],
  "definitions": [
    {
      "term": "Term or concept name",
      "definition": "Exact definition explained by instructor",
      "timestamp": "MM:SS",
      "context": "Why or how it was introduced"
    }
  ],
  "examples": [
    {
      "concept": "Concept illustrated",
      "example": "The specific real-world example, scenario or case given by the teacher",
      "timestamp": "MM:SS"
    }
  ],
  "formulas_and_concepts": [
    {
      "concept": "Name of concept, theorem, rule or law",
      "formula": "Mathematical or formal notation if applicable, or N/A",
      "explanation": "Instructor's explanation of how it works",
      "key_points": ["Key point 1", "Key point 2"]
    }
  ],
  "questions_discussed": [
    {
      "question": "Question asked by teacher or student in class",
      "answer_or_discussion": "How it was answered or resolved in class",
      "timestamp": "MM:SS"
    }
  ],
  "non_academic": [
    {
      "category": "announcement | deadline | casual_talk | assignment",
      "text": "Casual talk, joke, class deadline, homework instruction, or administrative notice",
      "timestamp": "MM:SS"
    }
  ],
  "organized_notes": "A comprehensive, beautifully formatted Markdown study guide of the lecture, structured by topics, with definitions, formulas, and key takeaways highlighted."
}`;

    const segmentResults = [];
    let detectedMime = lecture.mime_type || "audio/mpeg";

    for (const seg of segments) {
      const { analysis, detectedMime: segMime } = await analyzeSingleSegment(lectureId, seg, systemPrompt);
      detectedMime = segMime;
      segmentResults.push({
        index: seg.index,
        durationSeconds: seg.durationSeconds,
        analysis,
      });
    }

    const parsed = combineSegmentAnalyses(segmentResults);
    console.log(`[Lecture ${lectureId}] Intelligence generated successfully (${segments.length} segment(s)).`);

    // 5. Connect to ExamForge Document & RAG system (Chunk saving)
    // Create linked document record so the user can use this lecture in Exam Generation!
    let linkedDocumentId = null;
    try {
      linkedDocumentId = randomUUID();
      const rawText = parsed.raw_transcript || parsed.organized_notes || "";
      const wordCount = rawText.split(/\s+/).filter(Boolean).length;

      const { error: docInsertErr } = await supabase.from("documents").insert({
        id: linkedDocumentId,
        user_id: String(userId),
        filename: `${parsed.title || lecture.title} (Lecture Recording)`,
        file_type: "lecture",
        mime_type: detectedMime,
        storage_path: lecture.storage_path,
        file_size: lecture.file_size,
        page_count: 1,
        word_count: wordCount,
        character_count: rawText.length,
        status: "ready",
        created_at: new Date().toISOString(),
      });

      if (!docInsertErr) {
        // Chunk transcript and notes into document_chunks for RAG & Exam Generator
        const chunks = [];
        const combinedContent = `# Lecture: ${parsed.title}\n\n## Summary\n${parsed.summary}\n\n## Key Concepts & Notes\n${parsed.organized_notes}\n\n## Transcript\n${parsed.raw_transcript || ""}`;
        
        // Chunk by paragraphs/sections ~400 words each
        const paragraphs = combinedContent.split("\n\n");
        let currentChunk = "";
        let chunkIndex = 0;

        for (const p of paragraphs) {
          if ((currentChunk + "\n\n" + p).split(/\s+/).length > 400 && currentChunk.trim().length > 0) {
            chunks.push({
              page_number: 1,
              chunk_index: chunkIndex++,
              content: currentChunk.trim(),
              word_count: currentChunk.split(/\s+/).filter(Boolean).length,
            });
            currentChunk = p;
          } else {
            currentChunk += (currentChunk ? "\n\n" : "") + p;
          }
        }
        if (currentChunk.trim().length > 0) {
          chunks.push({
            page_number: 1,
            chunk_index: chunkIndex++,
            content: currentChunk.trim(),
            word_count: currentChunk.split(/\s+/).filter(Boolean).length,
          });
        }

        if (chunks.length > 0) {
          await saveDocumentChunks(linkedDocumentId, chunks);
          console.log(`[Lecture ${lectureId}] Created ${chunks.length} chunks in document_chunks for Exam Generator integration.`);
        }
      } else {
        console.warn(`[Lecture ${lectureId}] Note on linked document insert:`, docInsertErr.message);
      }
    } catch (chunkErr) {
      console.warn(`[Lecture ${lectureId}] Chunk creation non-fatal warning:`, chunkErr.message);
    }

    // 6. Update lecture in database with completed data
    const updatePayload = {
      title: parsed.title || lecture.title,
      status: "completed",
      summary: parsed.summary || "",
      transcript: parsed.transcript || [],
      raw_transcript: parsed.raw_transcript || "",
      topics: parsed.topics || [],
      definitions: parsed.definitions || [],
      examples: parsed.examples || [],
      formulas_and_concepts: parsed.formulas_and_concepts || [],
      questions_discussed: parsed.questions_discussed || [],
      non_academic: parsed.non_academic || [],
      organized_notes: parsed.organized_notes || "",
      document_id: linkedDocumentId,
      error_message: null,
      updated_at: new Date().toISOString(),
    };

    const { error: updateErr } = await supabase
      .from("lectures")
      .update(updatePayload)
      .eq("id", lectureId);

    if (updateErr) {
      throw new Error(`Failed to update lecture status to completed: ${updateErr.message}`);
    }

    console.log(`[Lecture ${lectureId}] Processing completed and saved!`);
  } catch (err) {
    console.error(`[Lecture ${lectureId}] Background processing failed:`, err);
    try {
      await supabase
        .from("lectures")
        .update({
          status: "failed",
          error_message: err.message || "Failed to process lecture recording.",
          updated_at: new Date().toISOString(),
        })
        .eq("id", lectureId);
    } catch (saveErr) {
      console.error(`[Lecture ${lectureId}] Failed to record error state:`, saveErr);
    }
  }
}

/**
 * List all lectures for an authenticated user
 */
export async function getLectures(userId) {
  const { data, error } = await supabase
    .from("lectures")
    .select("id, title, filename, file_type, file_size, status, summary, duration_seconds, error_message, created_at, updated_at, document_id")
    .eq("user_id", String(userId))
    .order("created_at", { ascending: false });

  if (error) {
    if (error.code === "PGRST205") {
      return [];
    }
    throw new Error(`Failed to load lectures: ${error.message}`);
  }
  return data || [];
}

/**
 * Get single lecture details
 */
export async function getLectureById(lectureId, userId) {
  const { data, error } = await supabase
    .from("lectures")
    .select("*")
    .eq("id", lectureId)
    .eq("user_id", String(userId))
    .single();

  if (error) {
    throw new Error(`Failed to load lecture details: ${error.message}`);
  }
  return data;
}

/**
 * Clean up linked document chunks, document record, and storage files for a lecture
 */
async function cleanupLectureResources(lecture) {
  if (!lecture) return;

  if (lecture.document_id) {
    try {
      await deleteDocumentChunks(lecture.document_id);
    } catch {
      // Non-fatal cleanup
    }
    try {
      await supabase.from("documents").delete().eq("id", lecture.document_id);
    } catch {
      // Non-fatal cleanup
    }
  }

  const segmentPaths = parseStorageSegments(lecture).map((s) => s.path).filter(Boolean);
  if (segmentPaths.length > 0) {
    try {
      await supabase.storage.from("lecture-recordings").remove(segmentPaths);
    } catch {
      // Non-fatal cleanup
    }
  }
}

/**
 * Delete a lecture, its storage file, and linked document chunks
 */
export async function deleteLecture(lectureId, userId) {
  const { data: lecture, error: fetchErr } = await supabase
    .from("lectures")
    .select("id, storage_path, document_id")
    .eq("id", lectureId)
    .eq("user_id", String(userId))
    .single();

  if (fetchErr || !lecture) {
    throw new Error("Lecture not found or unauthorized.");
  }

  await cleanupLectureResources(lecture);

  const { error: deleteErr } = await supabase
    .from("lectures")
    .delete()
    .eq("id", lectureId)
    .eq("user_id", String(userId));

  if (deleteErr) {
    throw new Error(`Failed to delete lecture: ${deleteErr.message}`);
  }

  return true;
}

/**
 * Bulk delete lectures by IDs or age (olderThanDays) for the authenticated user
 */
export async function deleteLecturesBulk({ userId, lectureIds, olderThanDays }) {
  const normalizedUserId = String(userId);
  let query = supabase
    .from("lectures")
    .select("id, storage_path, document_id")
    .eq("user_id", normalizedUserId);

  if (Array.isArray(lectureIds) && lectureIds.length > 0) {
    const uniqueIds = [...new Set(lectureIds.map((id) => String(id).trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      throw new Error("At least one valid lecture ID is required.");
    }
    query = query.in("id", uniqueIds);
  } else if (olderThanDays !== undefined && olderThanDays !== null && Number.isFinite(Number(olderThanDays)) && Number(olderThanDays) >= 0) {
    const cutoffIso = new Date(Date.now() - Number(olderThanDays) * 24 * 60 * 60 * 1000).toISOString();
    query = query.lt("created_at", cutoffIso);
  } else {
    throw new Error("Either lectureIds or a non-negative olderThanDays value is required.");
  }

  const { data: lectures, error: fetchErr } = await query;
  if (fetchErr) {
    throw new Error(`Failed to find lectures to delete: ${fetchErr.message}`);
  }

  if (!lectures || lectures.length === 0) {
    return { deletedCount: 0, deletedIds: [] };
  }

  await Promise.allSettled(lectures.map((lecture) => cleanupLectureResources(lecture)));

  const matchedIds = lectures.map((l) => l.id);
  const { error: deleteErr } = await supabase
    .from("lectures")
    .delete()
    .in("id", matchedIds)
    .eq("user_id", normalizedUserId);

  if (deleteErr) {
    throw new Error(`Failed to delete lectures: ${deleteErr.message}`);
  }

  return {
    deletedCount: matchedIds.length,
    deletedIds: matchedIds,
  };
}

/**
 * Retry processing an existing lecture recording
 */
export async function retryLecture(lectureId, userId) {
  const { data: lecture, error: fetchErr } = await supabase
    .from("lectures")
    .select("id, storage_path, filename, status")
    .eq("id", lectureId)
    .eq("user_id", String(userId))
    .single();

  if (fetchErr || !lecture) {
    throw new Error("Lecture not found or unauthorized.");
  }

  if (!lecture.storage_path) {
    throw new Error("Recording file is missing from storage. Please re-upload.");
  }

  // Set status back to processing
  const { data: updated, error: updateErr } = await supabase
    .from("lectures")
    .update({
      status: "processing",
      error_message: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", lectureId)
    .select()
    .single();

  if (updateErr) {
    throw new Error(`Failed to reset lecture status: ${updateErr.message}`);
  }

  // Trigger background processing asynchronously
  processLectureInBackground(lectureId, userId).catch((bgErr) => {
    console.error(`[Background Error] Retry failed for lecture ${lectureId}:`, bgErr);
  });

  return updated;
}

/**
 * Interactive AI Chat grounded in lecture content with timestamp citations
 */
export async function chatWithLecture({ lectureId, userId, question, history = [] }) {
  if (!question || !question.trim()) {
    throw new Error("Question cannot be empty.");
  }

  const lecture = await getLectureById(lectureId, userId);
  if (!lecture) {
    throw new Error("Lecture not found.");
  }

  if (lecture.status !== "completed") {
    throw new Error("Lecture is still processing. Please wait until analysis is complete.");
  }

  const prompt = `You are the AI Lecture Tutor for the following classroom lecture:
Title: "${lecture.title}"

--- LECTURE CONTEXT ---
SUMMARY:
${lecture.summary || "N/A"}

ORGANIZED NOTES:
${lecture.organized_notes || "N/A"}

TRANSCRIPT SEGMENTS (with timestamps):
${(lecture.transcript || [])
  .slice(0, 150)
  .map((t) => `[${t.timestamp || t.start || "00:00"}] ${t.speaker || "Instructor"}: ${t.text}`)
  .join("\n")}
-----------------------

STUDENT QUESTION: "${question}"

INSTRUCTIONS:
1. Answer the student's question accurately using ONLY the material presented in this lecture.
2. If the topic was mentioned in the lecture, cite the relevant timestamp (e.g. "[14:20]") so the student can jump to that exact spot in the recording.
3. If the instructor gave a specific real-world example or definition, mention it explicitly.
4. If the question asks about something that was NOT covered or mentioned in this lecture, politely clarify that the instructor did not discuss it in this session. Do NOT invent or hallucinate answers.
5. Keep explanations clear, engaging, and pedagogically helpful.`;

  const primaryModel = env.geminiGenerationModel || "gemini-3.8-flash";
  const fallbackModel = env.geminiFallbackModel || "gemini-3.5-flash-lite";
  let result;
  try {
    result = await ai.models.generateContent({
      model: primaryModel,
      contents: [{ text: prompt }],
    });
  } catch (primaryErr) {
    console.warn(`[LectureChat] Primary model failed (${primaryErr.message}), falling back to ${fallbackModel}...`);
    result = await ai.models.generateContent({
      model: fallbackModel,
      contents: [{ text: prompt }],
    });
  }

  const reply = result.text;

  // Extract timestamps mentioned in reply (e.g. [12:34])
  const timestampMatches = reply.match(/\[\d{1,2}:\d{2}\]/g) || [];
  const uniqueTimestamps = [...new Set(timestampMatches)];

  // Save to chat history table if available
  try {
    await supabase.from("lecture_chats").insert([
      {
        lecture_id: lectureId,
        user_id: String(userId),
        role: "user",
        content: question,
        created_at: new Date().toISOString(),
      },
      {
        lecture_id: lectureId,
        user_id: String(userId),
        role: "assistant",
        content: reply,
        timestamps: uniqueTimestamps,
        created_at: new Date().toISOString(),
      },
    ]);
  } catch (e) {
    console.warn("[Lecture Chat] Failed to persist chat message:", e.message);
  }

  return {
    reply,
    timestamps: uniqueTimestamps,
  };
}

/**
 * Generate Study Material (MCQs, Short/Long questions, Flashcards) from Lecture
 */
export async function generateLectureStudyMaterial({
  lectureId,
  userId,
  materialType = "all", // "all", "mcq", "flashcards", "questions"
  count = 5,
}) {
  const lecture = await getLectureById(lectureId, userId);
  if (!lecture) {
    throw new Error("Lecture not found.");
  }

  const prompt = `Based strictly on the following classroom lecture, generate comprehensive study materials.

Title: "${lecture.title}"
Summary: ${lecture.summary}
Organized Notes: ${lecture.organized_notes}
Definitions: ${JSON.stringify(lecture.definitions || [])}
Formulas and Concepts: ${JSON.stringify(lecture.formulas_and_concepts || [])}

Generate:
1. Multiple Choice Questions (MCQs) with 4 options, the single correct answer, and an explanation citing the concept/timestamp.
2. Short answer conceptual questions with model answers.
3. Flashcards (front concept/term, back detailed definition/explanation, and timestamp).
4. Quick revision key bullet points.

Return ONLY a valid JSON object matching this schema:
{
  "mcqs": [
    {
      "question": "Question text",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctAnswer": "Exact matching option string",
      "explanation": "Why this is correct",
      "timestamp": "MM:SS"
    }
  ],
  "shortQuestions": [
    {
      "question": "Question text",
      "modelAnswer": "Comprehensive model answer",
      "keyConcepts": ["Concept 1", "Concept 2"]
    }
  ],
  "flashcards": [
    {
      "front": "Term / Question",
      "back": "Definition / Core explanation",
      "timestamp": "MM:SS"
    }
  ],
  "quickRevision": [
    "Core takeaway 1",
    "Core takeaway 2"
  ]
}`;

  const primaryModel = env.geminiGenerationModel || "gemini-3.8-flash";
  const fallbackModel = env.geminiFallbackModel || "gemini-3.5-flash-lite";
  let result;
  try {
    result = await ai.models.generateContent({
      model: primaryModel,
      contents: [{ text: prompt }],
      config: {
        responseMimeType: "application/json",
      },
    });
  } catch (primaryErr) {
    console.warn(`[LectureStudyMaterial] Primary model failed (${primaryErr.message}), falling back to ${fallbackModel}...`);
    result = await ai.models.generateContent({
      model: fallbackModel,
      contents: [{ text: prompt }],
      config: {
        responseMimeType: "application/json",
      },
    });
  }

  const parsed = cleanAndParseJSON(result.text);
  return parsed;
}

/**
 * Convert generated study material into an ExamForge Exam Session so students can take/review it
 */
export async function createExamSessionFromLecture({
  lectureId,
  userId,
  studyMaterial,
}) {
  const lecture = await getLectureById(lectureId, userId);
  if (!lecture) throw new Error("Lecture not found");

  const mcqs = (studyMaterial.mcqs || []).map((q, idx) => ({
    id: `mcq_${idx + 1}`,
    type: "mcq",
    question: q.question,
    options: q.options,
    correctAnswer: q.correctAnswer,
    answer: q.correctAnswer,
    explanation: q.explanation,
    sourcePages: [1],
    timestamp: q.timestamp,
  }));

  const shortQ = (studyMaterial.shortQuestions || []).map((q, idx) => ({
    id: `short_${idx + 1}`,
    type: "short",
    question: q.question,
    correctAnswer: q.modelAnswer,
    answer: q.modelAnswer,
    explanation: q.modelAnswer,
    sourcePages: [1],
  }));

  const allQuestions = [...mcqs, ...shortQ];

  const examData = {
    title: `${lecture.title} (Lecture Exam)`,
    difficulty: "Medium",
    totalQuestions: allQuestions.length,
    documentNames: [lecture.filename],
    includeAnswers: true,
    questions: allQuestions,
  };

  const { data: session, error } = await supabase
    .from("exam_sessions")
    .insert({
      id: randomUUID(),
      user_id: String(userId),
      title: `${lecture.title} (Lecture Exam)`,
      difficulty: "Medium",
      focus_topics: "Lecture Intelligence",
      total_questions: allQuestions.length,
      document_names: [lecture.filename],
      exam_data: JSON.stringify(examData),
      created_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (error) {
    throw new Error(`Failed to save exam session: ${error.message}`);
  }

  return session;
}

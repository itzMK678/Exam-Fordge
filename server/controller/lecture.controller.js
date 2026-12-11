import { isSafeUserStoragePath } from "../utils/file.utils.js";
import {
  getLectureStorageConfig,
  getLectureUploadUrl,
  createLectureRecord,
  processLectureInBackground,
  getLectures,
  getLectureById,
  deleteLecture,
  deleteLecturesBulk,
  retryLecture,
  chatWithLecture,
  generateLectureStudyMaterial,
  createExamSessionFromLecture,
} from "../services/lecture.service.js";

/**
 * Return actual configured Supabase storage limits for lecture uploads
 */
export async function handleGetLectureConfig(req, res, next) {
  try {
    const config = await getLectureStorageConfig();
    return res.status(200).json({
      success: true,
      data: config,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Generate signed upload URL for direct-to-Supabase upload
 */
export async function handleGetUploadUrl(req, res, next) {
  try {
    const userId = req.user?.id;
    const { filename, fileSize, mimeType } = req.body;

    const result = await getLectureUploadUrl({
      userId,
      filename,
      fileSize,
      mimeType,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Start processing after direct upload to storage
 */
export async function handleProcessStoredLecture(req, res, next) {
  try {
    const userId = req.user?.id;
    const { path, filename, fileSize, fileType, mimeType, title, segments } = req.body;

    let normalizedSegments = null;
    if (Array.isArray(segments) && segments.length > 0) {
      normalizedSegments = segments
        .map((seg, idx) => ({
          path: seg?.path,
          filename: seg?.filename || filename || "segment.mp3",
          fileSize: Number(seg?.fileSize) || 0,
          fileType: seg?.fileType || "mp3",
          mimeType: seg?.mimeType || "audio/mpeg",
          index: typeof seg?.index === "number" ? seg.index : idx,
          durationSeconds: Number(seg?.durationSeconds) || 0,
        }))
        .sort((a, b) => a.index - b.index);

      for (const seg of normalizedSegments) {
        if (!isSafeUserStoragePath(seg.path, userId)) {
          return res.status(403).json({
            success: false,
            message: "Access denied: One or more segment paths do not match authenticated user.",
          });
        }
      }
    } else {
      if (!path) {
        return res.status(400).json({
          success: false,
          message: "Storage path is required.",
        });
      }

      if (!isSafeUserStoragePath(path, userId)) {
        return res.status(403).json({
          success: false,
          message: "Access denied: Recording path does not match authenticated user.",
        });
      }
    }

    const storagePath =
      normalizedSegments && normalizedSegments.length > 1
        ? JSON.stringify(normalizedSegments)
        : normalizedSegments?.[0]?.path || path;

    // 1. Create initial record
    const lecture = await createLectureRecord({
      userId,
      title,
      filename: filename || normalizedSegments?.[0]?.filename || "lecture.mp3",
      storagePath,
      fileType: fileType || normalizedSegments?.[0]?.fileType,
      mimeType: mimeType || normalizedSegments?.[0]?.mimeType,
      fileSize:
        fileSize ||
        (normalizedSegments
          ? normalizedSegments.reduce((sum, s) => sum + (s.fileSize || 0), 0)
          : 0),
    });

    // 2. Trigger asynchronous background processing (won't block Vercel or HTTP response!)
    processLectureInBackground(lecture.id, userId).catch((bgErr) => {
      console.error(`[Background Error] Failed lecture ${lecture.id}:`, bgErr);
    });

    return res.status(202).json({
      success: true,
      message: "Lecture upload received. Processing in background.",
      lecture,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * List all lectures
 */
export async function handleListLectures(req, res, next) {
  try {
    const userId = req.user?.id;
    const lectures = await getLectures(userId);

    return res.status(200).json({
      success: true,
      data: lectures,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Get single lecture detail
 */
export async function handleGetLecture(req, res, next) {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    const lecture = await getLectureById(id, userId);
    return res.status(200).json({
      success: true,
      data: lecture,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Delete lecture
 */
export async function handleDeleteLecture(req, res, next) {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    await deleteLecture(id, userId);
    return res.status(200).json({
      success: true,
      message: "Lecture and associated resources deleted successfully.",
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Bulk delete lectures by IDs or age
 */
export async function handleBulkDeleteLectures(req, res, next) {
  try {
    const userId = req.user?.id;
    const { lectureIds, olderThanDays } = req.body || {};

    const hasIds = Array.isArray(lectureIds) && lectureIds.length > 0;
    const hasAge =
      olderThanDays !== undefined &&
      olderThanDays !== null &&
      Number.isFinite(Number(olderThanDays)) &&
      Number(olderThanDays) >= 0;

    if (!hasIds && !hasAge) {
      return res.status(400).json({
        success: false,
        message: "Provide non-empty lectureIds or a non-negative olderThanDays value.",
      });
    }

    const result = await deleteLecturesBulk({ userId, lectureIds, olderThanDays });
    return res.status(200).json({
      success: true,
      ...result,
      message:
        result.deletedCount === 0
          ? "No matching lectures found to delete."
          : `${result.deletedCount} lecture${result.deletedCount === 1 ? "" : "s"} deleted successfully.`,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Retry lecture processing for an already uploaded recording
 */
export async function handleRetryLecture(req, res, next) {
  try {
    const userId = req.user?.id;
    const { id } = req.params;

    const lecture = await retryLecture(id, userId);
    return res.status(202).json({
      success: true,
      message: "Lecture analysis restarted.",
      data: lecture,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Interactive lecture chat
 */
export async function handleLectureChat(req, res, next) {
  try {
    const userId = req.user?.id;
    const { id } = req.params;
    const { question, history } = req.body;

    const result = await chatWithLecture({
      lectureId: id,
      userId,
      question,
      history,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Generate Study Material
 */
export async function handleGenerateStudyMaterial(req, res, next) {
  try {
    const userId = req.user?.id;
    const { id } = req.params;
    const { materialType, count } = req.body;

    const studyMaterial = await generateLectureStudyMaterial({
      lectureId: id,
      userId,
      materialType,
      count,
    });

    return res.status(200).json({
      success: true,
      data: studyMaterial,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Convert study material into full ExamForge exam session
 */
export async function handleCreateExamSession(req, res, next) {
  try {
    const userId = req.user?.id;
    const { id } = req.params;
    const { studyMaterial } = req.body;

    if (!studyMaterial) {
      return res.status(400).json({
        success: false,
        message: "Study material payload is required.",
      });
    }

    const session = await createExamSessionFromLecture({
      lectureId: id,
      userId,
      studyMaterial,
    });

    return res.status(201).json({
      success: true,
      message: "Exam session created successfully from lecture.",
      data: session,
    });
  } catch (err) {
    next(err);
  }
}

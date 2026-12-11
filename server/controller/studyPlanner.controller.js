import {
  listStudyPlans,
  getStudyPlan,
  createStudyPlan,
  updateTaskStatus,
  addTaskToPlan,
  extractDocumentTopics,
  smartReschedulePlan,
  chatWithStudyAssistant,
  deleteStudyPlan,
} from "../services/studyPlanner.service.js";
import { processStoredDocumentFile } from "../services/document.service.js";

export async function handleListStudyPlans(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;
    const plans = await listStudyPlans(userId);
    res.json({
      success: true,
      data: plans,
    });
  } catch (err) {
    next(err);
  }
}

export async function handleGetStudyPlan(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;
    const { id } = req.params;
    const plan = await getStudyPlan(id, userId);

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: "Study plan not found.",
      });
    }

    res.json({
      success: true,
      data: plan,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Process a directly-uploaded document from Supabase Storage for Study Planner
 * (Extracts via Python worker, chunks text, and saves to DB without hitting Vercel body limits)
 */
export async function handleProcessStoredStudyDocuments(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;
    const incoming = Array.isArray(req.body?.files)
      ? req.body.files
      : req.body?.path
      ? [req.body]
      : [];

    if (!incoming.length) {
      return res.status(400).json({
        success: false,
        message: "No document storage paths provided.",
      });
    }

    const results = [];
    for (const item of incoming) {
      try {
        const doc = await processStoredDocumentFile({
          path: item.path,
          filename: item.filename,
          fileSize: item.fileSize,
          mimeType: item.mimeType,
          userId,
          cleanupStorage: true,
        });
        results.push({ success: true, document: doc });
      } catch (err) {
        console.error(
          `[StudyPlanner Storage Process Error] ${item.filename || item.path}:`,
          err.message
        );
        results.push({
          success: false,
          filename: item.filename || item.path,
          error: err.message,
        });
      }
    }

    const successful = results.filter((r) => r.success);
    const failed = results.filter((r) => !r.success);

    return res.status(failed.length === incoming.length ? 400 : 200).json({
      success: failed.length === 0,
      message:
        failed.length === 0
          ? "All study documents processed successfully."
          : failed[0]?.error || "Some study documents could not be processed.",
      total: incoming.length,
      successful: successful.length,
      failed: failed.length,
      documents: successful.map((r) => r.document),
      errors: failed,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Analyze selected/uploaded documents and extract topics and subtopics
 */
export async function handleAnalyzeTopics(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;
    let documentIds = req.body.documentIds;
    if (typeof documentIds === "string") {
      try {
        documentIds = JSON.parse(documentIds);
      } catch {
        documentIds = [];
      }
    }

    const result = await extractDocumentTopics({
      userId,
      documentIds: documentIds || [],
      uploadedFiles: req.files || [],
    });

    res.json({
      success: true,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function handleCreateStudyPlan(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;

    let payload = req.body;
    // In multipart/form-data, JSON fields might be stringified
    if (typeof req.body.exams === "string") {
      try {
        payload.exams = JSON.parse(req.body.exams);
      } catch {
        payload.exams = [];
      }
    }
    if (typeof req.body.topics === "string") {
      try {
        payload.topics = JSON.parse(req.body.topics);
      } catch {
        payload.topics = [];
      }
    }
    if (typeof req.body.preferredDays === "string") {
      try {
        payload.preferredDays = JSON.parse(req.body.preferredDays);
      } catch {
        payload.preferredDays = undefined;
      }
    }
    if (typeof req.body.existingDocumentIds === "string") {
      try {
        payload.existingDocumentIds = JSON.parse(req.body.existingDocumentIds);
      } catch {
        payload.existingDocumentIds = [];
      }
    }

    const {
      title,
      subject,
      description,
      dailyStudyHours,
      preferredDays,
      exams,
      topics,
      daysRemaining,
      examDate,
      existingDocumentIds,
    } = payload;

    const hasTopics = Array.isArray(topics) && topics.length > 0;
    const hasExams = Array.isArray(exams) && exams.length > 0;

    if (!hasTopics && !hasExams) {
      return res.status(400).json({
        success: false,
        message: "Please provide either exam details or study topics.",
      });
    }

    const createdPlan = await createStudyPlan({
      userId,
      title: title || `${subject || "Exam"} Study Plan`,
      subject: subject || title,
      description,
      dailyStudyHours: Number(dailyStudyHours) || 2.5,
      preferredDays: preferredDays || ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
      exams: exams || [],
      topics: topics || [],
      daysRemaining: daysRemaining ? Number(daysRemaining) : null,
      examDate,
      existingDocumentIds: existingDocumentIds || [],
      uploadedFiles: req.files || [],
    });

    res.status(201).json({
      success: true,
      message: "AI Study Schedule successfully generated.",
      data: createdPlan,
    });
  } catch (err) {
    next(err);
  }
}

export async function handleUpdateTaskStatus(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;
    const { taskId } = req.params;

    const updatedTask = await updateTaskStatus(taskId, userId, req.body);

    res.json({
      success: true,
      message: "Task updated.",
      data: updatedTask,
    });
  } catch (err) {
    next(err);
  }
}

export async function handleAddTaskToPlan(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;
    const { id } = req.params;

    const task = await addTaskToPlan(id, userId, req.body);

    res.status(201).json({
      success: true,
      message: "Topic added to schedule.",
      data: task,
    });
  } catch (err) {
    next(err);
  }
}

export async function handleSmartReschedule(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;
    const { id } = req.params;
    const { newDailyHours, newPreferredDays } = req.body;

    const result = await smartReschedulePlan({
      planId: id,
      userId,
      newDailyHours,
      newPreferredDays,
    });

    res.json({
      success: true,
      message: result.message,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function handleChatWithAssistant(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;
    const { id } = req.params;
    const { message, history } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({
        success: false,
        message: "Message is required.",
      });
    }

    const response = await chatWithStudyAssistant(id, userId, message.trim(), history || []);

    res.json({
      success: true,
      data: response,
    });
  } catch (err) {
    next(err);
  }
}

export async function handleDeleteStudyPlan(req, res, next) {
  try {
    const userId = req.user?.id || req.user?.sub;
    const { id } = req.params;

    const result = await deleteStudyPlan(id, userId);

    if (result?.notFound) {
      return res.status(404).json({
        success: false,
        message: "Study plan not found.",
      });
    }

    res.json({
      success: true,
      message: "Study plan deleted successfully.",
    });
  } catch (err) {
    next(err);
  }
}
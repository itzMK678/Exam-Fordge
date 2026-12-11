import { useState, useEffect, useCallback, useRef } from "react";
import { useNavigate } from "react-router-dom";
import {
  FileAudio,
  FileVideo,
  BookOpen,
  MessageSquare,
  FileText,
  Clock,
  Trash2,
  Plus,
  Bell,
  CheckCircle2,
  AlertCircle,
  Loader2,
  FileCheck,
  RefreshCw,
  CheckSquare,
  Square,
  X,
} from "lucide-react";
import Navbar from "../Front-Page/components/Navbar";
import LectureUploadCard from "./components/LectureUploadCard";
import LectureTranscriptViewer from "./components/LectureTranscriptViewer";
import LectureTopicsPanel from "./components/LectureTopicsPanel";
import LectureConceptsPanel from "./components/LectureConceptsPanel";
import LectureNonAcademicPanel from "./components/LectureNonAcademicPanel";
import LectureNotesPanel from "./components/LectureNotesPanel";
import LectureChatbot from "./components/LectureChatbot";
import LectureStudyMaterialModal from "./components/LectureStudyMaterialModal";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

export default function DailyLecturePage({ hideNavbar = false }) {
  const navigate = useNavigate();
  const [lectures, setLectures] = useState([]);
  const [selectedLecture, setSelectedLecture] = useState(null);
  const [loadingList, setLoadingList] = useState(true);
  const [activeTab, setActiveTab] = useState("notes"); // 'notes', 'topics', 'transcript', 'nonacademic', 'chat', 'study'
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [retryingId, setRetryingId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);
  const [confirmModal, setConfirmModal] = useState(null);
  const [error, setError] = useState("");
  const confirmDialogRef = useRef(null);

  // Fetch single lecture detail (defined before fetchLectures)
  const fetchLectureDetail = useCallback(async (id, signal) => {
    try {
      const res = await fetch(`${API_URL}/api/lectures/${id}`, {
        credentials: "include",
        signal,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "Failed to load lecture details.");
      setSelectedLecture(data.data);
    } catch (err) {
      if (err.name !== "AbortError") console.error(err);
    }
  }, []);

  // Fetch all lectures (pure async fetcher)
  const loadLectures = useCallback(async (signal) => {
    const res = await fetch(`${API_URL}/api/lectures`, {
      credentials: "include",
      signal,
    });
    if (res.status === 401) {
      navigate("/login");
      return null;
    }
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || "Failed to load lectures.");
    return data.data || [];
  }, [navigate]);

  const refreshLectures = useCallback(async () => {
    try {
      const list = await loadLectures();
      if (!list) return;
      setLectures(list);
      if (list.length > 0 && !selectedLecture) {
        fetchLectureDetail(list[0].id);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingList(false);
    }
  }, [fetchLectureDetail, loadLectures, selectedLecture]);

  void refreshLectures;

  // 1. Initial load
  useEffect(() => {
    const controller = new AbortController();
    loadLectures(controller.signal)
      .then((list) => {
        if (!list || controller.signal.aborted) return;
        setLectures(list);
        if (list.length > 0) {
          fetchLectureDetail(list[0].id, controller.signal);
        }
      })
      .catch((err) => {
        if (err.name !== "AbortError") setError(err.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingList(false);
      });
    return () => controller.abort();
  }, [fetchLectureDetail, loadLectures]);

  // 2. Auto-poll if any lecture is still processing
  useEffect(() => {
    const hasProcessing = lectures.some((l) => l.status === "processing" || l.status === "uploading");
    if (!hasProcessing) return;

    const interval = setInterval(() => {
      loadLectures()
        .then((list) => {
          if (list) setLectures(list);
        })
        .catch(() => {});
      if (selectedLecture && selectedLecture.status === "processing") {
        fetchLectureDetail(selectedLecture.id);
      }
    }, 6000);

    return () => clearInterval(interval);
  }, [lectures, selectedLecture, loadLectures, fetchLectureDetail]);

  // Sync native <dialog> modal with confirmModal state
  useEffect(() => {
    const dialog = confirmDialogRef.current;
    if (!dialog) return;
    if (confirmModal && !dialog.open) {
      dialog.showModal();
    } else if (!confirmModal && dialog.open) {
      dialog.close();
    }
  }, [confirmModal]);

  const applyDeletedIdsToState = useCallback(
    (deletedIds) => {
      const deletedSet = new Set(deletedIds);
      const remaining = lectures.filter((l) => !deletedSet.has(l.id));
      setLectures(remaining);
      setSelectedIds((prev) => prev.filter((id) => !deletedSet.has(id)));

      if (selectedLecture && deletedSet.has(selectedLecture.id)) {
        if (remaining.length > 0) {
          setSelectedLecture(remaining[0]);
          fetchLectureDetail(remaining[0].id);
        } else {
          setSelectedLecture(null);
        }
      }
    },
    [lectures, selectedLecture, fetchLectureDetail]
  );

  // 4. Request single lecture deletion (opens confirmation modal)
  const requestDeleteLecture = (lectureItem, e) => {
    if (e) e.stopPropagation();
    if (!lectureItem?.id) return;
    setConfirmModal({
      type: "single",
      lecture: lectureItem,
    });
  };

  // Execute confirmed single lecture deletion
  const executeSingleDelete = async (lectureId) => {
    setDeletingId(lectureId);
    setError("");
    try {
      const res = await fetch(`${API_URL}/api/lectures/${lectureId}`, {
        method: "DELETE",
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || "Failed to delete lecture.");
      }
      applyDeletedIdsToState([lectureId]);
      setConfirmModal(null);
    } catch (err) {
      setError(err.message);
      setConfirmModal(null);
    } finally {
      setDeletingId(null);
    }
  };

  // Execute confirmed bulk lecture deletion
  const executeBulkDelete = async (ids) => {
    if (!Array.isArray(ids) || ids.length === 0) return;
    setIsBulkDeleting(true);
    setError("");
    try {
      const res = await fetch(`${API_URL}/api/lectures/bulk-delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ lectureIds: ids }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || "Failed to delete selected lectures.");
      }
      const deletedIds = Array.isArray(data.deletedIds) && data.deletedIds.length > 0 ? data.deletedIds : ids;
      applyDeletedIdsToState(deletedIds);
      setSelectionMode(false);
      setSelectedIds([]);
      setConfirmModal(null);
    } catch (err) {
      setError(err.message);
      setConfirmModal(null);
    } finally {
      setIsBulkDeleting(false);
    }
  };

  const toggleSelectLecture = (id, e) => {
    if (e) e.stopPropagation();
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const selectOlderThanDays = (days) => {
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const oldIds = lectures
      .filter((l) => {
        const ts = new Date(l.created_at).getTime();
        return Number.isFinite(ts) && ts < cutoff;
      })
      .map((l) => l.id);
    setSelectedIds(oldIds);
  };

  const selectFailedLectures = () => {
    setSelectedIds(lectures.filter((l) => l.status === "failed").map((l) => l.id));
  };

  // 5. Retry failed lecture processing
  const handleRetryLecture = async (id, e) => {
    if (e) e.stopPropagation();
    setRetryingId(id);
    try {
      const res = await fetch(`${API_URL}/api/lectures/${id}/retry`, {
        method: "POST",
        credentials: "include",
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.message || "Failed to restart processing.");
      }

      // Update local state to processing
      setSelectedLecture((prev) =>
        prev && prev.id === id ? { ...prev, status: "processing", error_message: null } : prev
      );
      setLectures((prev) =>
        prev.map((l) => (l.id === id ? { ...l, status: "processing", error_message: null } : l))
      );
    } catch (err) {
      alert(err.message);
    } finally {
      setRetryingId(null);
    }
  };

  const handleLectureCreated = (newLecture) => {
    setShowUploadModal(false);
    setLectures((prev) => [newLecture, ...prev]);
    setSelectedLecture(newLecture);
    fetchLectureDetail(newLecture.id);
  };

  const tabs = [
    { id: "notes", label: "Notes & Summary", icon: FileText },
    { id: "topics", label: "Topics & Concepts", icon: BookOpen },
    { id: "transcript", label: "Full Transcript", icon: Clock },
    { id: "nonacademic", label: "Announcements & Deadlines", icon: Bell },
    { id: "chat", label: "AI Lecture Tutor", icon: MessageSquare },
    { id: "study", label: "Study Material & Exam", icon: FileCheck },
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {!hideNavbar && <Navbar />}

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
        {/* Top Header Banner */}
        <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
           
            <h1 className="mt-2 text-2xl font-black tracking-tight text-slate-900 sm:text-3xl">
              Turn Classroom Recordings into Mastered Knowledge
            </h1>
            <p className="mt-1 text-xs text-slate-600 sm:text-sm">
              Upload class recordings to get full transcripts, extracted concepts, organized notes, and an AI tutor grounded in what the teacher taught.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowUploadModal(true)}
              className="flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-blue-700 sm:text-sm cursor-pointer"
            >
              <Plus size={16} />
              <span>Record / Upload Lecture</span>
            </button>
          </div>
        </div>

        {/* Upload Modal / Banner if open or no lectures exist */}
        {(showUploadModal || (!loadingList && lectures.length === 0)) && (
          <div className="mb-8">
            <LectureUploadCard onLectureCreated={handleLectureCreated} />
          </div>
        )}

        {/* Error Banner */}
        {error && (
          <div className="mb-6 flex items-center justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-700">
            <div className="flex items-center gap-2">
              <AlertCircle size={16} className="shrink-0 text-rose-500" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError("")}
              className="rounded-lg p-1 text-rose-500 hover:bg-rose-100 transition cursor-pointer"
              aria-label="Dismiss error"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Main Content Layout */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-4">
          {/* LEFT SIDEBAR: Lecture List */}
          <div className="lg:col-span-1 space-y-3">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                Your Lectures ({lectures.length})
              </h2>
              {lectures.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectionMode((prev) => !prev);
                    setSelectedIds([]);
                  }}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-bold transition cursor-pointer ${
                    selectionMode
                      ? "bg-slate-200 text-slate-800 hover:bg-slate-300"
                      : "text-slate-500 hover:bg-slate-200/70 hover:text-slate-800"
                  }`}
                >
                  {selectionMode ? "Cancel" : "Clean Up"}
                </button>
              )}
            </div>

            {selectionMode && lectures.length > 0 && (
              <div className="rounded-2xl border border-slate-200 bg-white p-3 space-y-2.5 shadow-xs">
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedIds(
                        selectedIds.length === lectures.length ? [] : lectures.map((l) => l.id)
                      )
                    }
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 transition cursor-pointer"
                  >
                    {selectedIds.length === lectures.length ? "Clear All" : "Select All"}
                  </button>
                  <button
                    type="button"
                    onClick={() => selectOlderThanDays(7)}
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 transition cursor-pointer"
                  >
                    Older than 7d
                  </button>
                  <button
                    type="button"
                    onClick={() => selectOlderThanDays(30)}
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 transition cursor-pointer"
                  >
                    Older than 30d
                  </button>
                  {lectures.some((l) => l.status === "failed") && (
                    <button
                      type="button"
                      onClick={selectFailedLectures}
                      className="rounded-lg border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100 transition cursor-pointer"
                    >
                      Failed
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  disabled={selectedIds.length === 0 || isBulkDeleting}
                  onClick={() =>
                    setConfirmModal({
                      type: "bulk",
                      ids: selectedIds,
                    })
                  }
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-3 py-2 text-xs font-bold text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                >
                  <Trash2 size={13} />
                  <span>
                    {selectedIds.length === 0
                      ? "Select lectures to delete"
                      : `Delete Selected (${selectedIds.length})`}
                  </span>
                </button>
              </div>
            )}

            {loadingList && (
              <div className="flex items-center justify-center py-12 text-xs text-slate-400">
                <Loader2 className="animate-spin mr-2" size={16} />
                Loading recordings...
              </div>
            )}

            {!loadingList && lectures.length === 0 && !showUploadModal && (
              <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-400">
                No recordings yet. Click "Record / Upload Lecture" to begin!
              </div>
            )}

            <div className="space-y-2 max-h-[700px] overflow-y-auto pr-1">
              {lectures.map((item) => {
                const isSelected = selectedLecture?.id === item.id;
                const isChecked = selectedIds.includes(item.id);
                const isProcessing = item.status === "processing" || item.status === "uploading";
                const isFailed = item.status === "failed";
                const isDeletingItem = deletingId === item.id;

                return (
                  <div
                    key={item.id}
                    onClick={() => {
                      if (selectionMode) {
                        toggleSelectLecture(item.id);
                        return;
                      }
                      setSelectedLecture(item);
                      fetchLectureDetail(item.id);
                    }}
                    className={`group relative flex cursor-pointer items-start justify-between rounded-2xl border p-3.5 transition ${
                      selectionMode && isChecked
                        ? "border-rose-400 bg-rose-50/50 shadow-xs"
                        : isSelected
                        ? "border-blue-500 bg-blue-50/40 shadow-xs"
                        : "border-slate-200 bg-white hover:border-blue-200 hover:bg-slate-50"
                    }`}
                  >
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      {selectionMode ? (
                        <button
                          type="button"
                          onClick={(e) => toggleSelectLecture(item.id, e)}
                          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:text-rose-600 cursor-pointer"
                          aria-label={isChecked ? "Deselect lecture" : "Select lecture"}
                        >
                          {isChecked ? (
                            <CheckSquare size={16} className="text-rose-600" />
                          ) : (
                            <Square size={16} />
                          )}
                        </button>
                      ) : (
                        <div
                          className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-xs ${
                            isSelected ? "bg-blue-600 text-white" : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          {item.file_type?.includes("video") || item.filename?.endsWith(".mp4") ? (
                            <FileVideo size={14} />
                          ) : (
                            <FileAudio size={14} />
                          )}
                        </div>
                      )}

                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-bold text-slate-900 sm:text-sm">
                          {item.title || item.filename}
                        </p>

                        <div className="mt-1 flex items-center gap-2 text-[10px] text-slate-400">
                          <span>
                            {new Date(item.created_at).toLocaleDateString("en-US", {
                              month: "short",
                              day: "numeric",
                            })}
                          </span>

                          {isProcessing && (
                            <span className="flex items-center gap-1 font-bold text-amber-600">
                              <Loader2 size={10} className="animate-spin" /> Analyzing...
                            </span>
                          )}

                          {isFailed && (
                            <span className="flex items-center gap-1 font-bold text-rose-600">
                              <AlertCircle size={10} /> Failed
                            </span>
                          )}

                          {!isProcessing && !isFailed && (
                            <span className="flex items-center gap-0.5 text-emerald-600 font-bold">
                              <CheckCircle2 size={10} /> Ready
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {!selectionMode && (
                      <div className="flex items-center gap-1 shrink-0">
                        {isFailed && (
                          <button
                            type="button"
                            onClick={(e) => handleRetryLecture(item.id, e)}
                            disabled={retryingId === item.id}
                            className="rounded-lg p-1.5 text-rose-500 hover:bg-rose-50 hover:text-rose-700 transition cursor-pointer"
                            title="Retry AI Analysis"
                            aria-label="Retry AI Analysis"
                          >
                            <RefreshCw size={13} className={retryingId === item.id ? "animate-spin" : ""} />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => requestDeleteLecture(item, e)}
                          disabled={isDeletingItem}
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 transition disabled:opacity-50 cursor-pointer"
                          title="Delete lecture"
                          aria-label={`Delete ${item.title || item.filename}`}
                        >
                          {isDeletingItem ? (
                            <Loader2 size={14} className="animate-spin text-rose-500" />
                          ) : (
                            <Trash2 size={14} />
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* RIGHT MAIN AREA: Lecture Intelligence Dashboard */}
          <div className="lg:col-span-3">
            {!selectedLecture ? (
              <div className="flex flex-col items-center justify-center rounded-3xl border border-slate-200 bg-white p-16 text-center text-slate-400">
                <FileAudio size={48} className="mb-3 text-slate-300" />
                <h3 className="text-base font-bold text-slate-700">Select a Lecture Recording</h3>
                <p className="mt-1 text-xs text-slate-400 max-w-sm">
                  Choose an existing lecture from the left or upload a new recording to explore its AI intelligence.
                </p>
              </div>
            ) : selectedLecture.status === "processing" ? (
              <div className="flex flex-col items-center justify-center rounded-3xl border border-amber-200 bg-amber-50/40 p-16 text-center">
                <Loader2 size={40} className="animate-spin text-amber-600 mb-4" />
                <h3 className="text-lg font-bold text-amber-950">
                  Processing "{selectedLecture.title}"
                </h3>
                <p className="mt-2 max-w-md text-xs text-amber-800 leading-relaxed">
                  Our system is transcribing every spoken word, isolating casual chatter and deadlines from syllabus content, and extracting key formulas and definitions.
                </p>
                <span className="mt-4 text-[11px] font-semibold text-amber-600 animate-pulse">
                  This page will automatically update once analysis is complete...
                </span>
                <button
                  type="button"
                  onClick={() => requestDeleteLecture(selectedLecture)}
                  disabled={deletingId === selectedLecture.id}
                  className="mt-6 flex items-center gap-2 rounded-xl border border-amber-300 bg-white px-4 py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 hover:border-rose-300 transition disabled:opacity-50 cursor-pointer"
                >
                  <Trash2 size={14} />
                  <span>Delete Recording</span>
                </button>
              </div>
            ) : selectedLecture.status === "failed" ? (
              <div className="rounded-3xl border border-rose-200 bg-rose-50 p-8 text-center text-rose-800">
                <AlertCircle size={36} className="mx-auto mb-2 text-rose-500" />
                <h3 className="text-base font-bold">Lecture Processing Failed</h3>
                <p className="mt-1 text-xs text-rose-600 max-w-md mx-auto">
                  {selectedLecture.error_message || "We could not extract clear audio from this recording."}
                </p>

                <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => handleRetryLecture(selectedLecture.id)}
                    disabled={retryingId === selectedLecture.id}
                    className="flex items-center gap-2 rounded-xl bg-rose-600 px-5 py-2.5 text-xs font-bold text-white shadow-xs hover:bg-rose-700 transition disabled:opacity-50 cursor-pointer"
                  >
                    {retryingId === selectedLecture.id ? (
                      <>
                        <Loader2 size={14} className="animate-spin" />
                        <span>Retrying AI Analysis...</span>
                      </>
                    ) : (
                      <>
                        <RefreshCw size={14} />
                        <span>Retry AI Analysis</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setShowUploadModal(true);
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                    className="flex items-center gap-2 rounded-xl border border-rose-300 bg-white px-4 py-2.5 text-xs font-bold text-rose-700 hover:bg-rose-100/50 transition cursor-pointer"
                  >
                    <Plus size={14} />
                    <span>Upload a Different Recording</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => requestDeleteLecture(selectedLecture)}
                    disabled={deletingId === selectedLecture.id}
                    className="flex items-center gap-2 rounded-xl border border-rose-300 bg-white px-4 py-2.5 text-xs font-bold text-rose-700 hover:bg-rose-100/50 transition disabled:opacity-50 cursor-pointer"
                  >
                    <Trash2 size={14} />
                    <span>Delete Lecture</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-6">
                {/* Active Lecture Header Bar */}
                <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-xs">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <span className="text-[10px] font-black uppercase tracking-wider text-blue-600">
                        Active Session
                      </span>
                      <h2 className="text-xl font-black text-slate-900 sm:text-2xl">
                        {selectedLecture.title}
                      </h2>
                      <p className="text-xs text-slate-500">
                        Filename: {selectedLecture.filename} ·{" "}
                        {selectedLecture.file_size
                          ? `${(selectedLecture.file_size / (1024 * 1024)).toFixed(1)} MB`
                          : "Audio"}{" "}
                        ·{" "}
                        {new Date(selectedLecture.created_at).toLocaleDateString("en-US", {
                          year: "numeric",
                          month: "short",
                          day: "numeric",
                        })}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => requestDeleteLecture(selectedLecture)}
                      disabled={deletingId === selectedLecture.id}
                      className="flex shrink-0 items-center gap-1.5 self-start rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2 text-xs font-bold text-rose-600 transition hover:bg-rose-100 hover:border-rose-300 disabled:opacity-50 cursor-pointer"
                      title="Delete this lecture"
                    >
                      {deletingId === selectedLecture.id ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <Trash2 size={14} />
                      )}
                      <span>Delete Lecture</span>
                    </button>
                  </div>

                  {/* Feature Navigation Tabs */}
                  <div className="mt-5 flex flex-wrap gap-1  border-t border-slate-100 pt-3">
                    {tabs.map((tab) => {
                      const Icon = tab.icon;
                      const isActive = activeTab === tab.id;
                      return (
                        <button
                          key={tab.id}
                          onClick={() => setActiveTab(tab.id)}
                          className={`flex border shrink-0 items-center gap-2 rounded-xl px-4 py-2 text-xs font-bold transition cursor-pointer ${
                            isActive
                              ? "bg-blue-600 text-white shadow-xs"
                              : "text-slate-600 hover:bg-slate-100"
                          }`}
                        >
                          <Icon size={14} />
                          <span>{tab.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* TAB CONTENT PANELS */}
                {activeTab === "notes" && (
                  <LectureNotesPanel
                    title={selectedLecture.title}
                    summary={selectedLecture.summary}
                    organizedNotes={selectedLecture.organized_notes}
                  />
                )}

                {activeTab === "topics" && (
                  <div className="space-y-6">
                    <LectureTopicsPanel topics={selectedLecture.topics || []} />
                    <LectureConceptsPanel
                      definitions={selectedLecture.definitions || []}
                      examples={selectedLecture.examples || []}
                      formulasAndConcepts={selectedLecture.formulas_and_concepts || []}
                      questionsDiscussed={selectedLecture.questions_discussed || []}
                    />
                  </div>
                )}

                {activeTab === "transcript" && (
                  <LectureTranscriptViewer
                    transcript={selectedLecture.transcript || []}
                    rawTranscript={selectedLecture.raw_transcript}
                  />
                )}

                {activeTab === "nonacademic" && (
                  <LectureNonAcademicPanel
                    nonAcademic={selectedLecture.non_academic || []}
                  />
                )}

                {activeTab === "chat" && (
                  <LectureChatbot
                    lectureId={selectedLecture.id}
                    lectureTitle={selectedLecture.title}
                  />
                )}

                {activeTab === "study" && (
                  <LectureStudyMaterialModal
                    lectureId={selectedLecture.id}
                    lectureTitle={selectedLecture.title}
                    onExamCreated={() => {
                      alert("Exam session successfully created and saved to your Exam History!");
                    }}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      </main>

      {/* Accessible Native Delete Confirmation Modal */}
      <dialog
        ref={confirmDialogRef}
        aria-labelledby="delete-lecture-dialog-title"
        onCancel={(e) => {
          e.preventDefault();
          if (!deletingId && !isBulkDeleting) {
            setConfirmModal(null);
          }
        }}
        onClose={() => setConfirmModal(null)}
        className="m-auto w-[calc(100%-2rem)] max-w-md rounded-3xl border border-slate-200 bg-white p-6 text-slate-900 shadow-xl"
      >
        {confirmModal && (
          <div className="space-y-4">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-rose-100 text-rose-600">
                <Trash2 size={20} />
              </div>
              <div>
                <h1 id="delete-lecture-dialog-title" className="text-base font-black text-slate-900">
                  {confirmModal.type === "bulk"
                    ? `Delete ${confirmModal.ids.length} Old Lecture${confirmModal.ids.length === 1 ? "" : "s"}?`
                    : "Delete Lecture Recording?"}
                </h1>
                <p className="mt-1 text-xs leading-relaxed text-slate-600">
                  {confirmModal.type === "bulk"
                    ? `This will permanently delete ${confirmModal.ids.length} selected lecture${confirmModal.ids.length === 1 ? "" : "s"}, their audio recordings, transcripts, notes, and AI tutor chats.`
                    : `This will permanently delete "${confirmModal.lecture?.title || confirmModal.lecture?.filename}", its audio recording, transcript, notes, and AI tutor chats.`}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                autoFocus
                disabled={Boolean(deletingId) || isBulkDeleting}
                onClick={() => setConfirmModal(null)}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 transition disabled:opacity-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={Boolean(deletingId) || isBulkDeleting}
                onClick={() => {
                  if (confirmModal.type === "bulk") {
                    executeBulkDelete(confirmModal.ids);
                  } else if (confirmModal.lecture?.id) {
                    executeSingleDelete(confirmModal.lecture.id);
                  }
                }}
                className="flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-rose-700 transition disabled:opacity-50 cursor-pointer"
              >
                {(deletingId || isBulkDeleting) ? (
                  <>
                    <Loader2 size={14} className="animate-spin" />
                    <span>Deleting...</span>
                  </>
                ) : (
                  <>
                    <Trash2 size={14} />
                    <span>
                      {confirmModal.type === "bulk"
                        ? `Delete ${confirmModal.ids.length}`
                        : "Delete"}
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}

import { useState, useEffect, useRef, useCallback } from "react";
import Navbar from "../Front-Page/components/Navbar";
import {
  Calendar,
  CheckCircle2,
  Clock,
  Sparkles,
  BookOpen,
  Plus,
  RefreshCw,
  BarChart3,
  Layers,
  Printer,
  Trash2,
  ChevronDown,
  Check,
} from "lucide-react";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

import CreateStudyPlanWizard from "./components/CreateStudyPlanWizard";
import SmartScheduleView from "./components/SmartScheduleView";
import DailyScheduleView from "./components/DailyScheduleView";
import CalendarScheduleView from "./components/CalendarScheduleView";
import WeeklyScheduleView from "./components/WeeklyScheduleView";
import MaterialAnalysisView from "./components/MaterialAnalysisView";
import SubjectProgressView from "./components/SubjectProgressView";
import TimelineScheduleView from "./components/TimelineScheduleView";
import StudyAnalyticsView from "./components/StudyAnalyticsView";
import RescheduleModal from "./components/RescheduleModal";
import StudyAssistantChat from "./components/StudyAssistantChat";

export default function StudyPlannerPage({ hideNavbar = false }) {
  const [plans, setPlans] = useState([]);
  const [activePlanId, setActivePlanId] = useState(null);
  const [activePlan, setActivePlan] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Active view tab: 'schedule' | 'daily' | 'calendar' | 'weekly' | 'analysis' | 'subjects' | 'timeline' | 'analytics'
  const [currentTab, setCurrentTab] = useState("schedule");
  const [selectedDate, setSelectedDate] = useState(null);

  // Modals & Panels
  const [showCreateWizard, setShowCreateWizard] = useState(false);
  const [showRescheduleModal, setShowRescheduleModal] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantInitialPrompt, setAssistantInitialPrompt] = useState("");

  // Plan dropdown + delete confirmation
  const [planMenuOpen, setPlanMenuOpen] = useState(false);
  const [planToDelete, setPlanToDelete] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState(null);
  const planMenuRef = useRef(null);
  const detailAbortRef = useRef(null);

  // Close the plan dropdown when clicking outside of it
  useEffect(() => {
    if (!planMenuOpen) return;
    const onClickOutside = (e) => {
      if (planMenuRef.current && !planMenuRef.current.contains(e.target)) {
        setPlanMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [planMenuOpen]);

  // Fetch single plan details with stale-request cancellation
  const fetchPlanDetails = useCallback(async (planId) => {
    if (!planId) return;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;

    try {
      const res = await fetch(`${API_URL}/api/study-planner/${planId}`, {
        credentials: "include",
        signal: controller.signal,
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.message || "Failed to load study plan details.");
      }
      if (!controller.signal.aborted) {
        setActivePlan(json.data);
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        console.error("Error fetching plan details:", err);
        setError(err.message);
      }
    }
  }, []);

  // Load all plans (pure async fetcher)
  const loadPlansList = useCallback(async (signal) => {
    const res = await fetch(`${API_URL}/api/study-planner`, {
      credentials: "include",
      signal,
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json.message || "Failed to load study plans.");
    }
    return json.data || [];
  }, []);

  const fetchPlans = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const planList = await loadPlansList();
      setPlans(planList);
      if (planList.length > 0) {
        const nextId = activePlanId && planList.some((p) => p.id === activePlanId)
          ? activePlanId
          : planList[0].id;
        setActivePlanId(nextId);
        await fetchPlanDetails(nextId);
      } else {
        setActivePlanId(null);
        setActivePlan(null);
      }
    } catch (err) {
      console.error("Error fetching study plans:", err);
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [activePlanId, fetchPlanDetails, loadPlansList]);

  useEffect(() => {
    const controller = new AbortController();
    loadPlansList(controller.signal)
      .then(async (planList) => {
        if (controller.signal.aborted) return;
        setPlans(planList);
        if (planList.length > 0) {
          const nextId = planList[0].id;
          setActivePlanId(nextId);
          await fetchPlanDetails(nextId);
        } else {
          setActivePlan(null);
        }
      })
      .catch((err) => {
        if (err.name !== "AbortError") {
          console.error("Error fetching study plans:", err);
          setError(err.message);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
      detailAbortRef.current?.abort();
    };
  }, [fetchPlanDetails, loadPlansList]);

  const handlePlanSelect = async (planId) => {
    setSelectedDate(null);
    setActivePlanId(planId);
    await fetchPlanDetails(planId);
  };

  const handleDeleteConfirmed = async () => {
    if (!planToDelete) return;
    const deletedId = planToDelete.id;
    try {
      setDeleting(true);
      setDeleteError(null);

      const res = await fetch(`${API_URL}/api/study-planner/${deletedId}`, {
        method: "DELETE",
        credentials: "include",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        throw new Error(json.message || "Failed to delete study plan.");
      }

      const remaining = plans.filter((p) => p.id !== deletedId);
      setPlans(remaining);

      // If the deleted plan was the active one, switch to another (or empty state)
      if (deletedId === activePlanId) {
        if (remaining.length > 0) {
          setActivePlanId(remaining[0].id);
          setActivePlan(null);
          await fetchPlanDetails(remaining[0].id);
        } else {
          setActivePlanId(null);
          setActivePlan(null);
          setCurrentTab("schedule");
        }
      }

      setPlanToDelete(null);
    } catch (err) {
      console.error("Error deleting study plan:", err);
      setDeleteError(err.message);
    } finally {
      setDeleting(false);
    }
  };

  const handlePlanCreated = (newPlan) => {
    setShowCreateWizard(false);
    setSelectedDate(null);
    setPlans((prev) => [newPlan, ...prev]);
    setActivePlanId(newPlan.id);
    setActivePlan(newPlan);
    setCurrentTab("daily");
  };

  const handleTaskUpdated = (taskId, updateData) => {
    if (!activePlan) return;
    const updatedTasks = (activePlan.tasks || []).map((t) =>
      t.id === taskId ? { ...t, ...updateData } : t
    );
    const completedCount = updatedTasks.filter((t) => t.status === "completed").length;
    const progress = updatedTasks.length > 0
      ? Math.round((completedCount / updatedTasks.length) * 100)
      : 0;

    setActivePlan({
      ...activePlan,
      tasks: updatedTasks,
      stats: {
        ...(activePlan.stats || {}),
        completedTasks: completedCount,
        progressPercentage: progress,
      },
    });
  };

  const handleRescheduled = async () => {
    setShowRescheduleModal(false);
    if (activePlanId) {
      await fetchPlanDetails(activePlanId);
    }
  };

  const openAssistantWithTopic = (prompt) => {
    setAssistantInitialPrompt(prompt);
    setAssistantOpen(true);
  };

  const tabs = [
    { id: "schedule", label: "Smart Study Schedule", icon: Sparkles },
    { id: "daily", label: "Daily Tasks", icon: CheckCircle2 },
    { id: "calendar", label: "Calendar", icon: Calendar },
    { id: "weekly", label: "Weekly Workload", icon: Clock },
    { id: "analysis", label: "Material Analysis", icon: BookOpen },
    { id: "subjects", label: "Subject Progress", icon: Layers },
    { id: "analytics", label: "Analytics", icon: BarChart3 },
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {!hideNavbar && <Navbar />}

      {/* Sticky Secondary Action Bar */}
      <div className="sticky top-20 z-30 border-b border-slate-200 bg-white/90 px-4 py-2.5 backdrop-blur-md sm:px-8">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
          {/* Plan Selector or Quick Info */}
          <div className="flex items-center gap-3">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-2xs font-bold text-xs">
              
            </span>
            {plans.length > 0 ? (
              <div className="relative" ref={planMenuRef}>
                <button
                  type="button"
                  onClick={() => setPlanMenuOpen((o) => !o)}
                  className="flex max-w-[16rem] items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-800 outline-none hover:bg-slate-100 cursor-pointer"
                >
                  <span className="truncate">
                    {plans.find((p) => p.id === activePlanId)?.title || "Select plan"}
                  </span>
                  <ChevronDown
                    size={14}
                    className={`shrink-0 text-slate-500 transition ${planMenuOpen ? "rotate-180" : ""}`}
                  />
                </button>

                {planMenuOpen && (
                  <div className="absolute left-0 top-full z-40 mt-1.5 max-h-72 w-72 overflow-y-auto rounded-2xl border border-slate-200 bg-white p-1.5 shadow-lg">
                    {plans.map((p) => {
                      const isActive = p.id === activePlanId;
                      return (
                        <div
                          key={p.id}
                          className={`group flex items-center gap-1 rounded-xl ${
                            isActive ? "bg-indigo-50" : "hover:bg-slate-50"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setPlanMenuOpen(false);
                              if (!isActive) handlePlanSelect(p.id);
                            }}
                            className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-xs font-bold text-slate-800 cursor-pointer"
                          >
                            <Check
                              size={13}
                              className={`shrink-0 ${isActive ? "text-indigo-600" : "text-transparent"}`}
                            />
                            <span className="truncate">{p.title}</span>
                          </button>
                          <button
                            type="button"
                            title="Delete this schedule"
                            onClick={() => {
                              setPlanMenuOpen(false);
                              setDeleteError(null);
                              setPlanToDelete(p);
                            }}
                            className="mr-1 shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 transition cursor-pointer"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <span className="text-xs font-bold text-slate-700">
                AI Study Planner & Exam Scheduler
              </span>
            )}

            {activePlan && (
              <div className="hidden sm:flex items-center gap-2">
                <span className="rounded-full bg-indigo-50 border border-indigo-200 px-2.5 py-0.5 text-[11px] font-extrabold text-indigo-700">
                  {activePlan.stats?.progressPercentage || 0}% Prepared
                </span>
                <span className="text-[11px] text-slate-400 font-semibold">
                  {activePlan.exams?.length || 0} exams scheduled
                </span>
              </div>
            )}
          </div>

          {/* Quick Header Actions */}
          <div className="flex items-center gap-2">
            {activePlan && (
              <>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 transition shadow-2xs cursor-pointer print:hidden"
                  title="Print clean schedule on paper"
                >
                  <Printer size={13} className="text-slate-500" />
                  <span>Print on Paper</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowRescheduleModal(true)}
                  className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 transition shadow-2xs cursor-pointer"
                  title="Smart Rescheduling for missed days"
                >
                  <RefreshCw size={13} className="text-slate-500" />
                  <span>Reschedule</span>
                </button>

                <button
                  type="button"
                  onClick={() => setAssistantOpen(true)}
                  className="flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100 transition shadow-2xs cursor-pointer"
                  title="Ask AI Study Assistant"
                >
                  <Sparkles size={13} className="text-indigo-600" />
                  <span>AI Tutor</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setShowCreateWizard(true)}
              className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 transition shadow-xs cursor-pointer"
            >
              <Plus size={15} />
              <span>New Study Plan</span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Container */}
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-8">
        {loading && !activePlan ? (
          <div className="flex flex-col items-center justify-center py-24 text-center">
            <div className="h-10 w-10 animate-spin rounded-full border-4 border-indigo-600 border-t-transparent mb-4" />
            <p className="text-xs font-bold text-slate-500">
              Loading your study plans...
            </p>
          </div>
        ) : plans.length === 0 ? (
          /* Empty State: Inviting Hero Banner */
          <div className="mx-auto max-w-3xl rounded-3xl border border-slate-200 bg-white p-8 text-center shadow-sm sm:p-14 my-10">
            <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-3xl bg-indigo-50 text-indigo-600 shadow-xs">
             
            </div>
            <h1 className="text-2xl font-black text-slate-900 sm:text-4xl">
              Turn Your Materials & Syllabus <br />
              <span className="text-indigo-600">Into an Intelligent Study Plan</span>
            </h1>
            <p className="mx-auto mt-4 max-w-xl text-sm leading-relaxed text-slate-600">
              Upload your lecture notes, textbook chapters, or past papers. Enter your exam dates and syllabus, and let ExamForge AI construct a realistic, day-by-day timetable with exact page mappings.
            </p>

            <div className="mt-8 grid grid-cols-1 gap-4 text-left sm:grid-cols-3">
              <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4">
                <BookOpen size={20} className="text-indigo-600 mb-2" />
                <h4 className="text-xs font-bold text-slate-900">Document Page Mapping</h4>
                <p className="mt-1 text-[11px] text-slate-500">
                  Matches every syllabus topic to specific chapter and page references.
                </p>
              </div>
              <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4">
                <Clock size={20} className="text-indigo-600 mb-2" />
                <h4 className="text-xs font-bold text-slate-900">Balanced Pacing</h4>
                <p className="mt-1 text-[11px] text-slate-500">
                  Distributes tasks realistically across available days to eliminate final-day cramming.
                </p>
              </div>
              <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4">
                <RefreshCw size={20} className="text-indigo-600 mb-2" />
                <h4 className="text-xs font-bold text-slate-900">Smart Rescheduling</h4>
                <p className="mt-1 text-[11px] text-slate-500">
                  Missed a day? AI adapts your upcoming tasks while keeping completed progress safe.
                </p>
              </div>
            </div>

            <button
              onClick={() => setShowCreateWizard(true)}
              className="mt-10 inline-flex items-center gap-2 rounded-2xl bg-gradient-to-r from-indigo-600 to-blue-600 px-7 py-3 text-sm font-bold text-white shadow-md hover:opacity-95 transition cursor-pointer"
            >
              <Sparkles size={18} />
              <span>Create Your First Study Plan</span>
            </button>
          </div>
        ) : (
          /* Active Study Plan Dashboard */
          <div className="space-y-6">
            {/* View Switcher Tabs Bar */}
            <div className="flex gap-2 overflow-x-auto no-scrollbar border-b border-slate-200 pb-2">
              {tabs.map((tab) => {
                const Icon = tab.icon;
                const isActive = currentTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setCurrentTab(tab.id)}
                    className={`flex items-center gap-2 whitespace-nowrap rounded-2xl px-4 py-2.5 text-xs font-bold transition cursor-pointer ${
                      isActive
                        ? "bg-indigo-600 text-white shadow-xs"
                        : "bg-white border border-slate-200 text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                    }`}
                  >
                    <Icon size={15} />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>

            {error && (
              <div className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-700">
                <span>{error}</span>
                <button
                  type="button"
                  onClick={fetchPlans}
                  className="rounded-lg bg-rose-600 px-3 py-1 text-white hover:bg-rose-700 cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}

            {/* Active View Container */}
            {currentTab === "schedule" && (
              <SmartScheduleView
                plan={activePlan}
                onTaskUpdated={handleTaskUpdated}
                onOpenAssistantWithTopic={openAssistantWithTopic}
              />
            )}
            {currentTab === "daily" && (
              <DailyScheduleView
                plan={activePlan}
                initialSelectedDate={selectedDate}
                onTaskUpdated={handleTaskUpdated}
                onOpenAssistantWithTopic={openAssistantWithTopic}
              />
            )}
            {currentTab === "calendar" && (
              <CalendarScheduleView
                plan={activePlan}
                onSelectDate={(date) => {
                  setSelectedDate(date);
                  setCurrentTab("daily");
                }}
              />
            )}
            {currentTab === "weekly" && (
              <WeeklyScheduleView
                plan={activePlan}
                onTaskUpdated={handleTaskUpdated}
                onSelectDate={(date) => {
                  setSelectedDate(date);
                  setCurrentTab("daily");
                }}
              />
            )}
            {currentTab === "analysis" && (
              <MaterialAnalysisView plan={activePlan} />
            )}
            {currentTab === "subjects" && (
              <SubjectProgressView plan={activePlan} />
            )}
            {currentTab === "timeline" && (
              <TimelineScheduleView plan={activePlan} />
            )}
            {currentTab === "analytics" && (
              <StudyAnalyticsView plan={activePlan} />
            )}
          </div>
        )}
      </main>

      {/* Delete Plan Confirmation */}
      {planToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 px-4 print:hidden">
          <div className="w-full max-w-sm rounded-3xl bg-white p-6 shadow-xl">
            <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-2xl bg-red-50 text-red-600">
              <Trash2 size={20} />
            </div>
            <h3 className="text-sm font-black text-slate-900">Delete this schedule?</h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-600">
              <span className="font-bold text-slate-800">{planToDelete.title}</span> and all of its
              tasks, exams, topic mappings and chat history will be permanently deleted. This cannot
              be undone.
            </p>
            {deleteError && (
              <p className="mt-3 rounded-xl bg-red-50 px-3 py-2 text-[11px] font-semibold text-red-700">
                {deleteError}
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setPlanToDelete(null)}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={handleDeleteConfirmed}
                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-60 cursor-pointer"
              >
                {deleting ? "Deleting..." : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Plan Wizard Modal */}
      {showCreateWizard && (
        <CreateStudyPlanWizard
          onClose={() => setShowCreateWizard(false)}
          onPlanCreated={handlePlanCreated}
        />
      )}

      {/* Smart Reschedule Modal */}
      {showRescheduleModal && activePlan && (
        <RescheduleModal
          plan={activePlan}
          onClose={() => setShowRescheduleModal(false)}
          onRescheduled={handleRescheduled}
        />
      )}

      {/* AI Study Assistant Chat Drawer */}
      {activePlan && (
        <StudyAssistantChat
          plan={activePlan}
          isOpen={assistantOpen}
          onClose={() => setAssistantOpen(false)}
          initialPrompt={assistantInitialPrompt}
        />
      )}
    </div>
  );
}
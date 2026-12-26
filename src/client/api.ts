import type {
  OakDispatchedTaskItem,
  OakNightlyReviewState,
  OakNightlyScheduleState,
  OakNightlySessionPolicy,
  OakPanelSnapshot,
  OakReviewableNoteItem,
} from "../adapters/dsh-api.js";
import type { ObsidianKitConfig } from "../config/schema.js";
import type {
  FeedbackScope,
  FeedbackStatus,
  OakDocFeedbackItem,
  OakQuestionItem,
  OakWritingConvention,
  QuestionSource,
  QuestionStatus,
  WritingConventionCategory,
  WritingConventionStatus,
} from "../core/collaboration.js";
import type { BacklogAction, BacklogItem, DailyNoteSnapshot } from "../core/daily.js";

const API_ROUTE = "api/obsidian-agent-kit";

export interface OpenInObsidianParams {
  relPosixPath?: string;
  uri?: string;
  ensureDailyDate?: string;
}

interface DshTransportLike {
  fetch?: (input: string | URL, init: RequestInit) => Promise<Response>;
}

function getCarrierFetch(): (input: string | URL, init: RequestInit) => Promise<Response> {
  const transport = (globalThis as unknown as { __DSH_TRANSPORT__?: DshTransportLike }).__DSH_TRANSPORT__;
  if (typeof transport?.fetch === "function") {
    return (input, init) => transport.fetch!(input, init);
  }
  return (input, init) => globalThis.fetch(input, init);
}

async function callOakAction<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const doFetch = getCarrierFetch();
  const res = await doFetch(API_ROUTE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, ...payload }),
  });
  const text = await res.text();
  let parsed: any = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(parsed?.error || `请求失败 (HTTP ${res.status})`);
  }
  return parsed as T;
}

export const oakClientApi = {
  getStatus(date?: string): Promise<OakPanelSnapshot> {
    return callOakAction<OakPanelSnapshot>("status", date ? { date } : {});
  },

  getDispatchedTasks(): Promise<{ ok: boolean; tasks: OakDispatchedTaskItem[] }> {
    return callOakAction<{ ok: boolean; tasks: OakDispatchedTaskItem[] }>("dispatchTasksStatus", {});
  },

  openInObsidian(params: OpenInObsidianParams): Promise<{ ok: boolean; uri: string; createdDaily?: boolean }> {
    return callOakAction("openInObsidian", { ...params });
  },

  saveConfig(
    config: ObsidianKitConfig,
    alignObsidian = true
  ): Promise<{ ok: boolean; snapshot: OakPanelSnapshot }> {
    return callOakAction<{ ok: boolean; snapshot: OakPanelSnapshot }>("saveConfig", {
      config,
      alignObsidian,
    });
  },

  switchVault(
    vaultPath: string,
    force = false
  ): Promise<{ ok: boolean; snapshot: OakPanelSnapshot }> {
    return callOakAction<{ ok: boolean; snapshot: OakPanelSnapshot }>("switchVault", {
      vaultPath,
      force,
    });
  },

  alignObsidian(
    force = false,
    refreshTemplates = false
  ): Promise<{ ok: boolean; snapshot: OakPanelSnapshot }> {
    return callOakAction<{ ok: boolean; snapshot: OakPanelSnapshot }>("alignObsidian", {
      force,
      refreshTemplates,
    });
  },

  getBacklog(date: string): Promise<{ items: BacklogItem[] }> {
    return callOakAction("dailyBacklog", { date });
  },

  reviewBacklog(date: string, items: BacklogItem[], operation: BacklogAction): Promise<{ items: BacklogItem[] }> {
    return callOakAction("dailyReviewBacklog", { date, items, operation });
  },

  toggleTodo(params: {
    date?: string;
    index: number;
    /** 稳定待办 ID（存在时优先按 ID 定位） */
    id?: string;
    /** 面板看到的待办文本，用于检测日记已在 Obsidian 中被改动 */
    text?: string;
    checked?: boolean;
  }): Promise<{ ok: boolean; daily: DailyNoteSnapshot }> {
    return callOakAction<{ ok: boolean; daily: DailyNoteSnapshot }>("dailyToggleTodo", params);
  },

  addTodo(params: {
    date?: string;
    text: string;
  }): Promise<{ ok: boolean; daily: DailyNoteSnapshot }> {
    return callOakAction<{ ok: boolean; daily: DailyNoteSnapshot }>("dailyAddTodo", params);
  },

  removeTodo(params: {
    date?: string;
    index: number;
    id?: string;
    text?: string;
  }): Promise<{ ok: boolean; daily: DailyNoteSnapshot }> {
    return callOakAction<{ ok: boolean; daily: DailyNoteSnapshot }>("dailyRemoveTodo", params);
  },

  updateDailyMeta(params: {
    date?: string;
    focus?: string;
    highlight?: boolean;
  }): Promise<{ ok: boolean; daily: DailyNoteSnapshot }> {
    return callOakAction<{ ok: boolean; daily: DailyNoteSnapshot }>("dailyUpdateMeta", params);
  },

  promoteDraft(relPosixPath: string): Promise<{
    ok: boolean;
    promoted: { fromRelPosixPath: string; toRelPosixPath: string; status: string };
    snapshot: OakPanelSnapshot;
  }> {
    return callOakAction("promoteDraft", { relPosixPath });
  },

  configureSchedule(params: {
    active: boolean;
    time: string;
    timeZone: string;
    sessionPolicy?: OakNightlySessionPolicy;
    weeklyReportEnabled?: boolean;
    targetKind?: "new" | "session" | "ungrouped";
    targetCwd?: string;
    targetSessionId?: string;
    currentSessionId?: string;
  }): Promise<{
    ok: boolean;
    nightlySchedule: OakNightlyScheduleState;
    nightlyReview: OakNightlyReviewState;
    workspaces?: OakPanelSnapshot["workspaces"];
  }> {
    return callOakAction("scheduleConfigure", params);
  },

  runScheduleNow(params?: {
    time?: string;
    timeZone?: string;
    sessionPolicy?: OakNightlySessionPolicy;
    weeklyReportEnabled?: boolean;
    targetKind?: "new" | "session" | "ungrouped";
    targetCwd?: string;
    targetSessionId?: string;
    currentSessionId?: string;
  }): Promise<{
    ok: boolean;
    runResult: Record<string, any>;
    nightlySchedule: OakNightlyScheduleState;
    nightlyReview: OakNightlyReviewState;
    workspaces?: OakPanelSnapshot["workspaces"];
  }> {
    return callOakAction("scheduleRunNow", params ?? {});
  },

  readNote(relPosixPath: string): Promise<{
    ok: boolean;
    relPosixPath: string;
    title: string;
    status?: string;
    domain?: string;
    reviewed: boolean;
    content: string;
    writable: boolean;
    obsidianUri: string;
  }> {
    return callOakAction("noteRead", { relPosixPath });
  },

  markNoteReviewed(params: {
    relPosixPath: string;
    reviewed?: boolean;
  }): Promise<{
    ok: boolean;
    relPosixPath: string;
    reviewed: boolean;
    promotedToVerified: boolean;
    snapshot: OakPanelSnapshot;
  }> {
    return callOakAction("noteMarkReviewed", params);
  },

  archiveDiscardNote(params: {
    relPosixPath: string;
    reason?: string;
    extractRule?: boolean;
    currentSessionId?: string;
  }): Promise<{
    ok: boolean;
    deletedRelPosixPath: string;
    archivedRelPosixPath?: string;
    snapshot: OakPanelSnapshot;
    dispatched?: { scheduled: boolean; scheduleId?: string; sessionId?: string; reusedSession?: boolean; error?: string };
  }> {
    return callOakAction("noteArchiveDiscard", params);
  },

  investigateNoteInWorkspace(params: {
    relPosixPath: string;
    workspaceCwd: string;
    question: string;
    alsoRecordFeedback?: boolean;
  }): Promise<{
    ok: boolean;
    dispatched: { scheduled: boolean; scheduleId?: string; sessionId?: string; reusedSession?: boolean; error?: string };
    feedback?: OakDocFeedbackItem[];
    feedbackId?: string;
  }> {
    return callOakAction("noteInvestigateInWorkspace", params);
  },

  searchNotes(params: {
    query: string;
    folder?: string;
    limit?: number;
  }): Promise<{
    ok: boolean;
    totalMatched: number;
    notes: OakReviewableNoteItem[];
  }> {
    return callOakAction("noteSearch", params);
  },

  saveNoteContent(params: {
    relPosixPath: string;
    content: string;
  }): Promise<{ ok: boolean; relPosixPath: string; snapshot: OakPanelSnapshot }> {
    return callOakAction("noteSaveContent", params);
  },

  addQuestion(params: {
    question: string;
    context?: string;
    relatedPath?: string;
    source?: QuestionSource;
  }): Promise<{ ok: boolean; item: OakQuestionItem; deduplicated: boolean; questions: OakQuestionItem[] }> {
    return callOakAction("questionAdd", params);
  },

  updateQuestion(params: {
    id: string;
    reply?: string;
    status?: QuestionStatus;
    question?: string;
    context?: string;
    conclusion?: string;
    evidence?: string;
    followupHandled?: boolean;
    dispatchNow?: boolean;
    currentSessionId?: string;
  }): Promise<{
    ok: boolean;
    item: OakQuestionItem;
    questions: OakQuestionItem[];
    dispatched?: { scheduled: boolean; scheduleId?: string; sessionId?: string; reusedSession?: boolean; error?: string };
  }> {
    return callOakAction("questionUpdate", params);
  },

  removeQuestion(id: string): Promise<{ ok: boolean; questions: OakQuestionItem[] }> {
    return callOakAction("questionRemove", { id });
  },

  archiveQuestions(olderThanDays = 14): Promise<{
    ok: boolean;
    archivedCount: number;
    archivePaths: string[];
    questions: OakQuestionItem[];
  }> {
    return callOakAction("questionArchive", { olderThanDays });
  },

  addFeedback(params: {
    targetPath: string;
    scope?: FeedbackScope;
    comment: string;
    promoteToSpec?: boolean;
    customRule?: string;
    runNow?: boolean;
    currentSessionId?: string;
  }): Promise<{
    ok: boolean;
    item: OakDocFeedbackItem;
    feedback: OakDocFeedbackItem[];
    conventions: OakWritingConvention[];
    dispatched?: { scheduled: boolean; scheduleId?: string; sessionId?: string; reusedSession?: boolean; error?: string };
  }> {
    return callOakAction("feedbackAdd", params);
  },

  extractSpecFromFeedback(id: string, currentSessionId?: string): Promise<{
    ok: boolean;
    item: OakDocFeedbackItem;
    feedback: OakDocFeedbackItem[];
    dispatched: { scheduled: boolean; scheduleId?: string; sessionId?: string; reusedSession?: boolean; error?: string };
  }> {
    return callOakAction("feedbackExtractSpec", { id, ...(currentSessionId ? { currentSessionId } : {}) });
  },

  updateFeedback(params: {
    id: string;
    status?: FeedbackStatus;
    resolution?: string;
    promoteToSpec?: boolean;
    comment?: string;
  }): Promise<{ ok: boolean; item: OakDocFeedbackItem; feedback: OakDocFeedbackItem[] }> {
    return callOakAction("feedbackUpdate", params);
  },

  removeFeedback(id: string): Promise<{ ok: boolean; feedback: OakDocFeedbackItem[] }> {
    return callOakAction("feedbackRemove", { id });
  },

  addConvention(params: {
    category: WritingConventionCategory;
    status?: WritingConventionStatus;
    rule: string;
    reason?: string;
    source?: string;
  }): Promise<{
    ok: boolean;
    item: OakWritingConvention;
    deduplicated: boolean;
    conventions: OakWritingConvention[];
  }> {
    return callOakAction("conventionAdd", params);
  },

  updateConvention(params: {
    id: string;
    category?: WritingConventionCategory;
    status?: WritingConventionStatus;
    rule?: string;
    reason?: string;
  }): Promise<{ ok: boolean; item: OakWritingConvention; conventions: OakWritingConvention[] }> {
    return callOakAction("conventionUpdate", params);
  },

  removeConvention(id: string): Promise<{ ok: boolean; conventions: OakWritingConvention[] }> {
    return callOakAction("conventionRemove", { id });
  },

  dispatchCollaboration(params?: {
    mode?: "all" | "feedback" | "questions";
    feedbackId?: string;
    currentSessionId?: string;
  }): Promise<{
    ok: boolean;
    dispatched: { scheduled: boolean; scheduleId?: string; sessionId?: string; reusedSession?: boolean; error?: string };
  }> {
    return callOakAction("dispatchCollaboration", params ?? {});
  },
};

import { spawn } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  discoverSystemObsidianVaults,
  expandHome,
  getDefaultGlobalConfigPath,
  writeConfigFile,
  type DiscoveredObsidianVault,
} from "../config/loader.js";
import {
  DEFAULT_DEFENSIVE_HISTORY_PHRASES,
  DEFAULT_FORBIDDEN_PHRASES,
  ObsidianKitConfigSchema,
  type ObsidianKitConfig,
} from "../config/schema.js";
import {
  resolveBackend,
  type BackendKind,
  type BackendStatus,
  type ObsidianBackend,
} from "../backends/index.js";
import {
  addDailyTodo,
  appendDailyLog,
  appendQuestionTodoToDaily,
  getDailyLogRelPath,
  inspectDailyNote,
  listDailyBacklog,
  readPreviousDaySummary,
  removeDailyTodo,
  reviewDailyBacklog,
  syncQuestionCompletionToDaily,
  toggleDailyTodo,
  updateDailyMeta,
  type DailyNoteSnapshot,
  type BacklogAction,
  type BacklogItem,
} from "../core/daily.js";
import { formatLocalDate, parseMarkdownNote, patchMarkdownFrontmatter, serializeMarkdownNote } from "../core/markdown.js";
import { modifyNote } from "../core/modify.js";
import { deleteVaultNote, listVaultNotes } from "../core/notes.js";
import {
  addDocFeedback,
  addQuestion,
  addWritingConvention,
  archiveOldQuestions,
  DEFAULT_WRITING_CONVENTIONS,
  getLedgerRelPaths,
  isCollaborationLedgerPath,
  isQuestionClosedStatus,
  isQuestionDecidedPending,
  listDocFeedback,
  listQuestions,
  listWritingConventions,
  removeDocFeedback,
  removeQuestion,
  removeWritingConvention,
  updateDocFeedback,
  updateQuestion,
  updateWritingConvention,
  type FeedbackScope,
  type FeedbackStatus,
  type OakDocFeedbackItem,
  type OakQuestionItem,
  type OakWritingConvention,
  type QuestionSource,
  type QuestionStatus,
  type WritingConventionCategory,
  type WritingConventionStatus,
} from "../core/collaboration.js";
import {
  loadOrBootstrapConfig,
  scaffoldVaultDirectories,
  type ScaffoldVaultResult,
} from "../core/vault.js";
import {
  buildVaultActivityHeatmap,
  inspectVaultHealth,
  type OakActivityHeatmapDay,
  type OakVaultHealthReport,
} from "../core/health.js";
import { readOakUsageSummary, type OakUsageSummary } from "../core/usage.js";
import { VaultSecurityGuard } from "../security/guard.js";
import { type OakNightlySessionPolicy, type OakNightlyScheduleState, type OakNightlyReviewState, getNightlyStatePath, readNightlyPluginState, writeNightlyPluginState, buildNightlyReviewState, writeJsonFileAtomic } from "./nightly-state.js";
import { rejectUntrustedPanelRequest, sanitizePanelPayload } from "./panel-guard.js";

export * from "./nightly-state.js";
export { rejectUntrustedPanelRequest } from "./panel-guard.js";

export const OAK_API_PATH = "/api/obsidian-agent-kit";

export const NIGHTLY_SCHEDULE_MARKER = "[OAK-NIGHTLY-REVIEW]";
export const NIGHTLY_SCHEDULE_TITLE = "每日工作成果复盘与待办核对";
export const NIGHTLY_WEEKLY_REPORT_MARKER = "[OAK-SUNDAY-WEEKLY-REPORT]";
export const NIGHTLY_SCHEDULE_PROMPT = `${NIGHTLY_SCHEDULE_MARKER} 请加载 skill "nightly-review"：改动前先调用 oak_conventions（action: "list", checkpointBeforeNightly: true）快照手改并读取规范。处理批注和已回复决策；按项目归纳昨日成果，有明确证据才按原日期和 ID 回勾。不要猜测待办、复制旧任务或记录会话内已解决的问题。最后调用 oak_daily_append（nightlyCompleted: true）完成对账、生成昨日速览并单独提交本轮改动。`;

export function buildNightlySchedulePrompt(weeklyReportEnabled: boolean): string {
  if (!weeklyReportEnabled) return NIGHTLY_SCHEDULE_PROMPT;
  return `${NIGHTLY_SCHEDULE_PROMPT}\n\n${NIGHTLY_WEEKLY_REPORT_MARKER} 周日周报任务（已启用）：请判断本次复盘对应的本地日期是否为周日（Sunday）。若是周日，请在完成今日日记后，汇总本周一至周日（7天）的每日日记与新沉淀卡片，在日记目录（50_Daily/）下创建或更新本周周报（文件名 \`YYYY-Www-周报.md\`，如 \`2026-W50-周报.md\`），包含：本周核心产出与里程碑、关键技术/业务决策、未闭环事项（承接到下周）及本周沉淀卡片双链索引，并在周日日记中附上 \`[[YYYY-Www-周报]]\` 链接；若非周日则跳过周报步骤。`;
}

export function getIsoWeekKey(date: Date = new Date(), timeZone?: string): string {
  let y = date.getFullYear();
  let m = date.getMonth() + 1;
  let d = date.getDate();
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(date);
      const py = Number(parts.find((p) => p.type === "year")?.value);
      const pm = Number(parts.find((p) => p.type === "month")?.value);
      const pd = Number(parts.find((p) => p.type === "day")?.value);
      if (Number.isInteger(py) && Number.isInteger(pm) && Number.isInteger(pd)) {
        y = py;
        m = pm;
        d = pd;
      }
    } catch {
      // fall back to local date
    }
  }
  // ISO 8601 week calculation (Monday = 1 .. Sunday = 7)
  const utc = new Date(Date.UTC(y, m - 1, d));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const isoYear = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
}

export const OAK_DISPATCH_MARKER = "[OAK-DISPATCH]";

export interface OakReviewableNoteItem {
  relPosixPath: string;
  title: string;
  folder: string;
  subFolder: string;
  domain?: string;
  status?: string;
  tags?: string[];
  snippet?: string;
  reviewed: boolean;
  reviewedAtMs?: number;
  writable: boolean;
  mtimeMs: number;
  obsidianUri: string;
}

export interface OakCollaborationSnapshot {
  questions: OakQuestionItem[];
  feedback: OakDocFeedbackItem[];
  conventions: OakWritingConvention[];
  reviewableNotes: OakReviewableNoteItem[];
  relPaths: ReturnType<typeof getLedgerRelPaths>;
  uris: {
    questions: string;
    feedback: string;
    writingSpec: string;
  };
}

export interface OakRecentNoteSummary {
  relPosixPath: string;
  title: string;
  folder: string;
  domain?: string;
  status?: string;
  mtimeMs: number;
  obsidianUri: string;
}

export interface OakVaultStats {
  totalNotes: number;
  byDir: {
    inbox: number;
    devNotes: number;
    workSops: number;
    permanent: number;
    projects: number;
    dailyLogs: number;
  };
  recentNotes: OakRecentNoteSummary[];
}

export interface OakWorkspaceItem {
  id: string;
  title: string;
  path: string;
  sessionIds: string[];
}

export type OakDispatchedTaskState = "queued" | "running" | "done" | "error";

export interface OakDispatchedTaskItem {
  id: string;
  title: string;
  state: OakDispatchedTaskState;
  createdAt?: string;
  scheduledAt?: string;
  deliveredAt?: string;
  targetSessionId?: string;
  error?: string;
}

export interface OakPromptInjectionStatus {
  ok: boolean;
  error?: string;
  conventionsCount: number;
  unhandledQuestionsCount: number;
  updatedAt?: string;
}

let lastPromptInjectionStatus: OakPromptInjectionStatus | undefined;

export function reportPromptInjectionStatus(status: OakPromptInjectionStatus): void {
  lastPromptInjectionStatus = { ...status };
}

export function getPromptInjectionStatus(): OakPromptInjectionStatus | undefined {
  return lastPromptInjectionStatus ? { ...lastPromptInjectionStatus } : undefined;
}

export interface OakDiscoveredVaultItem extends DiscoveredObsidianVault {
  name: string;
  active: boolean;
}

export interface OakPanelSnapshot {
  configPath: string;
  resolvedVaultPath: string;
  vaultName: string;
  vaultExists: boolean;
  todayObsidianUri: string;
  workOsObsidianUri: string;
  config: ObsidianKitConfig;
  defaults: {
    forbiddenPhrases: readonly string[];
    defensiveHistoryPhrases: readonly string[];
  };
  discoveredVaults: OakDiscoveredVaultItem[];
  workspaces: OakWorkspaceItem[];
  dispatchedTasks: OakDispatchedTaskItem[];
  promptInjection?: OakPromptInjectionStatus;
  activeBackend?: BackendKind;
  backends: BackendStatus[];
  vaultStats: OakVaultStats;
  vaultHealth: OakVaultHealthReport;
  usage: OakUsageSummary;
  activityHeatmap: OakActivityHeatmapDay[];
  daily: DailyNoteSnapshot;
  nightlySchedule: OakNightlyScheduleState;
  nightlyReview: OakNightlyReviewState;
  collaboration: OakCollaborationSnapshot;
}

export interface HostActionResult {
  status: number;
  body: unknown;
}

export function buildObsidianOpenUri(vaultAbsPath: string, relPosixPath?: string): string {
  const cleanRel = relPosixPath?.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (cleanRel) {
    const absTarget = path.join(vaultAbsPath, ...cleanRel.split("/"));
    return `obsidian://open?path=${encodeURIComponent(absTarget)}`;
  }
  const vaultName = path.basename(vaultAbsPath);
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}`;
}

export function launchObsidianUri(
  uri: string,
  spawnProcess = spawn,
  platform = process.platform
): Promise<void> {
  const isWindows = platform === "win32";
  const command = isWindows ? "rundll32.exe" : platform === "darwin" ? "open" : "xdg-open";
  // Keep the entire URI in one argument (including any '&') without a shell.
  const args = isWindows ? ["url.dll,FileProtocolHandler", uri] : [uri];
  return new Promise((resolve, reject) => {
    // rundll32.exe is a GUI-subsystem binary and forwards STARTUPINFO.wShowWindow
    // to FileProtocolHandler -> ShellExecute. Do NOT set windowsHide: true,
    // otherwise Obsidian launches with SW_HIDE and its window is invisible.
    const child = spawnProcess(command, args, {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function assertObsidianTargetCanRead(guard: VaultSecurityGuard, relPosixPath: string) {
  const resolved = guard.assertCanRead(relPosixPath.replace(/\\/g, "/"));
  const trimmed = resolved.relPosixPath.trim();
  return trimmed === resolved.relPosixPath ? resolved : guard.assertCanRead(trimmed);
}

function normalizeComparablePath(p: string): string {
  const resolved = path.resolve(expandHome(p));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeTimeHHmm(raw?: string): string {
  const trimmed = (raw ?? "03:30").trim();
  const match = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(trimmed);
  if (!match) {
    throw new Error(`时间格式必须为 HH:mm（例如 03:30），当前输入: "${trimmed}"`);
  }
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (!Number.isInteger(hh) || hh < 0 || hh > 23 || !Number.isInteger(mm) || mm < 0 || mm > 59) {
    throw new Error(`时间超出合法范围 00:00~23:59: "${trimmed}"`);
  }
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function defaultSystemTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && (tz === "UTC" || tz.includes("/"))) {
      return tz;
    }
  } catch {
    // ignore
  }
  return "Asia/Shanghai";
}

function extractEntryTimeAndZone(entry: Record<string, any>): { time: string; timeZone: string } {
  if (entry.kind === "daily" && typeof entry.time === "string") {
    const hhmm = entry.time.slice(0, 5);
    return {
      time: /^\d{2}:\d{2}$/.test(hhmm) ? hhmm : "03:30",
      timeZone: typeof entry.timeZone === "string" && entry.timeZone ? entry.timeZone : defaultSystemTimeZone(),
    };
  }
  if (entry.kind === "rrule" && typeof entry.rrule === "string") {
    const tzMatch = /TZID=([^:;]+):/i.exec(entry.rrule);
    const tMatch = /T(\d{2})(\d{2})\d{2}/i.exec(entry.rrule);
    return {
      time: tMatch ? `${tMatch[1]}:${tMatch[2]}` : "03:30",
      timeZone: tzMatch?.[1] ?? defaultSystemTimeZone(),
    };
  }
  if (entry.kind === "cron" && typeof entry.expression === "string") {
    const parts = entry.expression.trim().split(/\s+/);
    if (parts.length >= 2 && /^\d+$/.test(parts[0]!) && /^\d+$/.test(parts[1]!)) {
      return {
        time: `${parts[1]!.padStart(2, "0")}:${parts[0]!.padStart(2, "0")}`,
        timeZone: typeof entry.timeZone === "string" && entry.timeZone ? entry.timeZone : defaultSystemTimeZone(),
      };
    }
  }
  return { time: "03:30", timeZone: defaultSystemTimeZone() };
}

function listHostWorkspaces(ctx: any): OakWorkspaceItem[] {
  const reg = ctx?.get?.("workspaceRegistry") ?? ctx?.workspaceRegistry;
  if (!reg || typeof reg.list !== "function") {
    return [];
  }
  try {
    const raw = reg.list();
    if (!Array.isArray(raw)) return [];
    const items: OakWorkspaceItem[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const wsPath = typeof entry.path === "string" ? entry.path.trim() : "";
      if (!id || !wsPath) continue;
      const title =
        typeof entry.title === "string" && entry.title.trim()
          ? entry.title.trim()
          : path.basename(wsPath) || wsPath;
      const sessionIds = Array.isArray(entry.sessionIds)
        ? entry.sessionIds.filter((s: unknown): s is string => typeof s === "string" && s.trim().length > 0)
        : [];
      items.push({ id, title, path: wsPath, sessionIds });
    }
    return items;
  } catch {
    return [];
  }
}

function resolveWorkspaceByCwd(workspaces: OakWorkspaceItem[], cwd?: string): OakWorkspaceItem | undefined {
  if (!cwd || !cwd.trim()) return undefined;
  const key = normalizeComparablePath(cwd.trim());
  return workspaces.find((w) => normalizeComparablePath(w.path) === key);
}

function resolveWorkspaceForSession(
  workspaces: OakWorkspaceItem[],
  sessionId?: string
): OakWorkspaceItem | undefined {
  if (!sessionId || !sessionId.trim()) return undefined;
  const trimmed = sessionId.trim();
  return workspaces.find((w) => w.sessionIds.includes(trimmed));
}

async function ensureVaultWorkspace(
  ctx: any,
  resolvedVaultPath?: string
): Promise<OakWorkspaceItem | undefined> {
  if (!resolvedVaultPath || !resolvedVaultPath.trim()) return undefined;
  try {
    if (!fs.existsSync(resolvedVaultPath) || !fs.statSync(resolvedVaultPath).isDirectory()) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const reg = ctx?.get?.("workspaceRegistry") ?? ctx?.workspaceRegistry;
  if (!reg) return undefined;

  const toItem = (entry: any): OakWorkspaceItem | undefined => {
    if (!entry || typeof entry !== "object") return undefined;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const wsPath = typeof entry.path === "string" ? entry.path.trim() : "";
    if (!id || !wsPath) return undefined;
    const title =
      typeof entry.title === "string" && entry.title.trim()
        ? entry.title.trim()
        : path.basename(wsPath) || wsPath;
    const sessionIds = Array.isArray(entry.sessionIds)
      ? entry.sessionIds.filter((s: unknown): s is string => typeof s === "string" && s.trim().length > 0)
      : [];
    return { id, title, path: wsPath, sessionIds };
  };

  try {
    if (typeof reg.resolveByPath === "function") {
      const existing = toItem(await reg.resolveByPath(resolvedVaultPath));
      if (existing) return existing;
    }
    const existingFromList = resolveWorkspaceByCwd(listHostWorkspaces(ctx), resolvedVaultPath);
    if (existingFromList) return existingFromList;
    if (typeof reg.create === "function") {
      return toItem(await reg.create(resolvedVaultPath, "Obsidian 知识库"));
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function resolveNightlyCwd(
  ctx: any,
  payload: Record<string, unknown>,
  workspaces: OakWorkspaceItem[],
  resolvedVaultPath?: string,
  existingTarget?: Record<string, any>
): Promise<string | undefined> {
  if (payload.targetKind === "ungrouped") return undefined;
  const explicitCwd = typeof payload.targetCwd === "string" ? payload.targetCwd.trim() : undefined;
  if (explicitCwd) return explicitCwd;
  if (payload.targetKind === "new" && explicitCwd === "") return undefined;

  const existingCwd =
    typeof existingTarget?.create?.cwd === "string" && existingTarget.create.cwd.trim()
      ? existingTarget.create.cwd.trim()
      : undefined;
  if (existingCwd) return existingCwd;

  const vaultWs = await ensureVaultWorkspace(ctx, resolvedVaultPath);
  if (vaultWs) return vaultWs.path;

  if (typeof payload.currentSessionId === "string" && payload.currentSessionId.trim()) {
    const ws = resolveWorkspaceForSession(workspaces, payload.currentSessionId);
    if (ws) return ws.path;
  }
  return undefined;
}

async function buildScheduleTargetFromPayload(
  ctx: any,
  payload: Record<string, unknown>,
  workspaces: OakWorkspaceItem[],
  resolvedVaultPath?: string,
  existingTarget?: Record<string, any>,
  sessionPolicy: OakNightlySessionPolicy = "new",
  forceNewOnce = false
): Promise<Record<string, unknown>> {
  if (payload.targetKind === "session") {
    const sid = typeof payload.targetSessionId === "string" ? payload.targetSessionId.trim() : "";
    if (!sid) {
      throw new Error("指定投递到已有会话时，targetSessionId 不能为空");
    }
    return { kind: "session", sessionId: sid };
  }

  const cwd = await resolveNightlyCwd(ctx, payload, workspaces, resolvedVaultPath, existingTarget);

  if (sessionPolicy === "reuse" || sessionPolicy === "weekly") {
    // Keep reusing the existing session unless forceNewOnce (weekly rotation) or explicit cwd changed
    const existingCwd =
      typeof existingTarget?.create?.cwd === "string" ? existingTarget.create.cwd.trim() : undefined;
    const cwdChanged = Boolean(
      typeof payload.targetCwd === "string" &&
      payload.targetCwd.trim() &&
      existingCwd &&
      normalizeComparablePath(payload.targetCwd.trim()) !== normalizeComparablePath(existingCwd)
    );
    if (
      !forceNewOnce &&
      !cwdChanged &&
      existingTarget &&
      (existingTarget.kind === "session" || existingTarget.kind === "new_once") &&
      typeof existingTarget.sessionId === "string" &&
      existingTarget.sessionId.trim()
    ) {
      if (existingTarget.kind === "session") {
        return { kind: "session", sessionId: existingTarget.sessionId.trim() };
      }
      return cwd ? { kind: "new_once", create: { cwd } } : { kind: "new_once" };
    }
    return cwd ? { kind: "new_once", create: { cwd } } : { kind: "new_once" };
  }

  return cwd ? { kind: "new", create: { cwd } } : { kind: "new" };
}

/**
 * When sessionPolicy === "weekly", rotate the schedule's target back to `new_once`
 * once the next occurrence (or current date) enters a new ISO week (Mon–Sun).
 */
export async function rotateWeeklyNightlySessionIfNeeded(
  ctx: any,
  configPath: string,
  now: Date = new Date()
): Promise<{ rotated: boolean; isoWeek?: string }> {
  const pluginState = readNightlyPluginState(configPath);
  if (pluginState.sessionPolicy !== "weekly") {
    return { rotated: false };
  }
  const scheduleSvc = ctx?.get?.("schedule") ?? ctx?.schedule;
  if (!scheduleSvc || typeof scheduleSvc.catalog !== "function" || typeof scheduleSvc.edit !== "function") {
    return { rotated: false };
  }

  try {
    const entries: Array<Record<string, any>> = await scheduleSvc.catalog();
    const matched = entries.find(isOakNightlyEntry);
    if (!matched || !matched.id) {
      return { rotated: false };
    }
    const { timeZone } = extractEntryTimeAndZone(matched);
    const referenceDate =
      typeof matched.scheduledAt === "string" && !Number.isNaN(Date.parse(matched.scheduledAt))
        ? new Date(matched.scheduledAt)
        : now;
    const targetIsoWeek = getIsoWeekKey(referenceDate, timeZone);

    if (pluginState.weeklySessionIsoWeek === targetIsoWeek) {
      return { rotated: false, isoWeek: targetIsoWeek };
    }

    // If weeklySessionIsoWeek was never recorded yet, record it without wiping an active week's session
    if (!pluginState.weeklySessionIsoWeek) {
      writeNightlyPluginState(configPath, { weeklySessionIsoWeek: targetIsoWeek });
      return { rotated: false, isoWeek: targetIsoWeek };
    }

    // New ISO week detected -> rotate to a fresh `new_once` session in the same workspace
    let cwd: string | undefined =
      typeof matched.target?.create?.cwd === "string" && matched.target.create.cwd.trim()
        ? matched.target.create.cwd.trim()
        : undefined;
    if (!cwd) {
      try {
        const loaded = loadOrBootstrapConfig(configPath);
        cwd = (await ensureVaultWorkspace(ctx, loaded.resolvedVaultPath))?.path;
      } catch {
        // ignore
      }
    }

    await scheduleSvc.edit({
      id: matched.id,
      action: "update",
      patch: {
        target: cwd ? { kind: "new_once", create: { cwd } } : { kind: "new_once" },
      },
    });
    writeNightlyPluginState(configPath, { weeklySessionIsoWeek: targetIsoWeek });
    return { rotated: true, isoWeek: targetIsoWeek };
  } catch {
    return { rotated: false };
  }
}

function isOakNightlyEntry(entry: Record<string, any>): boolean {
  const prompt = typeof entry.prompt === "string" ? entry.prompt : "";
  const title = typeof entry.title === "string" ? entry.title : "";
  return (
    prompt.includes(NIGHTLY_SCHEDULE_MARKER) ||
    prompt.includes("oak_sessions_digest") ||
    title === NIGHTLY_SCHEDULE_TITLE || title === "每日工作会话复盘与今日待办生成"
  );
}

async function inspectNightlySchedule(
  ctx: any,
  workspaces: OakWorkspaceItem[] = listHostWorkspaces(ctx),
  configPath?: string
): Promise<OakNightlyScheduleState> {
  const fallbackTz = defaultSystemTimeZone();
  const pluginState = configPath ? readNightlyPluginState(configPath) : {};
  const defaultPolicy: OakNightlySessionPolicy = pluginState.sessionPolicy ?? "new";
  const defaultWeeklyReport = Boolean(pluginState.weeklyReportEnabled);

  const scheduleSvc = ctx?.get?.("schedule") ?? ctx?.schedule;
  if (!scheduleSvc || typeof scheduleSvc.catalog !== "function") {
    return {
      available: false,
      configured: false,
      time: "03:30",
      timeZone: fallbackTz,
      sessionPolicy: defaultPolicy,
      weeklyReportEnabled: defaultWeeklyReport,
      ...(pluginState.weeklySessionIsoWeek ? { weeklySessionIsoWeek: pluginState.weeklySessionIsoWeek } : {}),
    };
  }

  const entries: Array<Record<string, any>> = await scheduleSvc.catalog();
  const matched = entries.find(isOakNightlyEntry);
  if (!matched) {
    return {
      available: true,
      configured: false,
      time: "03:30",
      timeZone: fallbackTz,
      sessionPolicy: defaultPolicy,
      weeklyReportEnabled: defaultWeeklyReport,
      ...(pluginState.weeklySessionIsoWeek ? { weeklySessionIsoWeek: pluginState.weeklySessionIsoWeek } : {}),
    };
  }

  const { time, timeZone } = extractEntryTimeAndZone(matched);
  const rawTarget = matched.target && typeof matched.target === "object" ? matched.target : undefined;
  const targetKind =
    rawTarget?.kind === "session" || rawTarget?.kind === "new" || rawTarget?.kind === "new_once"
      ? (rawTarget.kind as "new" | "new_once" | "session")
      : undefined;
  const targetCwd =
    typeof rawTarget?.create?.cwd === "string" && rawTarget.create.cwd.trim()
      ? rawTarget.create.cwd.trim()
      : undefined;
  const targetSessionId =
    typeof rawTarget?.sessionId === "string" && rawTarget.sessionId.trim()
      ? rawTarget.sessionId.trim()
      : undefined;
  const matchedWs = targetCwd
    ? resolveWorkspaceByCwd(workspaces, targetCwd)
    : targetSessionId
      ? resolveWorkspaceForSession(workspaces, targetSessionId)
      : undefined;

  const inferredPolicy: OakNightlySessionPolicy =
    pluginState.sessionPolicy ??
    (targetKind === "session" || targetKind === "new_once" ? "reuse" : "new");
  const promptText = typeof matched.prompt === "string" ? matched.prompt : "";
  const weeklyReportEnabled =
    pluginState.weeklyReportEnabled !== undefined
      ? pluginState.weeklyReportEnabled
      : promptText.includes(NIGHTLY_WEEKLY_REPORT_MARKER);

  return {
    available: true,
    configured: true,
    id: String(matched.id),
    title: typeof matched.title === "string" ? matched.title : NIGHTLY_SCHEDULE_TITLE,
    status: matched.status as "active" | "paused" | "ended",
    time,
    timeZone,
    sessionPolicy: inferredPolicy,
    weeklyReportEnabled,
    ...(pluginState.weeklySessionIsoWeek ? { weeklySessionIsoWeek: pluginState.weeklySessionIsoWeek } : {}),
    ...(typeof matched.scheduledAt === "string" ? { scheduledAt: matched.scheduledAt } : {}),
    ...(typeof matched.lastDelivery?.deliveredAt === "string"
      ? { lastDeliveredAt: matched.lastDelivery.deliveredAt }
      : {}),
    ...(typeof matched.lastDelivery?.targetSessionId === "string"
      ? { lastTargetSessionId: matched.lastDelivery.targetSessionId }
      : {}),
    ...(targetKind ? { targetKind } : {}),
    ...(targetCwd ? { targetCwd } : {}),
    ...(targetSessionId ? { targetSessionId } : {}),
    ...(matchedWs ? { targetWorkspaceId: matchedWs.id, targetWorkspaceTitle: matchedWs.title } : {}),
    ...(matched.executionActive ? { executionActive: true } : {}),
    ...(() => {
      const err = matched.lastDelivery?.error ?? matched.lastError;
      const text = typeof err === "string" ? err : typeof err?.message === "string" ? err.message : "";
      return text ? { lastError: text } : {};
    })(),
  };
}

const DISPATCH_RECENT_WINDOW_MS = 30 * 60 * 1000;

function isSameComparableCwd(a?: string, b?: string): boolean {
  if (!a || !b) return true;
  return normalizeComparablePath(a) === normalizeComparablePath(b);
}

function isProjectInvestigationEntry(entry: Record<string, any>): boolean {
  const title = typeof entry?.title === "string" ? entry.title.trim() : "";
  return title.startsWith("项目排查：");
}

function findRecentCollabSessionFromCatalog(
  entries: Array<Record<string, any>>,
  currentIsoWeek: string,
  timeZone: string,
  effectiveCwd?: string
): { sessionId: string; cwd?: string } | undefined {
  let best: { sessionId: string; cwd?: string; sortTs: number } | undefined;
  for (const entry of entries) {
    const prompt = typeof entry?.prompt === "string" ? entry.prompt : "";
    if (!prompt.includes(OAK_DISPATCH_MARKER) || isProjectInvestigationEntry(entry)) continue;

    const sid =
      typeof entry.lastDelivery?.targetSessionId === "string" && entry.lastDelivery.targetSessionId.trim()
        ? entry.lastDelivery.targetSessionId.trim()
        : typeof entry.target?.sessionId === "string" && entry.target.sessionId.trim()
          ? entry.target.sessionId.trim()
          : "";
    if (!sid) continue;

    const entryCwd =
      typeof entry.target?.create?.cwd === "string" && entry.target.create.cwd.trim()
        ? entry.target.create.cwd.trim()
        : undefined;
    if (!isSameComparableCwd(entryCwd, effectiveCwd)) continue;

    const rawTs = entry.lastDelivery?.deliveredAt ?? entry.createdAt ?? entry.scheduledAt;
    const parsedTs = typeof rawTs === "string" ? Date.parse(rawTs) : NaN;
    if (!Number.isNaN(parsedTs)) {
      if (getIsoWeekKey(new Date(parsedTs), timeZone) !== currentIsoWeek) {
        continue;
      }
    }
    const sortTs = Number.isNaN(parsedTs) ? 0 : parsedTs;
    if (!best || sortTs >= best.sortTs) {
      best = { sessionId: sid, ...(entryCwd ? { cwd: entryCwd } : {}), sortTs };
    }
  }
  return best ? { sessionId: best.sessionId, ...(best.cwd ? { cwd: best.cwd } : {}) } : undefined;
}

export async function inspectDispatchedTasks(
  ctx: any,
  nowMs: number = Date.now(),
  configPath?: string
): Promise<OakDispatchedTaskItem[]> {
  const scheduleSvc = ctx?.get?.("schedule") ?? ctx?.schedule;
  if (!scheduleSvc || typeof scheduleSvc.catalog !== "function") {
    return [];
  }
  try {
    const entries: Array<Record<string, any>> = await scheduleSvc.catalog();
    const items: Array<OakDispatchedTaskItem & { _sortTs: number }> = [];
    for (const entry of entries) {
      const prompt = typeof entry?.prompt === "string" ? entry.prompt : "";
      if (!prompt.includes(OAK_DISPATCH_MARKER) || !entry?.id) continue;

      const errRaw = entry.lastDelivery?.error ?? entry.lastError;
      const errorText =
        typeof errRaw === "string"
          ? errRaw.trim()
          : typeof errRaw?.message === "string"
            ? errRaw.message.trim()
            : "";

      const deliveredAt =
        typeof entry.lastDelivery?.deliveredAt === "string" ? entry.lastDelivery.deliveredAt : undefined;
      const createdAt = typeof entry.createdAt === "string" ? entry.createdAt : undefined;
      const scheduledAt = typeof entry.scheduledAt === "string" ? entry.scheduledAt : undefined;

      let state: OakDispatchedTaskState;
      if (errorText) {
        state = "error";
      } else if (entry.executionActive) {
        state = "running";
      } else if (entry.status === "ended" || Boolean(deliveredAt)) {
        state = "done";
      } else {
        state = "queued";
      }

      const sortTs = Date.parse(deliveredAt ?? createdAt ?? scheduledAt ?? "") || nowMs;
      if ((state === "done" || state === "error") && nowMs - sortTs > DISPATCH_RECENT_WINDOW_MS) {
        continue;
      }

      const targetSessionId =
        typeof entry.lastDelivery?.targetSessionId === "string"
          ? entry.lastDelivery.targetSessionId
          : typeof entry.target?.sessionId === "string"
            ? entry.target.sessionId
            : undefined;

      items.push({
        id: String(entry.id),
        title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : "后台任务",
        state,
        ...(createdAt ? { createdAt } : {}),
        ...(scheduledAt ? { scheduledAt } : {}),
        ...(deliveredAt ? { deliveredAt } : {}),
        ...(targetSessionId ? { targetSessionId } : {}),
        ...(errorText ? { error: errorText } : {}),
        _sortTs: sortTs,
      });
    }

    if (configPath) {
      try {
        const timeZone = defaultSystemTimeZone();
        const currentIsoWeek = getIsoWeekKey(new Date(nowMs), timeZone);
        const prev = readNightlyPluginState(configPath);
        if (!prev.collabSessionId || prev.collabSessionIsoWeek !== currentIsoWeek) {
          const found = findRecentCollabSessionFromCatalog(entries, currentIsoWeek, timeZone);
          if (found) {
            writeNightlyPluginState(configPath, {
              collabSessionId: found.sessionId,
              collabSessionIsoWeek: currentIsoWeek,
              ...(found.cwd ? { collabSessionCwd: found.cwd } : {}),
            });
          }
        }
      } catch {
        // ignore state persistence error during polling
      }
    }

    const rank: Record<OakDispatchedTaskState, number> = { running: 0, queued: 1, error: 2, done: 3 };
    items.sort((a, b) => rank[a.state] - rank[b.state] || b._sortTs - a._sortTs);
    return items.slice(0, 8).map(({ _sortTs: _ignored, ...rest }) => rest);
  } catch {
    return [];
  }
}

async function dispatchOneShotAgentTask(
  ctx: any,
  title: string,
  prompt: string,
  options?: {
    currentSessionId?: string;
    targetCwd?: string;
    resolvedVaultPath?: string;
    configPath?: string;
    reuseSession?: boolean;
  }
): Promise<{
  scheduled: boolean;
  scheduleId?: string;
  sessionId?: string;
  reusedSession?: boolean;
  error?: string;
}> {
  const scheduleSvc = ctx?.get?.("schedule") ?? ctx?.schedule;
  if (!scheduleSvc || typeof scheduleSvc.create !== "function") {
    return { scheduled: false, error: "当前 DSH 宿主未挂载 schedule 服务，已保存记录供下次会话或凌晨复盘处理" };
  }

  try {
    const now = new Date();
    const nowMs = now.getTime();
    const timeZone = defaultSystemTimeZone();
    const currentIsoWeek = getIsoWeekKey(now, timeZone);
    const reuseSession = options?.reuseSession !== false;

    let nightlyCwd: string | undefined;
    let catalogEntries: Array<Record<string, any>> = [];
    if (typeof scheduleSvc.catalog === "function") {
      catalogEntries = await scheduleSvc.catalog();
      const nightlyEntry = catalogEntries.find(isOakNightlyEntry);
      if (typeof nightlyEntry?.target?.create?.cwd === "string" && nightlyEntry.target.create.cwd.trim()) {
        nightlyCwd = nightlyEntry.target.create.cwd.trim();
      }
    }

    const workspaces = listHostWorkspaces(ctx);
    const effectiveCwd =
      (typeof options?.targetCwd === "string" && options.targetCwd.trim()) ||
      nightlyCwd ||
      (await ensureVaultWorkspace(ctx, options?.resolvedVaultPath))?.path ||
      resolveWorkspaceForSession(workspaces, options?.currentSessionId)?.path ||
      undefined;

    // Resolve weekly-reused collaboration session BEFORE cleaning up ended schedule entries
    let reusableSessionId: string | undefined;
    if (reuseSession) {
      if (options?.configPath) {
        const pluginState = readNightlyPluginState(options.configPath);
        if (
          pluginState.collabSessionId &&
          pluginState.collabSessionIsoWeek === currentIsoWeek &&
          isSameComparableCwd(pluginState.collabSessionCwd, effectiveCwd)
        ) {
          reusableSessionId = pluginState.collabSessionId;
        }
      }
      if (!reusableSessionId && catalogEntries.length > 0) {
        const discovered = findRecentCollabSessionFromCatalog(
          catalogEntries,
          currentIsoWeek,
          timeZone,
          effectiveCwd
        );
        if (discovered) {
          reusableSessionId = discovered.sessionId;
          if (options?.configPath) {
            try {
              writeNightlyPluginState(options.configPath, {
                collabSessionId: discovered.sessionId,
                collabSessionIsoWeek: currentIsoWeek,
                ...(effectiveCwd || discovered.cwd
                  ? { collabSessionCwd: effectiveCwd ?? discovered.cwd }
                  : {}),
              });
            } catch {
              // ignore state write error
            }
          }
        }
      }
    }

    if (typeof scheduleSvc.edit === "function" && catalogEntries.length > 0) {
      for (const entry of catalogEntries) {
        const p = typeof entry.prompt === "string" ? entry.prompt : "";
        if (p.includes(OAK_DISPATCH_MARKER) && entry.status === "ended" && entry.id) {
          const ts = Date.parse(entry.lastDelivery?.deliveredAt ?? entry.createdAt ?? "") || 0;
          // Keep recently completed tasks briefly so the UI progress monitor can show completion
          if (ts > 0 && nowMs - ts < DISPATCH_RECENT_WINDOW_MS) {
            continue;
          }
          try {
            await scheduleSvc.edit({ id: entry.id, action: "delete" });
          } catch {
            // ignore cleanup error
          }
        }
      }
    }

    const baseRequest = {
      title: title.slice(0, 110),
      prompt,
      timing: { kind: "after" as const, after_seconds: 1 },
    };

    if (reusableSessionId) {
      try {
        const created = await scheduleSvc.create({
          ...baseRequest,
          target: { kind: "session", sessionId: reusableSessionId },
        });
        return {
          scheduled: true,
          reusedSession: true,
          ...(created?.id ? { scheduleId: String(created.id) } : {}),
          sessionId:
            typeof created?.target?.sessionId === "string" && created.target.sessionId.trim()
              ? created.target.sessionId.trim()
              : reusableSessionId,
        };
      } catch {
        // Cached collaboration session may have been deleted in DSH; fall back to creating a fresh weekly session
      }
    }

    const created = await scheduleSvc.create({
      ...baseRequest,
      target: effectiveCwd ? { kind: "new_once", create: { cwd: effectiveCwd } } : { kind: "new_once" },
    });
    const createdSessionId =
      typeof created?.target?.sessionId === "string" && created.target.sessionId.trim()
        ? created.target.sessionId.trim()
        : undefined;

    if (reuseSession && options?.configPath && createdSessionId) {
      try {
        writeNightlyPluginState(options.configPath, {
          collabSessionId: createdSessionId,
          collabSessionIsoWeek: currentIsoWeek,
          ...(effectiveCwd ? { collabSessionCwd: effectiveCwd } : {}),
        });
      } catch {
        // ignore state write error
      }
    }

    return {
      scheduled: true,
      reusedSession: false,
      ...(created?.id ? { scheduleId: String(created.id) } : {}),
      ...(createdSessionId ? { sessionId: createdSessionId } : {}),
    };
  } catch (err) {
    return {
      scheduled: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface CachedNoteMeta {
  mtimeMs: number;
  title: string;
  domain?: string;
  status?: string;
  tags?: string[];
}

const noteMetaCache = new Map<string, CachedNoteMeta>();

function readCachedNoteMeta(absPath: string, relPosixPath: string, mtimeMs: number): CachedNoteMeta {
  const cached = noteMetaCache.get(absPath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached;
  }
  if (noteMetaCache.size > 10000) {
    noteMetaCache.clear();
  }
  let title = path.posix.basename(relPosixPath, ".md");
  let domain: string | undefined;
  let status: string | undefined;
  let tags: string[] | undefined;
  try {
    const raw = fs.readFileSync(absPath, "utf8");
    const parsed = parseMarkdownNote(raw);
    const h1 = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim();
    if (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) {
      title = parsed.frontmatter.title.trim();
    } else if (h1) {
      title = h1;
    }
    if (typeof parsed.frontmatter.domain === "string" && parsed.frontmatter.domain.trim()) {
      domain = parsed.frontmatter.domain.trim();
    }
    if (typeof parsed.frontmatter.status === "string" && parsed.frontmatter.status.trim()) {
      status = parsed.frontmatter.status.trim();
    }
    if (Array.isArray(parsed.frontmatter.tags)) {
      const cleanTags = parsed.frontmatter.tags
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => t.trim());
      if (cleanTags.length > 0) tags = cleanTags;
    }
  } catch {
    // ignore read race
  }
  const entry: CachedNoteMeta = {
    mtimeMs,
    title,
    ...(domain ? { domain } : {}),
    ...(status ? { status } : {}),
    ...(tags ? { tags } : {}),
  };
  noteMetaCache.set(absPath, entry);
  return entry;
}

const REVIEW_STATE_REL_PATH = path.join(".obsidian", "oak-review-state.json");

function readVaultReviewState(vaultAbsPath: string): Record<string, number> {
  const filePath = path.join(vaultAbsPath, REVIEW_STATE_REL_PATH);
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeVaultReviewState(vaultAbsPath: string, state: Record<string, number>): void {
  const filePath = path.join(vaultAbsPath, REVIEW_STATE_REL_PATH);
  writeJsonFileAtomic(filePath, state);
}

function isNoteReviewedAtMtime(
  reviewState: Record<string, number>,
  relPosixPath: string,
  mtimeMs: number
): { reviewed: boolean; reviewedAtMs?: number } {
  const reviewedAtMs = reviewState[relPosixPath];
  if (typeof reviewedAtMs === "number" && reviewedAtMs >= mtimeMs - 500) {
    return { reviewed: true, reviewedAtMs };
  }
  return { reviewed: false };
}

function buildReviewableNoteItem(
  vaultAbsPath: string,
  guard: VaultSecurityGuard,
  relPosixPath: string,
  absPath: string,
  mtimeMs: number,
  reviewState: Record<string, number>,
  snippet?: string
): OakReviewableNoteItem {
  const meta = readCachedNoteMeta(absPath, relPosixPath, mtimeMs);
  const folder = relPosixPath.split("/")[0] ?? "";
  const dirName = path.posix.dirname(relPosixPath);
  const subFolder = dirName === "." ? "" : dirName;
  const rev = isNoteReviewedAtMtime(reviewState, relPosixPath, mtimeMs);
  return {
    relPosixPath,
    title: meta.title,
    folder,
    subFolder,
    ...(meta.domain ? { domain: meta.domain } : {}),
    ...(meta.status ? { status: meta.status } : {}),
    ...(meta.tags ? { tags: meta.tags } : {}),
    ...(snippet ? { snippet } : {}),
    reviewed: rev.reviewed,
    ...(rev.reviewedAtMs !== undefined ? { reviewedAtMs: rev.reviewedAtMs } : {}),
    writable: guard.isWritableRelPath(relPosixPath),
    mtimeMs,
    obsidianUri: buildObsidianOpenUri(vaultAbsPath, relPosixPath),
  };
}

async function computeVaultStats(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  vaultAbsPath: string
): Promise<{ stats: OakVaultStats; reviewableNotes: OakReviewableNoteItem[] }> {
  const listed = await listVaultNotes(guard, backend, { limit: 20000 });

  const normDir = (d: string) => d.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const dirs = {
    inbox: normDir(config.vault.dirs.inbox),
    devNotes: normDir(config.vault.dirs.devNotes),
    workSops: normDir(config.vault.dirs.workSops),
    permanent: normDir(config.vault.dirs.permanent),
    projects: normDir(config.vault.dirs.projects),
    dailyLogs: normDir(config.vault.dirs.dailyLogs),
    templates: normDir(config.vault.dirs.templates),
    archive: normDir(config.vault.dirs.archive),
  };

  const byDir = {
    inbox: 0,
    devNotes: 0,
    workSops: 0,
    permanent: 0,
    projects: 0,
    dailyLogs: 0,
  };

  const candidatePaths: Array<{ relPosixPath: string; mtimeMs: number; absPath: string }> = [];
  const reviewCandidates: Array<{ relPosixPath: string; mtimeMs: number; absPath: string }> = [];
  let userNoteCount = 0;

  for (const note of listed.notes) {
    const rel = note.relPosixPath;
    if (isCollaborationLedgerPath(config, rel)) {
      continue;
    }
    userNoteCount += 1;

    if (rel.startsWith(`${dirs.inbox}/`)) byDir.inbox += 1;
    else if (rel.startsWith(`${dirs.devNotes}/`)) byDir.devNotes += 1;
    else if (rel.startsWith(`${dirs.workSops}/`)) byDir.workSops += 1;
    else if (rel.startsWith(`${dirs.permanent}/`)) byDir.permanent += 1;
    else if (rel.startsWith(`${dirs.projects}/`)) byDir.projects += 1;
    else if (rel.startsWith(`${dirs.dailyLogs}/`)) byDir.dailyLogs += 1;

    const isKnowledgeOrDraft =
      rel.startsWith(`${dirs.devNotes}/`) ||
      rel.startsWith(`${dirs.workSops}/`) ||
      rel.startsWith(`${dirs.permanent}/`) ||
      rel.startsWith(`${dirs.projects}/`) ||
      rel.startsWith(`${dirs.inbox}/`);

    const isTemplateOrArchive =
      rel.startsWith(`${dirs.templates}/`) || rel.startsWith(`${dirs.archive}/`);

    if (isKnowledgeOrDraft || !isTemplateOrArchive) {
      const absPath = path.join(vaultAbsPath, ...rel.split("/"));
      try {
        const st = fs.statSync(absPath);
        if (isKnowledgeOrDraft) {
          candidatePaths.push({ relPosixPath: rel, mtimeMs: st.mtimeMs, absPath });
        }
        if (!isTemplateOrArchive) {
          reviewCandidates.push({ relPosixPath: rel, mtimeMs: st.mtimeMs, absPath });
        }
      } catch {
        // ignore stat race
      }
    }
  }

  candidatePaths.sort((a, b) => b.mtimeMs - a.mtimeMs);
  reviewCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const recentNotes: OakRecentNoteSummary[] = candidatePaths.slice(0, 10).map((item) => {
    const meta = readCachedNoteMeta(item.absPath, item.relPosixPath, item.mtimeMs);
    const folder = item.relPosixPath.split("/")[0] ?? "";
    return {
      relPosixPath: item.relPosixPath,
      title: meta.title,
      folder,
      ...(meta.domain ? { domain: meta.domain } : {}),
      ...(meta.status ? { status: meta.status } : {}),
      mtimeMs: item.mtimeMs,
      obsidianUri: buildObsidianOpenUri(vaultAbsPath, item.relPosixPath),
    };
  });

  const reviewState = readVaultReviewState(vaultAbsPath);

  // 全量目录笔记元数据索引（基于 mtime 内存缓存，不再限制 80 篇）
  const reviewableNotes: OakReviewableNoteItem[] = reviewCandidates
    .slice(0, 5000)
    .map((item) =>
      buildReviewableNoteItem(
        vaultAbsPath,
        guard,
        item.relPosixPath,
        item.absPath,
        item.mtimeMs,
        reviewState
      )
    );

  return {
    stats: {
      totalNotes: userNoteCount,
      byDir,
      recentNotes,
    },
    reviewableNotes,
  };
}

async function searchReviewableVaultNotes(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  vaultAbsPath: string,
  options: { query: string; folder?: string; limit?: number }
): Promise<{ totalMatched: number; notes: OakReviewableNoteItem[] }> {
  const terms = options.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const folderPrefix = options.folder
    ? options.folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    : "";
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);

  const listed = await listVaultNotes(guard, backend, { limit: 20000 });
  const reviewState = readVaultReviewState(vaultAbsPath);
  const normDir = (d: string) => d.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const templatesDir = normDir(config.vault.dirs.templates);
  const archiveDir = normDir(config.vault.dirs.archive);

  const scored: Array<{ score: number; mtimeMs: number; item: OakReviewableNoteItem }> = [];

  for (const note of listed.notes) {
    const rel = note.relPosixPath;
    if (isCollaborationLedgerPath(config, rel)) continue;
    if (rel.startsWith(`${templatesDir}/`) || rel.startsWith(`${archiveDir}/`)) continue;
    if (folderPrefix && rel !== folderPrefix && !rel.startsWith(`${folderPrefix}/`)) continue;

    const absPath = path.join(vaultAbsPath, ...rel.split("/"));
    let st: fs.Stats;
    try {
      st = fs.statSync(absPath);
    } catch {
      continue;
    }

    const meta = readCachedNoteMeta(absPath, rel, st.mtimeMs);
    if (terms.length === 0) {
      scored.push({
        score: 1,
        mtimeMs: st.mtimeMs,
        item: buildReviewableNoteItem(vaultAbsPath, guard, rel, absPath, st.mtimeMs, reviewState),
      });
      continue;
    }

    const titleLower = meta.title.toLowerCase();
    const pathLower = rel.toLowerCase();
    const tagsLower = (meta.tags ?? []).join(" ").toLowerCase();

    let rawBody = "";
    let needBodyRead = false;
    for (const term of terms) {
      if (!titleLower.includes(term) && !pathLower.includes(term) && !tagsLower.includes(term)) {
        needBodyRead = true;
        break;
      }
    }

    if (needBodyRead) {
      try {
        rawBody = fs.readFileSync(absPath, "utf8");
      } catch {
        continue;
      }
    }
    const bodyLower = rawBody ? rawBody.toLowerCase() : "";

    let allMatched = true;
    let score = 0;
    for (const term of terms) {
      const inTitle = titleLower.includes(term);
      const inPath = pathLower.includes(term);
      const inTags = tagsLower.includes(term);
      const inBody = bodyLower ? bodyLower.includes(term) : false;
      if (!inTitle && !inPath && !inTags && !inBody) {
        allMatched = false;
        break;
      }
      if (inTitle) score += 12;
      if (inTags) score += 7;
      if (inPath) score += 5;
      if (inBody) score += 3;
    }

    if (!allMatched) continue;

    let snippet: string | undefined;
    if (!rawBody) {
      try {
        rawBody = fs.readFileSync(absPath, "utf8");
      } catch {
        rawBody = "";
      }
    }
    if (rawBody) {
      const parsedBody = parseMarkdownNote(rawBody).body.replace(/\r\n/g, "\n");
      const lowerClean = parsedBody.toLowerCase();
      for (const term of terms) {
        const idx = lowerClean.indexOf(term);
        if (idx >= 0) {
          const start = Math.max(0, idx - 24);
          const end = Math.min(parsedBody.length, idx + term.length + 52);
          const rawSnippet = parsedBody
            .slice(start, end)
            .replace(/\s+/g, " ")
            .trim();
          if (rawSnippet) {
            snippet = `${start > 0 ? "…" : ""}${rawSnippet}${end < parsedBody.length ? "…" : ""}`;
            break;
          }
        }
      }
    }

    scored.push({
      score,
      mtimeMs: st.mtimeMs,
      item: buildReviewableNoteItem(vaultAbsPath, guard, rel, absPath, st.mtimeMs, reviewState, snippet),
    });
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.mtimeMs - a.mtimeMs));
  return {
    totalMatched: scored.length,
    notes: scored.slice(0, limit).map((s) => s.item),
  };
}

export async function buildOakPanelSnapshot(
  ctx: any,
  options?: { configPath?: string; date?: string }
): Promise<OakPanelSnapshot> {
  const loaded = loadOrBootstrapConfig(options?.configPath);
  const { config, configPath, resolvedVaultPath } = loaded;
  const vaultExists = fs.existsSync(resolvedVaultPath);
  const guard = new VaultSecurityGuard(config);

  const discoveredRaw = discoverSystemObsidianVaults();
  const activeKey = normalizeComparablePath(resolvedVaultPath);
  const discoveredVaults: OakDiscoveredVaultItem[] = discoveredRaw.map((v) => ({
    ...v,
    name: path.basename(v.path),
    active: normalizeComparablePath(v.path) === activeKey,
  }));

  await rotateWeeklyNightlySessionIfNeeded(ctx, configPath);
  const workspaces = listHostWorkspaces(ctx);
  const [nightlySchedule, dispatchedTasks] = await Promise.all([
    inspectNightlySchedule(ctx, workspaces, configPath),
    inspectDispatchedTasks(ctx, Date.now(), configPath),
  ]);

  let activeBackend: BackendKind | undefined;
  let backends: BackendStatus[] = [];
  let vaultStats: OakVaultStats = {
    totalNotes: 0,
    byDir: { inbox: 0, devNotes: 0, workSops: 0, permanent: 0, projects: 0, dailyLogs: 0 },
    recentNotes: [],
  };
  let daily: DailyNoteSnapshot;
  const ledgerPaths = getLedgerRelPaths(config);
  let collaboration: OakCollaborationSnapshot = {
    questions: [],
    feedback: [],
    conventions: DEFAULT_WRITING_CONVENTIONS.map((c) => ({
      ...c,
      status: "active" as const,
      source: "builtin",
      createdAt: "",
    })),
    reviewableNotes: [],
    relPaths: ledgerPaths,
    uris: {
      questions: buildObsidianOpenUri(resolvedVaultPath, ledgerPaths.questionsRelPath),
      feedback: buildObsidianOpenUri(resolvedVaultPath, ledgerPaths.feedbackRelPath),
      writingSpec: buildObsidianOpenUri(resolvedVaultPath, ledgerPaths.writingSpecRelPath),
    },
  };

  if (vaultExists) {
    const resolved = await resolveBackend(config, guard);
    activeBackend = resolved.backend.kind;
    backends = resolved.statuses;
    const [statsBundle, dailySnap, questions, feedback, conventions] = await Promise.all([
      computeVaultStats(config, guard, resolved.backend, resolvedVaultPath),
      inspectDailyNote(config, guard, resolved.backend, options?.date),
      listQuestions(config, guard, resolved.backend),
      listDocFeedback(config, guard, resolved.backend),
      listWritingConventions(config, guard, resolved.backend),
    ]);
    vaultStats = statsBundle.stats;
    daily = dailySnap;
    if (!daily.yesterdaySummary.length) {
      daily.yesterdaySummary = await readPreviousDaySummary(config, resolved.backend, daily.date).catch(() => []);
    }
    collaboration = {
      ...collaboration,
      questions,
      feedback,
      conventions,
      reviewableNotes: statsBundle.reviewableNotes,
    };
  } else {
    const fallbackDate = options?.date ?? formatLocalDate();
    daily = {
      date: fallbackDate,
      relPosixPath: getDailyLogRelPath(config, fallbackDate),
      exists: false,
      focus: "",
      highlight: false,
      yesterdaySummary: [],
      todos: [],
      progress: [],
      insights: [],
      memos: [],
    };
  }

  const now = new Date();
  const vaultHealth: OakVaultHealthReport = vaultExists
    ? inspectVaultHealth(config, guard, now)
    : {
        totalNotes: 0,
        orphans: [],
        orphanCount: 0,
        brokenLinks: [],
        brokenLinkCount: 0,
        staleDrafts: [],
        staleDraftCount: 0,
        score: 100,
      };
  const usage = readOakUsageSummary(configPath, now);
  const activityHeatmap = buildVaultActivityHeatmap(config, guard, configPath, now);

  return {
    configPath,
    resolvedVaultPath,
    vaultName: path.basename(resolvedVaultPath),
    vaultExists,
    todayObsidianUri: buildObsidianOpenUri(resolvedVaultPath, daily.relPosixPath),
    workOsObsidianUri: buildObsidianOpenUri(resolvedVaultPath, "WorkOS.base"),
    config,
    defaults: {
      forbiddenPhrases: DEFAULT_FORBIDDEN_PHRASES,
      defensiveHistoryPhrases: DEFAULT_DEFENSIVE_HISTORY_PHRASES,
    },
    discoveredVaults,
    workspaces,
    dispatchedTasks,
    ...(getPromptInjectionStatus() ? { promptInjection: getPromptInjectionStatus() } : {}),
    ...(activeBackend ? { activeBackend } : {}),
    backends,
    vaultStats,
    vaultHealth,
    usage,
    activityHeatmap,
    daily,
    nightlySchedule,
    nightlyReview: buildNightlyReviewState(
      nightlySchedule,
      readNightlyPluginState(configPath),
      nightlySchedule.lastError
    ),
    collaboration,
  };
}

async function promoteDraftCard(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  relPosixPath: string
): Promise<{ fromRelPosixPath: string; toRelPosixPath: string; status: string }> {
  const { backend } = await resolveBackend(config, guard);
  const normalized = relPosixPath.replace(/\\/g, "/").replace(/^\/+/, "");
  guard.assertCanWrite(normalized);
  // 只改 status / last_reviewed 两个字段，其余 frontmatter（顺序、注释）与正文原样保留
  await modifyNote(backend, normalized, (raw) => {
    if (raw === undefined) throw new Error(`未找到草稿笔记: ${normalized}`);
    const updatedMd = patchMarkdownFrontmatter(raw, { status: "verified", last_reviewed: formatLocalDate() });
    guard.assertContentSafeForWrite(updatedMd, { allowProcessNotes: false });
    return { content: updatedMd === raw ? undefined : updatedMd, result: undefined };
  });
  return {
    fromRelPosixPath: normalized,
    toRelPosixPath: normalized,
    status: "verified",
  };
}

export async function dispatchOakPanelAction(
  ctx: any,
  action: string,
  payload: Record<string, unknown> = {},
  launchUri: (uri: string) => void | Promise<void> = launchObsidianUri
): Promise<HostActionResult> {
  const configPath =
    typeof payload.configPath === "string" && payload.configPath.trim()
      ? payload.configPath.trim()
      : undefined;
  const date =
    typeof payload.date === "string" && payload.date.trim() ? payload.date.trim() : undefined;

  try {
    switch (action) {
      case "status": {
        const snapshot = await buildOakPanelSnapshot(ctx, { configPath, date });
        return { status: 200, body: snapshot };
      }

      case "dispatchTasksStatus": {
        const tasks = await inspectDispatchedTasks(ctx, Date.now(), configPath);
        return { status: 200, body: { ok: true, tasks } };
      }

      case "openInObsidian": {
        const { ensureDailyDate, relPosixPath: requestedPath } = payload;
        if (requestedPath !== undefined && (typeof requestedPath !== "string" || !requestedPath.trim())) {
          return { status: 400, body: { error: "relPosixPath 必须为非空字符串" } };
        }
        if (
          ensureDailyDate !== undefined &&
          (typeof ensureDailyDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(ensureDailyDate))
        ) {
          return { status: 400, body: { error: "ensureDailyDate 必须为 YYYY-MM-DD" } };
        }

        let uri: string;
        let createdDaily = false;
        if (requestedPath !== undefined || ensureDailyDate !== undefined) {
          const { config, resolvedVaultPath } = loadOrBootstrapConfig(configPath);
          const guard = new VaultSecurityGuard(config);
          const dailyPath = ensureDailyDate ? getDailyLogRelPath(config, ensureDailyDate) : undefined;
          const target = assertObsidianTargetCanRead(guard, requestedPath?.trim() ?? dailyPath!);
          uri = buildObsidianOpenUri(resolvedVaultPath, target.relPosixPath);
          if (dailyPath && ensureDailyDate) {
            const dailyTarget = requestedPath === undefined ? target : assertObsidianTargetCanRead(guard, dailyPath);
            if (!fs.existsSync(dailyTarget.absPath)) {
              const { backend } = await resolveBackend(config, guard);
              if (!(await backend.exists(dailyTarget.relPosixPath))) {
                const result = await appendDailyLog(config, guard, backend, { date: ensureDailyDate });
                createdDaily = result.createdNew;
              }
            }
          }
        } else {
          // 只放行 obsidian://open?...：其他 obsidian:// 动作（如社区插件注册的命令类 URI）不应由面板触发
          if (typeof payload.uri !== "string" || !/^obsidian:\/\/open\?/i.test(payload.uri) || /[\p{Cc}\u2028\u2029]/u.test(payload.uri)) {
            return { status: 400, body: { error: "uri 必须以 obsidian://open? 开头且不能包含控制字符" } };
          }
          uri = payload.uri;
        }

        await launchUri(uri);
        return { status: 200, body: { ok: true, uri, createdDaily } };
      }

      case "saveConfig": {
        const rawConfig = payload.config;
        const parsedConfig = ObsidianKitConfigSchema.parse(rawConfig);
        const targetCfgPath = expandHome(configPath ?? getDefaultGlobalConfigPath());
        writeConfigFile(targetCfgPath, parsedConfig);

        const resolvedVaultPath = path.resolve(expandHome(parsedConfig.vault.path));
        let scaffolded: ScaffoldVaultResult | undefined;
        if (payload.alignObsidian !== false && fs.existsSync(resolvedVaultPath)) {
          const guard = new VaultSecurityGuard(parsedConfig);
          scaffolded = scaffoldVaultDirectories(parsedConfig, guard, { force: false });
        }

        const snapshot = await buildOakPanelSnapshot(ctx, { configPath: targetCfgPath, date });
        return { status: 200, body: { ok: true, scaffolded, snapshot } };
      }

      case "switchVault": {
        const vaultPath = typeof payload.vaultPath === "string" ? payload.vaultPath.trim() : "";
        if (!vaultPath) {
          return { status: 400, body: { error: "vaultPath 不能为空" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        const nextConfig = ObsidianKitConfigSchema.parse({
          ...loaded.config,
          vault: {
            ...loaded.config.vault,
            path: vaultPath,
          },
        });
        const targetCfgPath = loaded.configPath;
        writeConfigFile(targetCfgPath, nextConfig);

        const guard = new VaultSecurityGuard(nextConfig);
        const force = Boolean(payload.force);
        const scaffolded = scaffoldVaultDirectories(nextConfig, guard, { force });
        const snapshot = await buildOakPanelSnapshot(ctx, { configPath: targetCfgPath, date });
        return { status: 200, body: { ok: true, scaffolded, snapshot } };
      }

      case "alignObsidian": {
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const force = Boolean(payload.force);
        const refreshTemplates = Boolean(payload.refreshTemplates);
        const scaffolded = scaffoldVaultDirectories(loaded.config, guard, { force, refreshTemplates });
        const snapshot = await buildOakPanelSnapshot(ctx, { configPath: loaded.configPath, date });
        return { status: 200, body: { ok: true, scaffolded, snapshot } };
      }

      case "dailyBacklog":
      case "dailyReviewBacklog": {
        const { config } = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(config);
        const { backend } = await resolveBackend(config, guard);
        if (action === "dailyReviewBacklog") {
          await reviewDailyBacklog(config, guard, backend, payload.items as BacklogItem[], payload.operation as BacklogAction);
        }
        const items = await listDailyBacklog(config, guard, backend, date, { includeDismissed: true });
        return { status: 200, body: { ok: true, items } };
      }

      case "dailyToggleTodo": {
        const index = Number(payload.index);
        if (!Number.isInteger(index) || index < 0) {
          return { status: 400, body: { error: "index 必须为非负整数" } };
        }
        const checked = typeof payload.checked === "boolean" ? payload.checked : undefined;
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const text = typeof payload.text === "string" ? payload.text : undefined;
        const id = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : undefined;
        const daily = await toggleDailyTodo(loaded.config, guard, backend, { date, index, checked, text, id });
        return { status: 200, body: { ok: true, daily } };
      }

      case "dailyAddTodo": {
        const text = typeof payload.text === "string" ? payload.text : "";
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const daily = await addDailyTodo(loaded.config, guard, backend, { date, text });
        return { status: 200, body: { ok: true, daily } };
      }

      case "dailyRemoveTodo": {
        const index = Number(payload.index);
        if (!Number.isInteger(index) || index < 0) {
          return { status: 400, body: { error: "index 必须为非负整数" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const text = typeof payload.text === "string" ? payload.text : undefined;
        const id = typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : undefined;
        const daily = await removeDailyTodo(loaded.config, guard, backend, { date, index, text, id });
        return { status: 200, body: { ok: true, daily } };
      }

      case "dailyUpdateMeta": {
        const focus = typeof payload.focus === "string" ? payload.focus : undefined;
        const highlight = typeof payload.highlight === "boolean" ? payload.highlight : undefined;
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const daily = await updateDailyMeta(loaded.config, guard, backend, { date, focus, highlight });
        return { status: 200, body: { ok: true, daily } };
      }

      case "promoteDraft": {
        const relPosixPath = typeof payload.relPosixPath === "string" ? payload.relPosixPath.trim() : "";
        if (!relPosixPath) {
          return { status: 400, body: { error: "relPosixPath 不能为空" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const promoted = await promoteDraftCard(loaded.config, guard, relPosixPath);
        const snapshot = await buildOakPanelSnapshot(ctx, { configPath: loaded.configPath, date });
        return { status: 200, body: { ok: true, promoted, snapshot } };
      }

      case "noteRead": {
        const relPosixPath = typeof payload.relPosixPath === "string" ? payload.relPosixPath.trim() : "";
        if (!relPosixPath) {
          return { status: 400, body: { error: "relPosixPath 不能为空" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const resolved = guard.assertCanRead(relPosixPath);
        const { backend } = await resolveBackend(loaded.config, guard);
        if (!(await backend.exists(resolved.relPosixPath))) {
          return { status: 404, body: { error: `笔记不存在: ${resolved.relPosixPath}` } };
        }
        const content = await backend.readNote(resolved.relPosixPath);
        const parsed = parseMarkdownNote(content);
        const h1 = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim();
        const title =
          (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) ||
          h1 ||
          path.posix.basename(resolved.relPosixPath, ".md");
        const status =
          typeof parsed.frontmatter.status === "string" && parsed.frontmatter.status.trim()
            ? parsed.frontmatter.status.trim()
            : undefined;
        const domain =
          typeof parsed.frontmatter.domain === "string" && parsed.frontmatter.domain.trim()
            ? parsed.frontmatter.domain.trim()
            : undefined;
        const reviewState = readVaultReviewState(loaded.resolvedVaultPath);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(resolved.absPath).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        const rev = isNoteReviewedAtMtime(reviewState, resolved.relPosixPath, mtimeMs);
        return {
          status: 200,
          body: {
            ok: true,
            relPosixPath: resolved.relPosixPath,
            title,
            ...(status ? { status } : {}),
            ...(domain ? { domain } : {}),
            reviewed: rev.reviewed,
            content,
            writable: guard.isWritableRelPath(resolved.relPosixPath),
            obsidianUri: buildObsidianOpenUri(loaded.resolvedVaultPath, resolved.relPosixPath),
          },
        };
      }

      case "noteMarkReviewed": {
        const relPosixPath = typeof payload.relPosixPath === "string" ? payload.relPosixPath.trim() : "";
        if (!relPosixPath) {
          return { status: 400, body: { error: "relPosixPath 不能为空" } };
        }
        const markReviewed = payload.reviewed !== false;
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const resolved = guard.assertCanRead(relPosixPath);
        const { backend } = await resolveBackend(loaded.config, guard);
        if (!(await backend.exists(resolved.relPosixPath))) {
          return { status: 404, body: { error: `笔记不存在: ${resolved.relPosixPath}` } };
        }

        let promotedToVerified = false;
        if (markReviewed && guard.isWritableRelPath(resolved.relPosixPath)) {
          const raw = await backend.readNote(resolved.relPosixPath);
          const parsed = parseMarkdownNote(raw);
          const draftsTop = loaded.config.vault.dirs.devNotes.split("/")[0] || "40_AI_Drafts";
          const isDraftCard =
            parsed.frontmatter.status === "draft" ||
            (resolved.relPosixPath.startsWith(`${draftsTop}/`) &&
              parsed.frontmatter.status !== "verified");
          if (isDraftCard) {
            parsed.frontmatter.status = "verified";
            const updatedMd = serializeMarkdownNote(parsed.frontmatter, parsed.body);
            guard.assertContentSafeForWrite(updatedMd, { allowProcessNotes: true });
            await backend.writeNote(resolved.relPosixPath, updatedMd);
            promotedToVerified = true;
          }
        }

        const reviewState = readVaultReviewState(loaded.resolvedVaultPath);
        if (markReviewed) {
          let finalMtimeMs = Date.now();
          try {
            finalMtimeMs = Math.max(Date.now(), fs.statSync(resolved.absPath).mtimeMs);
          } catch {
            // keep Date.now()
          }
          reviewState[resolved.relPosixPath] = finalMtimeMs;
        } else {
          delete reviewState[resolved.relPosixPath];
        }
        writeVaultReviewState(loaded.resolvedVaultPath, reviewState);

        const snapshot = await buildOakPanelSnapshot(ctx, { configPath: loaded.configPath, date });
        return {
          status: 200,
          body: {
            ok: true,
            relPosixPath: resolved.relPosixPath,
            reviewed: markReviewed,
            promotedToVerified,
            snapshot,
          },
        };
      }

      case "noteArchiveDiscard": {
        const relPosixPath = typeof payload.relPosixPath === "string" ? payload.relPosixPath.trim() : "";
        if (!relPosixPath) {
          return { status: 400, body: { error: "relPosixPath 不能为空" } };
        }
        const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
        const extractRule = Boolean(payload.extractRule) && reason.length > 0;

        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const resolved = guard.assertCanWrite(relPosixPath);
        const { backend } = await resolveBackend(loaded.config, guard);
        if (!(await backend.exists(resolved.relPosixPath))) {
          return { status: 404, body: { error: `笔记不存在: ${resolved.relPosixPath}` } };
        }

        let title = path.posix.basename(resolved.relPosixPath, ".md");
        let excerpt = "";
        try {
          const raw = await backend.readNote(resolved.relPosixPath);
          const parsed = parseMarkdownNote(raw);
          const h1 = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim();
          title =
            (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) ||
            h1 ||
            title;
          excerpt = parsed.body.replace(/\s+/g, " ").trim().slice(0, 260);
        } catch {
          // ignore
        }

        const deleted = await deleteVaultNote(loaded.config, guard, backend, {
          path: resolved.relPosixPath,
          permanent: false,
        });

        // Clean up review state entry
        const reviewState = readVaultReviewState(loaded.resolvedVaultPath);
        if (resolved.relPosixPath in reviewState) {
          delete reviewState[resolved.relPosixPath];
          writeVaultReviewState(loaded.resolvedVaultPath, reviewState);
        }

        // Mark any pending feedback on this discarded note as applied so it doesn't dangle
        const pendingFbs = await listDocFeedback(loaded.config, guard, backend, {
          status: "pending",
          targetPath: resolved.relPosixPath,
        });
        for (const fb of pendingFbs) {
          await updateDocFeedback(loaded.config, guard, backend, {
            id: fb.id,
            status: "applied",
            resolution: `目标文档已判定没必要并移入归档（${deleted.archivedToRelPosixPath ?? "90_Archive/Deleted"}）`,
          });
        }

        let dispatched:
          | { scheduled: boolean; scheduleId?: string; sessionId?: string; reusedSession?: boolean; error?: string }
          | undefined;
        if (extractRule) {
          const prompt = `${OAK_DISPATCH_MARKER} 用户在审阅知识库时判定文档《${title}》（原路径：\`${resolved.relPosixPath}\`，内容摘要：「${excerpt}」）**没有必要沉淀**并已移入归档，原因：「${reason}」。请先调用 oak_conventions（action="list"）查看已有规范避免重复，再基于用户给出的原因抽象提炼一条**脱离单篇具体文件名的通用建档过滤边界规则**（明确以后哪些类型的琐碎/重复/低价值内容不要单独建文档或卡片），调用 oak_conventions（action="add", category="ban" 或 "content", rule=..., source="discard:${resolved.relPosixPath}", reason="提炼自归档放弃文档《${title}》：${reason}"）存入「候选规范」供用户确认启用。`;
          dispatched = await dispatchOneShotAgentTask(
            ctx,
            `提炼不建档边界规范：${title}`,
            prompt,
            {
              currentSessionId: typeof payload.currentSessionId === "string" ? payload.currentSessionId : undefined,
              targetCwd: typeof payload.targetCwd === "string" ? payload.targetCwd : undefined,
              resolvedVaultPath: loaded.resolvedVaultPath,
              configPath: loaded.configPath,
            }
          );
        }

        const snapshot = await buildOakPanelSnapshot(ctx, { configPath: loaded.configPath, date });
        return {
          status: 200,
          body: {
            ok: true,
            deletedRelPosixPath: deleted.deletedRelPosixPath,
            archivedRelPosixPath: deleted.archivedToRelPosixPath,
            snapshot,
            ...(dispatched ? { dispatched } : {}),
          },
        };
      }

      case "noteInvestigateInWorkspace": {
        const relPosixPath = typeof payload.relPosixPath === "string" ? payload.relPosixPath.trim() : "";
        const workspaceCwd = typeof payload.workspaceCwd === "string" ? payload.workspaceCwd.trim() : "";
        const question = typeof payload.question === "string" ? payload.question.trim() : "";
        const alsoRecordFeedback = payload.alsoRecordFeedback !== false;
        if (!relPosixPath) {
          return { status: 400, body: { error: "relPosixPath 不能为空" } };
        }
        if (!workspaceCwd) {
          return { status: 400, body: { error: "请先选择要排查的目标项目工作区" } };
        }
        if (!question) {
          return { status: 400, body: { error: "请填写需要排查的疑点说明" } };
        }

        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const resolved = guard.assertCanRead(relPosixPath);
        const { backend } = await resolveBackend(loaded.config, guard);
        const content = await backend.readNote(resolved.relPosixPath);
        if (content === null) {
          return { status: 404, body: { error: `笔记不存在: ${resolved.relPosixPath}` } };
        }
        const parsed = parseMarkdownNote(content);
        const h1 = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim();
        const title =
          (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) ||
          h1 ||
          path.posix.basename(resolved.relPosixPath, ".md");
        const excerpt = parsed.body.replace(/\s+/g, " ").trim().slice(0, 1000);

        let feedbackList: OakDocFeedbackItem[] | undefined;
        let feedbackId: string | undefined;
        if (alsoRecordFeedback) {
          const added = await addDocFeedback(loaded.config, guard, backend, {
            targetPath: resolved.relPosixPath,
            scope: "content",
            comment: `[待项目排查] ${question}`,
            promoteToSpec: false,
          });
          feedbackList = added.all;
          feedbackId = added.item.id;
        }

        const fbHint = feedbackId
          ? `修正文档后请调用 oak_feedback（action="mark_applied", id="${feedbackId}"）将对应待改批注闭环。`
          : "";
        const prompt = `${OAK_DISPATCH_MARKER} 用户在审阅 Obsidian 文档《${title}》（路径：\`${resolved.relPosixPath}\`）时发现疑似问题，需要在当前项目工作区（\`${workspaceCwd}\`）中核查定位：\n\n【用户疑点】\n${question}\n\n【文档正文摘要】\n${excerpt}\n\n【执行要求】\n1. 先调用 oak_note_read 读取 \`${resolved.relPosixPath}\` 的完整内容；\n2. 在当前项目工作区中对照真实源码、配置、实验记录或论文原文进行核查定位，不要猜测；\n3. 给出明确的核查结论（事实依据 + 文件路径/行号或论文依据）；\n4. 如确认文档有误或遗漏，先调用 oak_conventions 读取编写规范，再用 oak_note_update 修正该文档。${fbHint}`;

        const dispatched = await dispatchOneShotAgentTask(
          ctx,
          `项目排查：${title}`,
          prompt,
          { targetCwd: workspaceCwd, resolvedVaultPath: loaded.resolvedVaultPath, reuseSession: false }
        );
        if (!dispatched.scheduled) {
          return { status: 503, body: { error: dispatched.error ?? "无法在目标项目中创建排查会话" } };
        }

        return {
          status: 200,
          body: {
            ok: true,
            dispatched,
            ...(feedbackList ? { feedback: feedbackList } : {}),
            ...(feedbackId ? { feedbackId } : {}),
          },
        };
      }

      case "noteSearch": {
        const query = typeof payload.query === "string" ? payload.query : "";
        const folder = typeof payload.folder === "string" ? payload.folder : undefined;
        const limit =
          typeof payload.limit === "number" && Number.isFinite(payload.limit) ? payload.limit : 200;
        const loaded = loadOrBootstrapConfig(configPath);
        if (!fs.existsSync(loaded.resolvedVaultPath)) {
          return { status: 200, body: { ok: true, totalMatched: 0, notes: [] } };
        }
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const res = await searchReviewableVaultNotes(
          loaded.config,
          guard,
          backend,
          loaded.resolvedVaultPath,
          { query, folder, limit }
        );
        return { status: 200, body: { ok: true, ...res } };
      }

      case "noteSaveContent": {
        const relPosixPath = typeof payload.relPosixPath === "string" ? payload.relPosixPath.trim() : "";
        const content = typeof payload.content === "string" ? payload.content : "";
        if (!relPosixPath) {
          return { status: 400, body: { error: "relPosixPath 不能为空" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const resolved = guard.assertCanWrite(relPosixPath);
        const dailyPrefix = `${loaded.config.vault.dirs.dailyLogs.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")}/`;
        const isProcessDoc =
          resolved.relPosixPath.startsWith(dailyPrefix) ||
          isCollaborationLedgerPath(loaded.config, resolved.relPosixPath);
        guard.assertContentSafeForWrite(content, { allowProcessNotes: isProcessDoc });
        const { backend } = await resolveBackend(loaded.config, guard);
        await backend.writeNote(resolved.relPosixPath, content);
        const snapshot = await buildOakPanelSnapshot(ctx, { configPath: loaded.configPath, date });
        return { status: 200, body: { ok: true, relPosixPath: resolved.relPosixPath, snapshot } };
      }

      case "questionAdd": {
        const question = typeof payload.question === "string" ? payload.question : "";
        const context = typeof payload.context === "string" ? payload.context : undefined;
        const relatedPath = typeof payload.relatedPath === "string" ? payload.relatedPath : undefined;
        const source: QuestionSource = payload.source === "ai" ? "ai" : "user";
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const res = await addQuestion(loaded.config, guard, backend, {
          question,
          context,
          relatedPath,
          source,
        });
        const dailyTodo =
          Boolean(payload.syncDailyTodo)
            ? await appendQuestionTodoToDaily(loaded.config, guard, backend, res.item, date)
            : undefined;
        return {
          status: 200,
          body: {
            ok: true,
            item: res.item,
            deduplicated: res.deduplicated,
            questions: res.all,
            ...(dailyTodo ? { dailyTodo } : {}),
          },
        };
      }

      case "questionUpdate": {
        const id = typeof payload.id === "string" ? payload.id.trim() : "";
        if (!id) {
          return { status: 400, body: { error: "id 不能为空" } };
        }
        const reply = typeof payload.reply === "string" ? payload.reply : undefined;
        const status =
          payload.status === "open" ||
          payload.status === "discussing" ||
          payload.status === "decided" ||
          payload.status === "done" ||
          payload.status === "dropped" ||
          payload.status === "resolved"
            ? (payload.status as QuestionStatus)
            : undefined;
        const question = typeof payload.question === "string" ? payload.question : undefined;
        const context = typeof payload.context === "string" ? payload.context : undefined;
        const conclusion = typeof payload.conclusion === "string" ? payload.conclusion : undefined;
        const evidence = typeof payload.evidence === "string" ? payload.evidence : undefined;
        const followupHandled =
          typeof payload.followupHandled === "boolean" ? payload.followupHandled : undefined;
        const actionItems = Array.isArray(payload.actionItems)
          ? payload.actionItems.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          : undefined;

        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const res = await updateQuestion(loaded.config, guard, backend, {
          id,
          reply,
          status,
          question,
          context,
          conclusion,
          evidence,
          followupHandled,
        });

        const dailySync =
          isQuestionClosedStatus(res.item.status) || res.item.status === "decided" || res.item.followupHandled
            ? await syncQuestionCompletionToDaily(loaded.config, guard, backend, res.item, {
                todayDate: date,
                actionItems,
              })
            : undefined;

        let dispatched:
          | { scheduled: boolean; scheduleId?: string; sessionId?: string; reusedSession?: boolean; error?: string }
          | undefined;
        if (Boolean(payload.dispatchNow) && isQuestionDecidedPending(res.item)) {
          const relHint = res.item.relatedPath ? `（关联文档：\`${res.item.relatedPath}\`）` : "";
          const prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，调用 oak_questions（action="list", status="unhandled_resolved"）读取用户刚刚回复拍板的全部待落地决策（重点包含 [${res.item.id}]「${res.item.question}」${relHint} -> 用户决策：「${res.item.reply}」），按决策同步更新关联文档与今日工作日记，最后逐条调用 oak_questions（action="mark_handled"）标记闭环。`;
          dispatched = await dispatchOneShotAgentTask(
            ctx,
            `落地用户决策：${res.item.id}`,
            prompt,
            {
              currentSessionId: typeof payload.currentSessionId === "string" ? payload.currentSessionId : undefined,
              targetCwd: typeof payload.targetCwd === "string" ? payload.targetCwd : undefined,
              resolvedVaultPath: loaded.resolvedVaultPath,
              configPath: loaded.configPath,
            }
          );
        }

        return {
          status: 200,
          body: {
            ok: true,
            item: res.item,
            questions: res.all,
            ...(dailySync ? { dailySync } : {}),
            ...(dispatched ? { dispatched } : {}),
          },
        };
      }

      case "questionRemove": {
        const id = typeof payload.id === "string" ? payload.id.trim() : "";
        if (!id) {
          return { status: 400, body: { error: "id 不能为空" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const questions = await removeQuestion(loaded.config, guard, backend, id);
        return { status: 200, body: { ok: true, questions } };
      }

      case "questionArchive": {
        const olderThanDays =
          typeof payload.olderThanDays === "number" && Number.isFinite(payload.olderThanDays)
            ? payload.olderThanDays
            : 14;
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const archived = await archiveOldQuestions(loaded.config, guard, backend, { olderThanDays });
        const questions = await listQuestions(loaded.config, guard, backend);
        return {
          status: 200,
          body: {
            ok: true,
            archivedCount: archived.archivedCount,
            archivePaths: archived.archivePaths,
            questions,
          },
        };
      }

      case "feedbackAdd": {
        const targetPath = typeof payload.targetPath === "string" ? payload.targetPath.trim() : "";
        const comment = typeof payload.comment === "string" ? payload.comment : "";
        const scope: FeedbackScope =
          payload.scope === "tone" || payload.scope === "format" || payload.scope === "content"
            ? payload.scope
            : "general";
        const promoteToSpec = Boolean(payload.promoteToSpec);
        const customRule = typeof payload.customRule === "string" ? payload.customRule.trim() : "";
        const runNow = Boolean(payload.runNow);

        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const added = await addDocFeedback(loaded.config, guard, backend, {
          targetPath,
          scope,
          comment,
          promoteToSpec,
        });

        let conventions = await listWritingConventions(loaded.config, guard, backend);
        if (customRule) {
          const cat: WritingConventionCategory =
            scope === "tone" || scope === "format" || scope === "content" ? scope : "tone";
          const specRes = await addWritingConvention(loaded.config, guard, backend, {
            category: cat,
            rule: customRule,
            status: "active",
            source: `feedback:${added.item.id}`,
          });
          conventions = specRes.all;
        }

        let dispatched:
          | { scheduled: boolean; scheduleId?: string; sessionId?: string; reusedSession?: boolean; error?: string }
          | undefined;
        if (runNow) {
          const specHint =
            added.item.promoteToSpec && !customRule
              ? `；并从本条修改意见中抽象提炼一条脱离单篇具体段落/名词的通用写作规则（切勿照搬单篇批注原文），调用 oak_conventions（action="add", source="feedback:${added.item.id}", reason="提炼自对《${added.item.targetTitle || added.item.targetPath}》的修改批注"）存入候选规范供用户审核确认`
              : "";
          const prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，立即处理文章批注 ${added.item.id}（目标文档：\`${added.item.targetPath}\`，维度：${added.item.scope}，修改建议：${added.item.comment}，提炼候选规范：${added.item.promoteToSpec ? "是" : "否"}）：先调用 oak_conventions 读取已生效的长期编写规范，再用 oak_note_read 读取全文并按建议修改落盘${specHint}；最后调用 oak_feedback mark_applied 标记 ${added.item.id} 已完成。`;
          dispatched = await dispatchOneShotAgentTask(
            ctx,
            `按批注改稿：${added.item.targetTitle || added.item.targetPath}`,
            prompt,
            {
              currentSessionId: typeof payload.currentSessionId === "string" ? payload.currentSessionId : undefined,
              targetCwd: typeof payload.targetCwd === "string" ? payload.targetCwd : undefined,
              resolvedVaultPath: loaded.resolvedVaultPath,
              configPath: loaded.configPath,
            }
          );
        }

        return {
          status: 200,
          body: {
            ok: true,
            item: added.item,
            feedback: added.all,
            conventions,
            ...(dispatched ? { dispatched } : {}),
          },
        };
      }

      case "feedbackExtractSpec": {
        const id = typeof payload.id === "string" ? payload.id.trim() : "";
        if (!id) {
          return { status: 400, body: { error: "id 不能为空" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const updated = await updateDocFeedback(loaded.config, guard, backend, {
          id,
          promoteToSpec: true,
        });
        const item = updated.item;
        const prompt = `${OAK_DISPATCH_MARKER} 请根据用户在文档《${item.targetTitle || item.targetPath}》（路径：\`${item.targetPath}\`，维度：${item.scope}）中提出的修改意见：「${item.comment}」，先调用 oak_conventions（action="list"）检查是否已有同类规则，必要时调用 oak_note_read 了解上下文，理解用户背后的通用写作偏好并抽象提炼为一句**脱离单篇具体段落号或业务细节、可跨文档复用的通用写作规则**（严禁直接照搬原话，也不要将纯单篇事实纠错强行泛化），然后调用 oak_conventions（action="add", category=..., rule=..., source="feedback:${item.id}", reason="提炼自《${item.targetTitle || item.targetPath}》批注 ${item.id}"）存入候选规范供用户审核确认。`;
        const dispatched = await dispatchOneShotAgentTask(
          ctx,
          `提炼候选编写规范：${item.id}`,
          prompt,
          {
            currentSessionId: typeof payload.currentSessionId === "string" ? payload.currentSessionId : undefined,
            targetCwd: typeof payload.targetCwd === "string" ? payload.targetCwd : undefined,
            resolvedVaultPath: loaded.resolvedVaultPath,
            configPath: loaded.configPath,
          }
        );
        if (!dispatched.scheduled) {
          return { status: 503, body: { error: dispatched.error ?? "无法创建后台规范提炼会话" } };
        }
        return { status: 200, body: { ok: true, item, feedback: updated.all, dispatched } };
      }

      case "feedbackUpdate": {
        const id = typeof payload.id === "string" ? payload.id.trim() : "";
        if (!id) {
          return { status: 400, body: { error: "id 不能为空" } };
        }
        const status =
          payload.status === "pending" || payload.status === "applied"
            ? (payload.status as FeedbackStatus)
            : undefined;
        const resolution = typeof payload.resolution === "string" ? payload.resolution : undefined;
        const promoteToSpec =
          typeof payload.promoteToSpec === "boolean" ? payload.promoteToSpec : undefined;
        const comment = typeof payload.comment === "string" ? payload.comment : undefined;

        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const res = await updateDocFeedback(loaded.config, guard, backend, {
          id,
          status,
          resolution,
          promoteToSpec,
          comment,
        });
        return { status: 200, body: { ok: true, item: res.item, feedback: res.all } };
      }

      case "feedbackRemove": {
        const id = typeof payload.id === "string" ? payload.id.trim() : "";
        if (!id) {
          return { status: 400, body: { error: "id 不能为空" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const feedback = await removeDocFeedback(loaded.config, guard, backend, id);
        return { status: 200, body: { ok: true, feedback } };
      }

      case "conventionAdd": {
        const category: WritingConventionCategory =
          payload.category === "format" || payload.category === "content" || payload.category === "ban"
            ? payload.category
            : "tone";
        const status: WritingConventionStatus =
          payload.status === "candidate" ? "candidate" : "active";
        const rule = typeof payload.rule === "string" ? payload.rule : "";
        const source = typeof payload.source === "string" ? payload.source : "manual";
        const reason = typeof payload.reason === "string" ? payload.reason : undefined;
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const res = await addWritingConvention(loaded.config, guard, backend, {
          category,
          status,
          rule,
          source,
          reason,
        });
        return {
          status: 200,
          body: { ok: true, item: res.item, deduplicated: res.deduplicated, conventions: res.all },
        };
      }

      case "conventionUpdate": {
        const id = typeof payload.id === "string" ? payload.id.trim() : "";
        if (!id) {
          return { status: 400, body: { error: "id 不能为空" } };
        }
        const category =
          payload.category === "tone" ||
          payload.category === "format" ||
          payload.category === "content" ||
          payload.category === "ban"
            ? (payload.category as WritingConventionCategory)
            : undefined;
        const status =
          payload.status === "active" || payload.status === "candidate"
            ? (payload.status as WritingConventionStatus)
            : undefined;
        const rule = typeof payload.rule === "string" ? payload.rule : undefined;
        const reason = typeof payload.reason === "string" ? payload.reason : undefined;
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const res = await updateWritingConvention(loaded.config, guard, backend, {
          id,
          category,
          status,
          rule,
          reason,
        });
        return { status: 200, body: { ok: true, item: res.item, conventions: res.all } };
      }

      case "conventionRemove": {
        const id = typeof payload.id === "string" ? payload.id.trim() : "";
        if (!id) {
          return { status: 400, body: { error: "id 不能为空" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const conventions = await removeWritingConvention(loaded.config, guard, backend, id);
        return { status: 200, body: { ok: true, conventions } };
      }

      case "dispatchCollaboration": {
        const mode =
          payload.mode === "feedback" || payload.mode === "questions" ? payload.mode : "all";
        const feedbackId = typeof payload.feedbackId === "string" ? payload.feedbackId.trim() : "";

        let title = "处理工作台决策与文章修改意见";
        let prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，立即读取并处理工作台中所有待处理的文章批注（oak_feedback status=pending）与用户已回复待落地的决策问题（oak_questions status=unhandled_resolved），遵循已生效《文档编写规范》完成改稿，对标记 promoteToSpec 的意见抽象提炼脱离上下文的通用规则写入候选规范（oak_conventions add，禁止照搬原话），并分别标记 mark_applied / mark_handled。`;

        if (feedbackId) {
          title = `处理文章批注 ${feedbackId}`;
          prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，读取并处理文章批注 ${feedbackId}（调用 oak_feedback list 查看详情），按用户建议与已生效《文档编写规范》修改对应文档落盘；若需沉淀规范，请抽象提炼脱离具体文章细节的通用规则调用 oak_conventions add 存入候选规范（禁止照搬原话），完成后调用 oak_feedback mark_applied。`;
        } else if (mode === "questions") {
          title = "落地工作台已回复决策";
          prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，调用 oak_questions（action="list", status="unhandled_resolved"）读取用户刚刚回复拍板的全部问题，将决策同步更新到关联文档和今日工作日记，最后逐条调用 oak_questions（action="mark_handled"）标记闭环。`;
        } else if (mode === "feedback") {
          title = "批量处理待改文章批注";
          prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，调用 oak_feedback（action="list", status="pending"）读取全部待改文章批注，逐篇读取并按建议修改落盘；对勾选了 promoteToSpec 的意见抽象提炼脱离单篇上下文的通用规则写入候选规范（oak_conventions add，禁止照搬原话），完成后逐条调用 oak_feedback（action="mark_applied"）。`;
        }

        const loadedForDispatch = (() => {
          try {
            return loadOrBootstrapConfig(configPath);
          } catch {
            return undefined;
          }
        })();
        const dispatched = await dispatchOneShotAgentTask(ctx, title, prompt, {
          currentSessionId: typeof payload.currentSessionId === "string" ? payload.currentSessionId : undefined,
          targetCwd: typeof payload.targetCwd === "string" ? payload.targetCwd : undefined,
          resolvedVaultPath: loadedForDispatch?.resolvedVaultPath,
          configPath: loadedForDispatch?.configPath ?? configPath,
        });
        if (!dispatched.scheduled) {
          return { status: 503, body: { error: dispatched.error ?? "无法创建后台处理会话" } };
        }
        return { status: 200, body: { ok: true, dispatched } };
      }

      case "scheduleConfigure": {
        const scheduleSvc = ctx?.get?.("schedule") ?? ctx?.schedule;
        if (!scheduleSvc || typeof scheduleSvc.catalog !== "function") {
          return { status: 503, body: { error: "当前 DSH 宿主未挂载 schedule 定时任务服务" } };
        }
        const active = payload.active !== undefined ? Boolean(payload.active) : true;
        const hhmm = normalizeTimeHHmm(typeof payload.time === "string" ? payload.time : undefined);
        const timeZone =
          typeof payload.timeZone === "string" && payload.timeZone.trim()
            ? payload.timeZone.trim()
            : defaultSystemTimeZone();
        const timing = {
          kind: "daily" as const,
          daily: {
            time: `${hhmm}:00`,
            time_zone: timeZone,
          },
        };

        const loaded = loadOrBootstrapConfig(configPath);
        const prevPluginState = readNightlyPluginState(loaded.configPath);
        const sessionPolicy: OakNightlySessionPolicy =
          payload.sessionPolicy === "new" ||
          payload.sessionPolicy === "reuse" ||
          payload.sessionPolicy === "weekly"
            ? (payload.sessionPolicy as OakNightlySessionPolicy)
            : payload.targetKind === "session"
              ? "reuse"
              : prevPluginState.sessionPolicy ?? "new";
        const weeklyReportEnabled =
          payload.weeklyReportEnabled !== undefined
            ? Boolean(payload.weeklyReportEnabled)
            : Boolean(prevPluginState.weeklyReportEnabled);
        const promptText = buildNightlySchedulePrompt(weeklyReportEnabled);

        const entries: Array<Record<string, any>> = await scheduleSvc.catalog();
        const existing = entries.find(isOakNightlyEntry);
        const switchingToWeekly = sessionPolicy === "weekly" && prevPluginState.sessionPolicy !== "weekly";
        const target = await buildScheduleTargetFromPayload(
          ctx,
          payload,
          listHostWorkspaces(ctx),
          loaded.resolvedVaultPath,
          existing?.target,
          sessionPolicy,
          switchingToWeekly
        );

        const currentIsoWeek = getIsoWeekKey(new Date(), timeZone);
        const shouldPersistPolicyState =
          payload.sessionPolicy !== undefined ||
          payload.weeklyReportEnabled !== undefined ||
          fs.existsSync(getNightlyStatePath(loaded.configPath));
        if (shouldPersistPolicyState) {
          writeNightlyPluginState(loaded.configPath, {
            sessionPolicy,
            weeklyReportEnabled,
            ...(sessionPolicy === "weekly" ? { weeklySessionIsoWeek: currentIsoWeek } : {}),
          });
        }

        if (!existing) {
          const created = await scheduleSvc.create({
            title: NIGHTLY_SCHEDULE_TITLE,
            prompt: promptText,
            timing,
            target,
          });
          if (!active && created?.id) {
            await scheduleSvc.edit({
              id: created.id,
              action: "update",
              patch: { active: false },
            });
          }
        } else {
          await scheduleSvc.edit({
            id: existing.id,
            action: "update",
            patch: {
              title: NIGHTLY_SCHEDULE_TITLE,
              prompt: promptText,
              timing,
              target,
              active,
            },
          });
        }

        const workspaces = listHostWorkspaces(ctx);
        const nightlySchedule = await inspectNightlySchedule(ctx, workspaces, loaded.configPath);
        const nightlyReview = buildNightlyReviewState(
          nightlySchedule,
          readNightlyPluginState(loaded.configPath),
          nightlySchedule.lastError
        );
        return { status: 200, body: { ok: true, nightlySchedule, nightlyReview, workspaces } };
      }

      case "scheduleRunNow": {
        const scheduleSvc = ctx?.get?.("schedule") ?? ctx?.schedule;
        if (!scheduleSvc || typeof scheduleSvc.catalog !== "function" || typeof scheduleSvc.run !== "function") {
          return { status: 503, body: { error: "当前 DSH 宿主未挂载 schedule 定时任务服务" } };
        }
        const loaded = loadOrBootstrapConfig(configPath);
        await rotateWeeklyNightlySessionIfNeeded(ctx, loaded.configPath);
        const prevPluginState = readNightlyPluginState(loaded.configPath);
        const sessionPolicy: OakNightlySessionPolicy =
          payload.sessionPolicy === "new" ||
          payload.sessionPolicy === "reuse" ||
          payload.sessionPolicy === "weekly"
            ? (payload.sessionPolicy as OakNightlySessionPolicy)
            : prevPluginState.sessionPolicy ?? "new";
        const weeklyReportEnabled =
          payload.weeklyReportEnabled !== undefined
            ? Boolean(payload.weeklyReportEnabled)
            : Boolean(prevPluginState.weeklyReportEnabled);
        const promptText = buildNightlySchedulePrompt(weeklyReportEnabled);

        const entries: Array<Record<string, any>> = await scheduleSvc.catalog();
        let target = entries.find(isOakNightlyEntry);

        if (!target) {
          const hhmm = normalizeTimeHHmm(typeof payload.time === "string" ? payload.time : "03:30");
          const timeZone =
            typeof payload.timeZone === "string" && payload.timeZone.trim()
              ? payload.timeZone.trim()
              : defaultSystemTimeZone();
          const scheduleTarget = await buildScheduleTargetFromPayload(
            ctx,
            payload,
            listHostWorkspaces(ctx),
            loaded.resolvedVaultPath,
            undefined,
            sessionPolicy
          );
          if (
            payload.sessionPolicy !== undefined ||
            payload.weeklyReportEnabled !== undefined ||
            fs.existsSync(getNightlyStatePath(loaded.configPath))
          ) {
            writeNightlyPluginState(loaded.configPath, {
              sessionPolicy,
              weeklyReportEnabled,
              ...(sessionPolicy === "weekly" ? { weeklySessionIsoWeek: getIsoWeekKey(new Date(), timeZone) } : {}),
            });
          }
          const created = await scheduleSvc.create({
            title: NIGHTLY_SCHEDULE_TITLE,
            prompt: promptText,
            timing: {
              kind: "daily",
              daily: { time: `${hhmm}:00`, time_zone: timeZone },
            },
            target: scheduleTarget,
          });
          await scheduleSvc.edit({
            id: created.id,
            action: "update",
            patch: { active: false },
          });
          target = created;
        } else if (
          target.target?.kind === "new" &&
          !target.target?.create?.cwd &&
          typeof scheduleSvc.edit === "function"
        ) {
          // Upgrade legacy ungrouped nightly schedule to auto-detected Obsidian workspace
          const scheduleTarget = await buildScheduleTargetFromPayload(
            ctx,
            payload,
            listHostWorkspaces(ctx),
            loaded.resolvedVaultPath,
            target.target,
            sessionPolicy
          );
          if ((scheduleTarget as any)?.create?.cwd || (scheduleTarget as any)?.sessionId) {
            await scheduleSvc.edit({
              id: target.id,
              action: "update",
              patch: { target: scheduleTarget, prompt: promptText },
            });
          }
        }

        const runResult = await scheduleSvc.run({ id: target!.id });
        const workspaces = listHostWorkspaces(ctx);
        const nightlySchedule = await inspectNightlySchedule(ctx, workspaces, loaded.configPath);
        const nightlyReview = buildNightlyReviewState(
          nightlySchedule,
          readNightlyPluginState(loaded.configPath),
          nightlySchedule.lastError
        );
        return { status: 200, body: { ok: true, runResult, nightlySchedule, nightlyReview, workspaces } };
      }

      default:
        return { status: 400, body: { error: `未知面板操作: ${action}` } };
    }
  } catch (err) {
    return {
      status: 500,
      body: {
        error: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

export function createOakFetchHandler(ctx: any): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const jsonResponse = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });

    try {
      const method = request.method.toUpperCase();
      const url = new URL(request.url, "http://127.0.0.1");
      if (method === "GET") {
        const action = url.searchParams.get("action") || "status";
        const rejected = rejectUntrustedPanelRequest(method, (name) => request.headers.get(name), action);
        if (rejected) return jsonResponse(rejected.status, { error: rejected.error });
        const payload: Record<string, unknown> = {};
        for (const [k, v] of url.searchParams.entries()) {
          payload[k] = v;
        }
        const res = await dispatchOakPanelAction(ctx, action, sanitizePanelPayload(payload));
        return jsonResponse(res.status, res.body);
      }

      if (method === "POST") {
        const rejected = rejectUntrustedPanelRequest(method, (name) => request.headers.get(name), undefined);
        if (rejected) return jsonResponse(rejected.status, { error: rejected.error });
        const text = await request.text();
        const parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
        const action = typeof parsed.action === "string" && parsed.action ? parsed.action : "status";
        const res = await dispatchOakPanelAction(ctx, action, sanitizePanelPayload(parsed));
        return jsonResponse(res.status, res.body);
      }

      return jsonResponse(405, { error: `Method not allowed: ${method}` });
    } catch (err) {
      return jsonResponse(500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

export function createOakHttpHandler(
  ctx: any
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": String(Buffer.byteLength(json)),
    });
    res.end(json);
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = (req.method || "GET").toUpperCase();
      const url = new URL(req.url || OAK_API_PATH, "http://127.0.0.1");
      const getHeader = (name: string) => {
        const value = req.headers[name.toLowerCase()];
        return Array.isArray(value) ? value[0] : value;
      };
      if (method === "GET") {
        const action = url.searchParams.get("action") || "status";
        const rejected = rejectUntrustedPanelRequest(method, getHeader, action);
        if (rejected) {
          sendJson(res, rejected.status, { error: rejected.error });
          return;
        }
        const payload: Record<string, unknown> = {};
        for (const [k, v] of url.searchParams.entries()) {
          payload[k] = v;
        }
        const out = await dispatchOakPanelAction(ctx, action, sanitizePanelPayload(payload));
        sendJson(res, out.status, out.body);
        return;
      }

      if (method === "POST") {
        const rejected = rejectUntrustedPanelRequest(method, getHeader, undefined);
        if (rejected) {
          sendJson(res, rejected.status, { error: rejected.error });
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
        const action = typeof parsed.action === "string" && parsed.action ? parsed.action : "status";
        const out = await dispatchOakPanelAction(ctx, action, sanitizePanelPayload(parsed));
        sendJson(res, out.status, out.body);
        return;
      }

      sendJson(res, 405, { error: `Method not allowed: ${method}` });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

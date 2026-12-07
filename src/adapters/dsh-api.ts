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
  inspectDailyNote,
  removeDailyTodo,
  toggleDailyTodo,
  updateDailyMeta,
  type DailyNoteSnapshot,
} from "../core/daily.js";
import { formatLocalDate, parseMarkdownNote, serializeMarkdownNote } from "../core/markdown.js";
import { listVaultNotes } from "../core/notes.js";
import {
  addDocFeedback,
  addQuestion,
  addWritingConvention,
  DEFAULT_WRITING_CONVENTIONS,
  getLedgerRelPaths,
  isCollaborationLedgerPath,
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
} from "../core/collaboration.js";
import {
  loadOrBootstrapConfig,
  scaffoldVaultDirectories,
  type ScaffoldVaultResult,
} from "../core/vault.js";
import { VaultSecurityGuard } from "../security/guard.js";

export const OAK_API_PATH = "/api/obsidian-agent-kit";

export const NIGHTLY_SCHEDULE_MARKER = "[OAK-NIGHTLY-REVIEW]";
export const NIGHTLY_SCHEDULE_TITLE = "每日工作会话复盘与今日待办生成";
export const NIGHTLY_SCHEDULE_PROMPT = `${NIGHTLY_SCHEDULE_MARKER} 请加载 skill "nightly-review" 执行每日凌晨复盘：读取长期编写规范、处理用户已回复的决策与待改文章批注，调用 oak_sessions_digest 汇总昨日全部会话，沉淀知识卡片、待用户拍板的问题及新发现的写作习惯，收尾昨日工作日记并预生成今日晨间日记（严守终态直述原则）。`;

export const OAK_DISPATCH_MARKER = "[OAK-DISPATCH]";

export interface OakReviewableNoteItem {
  relPosixPath: string;
  title: string;
  folder: string;
  writable: boolean;
  mtimeMs: number;
  obsidianUri: string;
}

export interface OakCollaborationSnapshot {
  questions: OakQuestionItem[];
  feedback: OakDocFeedbackItem[];
  conventions: OakWritingConvention[];
  reviewableNotes: OakReviewableNoteItem[];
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

export interface OakNightlyScheduleState {
  available: boolean;
  configured: boolean;
  id?: string;
  title?: string;
  status?: "active" | "paused" | "ended";
  time: string;
  timeZone: string;
  scheduledAt?: string;
  lastDeliveredAt?: string;
  lastTargetSessionId?: string;
  executionActive?: boolean;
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
  activeBackend?: BackendKind;
  backends: BackendStatus[];
  vaultStats: OakVaultStats;
  daily: DailyNoteSnapshot;
  nightlySchedule: OakNightlyScheduleState;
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

function isOakNightlyEntry(entry: Record<string, any>): boolean {
  const prompt = typeof entry.prompt === "string" ? entry.prompt : "";
  const title = typeof entry.title === "string" ? entry.title : "";
  return (
    prompt.includes(NIGHTLY_SCHEDULE_MARKER) ||
    prompt.includes("oak_sessions_digest") ||
    title === NIGHTLY_SCHEDULE_TITLE
  );
}

async function inspectNightlySchedule(ctx: any): Promise<OakNightlyScheduleState> {
  const fallbackTz = defaultSystemTimeZone();
  const scheduleSvc = ctx?.get?.("schedule") ?? ctx?.schedule;
  if (!scheduleSvc || typeof scheduleSvc.catalog !== "function") {
    return {
      available: false,
      configured: false,
      time: "03:30",
      timeZone: fallbackTz,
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
    };
  }

  const { time, timeZone } = extractEntryTimeAndZone(matched);
  return {
    available: true,
    configured: true,
    id: String(matched.id),
    title: typeof matched.title === "string" ? matched.title : NIGHTLY_SCHEDULE_TITLE,
    status: matched.status as "active" | "paused" | "ended",
    time,
    timeZone,
    ...(typeof matched.scheduledAt === "string" ? { scheduledAt: matched.scheduledAt } : {}),
    ...(typeof matched.lastDelivery?.deliveredAt === "string"
      ? { lastDeliveredAt: matched.lastDelivery.deliveredAt }
      : {}),
    ...(typeof matched.lastDelivery?.targetSessionId === "string"
      ? { lastTargetSessionId: matched.lastDelivery.targetSessionId }
      : {}),
    ...(matched.executionActive ? { executionActive: true } : {}),
  };
}

async function dispatchOneShotAgentTask(
  ctx: any,
  title: string,
  prompt: string
): Promise<{ scheduled: boolean; scheduleId?: string; sessionId?: string; error?: string }> {
  const scheduleSvc = ctx?.get?.("schedule") ?? ctx?.schedule;
  if (!scheduleSvc || typeof scheduleSvc.create !== "function") {
    return { scheduled: false, error: "当前 DSH 宿主未挂载 schedule 服务，已保存记录供下次会话或凌晨复盘处理" };
  }

  try {
    if (typeof scheduleSvc.catalog === "function" && typeof scheduleSvc.edit === "function") {
      const entries: Array<Record<string, any>> = await scheduleSvc.catalog();
      for (const entry of entries) {
        const p = typeof entry.prompt === "string" ? entry.prompt : "";
        if (p.includes(OAK_DISPATCH_MARKER) && entry.status === "ended" && entry.id) {
          try {
            await scheduleSvc.edit({ id: entry.id, action: "delete" });
          } catch {
            // ignore cleanup error
          }
        }
      }
    }

    const created = await scheduleSvc.create({
      title: title.slice(0, 110),
      prompt,
      timing: { kind: "after", after_seconds: 1 },
      target: { kind: "new_once" },
    });
    return {
      scheduled: true,
      ...(created?.id ? { scheduleId: String(created.id) } : {}),
      ...(created?.target?.sessionId ? { sessionId: String(created.target.sessionId) } : {}),
    };
  } catch (err) {
    return {
      scheduled: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function computeVaultStats(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  vaultAbsPath: string
): Promise<{ stats: OakVaultStats; reviewableNotes: OakReviewableNoteItem[] }> {
  const listed = await listVaultNotes(guard, backend, { limit: 2000 });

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

  const readTitleMeta = (item: { relPosixPath: string; absPath: string }) => {
    let title = path.posix.basename(item.relPosixPath, ".md");
    let domain: string | undefined;
    let status: string | undefined;
    try {
      const raw = fs.readFileSync(item.absPath, "utf8");
      const parsed = parseMarkdownNote(raw);
      const h1 = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim();
      if (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) {
        title = parsed.frontmatter.title.trim();
      } else if (h1) {
        title = h1;
      }
      if (typeof parsed.frontmatter.domain === "string") {
        domain = parsed.frontmatter.domain;
      }
      if (typeof parsed.frontmatter.status === "string") {
        status = parsed.frontmatter.status;
      }
    } catch {
      // ignore read race
    }
    return { title, domain, status };
  };

  const recentNotes: OakRecentNoteSummary[] = candidatePaths.slice(0, 10).map((item) => {
    const meta = readTitleMeta(item);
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

  const reviewableNotes: OakReviewableNoteItem[] = reviewCandidates.slice(0, 80).map((item) => {
    const meta = readTitleMeta(item);
    const folder = item.relPosixPath.split("/")[0] ?? "";
    return {
      relPosixPath: item.relPosixPath,
      title: meta.title,
      folder,
      writable: guard.isWritableRelPath(item.relPosixPath),
      mtimeMs: item.mtimeMs,
      obsidianUri: buildObsidianOpenUri(vaultAbsPath, item.relPosixPath),
    };
  });

  return {
    stats: {
      totalNotes: userNoteCount,
      byDir,
      recentNotes,
    },
    reviewableNotes,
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

  const nightlySchedule = await inspectNightlySchedule(ctx);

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
    conventions: DEFAULT_WRITING_CONVENTIONS.map((c) => ({ ...c, source: "builtin", createdAt: "" })),
    reviewableNotes: [],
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
    collaboration = {
      questions,
      feedback,
      conventions,
      reviewableNotes: statsBundle.reviewableNotes,
      uris: collaboration.uris,
    };
  } else {
    const fallbackDate = options?.date ?? formatLocalDate();
    daily = {
      date: fallbackDate,
      relPosixPath: `${config.vault.dirs.dailyLogs.replace(/\/+$/, "")}/${fallbackDate}.md`,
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
    ...(activeBackend ? { activeBackend } : {}),
    backends,
    vaultStats,
    daily,
    nightlySchedule,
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
  if (!(await backend.exists(normalized))) {
    throw new Error(`未找到草稿笔记: ${normalized}`);
  }
  const raw = await backend.readNote(normalized);
  const parsed = parseMarkdownNote(raw);
  parsed.frontmatter.status = "verified";

  const updatedMd = serializeMarkdownNote(parsed.frontmatter, parsed.body);
  guard.assertContentSafeForWrite(updatedMd, { allowProcessNotes: false });
  await backend.writeNote(normalized, updatedMd);
  return {
    fromRelPosixPath: normalized,
    toRelPosixPath: normalized,
    status: "verified",
  };
}

export async function dispatchOakPanelAction(
  ctx: any,
  action: string,
  payload: Record<string, unknown> = {}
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

      case "dailyToggleTodo": {
        const index = Number(payload.index);
        if (!Number.isInteger(index) || index < 0) {
          return { status: 400, body: { error: "index 必须为非负整数" } };
        }
        const checked = typeof payload.checked === "boolean" ? payload.checked : undefined;
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const daily = await toggleDailyTodo(loaded.config, guard, backend, { date, index, checked });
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
        const daily = await removeDailyTodo(loaded.config, guard, backend, { date, index });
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
        return {
          status: 200,
          body: {
            ok: true,
            relPosixPath: resolved.relPosixPath,
            title,
            content,
            writable: guard.isWritableRelPath(resolved.relPosixPath),
            obsidianUri: buildObsidianOpenUri(loaded.resolvedVaultPath, resolved.relPosixPath),
          },
        };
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
        return { status: 200, body: { ok: true, item: res.item, deduplicated: res.deduplicated, questions: res.all } };
      }

      case "questionUpdate": {
        const id = typeof payload.id === "string" ? payload.id.trim() : "";
        if (!id) {
          return { status: 400, body: { error: "id 不能为空" } };
        }
        const reply = typeof payload.reply === "string" ? payload.reply : undefined;
        const status =
          payload.status === "open" || payload.status === "resolved"
            ? (payload.status as QuestionStatus)
            : undefined;
        const question = typeof payload.question === "string" ? payload.question : undefined;
        const context = typeof payload.context === "string" ? payload.context : undefined;
        const followupHandled =
          typeof payload.followupHandled === "boolean" ? payload.followupHandled : undefined;

        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const res = await updateQuestion(loaded.config, guard, backend, {
          id,
          reply,
          status,
          question,
          context,
          followupHandled,
        });
        return { status: 200, body: { ok: true, item: res.item, questions: res.all } };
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
            source: `feedback:${added.item.id}`,
          });
          conventions = specRes.all;
        }

        let dispatched:
          | { scheduled: boolean; scheduleId?: string; sessionId?: string; error?: string }
          | undefined;
        if (runNow) {
          const prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，立即处理文章批注 ${added.item.id}（目标文档：\`${added.item.targetPath}\`，维度：${added.item.scope}，修改建议：${added.item.comment}，沉淀规范：${added.item.promoteToSpec ? "是" : "否"}）：先调用 oak_conventions 读取长期编写规范，再用 oak_note_read 读取全文并按建议修改落盘；若需沉淀规范且尚未写入则调用 oak_conventions add 补充一条通用规则；最后调用 oak_feedback mark_applied 标记 ${added.item.id} 已完成。`;
          dispatched = await dispatchOneShotAgentTask(
            ctx,
            `按批注改稿：${added.item.targetTitle || added.item.targetPath}`,
            prompt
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
        const rule = typeof payload.rule === "string" ? payload.rule : "";
        const source = typeof payload.source === "string" ? payload.source : "manual";
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const res = await addWritingConvention(loaded.config, guard, backend, {
          category,
          rule,
          source,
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
        const rule = typeof payload.rule === "string" ? payload.rule : undefined;
        const loaded = loadOrBootstrapConfig(configPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const { backend } = await resolveBackend(loaded.config, guard);
        const res = await updateWritingConvention(loaded.config, guard, backend, { id, category, rule });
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
        let prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，立即读取并处理工作台中所有待处理的文章批注（oak_feedback status=pending）与用户已回复待落地的决策问题（oak_questions status=unhandled_resolved），遵循《文档编写规范》完成改稿、沉淀需长期保留的规范，并分别标记 mark_applied / mark_handled。`;

        if (feedbackId) {
          title = `处理文章批注 ${feedbackId}`;
          prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，读取并处理文章批注 ${feedbackId}（调用 oak_feedback list 查看详情），按用户建议与长期《文档编写规范》修改对应文档落盘，如需沉淀规范则调用 oak_conventions add，完成后调用 oak_feedback mark_applied。`;
        } else if (mode === "questions") {
          title = "落地工作台已回复决策";
          prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，调用 oak_questions（action="list", status="unhandled_resolved"）读取用户刚刚回复拍板的全部问题，将决策同步更新到关联文档和今日工作日记，最后逐条调用 oak_questions（action="mark_handled"）标记闭环。`;
        } else if (mode === "feedback") {
          title = "批量处理待改文章批注";
          prompt = `${OAK_DISPATCH_MARKER} 请加载 skill "doc-review"，调用 oak_feedback（action="list", status="pending"）读取全部待改文章批注，逐篇读取并按建议修改落盘，将勾选了 promoteToSpec 的偏好提炼进 oak_conventions，完成后逐条调用 oak_feedback（action="mark_applied"）。`;
        }

        const dispatched = await dispatchOneShotAgentTask(ctx, title, prompt);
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

        const entries: Array<Record<string, any>> = await scheduleSvc.catalog();
        const existing = entries.find(isOakNightlyEntry);

        if (!existing) {
          const created = await scheduleSvc.create({
            title: NIGHTLY_SCHEDULE_TITLE,
            prompt: NIGHTLY_SCHEDULE_PROMPT,
            timing,
            target: { kind: "new" },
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
              prompt: NIGHTLY_SCHEDULE_PROMPT,
              timing,
              target: { kind: "new" },
              active,
            },
          });
        }

        const nightlySchedule = await inspectNightlySchedule(ctx);
        return { status: 200, body: { ok: true, nightlySchedule } };
      }

      case "scheduleRunNow": {
        const scheduleSvc = ctx?.get?.("schedule") ?? ctx?.schedule;
        if (!scheduleSvc || typeof scheduleSvc.catalog !== "function" || typeof scheduleSvc.run !== "function") {
          return { status: 503, body: { error: "当前 DSH 宿主未挂载 schedule 定时任务服务" } };
        }
        const entries: Array<Record<string, any>> = await scheduleSvc.catalog();
        let target = entries.find(isOakNightlyEntry);

        if (!target) {
          const hhmm = normalizeTimeHHmm(typeof payload.time === "string" ? payload.time : "03:30");
          const timeZone =
            typeof payload.timeZone === "string" && payload.timeZone.trim()
              ? payload.timeZone.trim()
              : defaultSystemTimeZone();
          const created = await scheduleSvc.create({
            title: NIGHTLY_SCHEDULE_TITLE,
            prompt: NIGHTLY_SCHEDULE_PROMPT,
            timing: {
              kind: "daily",
              daily: { time: `${hhmm}:00`, time_zone: timeZone },
            },
            target: { kind: "new" },
          });
          await scheduleSvc.edit({
            id: created.id,
            action: "update",
            patch: { active: false },
          });
          target = created;
        }

        const runResult = await scheduleSvc.run({ id: target!.id });
        const nightlySchedule = await inspectNightlySchedule(ctx);
        return { status: 200, body: { ok: true, runResult, nightlySchedule } };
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
        const payload: Record<string, unknown> = {};
        for (const [k, v] of url.searchParams.entries()) {
          payload[k] = v;
        }
        const res = await dispatchOakPanelAction(ctx, action, payload);
        return jsonResponse(res.status, res.body);
      }

      if (method === "POST") {
        const text = await request.text();
        const parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
        const action = typeof parsed.action === "string" && parsed.action ? parsed.action : "status";
        const res = await dispatchOakPanelAction(ctx, action, parsed);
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
      if (method === "GET") {
        const action = url.searchParams.get("action") || "status";
        const payload: Record<string, unknown> = {};
        for (const [k, v] of url.searchParams.entries()) {
          payload[k] = v;
        }
        const out = await dispatchOakPanelAction(ctx, action, payload);
        sendJson(res, out.status, out.body);
        return;
      }

      if (method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
        const action = typeof parsed.action === "string" && parsed.action ? parsed.action : "status";
        const out = await dispatchOakPanelAction(ctx, action, parsed);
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

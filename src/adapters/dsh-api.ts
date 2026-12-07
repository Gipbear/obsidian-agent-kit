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
  loadOrBootstrapConfig,
  scaffoldVaultDirectories,
  type ScaffoldVaultResult,
} from "../core/vault.js";
import { VaultSecurityGuard } from "../security/guard.js";

export const OAK_API_PATH = "/api/obsidian-agent-kit";

export const NIGHTLY_SCHEDULE_MARKER = "[OAK-NIGHTLY-REVIEW]";
export const NIGHTLY_SCHEDULE_TITLE = "每日工作会话复盘与今日待办生成";
export const NIGHTLY_SCHEDULE_PROMPT = `${NIGHTLY_SCHEDULE_MARKER} 请加载 skill "nightly-review" 执行每日凌晨复盘：调用 oak_sessions_digest 汇总昨日全部会话，收尾更新昨日工作日记，并为今天预生成包含昨日完成速览与遗留接力待办的晨间日记草稿（严守终态直述原则，不带过程试错包袱）。`;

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

async function computeVaultStats(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  vaultAbsPath: string
): Promise<OakVaultStats> {
  const listed = await listVaultNotes(guard, backend, { limit: 2000 });

  const normDir = (d: string) => d.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const dirs = {
    inbox: normDir(config.vault.dirs.inbox),
    devNotes: normDir(config.vault.dirs.devNotes),
    workSops: normDir(config.vault.dirs.workSops),
    permanent: normDir(config.vault.dirs.permanent),
    projects: normDir(config.vault.dirs.projects),
    dailyLogs: normDir(config.vault.dirs.dailyLogs),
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

  for (const note of listed.notes) {
    const rel = note.relPosixPath;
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

    if (isKnowledgeOrDraft) {
      const absPath = path.join(vaultAbsPath, ...rel.split("/"));
      try {
        const st = fs.statSync(absPath);
        candidatePaths.push({ relPosixPath: rel, mtimeMs: st.mtimeMs, absPath });
      } catch {
        // ignore stat race
      }
    }
  }

  candidatePaths.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topCandidates = candidatePaths.slice(0, 10);
  const recentNotes: OakRecentNoteSummary[] = [];

  for (const item of topCandidates) {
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
    const folder = item.relPosixPath.split("/")[0] ?? "";
    recentNotes.push({
      relPosixPath: item.relPosixPath,
      title,
      folder,
      ...(domain ? { domain } : {}),
      ...(status ? { status } : {}),
      mtimeMs: item.mtimeMs,
      obsidianUri: buildObsidianOpenUri(vaultAbsPath, item.relPosixPath),
    });
  }

  return {
    totalNotes: listed.totalMatched,
    byDir,
    recentNotes,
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

  if (vaultExists) {
    const resolved = await resolveBackend(config, guard);
    activeBackend = resolved.backend.kind;
    backends = resolved.statuses;
    [vaultStats, daily] = await Promise.all([
      computeVaultStats(config, guard, resolved.backend, resolvedVaultPath),
      inspectDailyNote(config, guard, resolved.backend, options?.date),
    ]);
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

import fs from "node:fs";
import path from "node:path";

export type OakNightlySessionPolicy = "new" | "reuse" | "weekly";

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
  sessionPolicy: OakNightlySessionPolicy;
  weeklyReportEnabled: boolean;
  weeklySessionIsoWeek?: string;
  targetKind?: "new" | "new_once" | "session";
  targetCwd?: string;
  targetSessionId?: string;
  targetWorkspaceId?: string;
  targetWorkspaceTitle?: string;
  executionActive?: boolean;
  lastError?: string;
}

export type OakNightlyReviewStatus = "active" | "paused" | "missing";

/** 面板首页状态条使用的每晚复盘紧凑状态（由 schedule 记录 + 插件状态文件合成） */
export interface OakNightlyReviewState {
  status: OakNightlyReviewStatus;
  /** schedule 服务是否可用（不可用时 status 为 missing，且无法创建/恢复） */
  available: boolean;
  nextRunAt?: string;
  lastDeliveredAt?: string;
  /** 复盘 agent 调用 oak_daily_append(nightlyCompleted: true) 回写的时间（ISO） */
  lastCompletedAt?: string;
  lastError?: string;
  executionActive?: boolean;
}

export interface OakNightlyPluginState {
  lastCompletedAt?: string;
  lastError?: string;
  sessionPolicy?: OakNightlySessionPolicy;
  weeklyReportEnabled?: boolean;
  weeklySessionIsoWeek?: string;
  /** 工作台协作派发（改稿批注 / 决策落地 / 规范提炼）按周复用的专用 DSH 会话 ID */
  collabSessionId?: string;
  /** 与 collabSessionId 对应的 ISO 周次（如 2026-W51），跨周自动轮换 */
  collabSessionIsoWeek?: string;
  /** 与 collabSessionId 绑定的工作区路径，避免切换 Vault 后错投 */
  collabSessionCwd?: string;
}

const NIGHTLY_STATE_FILE_NAME = "nightly-state.json";

/** 插件状态文件放在配置文件同目录（默认 ~/.config/obsidian-agent-kit/），位于 Vault 之外 */
export function getNightlyStatePath(configPath: string): string {
  return path.join(path.dirname(path.resolve(configPath)), NIGHTLY_STATE_FILE_NAME);
}

export function readNightlyPluginState(configPath: string): OakNightlyPluginState {
  const filePath = getNightlyStatePath(configPath);
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const rec = raw as Record<string, unknown>;
    const sessionPolicy =
      rec.sessionPolicy === "new" || rec.sessionPolicy === "reuse" || rec.sessionPolicy === "weekly"
        ? (rec.sessionPolicy as OakNightlySessionPolicy)
        : undefined;
    return {
      ...(typeof rec.lastCompletedAt === "string" ? { lastCompletedAt: rec.lastCompletedAt } : {}),
      ...(typeof rec.lastError === "string" && rec.lastError ? { lastError: rec.lastError } : {}),
      ...(sessionPolicy ? { sessionPolicy } : {}),
      ...(typeof rec.weeklyReportEnabled === "boolean"
        ? { weeklyReportEnabled: rec.weeklyReportEnabled }
        : {}),
      ...(typeof rec.weeklySessionIsoWeek === "string" && rec.weeklySessionIsoWeek.trim()
        ? { weeklySessionIsoWeek: rec.weeklySessionIsoWeek.trim() }
        : {}),
      ...(typeof rec.collabSessionId === "string" && rec.collabSessionId.trim()
        ? { collabSessionId: rec.collabSessionId.trim() }
        : {}),
      ...(typeof rec.collabSessionIsoWeek === "string" && rec.collabSessionIsoWeek.trim()
        ? { collabSessionIsoWeek: rec.collabSessionIsoWeek.trim() }
        : {}),
      ...(typeof rec.collabSessionCwd === "string" && rec.collabSessionCwd.trim()
        ? { collabSessionCwd: rec.collabSessionCwd.trim() }
        : {}),
    };
  } catch {
    return {};
  }
}

/** 先写临时文件再改名：进程中途退出不会留下写了一半的状态文件。 */
export function writeJsonFileAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export function writeNightlyPluginState(configPath: string, patch: Partial<OakNightlyPluginState>): OakNightlyPluginState {
  const filePath = getNightlyStatePath(configPath);
  const prev = readNightlyPluginState(configPath);
  const next: OakNightlyPluginState = { ...prev, ...patch };
  writeJsonFileAtomic(filePath, next);
  return next;
}

/** 记录每晚复盘完成时间（同时清除 lastError），返回写入的时间戳 */
export function markNightlyCompleted(configPath: string, now: Date = new Date()): string {
  const filePath = getNightlyStatePath(configPath);
  const prev = readNightlyPluginState(configPath);
  const lastCompletedAt = now.toISOString();
  const next: OakNightlyPluginState = { ...prev, lastCompletedAt };
  delete next.lastError;
  writeJsonFileAtomic(filePath, next);
  return lastCompletedAt;
}

export function buildNightlyReviewState(
  schedule: OakNightlyScheduleState,
  pluginState: OakNightlyPluginState,
  scheduleError?: string
): OakNightlyReviewState {
  const status: OakNightlyReviewStatus =
    schedule.available && schedule.configured
      ? schedule.status === "active"
        ? "active"
        : "paused"
      : "missing";
  const lastError = scheduleError ?? pluginState.lastError;
  return {
    status,
    available: schedule.available,
    ...(status === "active" && schedule.scheduledAt ? { nextRunAt: schedule.scheduledAt } : {}),
    ...(schedule.lastDeliveredAt ? { lastDeliveredAt: schedule.lastDeliveredAt } : {}),
    ...(pluginState.lastCompletedAt ? { lastCompletedAt: pluginState.lastCompletedAt } : {}),
    ...(lastError ? { lastError } : {}),
    ...(schedule.executionActive ? { executionActive: true } : {}),
  };
}

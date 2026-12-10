import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface OakUsageSummary {
  total: number;
  today: number;
  last7: number;
  last30: number;
  byTool: Array<{ name: string; count: number }>;
  daily: Array<{ date: string; count: number }>;
  lastUsedAt: string | null;
}

interface UsageState {
  version: 1;
  total: number;
  byTool: Record<string, number>;
  daily: Record<string, number>;
  lastUsedAt: string | null;
}

export function getUsageStatePath(configPath: string): string {
  return path.join(path.dirname(path.resolve(configPath)), "usage.json");
}

function localDay(now: Date, offset = 0): string {
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function countMap(value: unknown, acceptKey: (key: string) => boolean): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, count] of Object.entries(value)) {
      if (acceptKey(key) && validCount(count) && count > 0) counts[key] = count;
    }
  }
  return counts;
}

function readUsageState(configPath: string): UsageState {
  let state: Partial<UsageState> | null = null;
  try {
    state = JSON.parse(fs.readFileSync(getUsageStatePath(configPath), "utf8"));
  } catch {
    // Missing or malformed metrics must not affect tools or the panel.
  }
  const lastUsedAt = state?.lastUsedAt;
  return {
    version: 1,
    total: validCount(state?.total) ? state.total : 0,
    byTool: countMap(state?.byTool, (key) => key.length > 0),
    daily: countMap(state?.daily, (key) => /^\d{4}-\d{2}-\d{2}$/.test(key)),
    lastUsedAt: typeof lastUsedAt === "string" && Number.isFinite(Date.parse(lastUsedAt)) ? lastUsedAt : null,
  };
}

export function recordOakToolUsage(configPath: string, toolName: string, now = new Date()): void {
  let tempPath: string | undefined;
  try {
    const name = toolName.trim();
    if (!name) return;
    const filePath = getUsageStatePath(configPath);
    const state = readUsageState(configPath);
    const timestamp = now.toISOString();
    const today = localDay(now);
    state.total++;
    state.byTool[name] = (state.byTool[name] ?? 0) + 1;
    state.daily[today] = (state.daily[today] ?? 0) + 1;
    if (!state.lastUsedAt || now.getTime() >= Date.parse(state.lastUsedAt)) state.lastUsedAt = timestamp;

    const firstRetainedDay = localDay(new Date(state.lastUsedAt), -364);
    for (const day of Object.keys(state.daily)) {
      if (day < firstRetainedDay) delete state.daily[day];
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    tempPath = `${filePath}.${randomUUID()}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(state)}\n`, { encoding: "utf8", flag: "wx" });
    fs.renameSync(tempPath, filePath);
    tempPath = undefined;
  } catch {
    // Metrics are best effort; never interrupt the invocation.
  } finally {
    if (tempPath) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // The temporary file may not have been created.
      }
    }
  }
}

export function readOakUsageDailyMap(configPath: string): Record<string, number> {
  return { ...readUsageState(configPath).daily };
}

export function readOakUsageSummary(configPath: string, now = new Date()): OakUsageSummary {
  const state = readUsageState(configPath);
  const recent = Array.from({ length: 30 }, (_, index) => {
    const date = localDay(now, index - 29);
    return { date, count: state.daily[date] ?? 0 };
  });
  const sum = (days: number) => recent.slice(-days).reduce((total, { count }) => total + count, 0);
  const byTool = Object.entries(state.byTool)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 8);

  return {
    total: state.total,
    today: recent[29].count,
    last7: sum(7),
    last30: sum(30),
    byTool,
    daily: recent.slice(-14),
    lastUsedAt: state.lastUsedAt,
  };
}

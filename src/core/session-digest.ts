import path from "node:path";
import { formatLocalDate } from "./markdown.js";

export interface RawDshSessionHeader {
  id: string;
  createdAt?: number;
  cwd?: string;
}

export interface RawDshSessionRecord {
  header: RawDshSessionHeader;
  live?: boolean;
  persisted?: boolean;
}

export interface RawDshSessionEvent {
  seq?: number;
  type: string;
  time?: number;
  data?: any;
}

export interface DshSessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<RawDshSessionRecord[]>;
  readSession(sessionId: string): Promise<{ session: RawDshSessionHeader; events: RawDshSessionEvent[] }>;
  readTitle?(sessionId: string, signal?: AbortSignal): Promise<{ title?: string } | string | undefined>;
}

export interface SessionDigestOptions {
  /** Target review date YYYY-MM-DD. Defaults to yesterday when current local hour < 12, else today. */
  date?: string;
  /** Hour of day (0..12) used as the logical day boundary so late-night coding stays with the prior workday. Default: 4 (04:00 AM). */
  dayBoundaryHour?: number;
  /** Maximum number of active sessions to return. Default: 25. */
  maxSessions?: number;
  /** Optional caller sessionId to exclude (prevents the scheduled review session from summarizing itself). */
  excludeSessionId?: string;
  /** Override current clock for deterministic testing. */
  now?: Date;
}

export interface SessionTodoDigest {
  completed: string[];
  unfinished: string[];
}

export interface SingleSessionDigest {
  sessionId: string;
  title: string;
  workspace: string;
  cwd?: string;
  firstActiveAt: string;
  lastActiveAt: string;
  userRequestsCount: number;
  /** First request plus the seven most recent ones, in chronological order. */
  userRequests: string[];
  /** True when the latest user instruction postdates the assistant's reported results. */
  endsWithUserRequest: boolean;
  /** Last two assistant messages, not proof that the latest user request was executed. */
  finalSettledConclusions: string[];
  /** Latest todo snapshot from the session if todo tool was used. */
  todos: SessionTodoDigest;
}

export interface CrossWorkspaceSessionsDigest {
  targetDate: string;
  todayDate: string;
  windowStartLocal: string;
  windowEndLocal: string;
  totalScannedSessions: number;
  activeSessionsCount: number;
  rootSessionsCount: number;
  delegatedSessionsCount: number;
  filteredSystemCount: number;
  writingGuidance: string;
  /** Index of returned sessions only; do not repeat their text in the prompt. */
  projectGroups: Array<{ workspace: string; sessionIds: string[] }>;
  sessions: SingleSessionDigest[];
}

function addDays(baseDateStr: string, deltaDays: number): string {
  const [y, m, d] = baseDateStr.split("-").map((n) => Number.parseInt(n, 10));
  const dt = new Date(y!, (m ?? 1) - 1, d ?? 1, 12, 0, 0, 0);
  dt.setDate(dt.getDate() + deltaDays);
  return formatLocalDate(dt);
}

function makeLocalBoundaryEpoch(dateStr: string, hour: number): { epochMs: number; localLabel: string } {
  const [y, m, d] = dateStr.split("-").map((n) => Number.parseInt(n, 10));
  const dt = new Date(y!, (m ?? 1) - 1, d ?? 1, hour, 0, 0, 0);
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return {
    epochMs: dt.getTime(),
    localLabel: `${formatLocalDate(dt)} ${hh}:${mm}`,
  };
}

function formatEpochLocalShort(epochMs: number): string {
  const dt = new Date(epochMs);
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return `${formatLocalDate(dt)} ${hh}:${mm}`;
}

export function formatWorkspaceLabel(cwd?: string): string {
  if (!cwd) return "unscoped";
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const remoteIdx = normalized.indexOf("/.dsh/remote-workspaces/");
  if (remoteIdx !== -1) {
    const rest = normalized.slice(remoteIdx + "/.dsh/remote-workspaces/".length);
    return `remote:${rest}`;
  }
  const parts = normalized.split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : normalized;
}

function extractTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as any).type === "text" && typeof (block as any).text === "string") {
      const trimmed = (block as any).text.trim();
      if (trimmed) chunks.push(trimmed);
    }
  }
  return chunks.join("\n").trim();
}

function truncateClean(text: string, maxChars: number): string {
  const compact = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (compact.length <= maxChars) return compact;
  // Long messages often end with a decision or verification result.
  const gap = " …[已截断]… ";
  const available = maxChars - gap.length;
  const head = Math.floor(available / 2);
  return compact.slice(0, head).trimEnd() + gap + compact.slice(-(available - head)).trimStart();
}

function isAutomatedReviewPrompt(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.includes("[OAK-NIGHTLY-REVIEW]") ||
    trimmed.includes("[OAK-SUNDAY-WEEKLY-REPORT]") ||
    trimmed.includes("oak_sessions_digest") ||
    trimmed.startsWith("/nightly-review")
  );
}

function isDelegatedOrSubAgentMessage(text: string): boolean {
  const trimmed = text.trim();
  return (
    /^Agent lead sent a message:/i.test(trimmed) ||
    trimmed.includes("[OAK-DISPATCH]")
  );
}

function groupProjects(sessions: SingleSessionDigest[]): CrossWorkspaceSessionsDigest["projectGroups"] {
  // Workspace labels can collide across roots. Never merge sessions just because their cwd is missing.
  const groups = new Map<string, { workspace: string; sessionIds: string[] }>();
  for (const { cwd, workspace, sessionId } of sessions) {
    const key = cwd ? `cwd:${cwd.replace(/\\/g, "/").replace(/\/+$/, "")}` : `session:${sessionId}`;
    const group = groups.get(key) ?? { workspace, sessionIds: [] };
    group.sessionIds.push(sessionId);
    groups.set(key, group);
  }
  return [...groups.values()];
}

const SESSION_READ_CONCURRENCY = 6;

/** 有限并发地处理列表：会话很多时避免串行读取拖慢复盘，也避免一次性打开全部会话。 */
async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index]!);
    }
  });
  await Promise.all(runners);
}

export async function buildCrossWorkspaceSessionsDigest(
  queryEngine: DshSessionQueryLike,
  options: SessionDigestOptions = {}
): Promise<CrossWorkspaceSessionsDigest> {
  const now = options.now ?? new Date();
  const todayDate = formatLocalDate(now);
  const boundaryHour =
    typeof options.dayBoundaryHour === "number" && options.dayBoundaryHour >= 0 && options.dayBoundaryHour <= 12
      ? Math.floor(options.dayBoundaryHour)
      : 4;

  const targetDate =
    options.date && /^\d{4}-\d{2}-\d{2}$/.test(options.date)
      ? options.date
      : now.getHours() < 12
        ? addDays(todayDate, -1)
        : todayDate;

  const nextDay = addDays(targetDate, 1);
  const startBoundary = makeLocalBoundaryEpoch(targetDate, boundaryHour);
  const endBoundary = makeLocalBoundaryEpoch(nextDay, boundaryHour);
  const maxSessions = options.maxSessions && options.maxSessions > 0 ? options.maxSessions : 25;

  const allRecords = await queryEngine.listSessions();
  const digests: Array<SingleSessionDigest & { _sortTime: number }> = [];
  let delegatedSessionsCount = 0;
  let filteredSystemCount = 0;

  const processRecord = async (rec: RawDshSessionRecord): Promise<void> => {
    const sessionId = rec.header?.id;
    if (!sessionId || sessionId === options.excludeSessionId) {
      return;
    }
    // 窗口结束之后才创建的会话不可能含有窗口内事件，直接跳过，省掉一次完整读取
    if (typeof rec.header.createdAt === "number" && rec.header.createdAt >= endBoundary.epochMs) {
      return;
    }

    let snapshot: { session: RawDshSessionHeader; events: RawDshSessionEvent[] };
    try {
      snapshot = await queryEngine.readSession(sessionId);
    } catch {
      return;
    }

    const windowEvents = snapshot.events.filter((ev) => {
      if (typeof ev.time !== "number") return false;
      return ev.time >= startBoundary.epochMs && ev.time < endBoundary.epochMs;
    });

    if (windowEvents.length === 0) {
      return;
    }

    let hasUserMessage = false;
    let skipAutomatedTurn = false;
    let endsWithUserRequest = false;
    const userRequests: string[] = [];
    const assistantMessages: string[] = [];

    for (const ev of windowEvents) {
      if (ev.type === "user/message") {
        // Skip host-injected skill body instructions so only real user intent is summarized
        if (ev.data?.source?.form === "instructions") {
          continue;
        }
        const raw = extractTextBlocks(ev.data?.content);
        if (!raw) continue;
        hasUserMessage = true;
        const text = raw.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi, "").trim();
        if (!text) continue;
        // Classify before clipping, and keep injected turns out of the recent-request budget.
        const automated = isAutomatedReviewPrompt(text);
        skipAutomatedTurn = automated || isDelegatedOrSubAgentMessage(text);
        if (skipAutomatedTurn) {
          if (userRequests.length > 0) continue;
          if (automated) filteredSystemCount += 1;
          else delegatedSessionsCount += 1;
          return;
        }
        userRequests.push(text);
        endsWithUserRequest = true;
      } else if (ev.type === "assistant/message" && !skipAutomatedTurn) {
        const text = extractTextBlocks(ev.data?.message?.content);
        if (text) {
          assistantMessages.push(text);
          endsWithUserRequest = false;
        }
      }
    }

    if (userRequests.length === 0) {
      if (hasUserMessage) filteredSystemCount += 1;
      return;
    }

    // Extract latest todo/write state across the session up to endBoundary
    let latestTodos: SessionTodoDigest = { completed: [], unfinished: [] };
    for (const ev of snapshot.events) {
      if (typeof ev.time === "number" && ev.time >= endBoundary.epochMs) break;
      if (ev.type === "todo/write" && Array.isArray(ev.data?.todos)) {
        const completed: string[] = [];
        const unfinished: string[] = [];
        for (const item of ev.data.todos) {
          const content = typeof item?.content === "string" ? item.content.trim() : "";
          if (!content) continue;
          if (item.status === "completed") {
            completed.push(content);
          } else if (item.status !== "cancelled") {
            unfinished.push(content);
          }
        }
        latestTodos = { completed, unfinished };
      }
    }

    let resolvedTitle = "";
    if (queryEngine.readTitle) {
      try {
        const t = await queryEngine.readTitle(sessionId);
        resolvedTitle = typeof t === "string" ? t : typeof t?.title === "string" ? t.title : "";
      } catch {
        // Ignore title lookup error
      }
    }
    if (!resolvedTitle) {
      resolvedTitle = userRequests[0]!.split("\n")[0]!.slice(0, 60);
    }

    const firstTime = windowEvents[0]!.time!;
    const lastTime = windowEvents[windowEvents.length - 1]!.time!;
    const cwd = snapshot.session?.cwd ?? rec.header?.cwd;

    const requests = userRequests.length > 8 ? [userRequests[0]!, ...userRequests.slice(-7)] : userRequests;

    digests.push({
      sessionId,
      title: resolvedTitle,
      workspace: formatWorkspaceLabel(cwd),
      ...(cwd ? { cwd: path.normalize(cwd) } : {}),
      firstActiveAt: formatEpochLocalShort(firstTime),
      lastActiveAt: formatEpochLocalShort(lastTime),
      userRequestsCount: userRequests.length,
      userRequests: requests.map((text) => truncateClean(text, 280)),
      endsWithUserRequest,
      finalSettledConclusions: assistantMessages.slice(-2).map((text) => truncateClean(text, 600)),
      todos: latestTodos,
      _sortTime: lastTime,
    });
  };

  await runWithConcurrency(allRecords, SESSION_READ_CONCURRENCY, processRecord);

  digests.sort((a, b) => b._sortTime - a._sortTime);
  const top = digests.slice(0, maxSessions).map(({ _sortTime: _ignored, ...item }) => item);

  return {
    targetDate,
    todayDate,
    windowStartLocal: startBoundary.localLabel,
    windowEndLocal: endBoundary.localLabel,
    totalScannedSessions: allRecords.length,
    activeSessionsCount: digests.length,
    rootSessionsCount: digests.length,
    delegatedSessionsCount,
    filteredSystemCount,
    writingGuidance:
      "先核对 userRequests 末尾拍板与 finalSettledConclusions 的执行证据；endsWithUserRequest 为真时旧回复不能证明末轮已执行。按 projectGroups 合并同项目，一项目一句成果，终态直述。会话 todos 仅作线索，不转待办；有明确完成证据才按候选原 date 和 id 回勾。",
    projectGroups: groupProjects(top),
    sessions: top,
  };
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent, MouseEvent, ReactNode } from "react";
import type {
  OakDispatchedTaskItem,
  OakNightlySessionPolicy,
  OakPanelSnapshot,
  OakReviewableNoteItem,
} from "../adapters/dsh-api.js";
import type { ObsidianKitConfig } from "../config/schema.js";
import type {
  FeedbackScope,
  OakDocFeedbackItem,
  OakQuestionItem,
  OakWritingConvention,
  WritingConventionCategory,
} from "../core/collaboration.js";
import type { OakActivityHeatmapDay } from "../core/health.js";
import type { OakUsageSummary } from "../core/usage.js";
import { oakClientApi, type OpenInObsidianParams } from "./api.js";

export type OakSurfaceMode = "page" | "sidebar" | "embedded";
export type OakTabKey = "today" | "review" | "nightly" | "config";
type NavSmartFilter = "to_review" | "drafts" | "pending_fb" | "all";

function formatShortNoteTime(mtimeMs: number): string {
  if (!mtimeMs) return "";
  try {
    const dt = new Date(mtimeMs);
    const now = new Date();
    const sameDay =
      dt.getFullYear() === now.getFullYear() &&
      dt.getMonth() === now.getMonth() &&
      dt.getDate() === now.getDate();
    const hh = String(dt.getHours()).padStart(2, "0");
    const mm = String(dt.getMinutes()).padStart(2, "0");
    if (sameDay) return `今天 ${hh}:${mm}`;
    const mo = String(dt.getMonth() + 1).padStart(2, "0");
    const da = String(dt.getDate()).padStart(2, "0");
    return `${mo}-${da} ${hh}:${mm}`;
  } catch {
    return "";
  }
}

const SCOPE_LABELS: Record<FeedbackScope, string> = {
  general: "综合建议",
  tone: "语气文风",
  format: "格式排版",
  content: "内容增补/纠错",
};

const SPEC_CATEGORY_LABELS: Record<WritingConventionCategory, string> = {
  tone: "语气与表达",
  format: "格式与排版",
  content: "内容与事实",
  ban: "明确禁止",
};

export function ObsidianGemIcon({ size = 18 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polygon points="12 2 19.5 7.5 17 21 7 21 4.5 7.5 12 2" />
      <polyline points="12 2 13.5 11.5 19.5 7.5" />
      <polyline points="13.5 11.5 17 21" />
      <polyline points="4.5 7.5 13.5 11.5 7 21" />
    </svg>
  );
}

function SwitchControl({
  checked,
  disabled,
  onChange,
  label,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  label: string;
}): ReactNode {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="oak-ui-switch"
      onClick={() => onChange(!checked)}
    >
      <span className="oak-ui-switch-thumb" />
    </button>
  );
}

const HEATMAP_DIMENSIONS = [
  { value: "all", label: "综合活跃" },
  { value: "notes", label: "知识产出" },
  { value: "ai", label: "AI 调用" },
] as const;
const HEATMAP_SPANS = [{ weeks: 26, label: "半年" }, { weeks: 52, label: "全年" }] as const;
const HEATMAP_WEEKDAYS = ["日", "一", "", "三", "", "五", ""];
const HEATMAP_LEVELS = [0, 1, 2, 3, 4];
type HeatmapDimension = (typeof HEATMAP_DIMENSIONS)[number]["value"];

function activityValue(day: OakActivityHeatmapDay, dimension: HeatmapDimension): number {
  if (dimension === "notes") return day.notes;
  if (dimension === "ai") return day.aiCalls;
  return day.notes + day.aiCalls + Number(day.hasDaily);
}

function activityLevel(value: number): number {
  return value === 0 ? 0 : value === 1 ? 1 : value <= 3 ? 2 : value <= 6 ? 3 : 4;
}

function ActivityHeatmap({
  activity,
  mode,
  selectedDate,
  disabled,
  onSwitchDay,
  onCreateDay,
}: {
  activity: OakActivityHeatmapDay[];
  mode: OakSurfaceMode;
  selectedDate: string;
  disabled: boolean;
  onSwitchDay: (date: string) => void;
  onCreateDay: (date: string) => void;
}): ReactNode {
  const [dimension, setDimension] = useState<HeatmapDimension>("all");
  const [span, setSpan] = useState<26 | 52>(() => mode === "page" ? 52 : 26);
  const [previewDate, setPreviewDate] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const cellRef = useRef<HTMLButtonElement | null>(null);
  const days = activity.slice(-span * 7);
  const item = days.find((day) => day.date === (previewDate ?? selectedDate))
    ?? days.find((day) => day.date === selectedDate)
    ?? days.at(-1);
  const active = days.filter((day) => activityValue(day, dimension) > 0).length;
  const marked = days.filter((day) => day.highlight).length;

  useEffect(() => setPreviewDate(null), [selectedDate]);
  useEffect(() => {
    const scroll = scrollRef.current;
    const cell = cellRef.current;
    if (!scroll || !cell) return;
    const viewport = scroll.getBoundingClientRect();
    const bounds = cell.getBoundingClientRect();
    if (bounds.right > viewport.right) scroll.scrollLeft += bounds.right - viewport.right;
    else if (bounds.left < viewport.left) scroll.scrollLeft -= viewport.left - bounds.left;
  }, [item?.date, span]);

  // A rolling interval starts on an arbitrary weekday. Rotate the row labels to
  // keep their dates accurate without adding an extra partial week column.
  const firstWeekday = days.length ? new Date(`${days[0].date}T00:00:00Z`).getUTCDay() : 0;
  const weeks = Math.ceil(days.length / 7);
  const columns = `repeat(${weeks}, minmax(9px, 1fr))`;
  const months: Array<{ key: string; column: number }> = [];
  for (const [index, day] of days.entries()) {
    const key = day.date.slice(0, 7);
    if (months.at(-1)?.key !== key) months.push({ key, column: Math.floor(index / 7) + 1 });
  }
  if (months.length > 1 && months[1].column < 3) months.shift();

  const handleCellKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const row = index % 7;
    const next = event.key === "ArrowLeft" ? index - 7
      : event.key === "ArrowRight" ? index + 7
      : event.key === "ArrowUp" && row > 0 ? index - 1
      : event.key === "ArrowDown" && row < 6 ? index + 1
      : undefined;
    const target = next === undefined ? undefined : days[next];
    if (!target) return;
    event.preventDefault();
    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-date="${target.date}"]`)?.focus();
    setPreviewDate(target.date);
  };

  return (
    <div className="oak-ui-card oak-hm-card" data-dimension={dimension}>
      <div className="oak-ui-card-head">
        <div className="oak-ui-card-title">
          <span>知识库活跃热力图</span>
          {item ? (
            <span className="oak-ui-badge">
              {span === 52 ? "近一年" : "近半年"} · 活跃 {active} 天
              {marked > 0 ? ` · 重点标记 ${marked} 天` : ""}
            </span>
          ) : null}
        </div>
        <div className="oak-hm-controls">
          <div className="oak-hm-toggle" role="group" aria-label="活跃维度">
            {HEATMAP_DIMENSIONS.map(({ value, label }) => (
              <button key={value} type="button" aria-pressed={dimension === value} onClick={() => setDimension(value)}>
                {label}
              </button>
            ))}
          </div>
          <div className="oak-hm-toggle" role="group" aria-label="显示跨度">
            {HEATMAP_SPANS.map(({ weeks, label }) => (
              <button key={weeks} type="button" aria-pressed={span === weeks} onClick={() => setSpan(weeks)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      {item ? (
        <>
          <div className="oak-hm-scroll" ref={scrollRef}>
            <div className="oak-hm-calendar" style={{ minWidth: 18 + weeks * 9 + (weeks - 1) * 3 }}>
              <div className="oak-hm-months" style={{ gridTemplateColumns: columns }} aria-hidden="true">
                {months.map(({ key, column }) => (
                  <span key={key} style={{ gridColumn: column, justifySelf: column > weeks - 2 ? "end" : "start" }}>
                    {Number(key.slice(5))}月
                  </span>
                ))}
              </div>
              <div className="oak-hm-weekdays" aria-hidden="true">
                {Array.from({ length: 7 }, (_, row) => (
                  <span key={row}>{HEATMAP_WEEKDAYS[(firstWeekday + row) % 7]}</span>
                ))}
              </div>
              <div className="oak-hm-grid" style={{ gridTemplateColumns: columns }} role="group" aria-label="每日活跃记录">
                {days.map((day, index) => {
                  const selected = day.date === item.date;
                  const label = `${day.date} · ${day.hasDaily ? "已有日记" : "无日记"}${day.highlight ? " · 重点标记" : ""} · 新建/更新 ${day.notes} 篇 · AI 调用 ${day.aiCalls} 次`;
                  return (
                    <button
                      key={day.date}
                      ref={selected ? cellRef : undefined}
                      type="button"
                      className="oak-hm-cell"
                      data-date={day.date}
                      data-level={activityLevel(activityValue(day, dimension))}
                      data-marked={day.highlight}
                      aria-pressed={selected}
                      aria-label={label}
                      title={label}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => setPreviewDate(day.date)}
                      onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => handleCellKeyDown(event, index)}
                    />
                  );
                })}
              </div>
            </div>
          </div>
          <div className="oak-hm-legend">
            <div className="oak-hm-legend-scale">
              <span>少</span>
              {HEATMAP_LEVELS.map((level) => <span key={level} className="oak-hm-key" data-level={level} aria-hidden="true" />)}
              <span>多</span>
              <span className="oak-hm-key oak-hm-key-marked" data-marked="true" aria-hidden="true" />
              <span>重点标记</span>
            </div>
            <span>点击任意格子切换到该日日记</span>
          </div>
          <div className="oak-hm-detail">
            <div className="oak-hm-detail-content" aria-live="polite">
              <strong>{item.date}</strong>
              <span className={`oak-ui-badge${item.hasDaily ? " oak-ui-badge-ok" : ""}`}>
                {item.hasDaily ? "已有日记" : "无日记"}
              </span>
              {item.highlight ? <span className="oak-ui-badge oak-hm-mark-badge">重点标记</span> : null}
              <span>新建/更新 {item.notes} 篇 · AI 调用 {item.aiCalls} 次</span>
            </div>
            <button type="button" className="oak-ui-btn oak-ui-btn-sm" disabled={disabled}
              onClick={() => item.hasDaily ? onSwitchDay(item.date) : onCreateDay(item.date)}
            >
              {item.hasDaily ? "切换至该日日记" : "在 Obsidian 创建该日日记"}
            </button>
          </div>
        </>
      ) : <div className="oak-ui-stat-label">暂无活跃记录</div>}
    </div>
  );
}

function UsageSparkBars({ daily }: { daily: OakUsageSummary["daily"] }): ReactNode {
  const days = daily.slice(-14);
  if (!days.length) return null;
  const max = Math.max(1, ...days.map(({ count }) => count));
  return (
    <div className="oak-usage-trend">
      <div className="oak-ui-stat-label">近 14 天 AI 工具调用</div>
      <div className="oak-usage-bars" role="list" aria-label="近 14 天 AI 工具调用">
        {days.map(({ date, count }) => (
          <div key={date} role="listitem" className="oak-usage-bar" data-empty={count === 0}
            style={{ height: count === 0 ? 3 : Math.max(4, 44 * count / max) }}
            title={`${date}：${count} 次调用`}
            aria-label={`${date}：${count} 次调用`}
          />
        ))}
      </div>
    </div>
  );
}

function TagListEditor({
  items,
  placeholder,
  onChange,
  onResetDefaults,
}: {
  items: string[];
  placeholder: string;
  onChange: (next: string[]) => void;
  onResetDefaults?: () => void;
}): ReactNode {
  const [draft, setDraft] = useState("");

  const commitDraft = () => {
    const tokens = draft
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;
    const merged = [...items];
    for (const tok of tokens) {
      if (!merged.includes(tok)) {
        merged.push(tok);
      }
    }
    onChange(merged);
    setDraft("");
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.nativeEvent?.isComposing) {
      e.preventDefault();
      commitDraft();
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
      <div className="oak-ui-chips">
        {items.length === 0 ? (
          <span style={{ fontSize: 11.5, opacity: 0.6 }}>（当前列表为空）</span>
        ) : (
          items.map((item) => (
            <span key={item} className="oak-ui-chip">
              <span>{item}</span>
              <button
                type="button"
                className="oak-ui-chip-del"
                title="移除"
                onClick={() => onChange(items.filter((x) => x !== item))}
              >
                ×
              </button>
            </span>
          ))
        )}
      </div>
      <div className="oak-ui-row">
        <input
          type="text"
          className="oak-ui-input"
          style={{ flex: 1, minWidth: 160 }}
          value={draft}
          placeholder={placeholder}
          onChange={(e: ChangeEvent<HTMLInputElement>) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
        />
        <button type="button" className="oak-ui-btn oak-ui-btn-sm" onClick={commitDraft}>
          + 添加
        </button>
        {onResetDefaults ? (
          <button type="button" className="oak-ui-btn oak-ui-btn-sm" onClick={onResetDefaults}>
            恢复默认
          </button>
        ) : null}
      </div>
    </div>
  );
}

const NIGHTLY_UNCONFIRMED_GAP_MS = 6 * 60 * 60 * 1000;
/** 触发后给复盘 agent 的执行宽限期，避免运行中误报 */
const NIGHTLY_RUN_GRACE_MS = 2 * 60 * 60 * 1000;

function formatRelativeTime(iso: string | undefined, nowMs: number = Date.now()): string {
  if (!iso) return "暂无记录";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diff = Math.max(0, nowMs - ts);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

/** 上次触发后超过 6 小时仍未检测到完成回写（且已过执行宽限期、当前未在执行） */
function isNightlyCompletionMissing(review: OakPanelSnapshot["nightlyReview"], nowMs: number = Date.now()): boolean {
  if (review.executionActive || !review.lastDeliveredAt) return false;
  const delivered = Date.parse(review.lastDeliveredAt);
  if (Number.isNaN(delivered) || nowMs - delivered < NIGHTLY_RUN_GRACE_MS) return false;
  const completed = review.lastCompletedAt ? Date.parse(review.lastCompletedAt) : 0;
  return delivered - (Number.isNaN(completed) ? 0 : completed) > NIGHTLY_UNCONFIRMED_GAP_MS;
}

function NightlyReviewBar({
  review,
  schedule,
  time,
  busy,
  onEnable,
}: {
  review?: OakPanelSnapshot["nightlyReview"];
  schedule: OakPanelSnapshot["nightlySchedule"];
  time: string;
  busy: boolean;
  onEnable: () => void;
}) {
  const effective: OakPanelSnapshot["nightlyReview"] = review ?? {
    status: schedule?.available && schedule?.configured
      ? schedule.status === "active"
        ? "active"
        : "paused"
      : "missing",
    available: Boolean(schedule?.available),
    nextRunAt: schedule?.scheduledAt,
    lastDeliveredAt: schedule?.lastDeliveredAt,
    executionActive: schedule?.executionActive,
  };
  if (effective.status === "missing") {
    return (
      <div className="oak-ui-banner oak-ui-banner-muted">
        <span>尚未创建每晚复盘任务</span>
        <button
          type="button"
          className="oak-ui-btn oak-ui-btn-sm"
          disabled={busy || !effective.available}
          title={effective.available ? undefined : "当前宿主未启用 Schedule 服务"}
          onClick={onEnable}
        >
          创建
        </button>
      </div>
    );
  }
  if (effective.status === "paused") {
    return (
      <div className="oak-ui-banner oak-ui-banner-warn">
        <span>每晚复盘已暂停</span>
        <button type="button" className="oak-ui-btn oak-ui-btn-sm" disabled={busy} onClick={onEnable}>
          恢复
        </button>
      </div>
    );
  }
  const unconfirmed = isNightlyCompletionMissing(effective);
  return (
    <>
      <div className="oak-ui-banner oak-ui-banner-muted">
        <span>
          下次 {time} 运行 · 上次完成 {formatRelativeTime(effective.lastCompletedAt)}
        </span>
      </div>
      {unconfirmed || effective.lastError ? (
        <div className="oak-ui-banner oak-ui-banner-warn">
          <span>
            {unconfirmed ? "上次触发后未检测到完成回写" : "上次复盘出错"}
            {effective.lastError ? `：${effective.lastError}` : ""}
          </span>
        </div>
      ) : null}
    </>
  );
}

function formatLocalTimestamp(iso?: string): string {
  if (!iso) return "—";
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return iso;
    return dt.toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

const DIR_LABELS: Array<{ key: keyof ObsidianKitConfig["vault"]["dirs"]; label: string }> = [
  { key: "inbox", label: "收集箱 (inbox)" },
  { key: "sources", label: "参考资料 (sources)" },
  { key: "permanent", label: "永久精选卡 (permanent)" },
  { key: "projects", label: "项目文档 (projects)" },
  { key: "devNotes", label: "开发技术卡 (devNotes)" },
  { key: "workSops", label: "职场 SOP 卡 (workSops)" },
  { key: "dailyLogs", label: "每日工作日记 (dailyLogs)" },
  { key: "archive", label: "历史归档 (archive)" },
  { key: "templates", label: "内置模板 (templates)" },
];

export function ObsidianPanel({
  mode = "page",
  defaultTab = "today",
  currentSessionId,
}: {
  mode?: OakSurfaceMode;
  defaultTab?: OakTabKey;
  currentSessionId?: string;
}): ReactNode {
  const [tab, setTab] = useState<OakTabKey>(defaultTab);
  const [snapshot, setSnapshot] = useState<OakPanelSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [dispatchedTasks, setDispatchedTasks] = useState<OakDispatchedTaskItem[]>([]);
  const [showTaskQueue, setShowTaskQueue] = useState<boolean>(false);
  const [dismissedDoneIds, setDismissedDoneIds] = useState<Record<string, true>>({});
  const prevActiveTasksRef = useRef<Map<string, string>>(new Map());

  // Today tab local inputs
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [focusDraft, setFocusDraft] = useState<string>("");
  const [newTodoText, setNewTodoText] = useState<string>("");

  // Nightly schedule local inputs
  const [schedActive, setSchedActive] = useState<boolean>(false);
  const [schedTime, setSchedTime] = useState<string>("03:30");
  const [schedTz, setSchedTz] = useState<string>("Asia/Shanghai");
  const [schedPolicy, setSchedPolicy] = useState<OakNightlySessionPolicy>("new");
  const [schedWeeklyReport, setSchedWeeklyReport] = useState<boolean>(false);

  // Config tab editable draft
  const [cfgDraft, setCfgDraft] = useState<ObsidianKitConfig | null>(null);
  const [customVaultPath, setCustomVaultPath] = useState<string>("");

  // Pending Questions workbench state
  const [questionFilter, setQuestionFilter] = useState<"actionable" | "handled" | "all">("actionable");
  const [showHealthDetails, setShowHealthDetails] = useState<boolean>(false);
  const [showNewQuestionForm, setShowNewQuestionForm] = useState<boolean>(false);
  const [newQTitle, setNewQTitle] = useState<string>("");
  const [newQContext, setNewQContext] = useState<string>("");
  const [newQRelated, setNewQRelated] = useState<string>("");
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});

  // Review & Writing Spec tab state (Master-Detail + Full-Text Search)
  const [navSmartFilter, setNavSmartFilter] = useState<NavSmartFilter>("to_review");
  const [navSmartInitialized, setNavSmartInitialized] = useState<boolean>(false);
  const [navFolderFilter, setNavFolderFilter] = useState<string>("");
  const [noteSearchQuery, setNoteSearchQuery] = useState<string>("");
  const [remoteSearchNotes, setRemoteSearchNotes] = useState<OakReviewableNoteItem[] | null>(null);
  const [remoteSearchTotal, setRemoteSearchTotal] = useState<number>(0);
  const [searchLoading, setSearchLoading] = useState<boolean>(false);
  const [navPageLimit, setNavPageLimit] = useState<number>(80);

  const [selectedNotePath, setSelectedNotePath] = useState<string>("");
  const [notePreview, setNotePreview] = useState<{
    relPosixPath: string;
    title: string;
    status?: string;
    domain?: string;
    reviewed: boolean;
    content: string;
    writable: boolean;
    obsidianUri: string;
  } | null>(null);
  const [noteLoading, setNoteLoading] = useState<boolean>(false);
  const [editingNoteRaw, setEditingNoteRaw] = useState<boolean>(false);
  const [noteRawDraft, setNoteRawDraft] = useState<string>("");
  const [showDiscardBox, setShowDiscardBox] = useState<boolean>(false);
  const [discardReason, setDiscardReason] = useState<string>("");
  const [discardExtractRule, setDiscardExtractRule] = useState<boolean>(true);
  const [showInvestigateBox, setShowInvestigateBox] = useState<boolean>(false);
  const [investigateWorkspaceCwd, setInvestigateWorkspaceCwd] = useState<string>("");
  const [investigateQuestion, setInvestigateQuestion] = useState<string>("");
  const [investigateRecordFeedback, setInvestigateRecordFeedback] = useState<boolean>(true);

  const [fbScope, setFbScope] = useState<FeedbackScope>("general");
  const [fbComment, setFbComment] = useState<string>("");
  const [fbPromoteSpec, setFbPromoteSpec] = useState<boolean>(false);
  const [showAllFeedback, setShowAllFeedback] = useState<boolean>(false);

  // Candidate convention inline review drafts & active convention editor
  const [candidateDrafts, setCandidateDrafts] = useState<
    Record<string, { category: WritingConventionCategory; rule: string }>
  >({});
  const [newSpecCategory, setNewSpecCategory] = useState<WritingConventionCategory>("tone");
  const [newSpecRule, setNewSpecRule] = useState<string>("");
  const [editingSpecId, setEditingSpecId] = useState<string>("");
  const [editingSpecRule, setEditingSpecRule] = useState<string>("");
  const [editingSpecCat, setEditingSpecCat] = useState<WritingConventionCategory>("tone");

  const applyIncomingSnapshot = useCallback(
    (snap: OakPanelSnapshot) => {
      setSnapshot(snap);
      setDispatchedTasks(snap.dispatchedTasks ?? []);
      const activeMap = new Map<string, string>();
      for (const t of snap.dispatchedTasks ?? []) {
        if (t.state === "running" || t.state === "queued") {
          activeMap.set(t.id, t.title);
        }
      }
      prevActiveTasksRef.current = activeMap;
      setSelectedDate(snap.daily.date);
      setFocusDraft(snap.daily.focus || "");
      setSchedActive(snap.nightlySchedule.configured && snap.nightlySchedule.status === "active");
      setSchedTime(snap.nightlySchedule.time || "03:30");
      setSchedTz(snap.nightlySchedule.timeZone || "Asia/Shanghai");
      setSchedPolicy(snap.nightlySchedule.sessionPolicy ?? "new");
      setSchedWeeklyReport(Boolean(snap.nightlySchedule.weeklyReportEnabled));
      setCfgDraft(JSON.parse(JSON.stringify(snap.config)) as ObsidianKitConfig);
      setCustomVaultPath(snap.config.vault.path);

      if (!navSmartInitialized) {
        const cutoff48h = Date.now() - 48 * 3600 * 1000;
        const draftsPrefix = snap.config.vault.dirs.devNotes.split("/")[0] || "40_AI_Drafts";
        const toReviewNotes = snap.collaboration.reviewableNotes.filter(
          (n) => !n.reviewed && (n.mtimeMs >= cutoff48h || n.status === "draft" || n.folder === draftsPrefix)
        );
        setNavSmartFilter(toReviewNotes.length > 0 ? "to_review" : "all");
        setNavSmartInitialized(true);
        setSelectedNotePath((prev) => {
          if (prev) return prev;
          return toReviewNotes[0]?.relPosixPath ?? snap.collaboration.reviewableNotes[0]?.relPosixPath ?? "";
        });
      } else {
        setSelectedNotePath((prev) => {
          if (prev) return prev;
          return snap.collaboration.reviewableNotes[0]?.relPosixPath ?? "";
        });
      }
    },
    [navSmartInitialized, currentSessionId]
  );

  const refresh = useCallback(
    async (targetDate?: string) => {
      setLoading(true);
      setBanner(null);
      try {
        const snap = await oakClientApi.getStatus(targetDate);
        applyIncomingSnapshot(snap);
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setLoading(false);
      }
    },
    [applyIncomingSnapshot]
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const selectedDateRef = useRef(selectedDate);
  selectedDateRef.current = selectedDate;
  const selectedNotePathRef = useRef(selectedNotePath);
  selectedNotePathRef.current = selectedNotePath;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const loadReviewNoteRef = useRef<(relPosixPath: string) => Promise<void>>(async () => {});

  const pollDispatchedTasks = useCallback(async () => {
    try {
      const res = await oakClientApi.getDispatchedTasks();
      const tasks = res.tasks ?? [];
      setDispatchedTasks(tasks);

      const prevActive = prevActiveTasksRef.current;
      const nextActive = new Map<string, string>();
      const finishedTitles: string[] = [];
      const failedItems: Array<{ title: string; error?: string }> = [];

      const byId = new Map(tasks.map((t) => [t.id, t]));
      for (const t of tasks) {
        if (t.state === "running" || t.state === "queued") {
          nextActive.set(t.id, t.title);
        }
      }
      for (const [id, title] of prevActive.entries()) {
        if (!nextActive.has(id)) {
          const cur = byId.get(id);
          if (cur?.state === "error") {
            failedItems.push({ title: cur.title || title, error: cur.error });
          } else {
            finishedTitles.push(cur?.title || title);
          }
        }
      }
      prevActiveTasksRef.current = nextActive;

      if (finishedTitles.length > 0 || failedItems.length > 0) {
        await refreshRef.current(selectedDateRef.current || undefined);
        const curNote = selectedNotePathRef.current.trim();
        if (curNote) {
          void loadReviewNoteRef.current(curNote);
        }
        if (failedItems.length > 0) {
          const first = failedItems[0];
          setBanner({
            kind: "err",
            text: `后台任务「${first.title}」执行失败${first.error ? `：${first.error}` : ""}`,
          });
        } else if (finishedTitles.length > 0) {
          setBanner({
            kind: "ok",
            text:
              finishedTitles.length === 1
                ? `后台任务已完成：${finishedTitles[0]}（已自动刷新看板）`
                : `${finishedTitles.length} 项后台任务已完成（已自动刷新看板）`,
          });
        }
      }
    } catch {
      // Ignore transient polling errors
    }
  }, []);

  const hasActiveDispatchedTasks = useMemo(
    () => dispatchedTasks.some((t) => t.state === "running" || t.state === "queued"),
    [dispatchedTasks]
  );

  useEffect(() => {
    if (!hasActiveDispatchedTasks) return;
    const timer = window.setInterval(() => {
      void pollDispatchedTasks();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [hasActiveDispatchedTasks, pollDispatchedTasks]);

  const handleDateChange = async (nextDate: string) => {
    setSelectedDate(nextDate);
    if (/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      await refresh(nextDate);
    }
  };

  const handleOpenInObsidian = async (params: OpenInObsidianParams) => {
    setBanner(null);
    try {
      const res = await oakClientApi.openInObsidian(params);
      if (res.createdDaily) void refresh(selectedDate || undefined);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const applyUpdatedDaily = (daily: OakPanelSnapshot["daily"], highlight?: boolean) => {
    setSnapshot((prev) => prev ? {
      ...prev,
      daily,
      activityHeatmap: (prev.activityHeatmap ?? []).map((day) => day.date === daily.date
        ? { ...day, hasDaily: daily.exists, highlight: daily.exists && (highlight ?? day.highlight) }
        : day),
    } : prev);
  };

  const handleSaveFocus = async () => {
    if (!snapshot) return;
    if (focusDraft.trim() === (snapshot.daily.focus || "").trim()) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.updateDailyMeta({
        date: selectedDate || undefined,
        focus: focusDraft,
      });
      applyUpdatedDaily(res.daily);
      setBanner({ kind: "ok", text: `已更新 ${res.daily.date} 核心主线` });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleHighlight = async () => {
    if (!snapshot) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.updateDailyMeta({
        date: selectedDate || undefined,
        highlight: !snapshot.daily.highlight,
      });
      applyUpdatedDaily(res.daily, res.daily.highlight);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleTodo = async (index: number, checked: boolean, text?: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.toggleTodo({
        date: selectedDate || undefined,
        index,
        text,
        checked,
      });
      applyUpdatedDaily(res.daily);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      // 日记可能已在 Obsidian 中改动：静默刷新数据（保留错误提示），让面板回到最新状态
      void oakClientApi.getStatus(selectedDate || undefined).then(applyIncomingSnapshot, () => undefined);
    } finally {
      setBusy(false);
    }
  };

  const handleAddTodo = async () => {
    const trimmed = newTodoText.trim();
    if (!trimmed) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.addTodo({
        date: selectedDate || undefined,
        text: trimmed,
      });
      setNewTodoText("");
      applyUpdatedDaily(res.daily);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveTodo = async (index: number, text?: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.removeTodo({
        date: selectedDate || undefined,
        index,
        text,
      });
      applyUpdatedDaily(res.daily);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      void oakClientApi.getStatus(selectedDate || undefined).then(applyIncomingSnapshot, () => undefined);
    } finally {
      setBusy(false);
    }
  };

  const handlePromoteDraft = async (relPosixPath: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.promoteDraft(relPosixPath);
      applyIncomingSnapshot(res.snapshot);
      if (selectedNotePath === relPosixPath) {
        setSelectedNotePath(res.promoted.toRelPosixPath);
        setNotePreview(null);
      }
      setBanner({
        kind: "ok",
        text: `已转正归档至 ${res.promoted.toRelPosixPath}`,
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const formatPolicyLabel = (policy: OakNightlySessionPolicy) =>
    policy === "weekly"
      ? "每周一个会话"
      : policy === "reuse"
        ? "始终复用旧会话"
        : "每次新建会话";

  const handleSaveSchedule = async (overrides?: {
    active?: boolean;
    sessionPolicy?: OakNightlySessionPolicy;
    weeklyReportEnabled?: boolean;
  }) => {
    const nextActive = overrides?.active !== undefined ? overrides.active : schedActive;
    const nextPolicy = overrides?.sessionPolicy !== undefined ? overrides.sessionPolicy : schedPolicy;
    const nextWeekly =
      overrides?.weeklyReportEnabled !== undefined ? overrides.weeklyReportEnabled : schedWeeklyReport;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.configureSchedule({
        active: nextActive,
        time: schedTime,
        timeZone: schedTz,
        sessionPolicy: nextPolicy,
        weeklyReportEnabled: nextWeekly,
        ...(currentSessionId ? { currentSessionId } : {}),
      });
      setSchedActive(res.nightlySchedule.status === "active");
      setSchedPolicy(res.nightlySchedule.sessionPolicy ?? "new");
      setSchedWeeklyReport(Boolean(res.nightlySchedule.weeklyReportEnabled));
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              nightlySchedule: res.nightlySchedule,
              nightlyReview: res.nightlyReview,
              ...(res.workspaces ? { workspaces: res.workspaces } : {}),
            }
          : prev
      );
      const policyText = formatPolicyLabel(res.nightlySchedule.sessionPolicy ?? nextPolicy);
      const weeklyText = res.nightlySchedule.weeklyReportEnabled ? " + 周日自动周报" : "";
      setBanner({
        kind: "ok",
        text: nextActive
          ? `已开启每日 ${res.nightlySchedule.time} (${res.nightlySchedule.timeZone}) 自动复盘（${policyText}${weeklyText}）`
          : `已保存定时任务配置（${policyText}${weeklyText}，当前暂停）`,
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRunNightlyNow = async () => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.runScheduleNow({
        time: schedTime,
        timeZone: schedTz,
        sessionPolicy: schedPolicy,
        weeklyReportEnabled: schedWeeklyReport,
        ...(currentSessionId ? { currentSessionId } : {}),
      });
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              nightlySchedule: res.nightlySchedule,
              nightlyReview: res.nightlyReview,
              ...(res.workspaces ? { workspaces: res.workspaces } : {}),
            }
          : prev
      );
      if (res.runResult?.code === "schedule_execution_pending") {
        setBanner({
          kind: "ok",
          text: "复盘任务已在队列执行中（或处于 60 秒最小新建会话间隔内），请稍候在左侧会话列表查看。",
        });
      } else {
        setBanner({
          kind: "ok",
          text: "已触发新建后台复盘会话！Agent 正在跨工作区汇总会话并更新昨日/今日日记。",
        });
      }
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchVault = async (vaultPath: string) => {
    const target = vaultPath.trim();
    if (!target) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.switchVault(target, false);
      applyIncomingSnapshot(res.snapshot);
      setBanner({
        kind: "ok",
        text: `已切换知识库至 ${res.snapshot.resolvedVaultPath} 并对齐 .obsidian 配置`,
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleAlignObsidian = async () => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.alignObsidian(false);
      applyIncomingSnapshot(res.snapshot);
      setBanner({
        kind: "ok",
        text: "已无损补齐标准目录、模板、WorkOS.base 并对齐 .obsidian 核心插件设置",
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshTemplates = async () => {
    if (
      typeof window !== "undefined" &&
      typeof window.confirm === "function" &&
      !window.confirm("将用最新版本覆盖模板目录里的 3 个模板文件（技术卡、工作 SOP 卡、工作日记），你对它们的手动修改会丢失。继续？")
    ) {
      return;
    }
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.alignObsidian(false, true);
      applyIncomingSnapshot(res.snapshot);
      setBanner({ kind: "ok", text: "已刷新 3 个模板文件到最新版本" });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveFullConfig = async () => {
    if (!cfgDraft) return;
    setBusy(true);
    setBanner(null);
    try {
      const merged: ObsidianKitConfig = {
        ...cfgDraft,
        vault: {
          ...cfgDraft.vault,
          path: customVaultPath.trim() || cfgDraft.vault.path,
        },
      };
      const res = await oakClientApi.saveConfig(merged, true);
      applyIncomingSnapshot(res.snapshot);
      setBanner({
        kind: "ok",
        text: `配置已保存至 ${res.snapshot.configPath} 并立即生效`,
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const loadReviewNote = useCallback(async (relPosixPath: string) => {
    const clean = relPosixPath.trim();
    if (!clean) {
      setNotePreview(null);
      return;
    }
    setNoteLoading(true);
    try {
      const res = await oakClientApi.readNote(clean);
      setNotePreview({
        relPosixPath: res.relPosixPath,
        title: res.title,
        status: res.status,
        domain: res.domain,
        reviewed: res.reviewed,
        content: res.content,
        writable: res.writable,
        obsidianUri: res.obsidianUri,
      });
      setNoteRawDraft(res.content);
      setEditingNoteRaw(false);
      setShowDiscardBox(false);
      setDiscardReason("");
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setNoteLoading(false);
    }
  }, []);
  loadReviewNoteRef.current = loadReviewNote;

  useEffect(() => {
    if (tab === "review" && selectedNotePath) {
      if (!notePreview || notePreview.relPosixPath !== selectedNotePath) {
        void loadReviewNote(selectedNotePath);
      }
    }
  }, [tab, selectedNotePath, notePreview, loadReviewNote]);

  // 全库标题 + 标签 + 正文防抖检索（无 80 篇上限）
  useEffect(() => {
    const q = noteSearchQuery.trim();
    if (!q) {
      setRemoteSearchNotes(null);
      setRemoteSearchTotal(0);
      setSearchLoading(false);
      return;
    }
    let cancelled = false;
    setSearchLoading(true);
    const timer = setTimeout(() => {
      void oakClientApi
        .searchNotes({
          query: q,
          folder: navFolderFilter || undefined,
          limit: 300,
        })
        .then((res) => {
          if (cancelled) return;
          setRemoteSearchNotes(res.notes);
          setRemoteSearchTotal(res.totalMatched);
        })
        .catch(() => {
          if (!cancelled) {
            setRemoteSearchNotes(null);
          }
        })
        .finally(() => {
          if (!cancelled) setSearchLoading(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [noteSearchQuery, navFolderFilter]);

  const jumpToReviewNote = (relPosixPath: string) => {
    setNavSmartFilter("all");
    setNavFolderFilter("");
    setNoteSearchQuery("");
    setSelectedNotePath(relPosixPath);
    setTab("review");
    void loadReviewNote(relPosixPath);
  };

  const syncQuestionsState = (questions: OakQuestionItem[]) => {
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            collaboration: { ...prev.collaboration, questions },
          }
        : prev
    );
  };

  const syncFeedbackState = (feedback: OakDocFeedbackItem[], conventions?: OakWritingConvention[]) => {
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            collaboration: {
              ...prev.collaboration,
              feedback,
              ...(conventions ? { conventions } : {}),
            },
          }
        : prev
    );
  };

  const syncConventionsState = (conventions: OakWritingConvention[]) => {
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            collaboration: { ...prev.collaboration, conventions },
          }
        : prev
    );
  };

  const handleAddQuestion = async () => {
    const q = newQTitle.trim();
    if (!q) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.addQuestion({
        question: q,
        context: newQContext.trim() || undefined,
        relatedPath: newQRelated.trim() || undefined,
        source: "user",
      });
      syncQuestionsState(res.questions);
      setNewQTitle("");
      setNewQContext("");
      setNewQRelated("");
      setShowNewQuestionForm(false);
      setBanner({ kind: "ok", text: `已添加问题 [${res.item.id}]` });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleReplyQuestion = async (item: OakQuestionItem, markResolved: boolean) => {
    const replyText = (replyDrafts[item.id] ?? item.reply).trim();
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.updateQuestion({
        id: item.id,
        reply: replyText,
        ...(markResolved ? { status: "resolved", dispatchNow: Boolean(replyText) } : {}),
        ...(currentSessionId ? { currentSessionId } : {}),
      });
      syncQuestionsState(res.questions);
      if (markResolved && replyText) {
        if (res.dispatched?.scheduled) {
          void pollDispatchedTasks();
        }
        setBanner({
          kind: "ok",
          text: res.dispatched?.scheduled
            ? `已保存 [${item.id}] 决策并拉起 DSH 后台会话落地执行（顶部状态条自动跟踪进度）`
            : `已保存 [${item.id}] 决策（${res.dispatched?.error || "将在下次会话或凌晨复盘中自动落地"}）`,
        });
      } else {
        setBanner({
          kind: "ok",
          text: markResolved
            ? `已关闭 [${item.id}]`
            : `已保存 [${item.id}] 的回复草稿（未触发落地）`,
        });
      }
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleQuestionStatus = async (item: OakQuestionItem) => {
    const nextStatus = item.status === "resolved" ? "open" : "resolved";
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.updateQuestion({
        id: item.id,
        status: nextStatus,
      });
      syncQuestionsState(res.questions);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRequeueQuestionFollowup = async (item: OakQuestionItem) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.updateQuestion({
        id: item.id,
        followupHandled: false,
      });
      syncQuestionsState(res.questions);
      setBanner({
        kind: "ok",
        text: `已将 [${item.id}] 退回「已回复·待落地」，可重新派发或在下一次会话中执行`,
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveQuestion = async (id: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.removeQuestion(id);
      syncQuestionsState(res.questions);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRawNote = async () => {
    if (!notePreview) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.saveNoteContent({
        relPosixPath: notePreview.relPosixPath,
        content: noteRawDraft,
      });
      applyIncomingSnapshot(res.snapshot);
      setNotePreview((prev) => (prev ? { ...prev, content: noteRawDraft } : prev));
      setEditingNoteRaw(false);
      setBanner({ kind: "ok", text: `已保存修改至 ${notePreview.relPosixPath}` });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitFeedback = async (runNow: boolean) => {
    const target = selectedNotePath.trim();
    const comment = fbComment.trim();
    if (!target || !comment) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.addFeedback({
        targetPath: target,
        scope: fbScope,
        comment,
        promoteToSpec: fbPromoteSpec,
        runNow,
        ...(currentSessionId ? { currentSessionId } : {}),
      });
      syncFeedbackState(res.feedback, res.conventions);
      setFbComment("");
      if (runNow) {
        if (res.dispatched?.scheduled) {
          void pollDispatchedTasks();
        }
        setBanner({
          kind: res.dispatched?.scheduled ? "ok" : "err",
          text: res.dispatched?.scheduled
            ? `已拉起 DSH 后台会话按建议修改《${res.item.targetTitle || target}》${fbPromoteSpec ? "（并自动提炼候选规范供你确认）" : ""}（顶部状态条自动跟踪进度并在完成后刷新）`
            : res.dispatched?.error || "批注已保存，将在下次复盘中处理",
        });
      } else {
        setBanner({
          kind: "ok",
          text: `修改建议 [${res.item.id}] 已加入待改队列${fbPromoteSpec ? "（改稿时将同步提炼候选规范）" : ""}`,
        });
      }
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleDispatchCollaboration = async (
    mode: "all" | "feedback" | "questions",
    feedbackId?: string
  ) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.dispatchCollaboration({
        mode,
        feedbackId,
        ...(currentSessionId ? { currentSessionId } : {}),
      });
      void pollDispatchedTasks();
      setBanner({
        kind: "ok",
        text: "已拉起独立 DSH 后台会话执行改稿与决策落地（顶部状态条自动跟踪进度并在完成后刷新）。",
      });
      void res;
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleFeedbackStatus = async (item: OakDocFeedbackItem) => {
    const nextStatus = item.status === "applied" ? "pending" : "applied";
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.updateFeedback({ id: item.id, status: nextStatus });
      syncFeedbackState(res.feedback);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleExtractSpecFromFeedback = async (item: OakDocFeedbackItem) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.extractSpecFromFeedback(item.id, currentSessionId);
      syncFeedbackState(res.feedback);
      void pollDispatchedTasks();
      setBanner({
        kind: "ok",
        text: `已拉起 DSH 从批注 [${item.id}] 提炼脱离上下文的通用「候选规范」（顶部状态条自动跟踪进度并在完成后刷新）`,
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveFeedback = async (id: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.removeFeedback(id);
      syncFeedbackState(res.feedback);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleApproveCandidateConvention = async (conv: OakWritingConvention) => {
    const draft = candidateDrafts[conv.id];
    const finalCat = draft?.category ?? conv.category;
    const finalRule = (draft?.rule ?? conv.rule).trim();
    if (!finalRule) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.updateConvention({
        id: conv.id,
        category: finalCat,
        rule: finalRule,
        status: "active",
      });
      syncConventionsState(res.conventions);
      setCandidateDrafts((prev) => {
        const next = { ...prev };
        delete next[conv.id];
        return next;
      });
      setBanner({
        kind: "ok",
        text: `已确认启用规范 [${conv.id}]，已实时注入全局系统提示词`,
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleAddConvention = async () => {
    const rule = newSpecRule.trim();
    if (!rule) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.addConvention({
        category: newSpecCategory,
        status: "active",
        rule,
        source: "manual",
      });
      syncConventionsState(res.conventions);
      setNewSpecRule("");
      setBanner({
        kind: "ok",
        text: res.deduplicated
          ? "该条规范已存在（若原为候选状态已直接升级为正式生效）"
          : `已写入《编写规范》[${res.item.id}]，下一轮对话立即生效`,
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEditConvention = async (id: string) => {
    const rule = editingSpecRule.trim();
    if (!rule) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.updateConvention({
        id,
        category: editingSpecCat,
        rule,
      });
      syncConventionsState(res.conventions);
      setEditingSpecId("");
      setBanner({ kind: "ok", text: `已更新规范 [${id}]` });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveConvention = async (id: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.removeConvention(id);
      syncConventionsState(res.conventions);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const openQuestionsCount = snapshot
    ? snapshot.collaboration.questions.filter((q) => q.status === "open").length
    : 0;
  const unhandledResolvedCount = snapshot
    ? snapshot.collaboration.questions.filter(
        (q) => q.status === "resolved" && !q.followupHandled && q.reply.trim().length > 0
      ).length
    : 0;
  const pendingFeedbackCount = snapshot
    ? snapshot.collaboration.feedback.filter((f) => f.status === "pending").length
    : 0;
  const uncheckedTodosCount = snapshot
    ? snapshot.daily.todos.filter((t) => !t.checked).length
    : 0;

  const candidateConventions = useMemo(
    () =>
      snapshot
        ? snapshot.collaboration.conventions.filter((c) => c.status === "candidate")
        : [],
    [snapshot]
  );
  const activeConventions = useMemo(
    () =>
      snapshot
        ? snapshot.collaboration.conventions.filter((c) => c.status !== "candidate")
        : [],
    [snapshot]
  );

  // Pending feedback count map by note path
  const pendingFbByPath = useMemo(() => {
    const map = new Map<string, number>();
    if (!snapshot) return map;
    for (const fb of snapshot.collaboration.feedback) {
      if (fb.status === "pending") {
        map.set(fb.targetPath, (map.get(fb.targetPath) ?? 0) + 1);
      }
    }
    return map;
  }, [snapshot]);

  // Folder tree with top-level & second-level counts
  const folderTree = useMemo(() => {
    if (!snapshot) return [];
    const topMap = new Map<
      string,
      { folder: string; count: number; children: Map<string, number> }
    >();
    for (const note of snapshot.collaboration.reviewableNotes) {
      const top = note.folder || "根目录";
      let entry = topMap.get(top);
      if (!entry) {
        entry = { folder: top, count: 0, children: new Map() };
        topMap.set(top, entry);
      }
      entry.count += 1;
      if (note.subFolder && note.subFolder !== top && note.subFolder.startsWith(`${top}/`)) {
        const twoLevel = note.subFolder.split("/").slice(0, 2).join("/");
        entry.children.set(twoLevel, (entry.children.get(twoLevel) ?? 0) + 1);
      }
    }
    return Array.from(topMap.values()).sort((a, b) => a.folder.localeCompare(b.folder));
  }, [snapshot]);

  const navCounts = useMemo(() => {
    const allNotes = snapshot?.collaboration.reviewableNotes ?? [];
    const cutoff48h = Date.now() - 48 * 3600 * 1000;
    const draftsPrefix = snapshot
      ? snapshot.config.vault.dirs.devNotes.split("/")[0] || "40_AI_Drafts"
      : "40_AI_Drafts";
    let toReview = 0;
    let drafts = 0;
    let pendingFb = 0;
    for (const n of allNotes) {
      const hasFb = (pendingFbByPath.get(n.relPosixPath) ?? 0) > 0;
      const isDraft = n.status === "draft" || (n.folder === draftsPrefix && n.status !== "verified");
      if (!n.reviewed && (n.mtimeMs >= cutoff48h || isDraft || hasFb)) toReview += 1;
      if (isDraft && !n.reviewed) drafts += 1;
      if (hasFb) pendingFb += 1;
    }
    return {
      all: allNotes.length,
      toReview,
      drafts,
      pendingFb,
    };
  }, [snapshot, pendingFbByPath]);

  const filteredReviewNotes = useMemo(() => {
    if (!snapshot) return [];
    const q = noteSearchQuery.trim().toLowerCase();
    // 若用户输入了搜索词：优先使用服务端全库正文检索结果；返回前先用本地标题/路径即时兜底
    const baseList: OakReviewableNoteItem[] = q
      ? (remoteSearchNotes ??
        snapshot.collaboration.reviewableNotes.filter(
          (n) =>
            n.title.toLowerCase().includes(q) ||
            n.relPosixPath.toLowerCase().includes(q) ||
            (n.tags ?? []).some((t) => t.toLowerCase().includes(q))
        ))
      : snapshot.collaboration.reviewableNotes;

    const cutoff48h = Date.now() - 48 * 3600 * 1000;
    const draftsPrefix = snapshot.config.vault.dirs.devNotes.split("/")[0] || "40_AI_Drafts";

    return baseList.filter((n) => {
      if (
        navFolderFilter &&
        n.relPosixPath !== navFolderFilter &&
        !n.relPosixPath.startsWith(`${navFolderFilter}/`) &&
        n.folder !== navFolderFilter
      ) {
        return false;
      }
      const hasFb = (pendingFbByPath.get(n.relPosixPath) ?? 0) > 0;
      const isDraft = n.status === "draft" || (n.folder === draftsPrefix && n.status !== "verified");
      // 搜索关键词激活时默认跨所有智能时间范围检索，除非切了待审草稿/待改批注
      if (!q) {
        if (navSmartFilter === "to_review" && (n.reviewed || (n.mtimeMs < cutoff48h && !isDraft && !hasFb))) {
          return false;
        }
      }
      if (navSmartFilter === "drafts" && (!isDraft || n.reviewed)) {
        return false;
      }
      if (navSmartFilter === "pending_fb" && !hasFb) {
        return false;
      }
      return true;
    });
  }, [
    snapshot,
    noteSearchQuery,
    remoteSearchNotes,
    navFolderFilter,
    navSmartFilter,
    pendingFbByPath,
  ]);

  const handleMarkNoteReviewed = async (relPosixPath: string, reviewed: boolean) => {
    const curTitle = notePreview?.title || relPosixPath;
    const curIdx = filteredReviewNotes.findIndex((n) => n.relPosixPath === relPosixPath);
    const nextCandidate =
      reviewed && curIdx >= 0
        ? (filteredReviewNotes[curIdx + 1] ?? filteredReviewNotes[curIdx - 1] ?? null)
        : null;

    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.markNoteReviewed({ relPosixPath, reviewed });
      applyIncomingSnapshot(res.snapshot);

      if (reviewed) {
        const promoSuffix = res.promotedToVerified ? "（草稿已同步转正 verified）" : "";
        if (nextCandidate && nextCandidate.relPosixPath !== relPosixPath) {
          setSelectedNotePath(nextCandidate.relPosixPath);
          void loadReviewNote(nextCandidate.relPosixPath);
          setBanner({
            kind: "ok",
            text: `已确认《${curTitle}》无需修改${promoSuffix}，已自动跳至下一篇`,
          });
        } else if (navSmartFilter === "to_review" || navSmartFilter === "drafts") {
          setSelectedNotePath("");
          setNotePreview(null);
          setBanner({
            kind: "ok",
            text: `已确认《${curTitle}》无需修改${promoSuffix}，当前待审列表已全部清零！`,
          });
        } else {
          setNotePreview((prev) =>
            prev && prev.relPosixPath === relPosixPath
              ? {
                  ...prev,
                  reviewed: true,
                  ...(res.promotedToVerified ? { status: "verified" } : {}),
                }
              : prev
          );
          setBanner({
            kind: "ok",
            text: `已确认《${curTitle}》无需修改${promoSuffix}`,
          });
        }
      } else {
        setNotePreview((prev) =>
          prev && prev.relPosixPath === relPosixPath ? { ...prev, reviewed: false } : prev
        );
        setBanner({
          kind: "ok",
          text: `已将《${curTitle}》放回待审状态`,
        });
      }
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const openInvestigateBox = () => {
    setShowInvestigateBox((prev) => {
      const next = !prev;
      if (next) {
        setShowDiscardBox(false);
        if (!investigateWorkspaceCwd && snapshot) {
          const workspaces = snapshot.workspaces ?? [];
          const curWs = currentSessionId
            ? workspaces.find((w) => w.sessionIds.includes(currentSessionId))
            : undefined;
          const nonVaultWs = workspaces.find(
            (w) => w.path.toLowerCase() !== snapshot.resolvedVaultPath.toLowerCase()
          );
          const pick = curWs ?? nonVaultWs ?? workspaces[0];
          if (pick) setInvestigateWorkspaceCwd(pick.path);
        }
      }
      return next;
    });
  };

  const handleInvestigateInWorkspace = async () => {
    if (!notePreview) return;
    const cwd = investigateWorkspaceCwd.trim();
    const q = investigateQuestion.trim();
    if (!cwd) {
      setBanner({ kind: "err", text: "请先选择要排查的目标项目工作区" });
      return;
    }
    if (!q) {
      setBanner({ kind: "err", text: "请先填写需要排查的疑点说明" });
      return;
    }
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.investigateNoteInWorkspace({
        relPosixPath: notePreview.relPosixPath,
        workspaceCwd: cwd,
        question: q,
        alsoRecordFeedback: investigateRecordFeedback,
      });
      if (res.feedback) {
        syncFeedbackState(res.feedback);
      }
      const wsTitle =
        (snapshot?.workspaces ?? []).find((w) => w.path === cwd)?.title ?? cwd;
      setShowInvestigateBox(false);
      setInvestigateQuestion("");
      void pollDispatchedTasks();
      setBanner({
        kind: "ok",
        text: `已在项目「${wsTitle}」中拉起排查会话！Agent 将对照源码/论文核查《${notePreview.title}》并在确认后回写修正（顶部状态条自动跟踪进度）。`,
      });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleArchiveDiscardNote = async () => {
    if (!notePreview) return;
    const targetPath = notePreview.relPosixPath;
    const targetTitle = notePreview.title || targetPath;
    const curIdx = filteredReviewNotes.findIndex((n) => n.relPosixPath === targetPath);
    const nextCandidate =
      curIdx >= 0
        ? (filteredReviewNotes[curIdx + 1] ?? filteredReviewNotes[curIdx - 1] ?? null)
        : null;
    const cleanReason = discardReason.trim();
    const shouldExtract = Boolean(discardExtractRule && cleanReason);

    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.archiveDiscardNote({
        relPosixPath: targetPath,
        reason: cleanReason || undefined,
        extractRule: shouldExtract,
        ...(currentSessionId ? { currentSessionId } : {}),
      });
      applyIncomingSnapshot(res.snapshot);
      setShowDiscardBox(false);
      setDiscardReason("");

      const ruleSuffix = shouldExtract
        ? res.dispatched?.scheduled
          ? "，并已让 DSH 提炼「不建档边界」候选规范（稍后刷新审核）"
          : "（归档成功，候选规范提炼未触发）"
        : "";

      if (nextCandidate && nextCandidate.relPosixPath !== targetPath) {
        setSelectedNotePath(nextCandidate.relPosixPath);
        void loadReviewNote(nextCandidate.relPosixPath);
        setBanner({
          kind: "ok",
          text: `已将《${targetTitle}》移入归档 (${res.archivedRelPosixPath || "90_Archive/Deleted"})${ruleSuffix}，已自动跳至下一篇`,
        });
      } else {
        setSelectedNotePath("");
        setNotePreview(null);
        setBanner({
          kind: "ok",
          text: `已将《${targetTitle}》移入归档 (${res.archivedRelPosixPath || "90_Archive/Deleted"})${ruleSuffix}`,
        });
      }
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const renderCandidateConventionsCard = (): ReactNode => {
    if (candidateConventions.length === 0) return null;
    return (
      <div className="oak-ui-card oak-ui-candidate-card">
        <div className="oak-ui-card-head">
          <div className="oak-ui-card-title">
            <span>待确认的候选编写规范（AI 提炼）</span>
            <span className="oak-ui-badge oak-ui-badge-warn">
              待审核 {candidateConventions.length}
            </span>
          </div>
          <span className="oak-ui-card-desc">
            以下通用规则由 DSH 从你的修改建议或对话习惯中提取，可直接微调措辞并点击「确认启用」后正式生效
          </span>
        </div>

        <div className="oak-ui-note-list">
          {candidateConventions.map((conv) => {
            const draft = candidateDrafts[conv.id] ?? {
              category: conv.category,
              rule: conv.rule,
            };
            return (
              <div key={conv.id} className="oak-ui-q-card">
                <div className="oak-ui-row">
                  <select
                    className="oak-ui-select"
                    value={draft.category}
                    disabled={busy}
                    onChange={(e: ChangeEvent<HTMLSelectElement>) =>
                      setCandidateDrafts((prev) => ({
                        ...prev,
                        [conv.id]: {
                          category: e.target.value as WritingConventionCategory,
                          rule: draft.rule,
                        },
                      }))
                    }
                  >
                    {(["tone", "format", "content", "ban"] as WritingConventionCategory[]).map(
                      (cat) => (
                        <option key={cat} value={cat}>
                          {SPEC_CATEGORY_LABELS[cat]}
                        </option>
                      )
                    )}
                  </select>
                  <input
                    type="text"
                    className="oak-ui-input"
                    style={{ flex: 1, minWidth: 220 }}
                    value={draft.rule}
                    disabled={busy}
                    onChange={(e: ChangeEvent<HTMLInputElement>) =>
                      setCandidateDrafts((prev) => ({
                        ...prev,
                        [conv.id]: {
                          category: draft.category,
                          rule: e.target.value,
                        },
                      }))
                    }
                    onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                      if (e.key === "Enter" && !e.nativeEvent?.isComposing) {
                        e.preventDefault();
                        void handleApproveCandidateConvention(conv);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                    disabled={busy || !draft.rule.trim()}
                    onClick={() => void handleApproveCandidateConvention(conv)}
                  >
                    ✓ 确认启用
                  </button>
                  <button
                    type="button"
                    className="oak-ui-btn oak-ui-btn-sm"
                    disabled={busy}
                    onClick={() => void handleRemoveConvention(conv.id)}
                  >
                    驳回
                  </button>
                </div>
                {conv.reason || conv.source ? (
                  <div className="oak-ui-subtitle">
                    提炼依据：{conv.reason || conv.source}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const rootClass =
    mode === "sidebar"
      ? "oak-ui-root oak-ui-root-sidebar"
      : mode === "embedded"
        ? "oak-ui-root oak-ui-root-embedded"
        : "oak-ui-root oak-ui-root-page";

  return (
    <div className={rootClass}>
      <div className="oak-ui-inner">
        {/* Header */}
        <div className="oak-ui-header">
          <div className="oak-ui-brand">
            <div className="oak-ui-brand-icon">
              <ObsidianGemIcon size={18} />
            </div>
            <div className="oak-ui-title-wrap">
              <div className="oak-ui-title">
                <span>Obsidian WorkOS 控制台</span>
                {snapshot ? (
                  <span
                    className={`oak-ui-badge ${snapshot.vaultExists ? "oak-ui-badge-ok" : "oak-ui-badge-warn"}`}
                  >
                    <span className="oak-ui-dot" />
                    <span>{snapshot.vaultExists ? snapshot.vaultName : "知识库路径不存在"}</span>
                  </span>
                ) : null}
                {snapshot?.activeBackend ? (
                  <span className="oak-ui-badge">{snapshot.activeBackend}</span>
                ) : null}
              </div>
              {snapshot ? (
                <div className="oak-ui-subtitle" title={snapshot.resolvedVaultPath}>
                  {snapshot.resolvedVaultPath}
                </div>
              ) : null}
            </div>
          </div>

          <div className="oak-ui-actions">
            {snapshot?.vaultExists ? (
              <>
                <a
                  className="oak-ui-btn oak-ui-btn-sm"
                  href={snapshot.todayObsidianUri}
                  onClick={(e: MouseEvent<HTMLAnchorElement>) => {
                    e.preventDefault();
                    void handleOpenInObsidian({
                      relPosixPath: snapshot.daily.relPosixPath,
                      ensureDailyDate: snapshot.daily.date,
                    });
                  }}
                >
                  打开今日日记
                </a>
                <a
                  className="oak-ui-btn oak-ui-btn-sm"
                  href={snapshot.workOsObsidianUri}
                  onClick={(e: MouseEvent<HTMLAnchorElement>) => {
                    e.preventDefault();
                    void handleOpenInObsidian({ relPosixPath: "WorkOS.base" });
                  }}
                >
                  WorkOS.base
                </a>
              </>
            ) : null}
            <button
              type="button"
              className="oak-ui-btn oak-ui-btn-sm"
              disabled={loading || busy}
              onClick={() => void refresh(selectedDate || undefined)}
            >
              {loading ? "加载中..." : "刷新"}
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="oak-ui-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "today"}
            className={`oak-ui-tab ${tab === "today" ? "oak-ui-tab-active" : ""}`}
            onClick={() => setTab("today")}
          >
            今日工作台
            {openQuestionsCount + uncheckedTodosCount > 0
              ? ` (${openQuestionsCount + uncheckedTodosCount})`
              : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "review"}
            className={`oak-ui-tab ${tab === "review" ? "oak-ui-tab-active" : ""}`}
            onClick={() => setTab("review")}
          >
            审阅与规范
            {pendingFeedbackCount + candidateConventions.length > 0
              ? ` (${pendingFeedbackCount + candidateConventions.length})`
              : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "nightly"}
            className={`oak-ui-tab ${tab === "nightly" ? "oak-ui-tab-active" : ""}`}
            onClick={() => setTab("nightly")}
          >
            凌晨自动复盘
            {snapshot?.nightlySchedule.status === "active" ? " ●" : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "config"}
            className={`oak-ui-tab ${tab === "config" ? "oak-ui-tab-active" : ""}`}
            onClick={() => setTab("config")}
          >
            知识库与护栏配置
          </button>
        </div>

        {/* Prompt Injection Health Warning (only shown on failure) */}
        {snapshot?.promptInjection && !snapshot.promptInjection.ok ? (
          <div className="oak-ui-banner oak-ui-banner-warn">
            <span>
              ⚠️ 写作规范与待落地决策的系统提示词注入失败：{snapshot.promptInjection.error || "未知错误"}（请检查知识库路径或台账文件权限）
            </span>
          </div>
        ) : null}

        {/* Prompt Injection Health Warning (only shown on failure) */}
        {snapshot?.promptInjection && !snapshot.promptInjection.ok ? (
          <div className="oak-ui-banner oak-ui-banner-warn">
            <span>
              ⚠️ 写作规范与待落地决策的系统提示词注入失败：{snapshot.promptInjection.error || "未知错误"}（请检查知识库路径或台账文件权限）
            </span>
          </div>
        ) : null}

        {/* Feedback Banner */}
        {banner ? (
          <div className={`oak-ui-banner ${banner.kind === "ok" ? "oak-ui-banner-ok" : "oak-ui-banner-err"}`}>
            <span>{banner.text}</span>
            <button
              type="button"
              className="oak-ui-chip-del"
              onClick={() => setBanner(null)}
              aria-label="关闭提示"
            >
              ×
            </button>
          </div>
        ) : null}

        {/* Background Dispatched Task Monitor Bar */}
        {(() => {
          const visibleTasks = dispatchedTasks.filter(
            (t) => t.state === "running" || t.state === "queued" || !dismissedDoneIds[t.id]
          );
          if (visibleTasks.length === 0) return null;
          const activeTasks = visibleTasks.filter(
            (t) => t.state === "running" || t.state === "queued"
          );
          const errorTasks = visibleTasks.filter((t) => t.state === "error");
          const doneTasks = visibleTasks.filter((t) => t.state === "done");
          const hasActive = activeTasks.length > 0;
          const primaryTask = activeTasks[0] ?? errorTasks[0] ?? doneTasks[0];
          const dotClass = hasActive
            ? "oak-ui-task-dot oak-ui-task-dot-running"
            : errorTasks.length > 0
              ? "oak-ui-task-dot oak-ui-task-dot-error"
              : "oak-ui-task-dot oak-ui-task-dot-done";
          const stateLabel = (state: OakDispatchedTaskItem["state"]) =>
            state === "running"
              ? "执行中"
              : state === "queued"
                ? "排队中"
                : state === "error"
                  ? "失败"
                  : "已完成";
          const formatTaskTime = (ts?: string) => {
            if (!ts) return "";
            try {
              return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
            } catch {
              return "";
            }
          };

          return (
            <div className={`oak-ui-task-bar ${hasActive ? "oak-ui-task-bar-active" : ""}`}>
              <div className="oak-ui-task-bar-head">
                <div className="oak-ui-row" style={{ gap: 7, minWidth: 0, flex: 1 }}>
                  <span className={dotClass} />
                  <span style={{ fontWeight: 500 }}>
                    {hasActive
                      ? `后台处理中 (${activeTasks.length})`
                      : errorTasks.length > 0
                        ? `后台任务异常 (${errorTasks.length})`
                        : `近期后台任务已完成 (${doneTasks.length})`}
                  </span>
                  {primaryTask ? (
                    <span
                      className="oak-ui-subtitle"
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={primaryTask.title}
                    >
                      · {primaryTask.title}
                      {visibleTasks.length > 1 ? ` 等 ${visibleTasks.length} 项` : ""}
                    </span>
                  ) : null}
                </div>
                <div className="oak-ui-row" style={{ gap: 6 }}>
                  {hasActive ? (
                    <span className="oak-ui-subtitle" style={{ fontSize: 11 }}>
                      每 4s 自动跟踪，完成后自动刷新
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="oak-ui-btn"
                    style={{ padding: "2px 8px", fontSize: 11 }}
                    onClick={() => setShowTaskQueue((v) => !v)}
                  >
                    {showTaskQueue ? "收起明细" : `查看明细 (${visibleTasks.length})`}
                  </button>
                  {!hasActive ? (
                    <button
                      type="button"
                      className="oak-ui-chip-del"
                      title="隐藏已完成记录"
                      aria-label="隐藏已完成记录"
                      onClick={() => {
                        const next: Record<string, true> = { ...dismissedDoneIds };
                        for (const t of visibleTasks) {
                          if (t.state === "done" || t.state === "error") {
                            next[t.id] = true;
                          }
                        }
                        setDismissedDoneIds(next);
                        setShowTaskQueue(false);
                      }}
                    >
                      ×
                    </button>
                  ) : null}
                </div>
              </div>

              {showTaskQueue ? (
                <div className="oak-ui-task-list">
                  {visibleTasks.map((task) => (
                    <div key={task.id} className="oak-ui-task-item">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="oak-ui-row" style={{ gap: 6 }}>
                          <span className={`oak-ui-task-badge oak-ui-task-badge-${task.state}`}>
                            {stateLabel(task.state)}
                          </span>
                          <span
                            style={{
                              fontWeight: 500,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={task.title}
                          >
                            {task.title}
                          </span>
                        </div>
                        {task.error ? (
                          <div style={{ color: "var(--oak-danger)", fontSize: 11, marginTop: 2 }}>
                            {task.error}
                          </div>
                        ) : null}
                      </div>
                      <span className="oak-ui-subtitle oak-ui-mono" style={{ fontSize: 11 }}>
                        {formatTaskTime(task.deliveredAt || task.scheduledAt || task.createdAt)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })()}

        {!snapshot && loading ? (
          <div className="oak-ui-card">正在读取本机 Obsidian 知识库状态与定时复盘配置...</div>
        ) : null}

        {/* ==================== TAB 1: TODAY WORKBENCH ==================== */}
        {snapshot && tab === "today" ? (
          <>
            <div className="oak-ui-nightly-bar">
              <NightlyReviewBar
                review={snapshot.nightlyReview}
                schedule={snapshot.nightlySchedule}
                time={snapshot.nightlySchedule.time || "03:30"}
                busy={busy}
                onEnable={() => void handleSaveSchedule({ active: true })}
              />
            </div>

            <div className="oak-ui-stats-grid">
              <div className="oak-ui-stat-box">
                <span className="oak-ui-stat-num">{openQuestionsCount}</span>
                <span className="oak-ui-stat-label">待我决策问题</span>
              </div>
              <div className="oak-ui-stat-box">
                <span className="oak-ui-stat-num">
                  {uncheckedTodosCount} / {snapshot.daily.todos.length}
                </span>
                <span className="oak-ui-stat-label">未完成今日待办</span>
              </div>
              <div className="oak-ui-stat-box">
                <span className="oak-ui-stat-num">{pendingFeedbackCount}</span>
                <span className="oak-ui-stat-label">待改文章批注</span>
              </div>
              <div className="oak-ui-stat-box">
                <span className="oak-ui-stat-num">
                  {activeConventions.length}
                  {candidateConventions.length > 0 ? ` (+${candidateConventions.length} 待确认)` : ""}
                </span>
                <span className="oak-ui-stat-label">生效编写规范</span>
              </div>
            </div>

            <ActivityHeatmap
              key={snapshot.resolvedVaultPath}
              activity={snapshot.activityHeatmap ?? []}
              mode={mode}
              selectedDate={selectedDate}
              disabled={loading || busy || !snapshot.vaultExists}
              onSwitchDay={(date) => void refresh(date)}
              onCreateDay={(date) => {
                const dailyDir = snapshot.config.vault.dirs.dailyLogs.replace(/\\/g, "/").replace(/\/+$/, "");
                void handleOpenInObsidian({ relPosixPath: `${dailyDir}/${date}.md`, ensureDailyDate: date });
              }}
            />

            {(() => {
              const health = snapshot.vaultHealth ?? {
                totalNotes: 0,
                orphans: [],
                orphanCount: 0,
                brokenLinks: [],
                brokenLinkCount: 0,
                staleDrafts: [],
                staleDraftCount: 0,
                score: 100,
              };
              const usage = snapshot.usage ?? {
                total: 0,
                today: 0,
                last7: 0,
                last30: 0,
                byTool: [],
                daily: [],
              };
              const brokenLinks = health.brokenLinks ?? [];
              const orphans = health.orphans ?? [];
              const staleDrafts = health.staleDrafts ?? [];
              const reviewDue = health.reviewDue ?? [];
              const reviewDueCount = health.reviewDueCount ?? 0;
              const hasHealthIssues =
                health.orphanCount > 0 ||
                health.brokenLinkCount > 0 ||
                health.staleDraftCount > 0 ||
                reviewDueCount > 0;
              const scoreBadgeClass =
                health.score >= 85 ? "oak-ui-badge oak-ui-badge-ok" : "oak-ui-badge oak-ui-badge-warn";
              const topTools = (usage.byTool ?? []).slice(0, 6);

              return (
                <div className="oak-ui-card">
                  <div className="oak-ui-card-head">
                    <div className="oak-ui-card-title">
                      <span>知识库健康与使用概览</span>
                      <span className={scoreBadgeClass}>健康分 {health.score}/100</span>
                    </div>
                    {hasHealthIssues ? (
                      <button
                        type="button"
                        className="oak-ui-btn oak-ui-btn-sm"
                        onClick={() => setShowHealthDetails((v) => !v)}
                      >
                        {showHealthDetails ? "收起详情" : "查看待处理项"}
                      </button>
                    ) : null}
                  </div>

                  <div className="oak-ui-health-grid">
                    <div className="oak-ui-health-col">
                      <div className="oak-ui-stat-label">知识库体检（共 {health.totalNotes} 篇笔记）</div>
                      <div className="oak-ui-health-metrics">
                        <span>
                          孤立笔记 <strong>{health.orphanCount}</strong>
                        </span>
                        <span>
                          断链 <strong>{health.brokenLinkCount}</strong>
                        </span>
                        <span>
                          陈旧草稿 <strong>{health.staleDraftCount}</strong>
                        </span>
                        <span>
                          待复审 <strong>{reviewDueCount}</strong>
                        </span>
                      </div>
                      {showHealthDetails && hasHealthIssues ? (
                        <div className="oak-ui-health-details">
                          {brokenLinks.length > 0 ? (
                            <div>
                              断链示例：
                              {brokenLinks
                                .slice(0, 3)
                                .map((b) => `${b.source} → [[${b.target}]]`)
                                .join("；")}
                            </div>
                          ) : null}
                          {orphans.length > 0 ? (
                            <div>孤立笔记：{orphans.slice(0, 4).join("、")}</div>
                          ) : null}
                          {staleDrafts.length > 0 ? (
                            <div>陈旧草稿（&gt;14天）：{staleDrafts.slice(0, 4).join("、")}</div>
                          ) : null}
                          {reviewDue.length > 0 ? (
                            <div>已转正超 180 天未复核：{reviewDue.slice(0, 4).join("、")}</div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <div className="oak-ui-health-col">
                      <div className="oak-ui-stat-label">Agent 工具调用统计</div>
                      <div className="oak-ui-health-metrics">
                        <span>
                          今日 <strong>{usage.today}</strong>
                        </span>
                        <span>
                          近 7 天 <strong>{usage.last7}</strong>
                        </span>
                        <span>
                          累计 <strong>{usage.total}</strong>
                        </span>
                      </div>
                      <UsageSparkBars daily={usage.daily ?? []} />
                      {topTools.length > 0 ? (
                        <div className="oak-ui-tool-tags">
                          {topTools.map((t) => (
                            <span key={t.name} className="oak-ui-tool-tag">
                              {t.name} ×{t.count}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <div className="oak-ui-stat-label">暂无工具调用记录</div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* 1. Pending Questions & Decisions Card */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-head">
                <div className="oak-ui-card-title">
                  <span>待我决策的问题</span>
                  <span
                    className={`oak-ui-badge ${openQuestionsCount > 0 ? "oak-ui-badge-warn" : "oak-ui-badge-ok"}`}
                  >
                    待回答 {openQuestionsCount}
                  </span>
                  {unhandledResolvedCount > 0 ? (
                    <span className="oak-ui-badge">已回复待落地 {unhandledResolvedCount}</span>
                  ) : null}
                </div>
                <div className="oak-ui-row">
                  {unhandledResolvedCount > 0 ? (
                    <button
                      type="button"
                      className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                      disabled={busy}
                      onClick={() => void handleDispatchCollaboration("questions")}
                      title="启动独立 DSH 会话，将你刚拍板的结论同步更新到关联文档和今日日记"
                    >
                      让 DSH 落地已回复决策 ({unhandledResolvedCount})
                    </button>
                  ) : null}
                  <div className="oak-ui-row" style={{ gap: 4 }}>
                    <button
                      type="button"
                      className={`oak-ui-btn oak-ui-btn-sm ${questionFilter === "actionable" ? "oak-ui-btn-primary" : ""}`}
                      onClick={() => setQuestionFilter("actionable")}
                    >
                      待处理 ({openQuestionsCount + unhandledResolvedCount})
                    </button>
                    <button
                      type="button"
                      className={`oak-ui-btn oak-ui-btn-sm ${questionFilter === "handled" ? "oak-ui-btn-primary" : ""}`}
                      onClick={() => setQuestionFilter("handled")}
                    >
                      已落地 ({snapshot.collaboration.questions.filter((q) => q.status === "resolved" && q.followupHandled && q.reply.trim().length > 0).length})
                    </button>
                    <button
                      type="button"
                      className={`oak-ui-btn oak-ui-btn-sm ${questionFilter === "all" ? "oak-ui-btn-primary" : ""}`}
                      onClick={() => setQuestionFilter("all")}
                    >
                      全部 ({snapshot.collaboration.questions.length})
                    </button>
                  </div>
                  <button
                    type="button"
                    className="oak-ui-btn oak-ui-btn-sm"
                    onClick={() => setShowNewQuestionForm((v) => !v)}
                  >
                    {showNewQuestionForm ? "收起" : "+ 新增问题"}
                  </button>
                  <a
                    className="oak-ui-btn oak-ui-btn-sm"
                    href={snapshot.collaboration.uris.questions}
                    onClick={(e: MouseEvent<HTMLAnchorElement>) => {
                      e.preventDefault();
                      void handleOpenInObsidian({ relPosixPath: snapshot.collaboration.relPaths.questionsRelPath });
                    }}
                  >
                    台账文件
                  </a>
                </div>
              </div>

              {showNewQuestionForm ? (
                <div className="oak-ui-q-card">
                  <div className="oak-ui-label">新增待决策或待核实问题</div>
                  <input
                    type="text"
                    className="oak-ui-input"
                    placeholder="问题内容（必填，例如：订单导出是同步做还是拆异步任务？）"
                    value={newQTitle}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => setNewQTitle(e.target.value)}
                  />
                  <div className="oak-ui-field-grid">
                    <input
                      type="text"
                      className="oak-ui-input"
                      placeholder="可选：背景或候选方案对比"
                      value={newQContext}
                      onChange={(e: ChangeEvent<HTMLInputElement>) => setNewQContext(e.target.value)}
                    />
                    <input
                      type="text"
                      className="oak-ui-input oak-ui-mono"
                      placeholder="可选：关联文档相对路径（如 30_Projects/xxx.md）"
                      value={newQRelated}
                      onChange={(e: ChangeEvent<HTMLInputElement>) => setNewQRelated(e.target.value)}
                    />
                  </div>
                  <div className="oak-ui-row">
                    <button
                      type="button"
                      className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                      disabled={busy || !newQTitle.trim()}
                      onClick={() => void handleAddQuestion()}
                    >
                      保存问题
                    </button>
                    <button
                      type="button"
                      className="oak-ui-btn oak-ui-btn-sm"
                      onClick={() => setShowNewQuestionForm(false)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : null}

              {(() => {
                const visibleQuestions =
                  questionFilter === "all"
                    ? snapshot.collaboration.questions
                    : questionFilter === "handled"
                      ? snapshot.collaboration.questions.filter(
                          (q) => q.status === "resolved" && q.followupHandled && q.reply.trim().length > 0
                        )
                      : snapshot.collaboration.questions.filter(
                          (q) => q.status === "open" || (q.status === "resolved" && !q.followupHandled)
                        );
                if (visibleQuestions.length === 0) {
                  return (
                    <div className="oak-ui-card-desc">
                      {snapshot.collaboration.questions.length === 0
                        ? "当前没有待你拍板的问题。凌晨复盘或日常任务遇到需要你定夺的分叉时会自动汇总到这里。"
                        : questionFilter === "handled"
                          ? "暂无已落地的决策记录。"
                          : "当前待回答及待落地决策已全部清零！可切换到「已落地」或「全部」回顾历史记录。"}
                    </div>
                  );
                }
                return (
                  <div className="oak-ui-note-list">
                    {visibleQuestions.map((q) => {
                      const draftVal = replyDrafts[q.id] !== undefined ? replyDrafts[q.id]! : q.reply;
                      const isClosedWithoutReply =
                        q.status === "resolved" && q.followupHandled && !q.reply.trim();
                      const isHandledWithReply =
                        q.status === "resolved" && q.followupHandled && q.reply.trim().length > 0;
                      return (
                        <div key={q.id} className="oak-ui-q-card">
                          <div className="oak-ui-card-head">
                            <div className="oak-ui-row" style={{ flex: 1 }}>
                              <span className="oak-ui-badge oak-ui-mono">{q.id}</span>
                              <strong style={{ fontSize: 13 }}>{q.question}</strong>
                            </div>
                            <div className="oak-ui-row">
                              <span className="oak-ui-badge">
                                {q.source === "ai" ? "AI 待确认" : "自建问题"}
                              </span>
                              <span
                                className={`oak-ui-badge ${
                                  isHandledWithReply
                                    ? "oak-ui-badge-ok"
                                    : isClosedWithoutReply
                                      ? ""
                                      : "oak-ui-badge-warn"
                                }`}
                              >
                                {isHandledWithReply
                                  ? "已落地"
                                  : isClosedWithoutReply
                                    ? "仅关闭（无回复）"
                                    : q.status === "resolved"
                                      ? "已回复·待落地"
                                      : "待回答"}
                              </span>
                              <button
                                type="button"
                                className="oak-ui-chip-del"
                                disabled={busy}
                                title="删除该问题"
                                onClick={() => void handleRemoveQuestion(q.id)}
                              >
                                ×
                              </button>
                            </div>
                          </div>

                          {q.context ? (
                            <div className="oak-ui-card-desc">背景：{q.context}</div>
                          ) : null}

                          {q.relatedPath ? (
                            <div className="oak-ui-row">
                              <span className="oak-ui-label">关联文档：</span>
                              <span className="oak-ui-mono" style={{ fontSize: 11.5 }}>
                                {q.relatedPath}
                              </span>
                              <button
                                type="button"
                                className="oak-ui-btn oak-ui-btn-sm"
                                onClick={() => jumpToReviewNote(q.relatedPath!)}
                              >
                                在面板审阅该文
                              </button>
                            </div>
                          ) : null}

                          <div className="oak-ui-row">
                            <input
                              type="text"
                              className="oak-ui-input"
                              style={{ flex: 1, minWidth: 180 }}
                              placeholder="直接输入你的决策或回复（按 Enter 保存并立即派发落地）"
                              value={draftVal}
                              disabled={busy}
                              onChange={(e: ChangeEvent<HTMLInputElement>) =>
                                setReplyDrafts((prev) => ({ ...prev, [q.id]: e.target.value }))
                              }
                              onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                                if (e.key === "Enter" && !e.nativeEvent?.isComposing) {
                                  e.preventDefault();
                                  void handleReplyQuestion(q, true);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                              disabled={busy || !draftVal.trim()}
                              onClick={() => void handleReplyQuestion(q, true)}
                              title="保存回复并自动拉起 DSH 后台会话按你的决策同步更新文档与日记"
                            >
                              回复并立即落地
                            </button>
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-sm"
                              disabled={busy}
                              onClick={() => void handleReplyQuestion(q, false)}
                              title="先存为回复草稿，暂不触发后台落地"
                            >
                              仅存回复
                            </button>
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-sm"
                              disabled={busy}
                              onClick={() => void handleToggleQuestionStatus(q)}
                              title={
                                q.status === "resolved"
                                  ? "重新放回待回答状态"
                                  : "无需 AI 落地处理，直接关闭该问题"
                              }
                            >
                              {q.status === "resolved" ? "重新打开" : "仅关闭（无需处理）"}
                            </button>
                            {isHandledWithReply ? (
                              <button
                                type="button"
                                className="oak-ui-btn oak-ui-btn-sm"
                                disabled={busy}
                                onClick={() => void handleRequeueQuestionFollowup(q)}
                                title="抽查发现 AI 落地不到位时，退回「已回复·待落地」重新执行"
                              >
                                退回待落地
                              </button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>

            {renderCandidateConventionsCard()}

            <div className="oak-ui-card">
              <div className="oak-ui-card-head">
                <div className="oak-ui-card-title">
                  <span>晨间工作台与待办接力</span>
                  <span className="oak-ui-badge">{snapshot.daily.relPosixPath}</span>
                </div>
                <div className="oak-ui-row">
                  <input
                    type="date"
                    className="oak-ui-input"
                    value={selectedDate}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => void handleDateChange(e.target.value)}
                  />
                  <button
                    type="button"
                    className={`oak-ui-btn oak-ui-btn-sm ${snapshot.daily.highlight ? "oak-ui-btn-primary" : ""}`}
                    disabled={busy}
                    onClick={() => void handleToggleHighlight()}
                    aria-pressed={snapshot.daily.highlight}
                    title={snapshot.daily.highlight ? "取消重点标记" : "添加重点标记"}
                  >
                    {snapshot.daily.highlight ? "★ 已加重点标记" : "☆ 添加重点标记"}
                  </button>
                </div>
              </div>

              {/* Focus inline input */}
              <div className="oak-ui-row">
                <span className="oak-ui-label" style={{ minWidth: 62 }}>
                  今日主线:
                </span>
                <input
                  type="text"
                  className="oak-ui-input"
                  style={{ flex: 1, minWidth: 180 }}
                  placeholder="输入今日核心聚焦（回车或失焦保存）"
                  value={focusDraft}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setFocusDraft(e.target.value)}
                  onBlur={() => void handleSaveFocus()}
                  onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter" && !e.nativeEvent?.isComposing) {
                      e.preventDefault();
                      void handleSaveFocus();
                    }
                  }}
                />
              </div>

              {/* Yesterday summary callout */}
              {snapshot.daily.yesterdaySummary.length > 0 ? (
                <div className="oak-ui-callout">
                  <strong style={{ fontSize: 12 }}>昨日完成速览</strong>
                  {snapshot.daily.yesterdaySummary.map((line, i) => (
                    <div key={i}>• {line}</div>
                  ))}
                </div>
              ) : null}

              {/* Interactive Todo Checklist */}
              <div className="oak-ui-todo-list">
                {snapshot.daily.todos.length === 0 ? (
                  <div style={{ fontSize: 12, opacity: 0.65, padding: "4px 2px" }}>
                    当日暂无待办阻塞项，可在下方快速补充或由凌晨复盘自动接力生成。
                  </div>
                ) : (
                  snapshot.daily.todos.map((item) => (
                    <div key={item.index} className="oak-ui-todo-item">
                      <input
                        type="checkbox"
                        className="oak-ui-todo-check"
                        checked={item.checked}
                        disabled={busy}
                        onChange={(e: ChangeEvent<HTMLInputElement>) =>
                          void handleToggleTodo(item.index, Boolean(e.target.checked), item.text)
                        }
                      />
                      <span className={`oak-ui-todo-text ${item.checked ? "oak-ui-todo-done" : ""}`}>
                        {item.text}
                      </span>
                      <button
                        type="button"
                        className="oak-ui-chip-del"
                        disabled={busy}
                        title="删除该条待办"
                        onClick={() => void handleRemoveTodo(item.index, item.text)}
                      >
                        ×
                      </button>
                    </div>
                  ))
                )}
              </div>

              {/* Quick Add Todo */}
              <div className="oak-ui-row">
                <input
                  type="text"
                  className="oak-ui-input"
                  style={{ flex: 1, minWidth: 180 }}
                  placeholder="+ 新增今日待办事项（按 Enter 直接写入当日 Markdown 日记）"
                  value={newTodoText}
                  disabled={busy}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setNewTodoText(e.target.value)}
                  onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter" && !e.nativeEvent?.isComposing) {
                      e.preventDefault();
                      void handleAddTodo();
                    }
                  }}
                />
                <button
                  type="button"
                  className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                  disabled={busy || !newTodoText.trim()}
                  onClick={() => void handleAddTodo()}
                >
                  添加待办
                </button>
              </div>

              {/* Progress summary if any */}
              {snapshot.daily.progress.length > 0 ? (
                <div style={{ borderTop: "0.5px solid var(--oak-border)", paddingTop: 8 }}>
                  <div className="oak-ui-label" style={{ marginBottom: 4 }}>
                    今日已记录进展 ({snapshot.daily.progress.length})
                  </div>
                  {snapshot.daily.progress.map((p, idx) => (
                    <div key={idx} style={{ fontSize: 12, padding: "2px 0" }}>
                      • {p}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>

            {/* Recent Cards & Draft Promotion */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-head">
                <div className="oak-ui-card-title">最近沉淀与待审草稿卡片</div>
                <span className="oak-ui-card-desc">
                  共 {snapshot.vaultStats.totalNotes} 篇可读笔记
                </span>
              </div>
              {snapshot.vaultStats.recentNotes.length === 0 ? (
                <div className="oak-ui-card-desc">
                  暂无沉淀卡片。在对话中输入 /dev-note 或 /work-sop 即可生成结构化知识卡。
                </div>
              ) : (
                <div className="oak-ui-note-list">
                  {snapshot.vaultStats.recentNotes.map((note) => (
                    <div key={note.relPosixPath} className="oak-ui-note-row">
                      <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 500, fontSize: 12.5 }}>{note.title}</div>
                        <div className="oak-ui-subtitle oak-ui-mono">{note.relPosixPath}</div>
                      </div>
                      <div className="oak-ui-row">
                        {note.status ? (
                          <span
                            className={`oak-ui-badge ${note.status === "verified" ? "oak-ui-badge-ok" : "oak-ui-badge-warn"}`}
                          >
                            {note.status}
                          </span>
                        ) : null}
                        <button
                          type="button"
                          className="oak-ui-btn oak-ui-btn-sm"
                          disabled={busy}
                          onClick={() => jumpToReviewNote(note.relPosixPath)}
                          title="在面板内预览全文并提格式、语气或内容修改建议"
                        >
                          审阅批注
                        </button>
                        {note.status === "draft" ? (
                          <button
                            type="button"
                            className="oak-ui-btn oak-ui-btn-sm"
                            disabled={busy}
                            onClick={() => void handlePromoteDraft(note.relPosixPath)}
                            title="将 status 改为 verified"
                          >
                            标为已核实
                          </button>
                        ) : null}
                        <a
                          className="oak-ui-btn oak-ui-btn-sm"
                          href={note.obsidianUri}
                          onClick={(e: MouseEvent<HTMLAnchorElement>) => {
                            e.preventDefault();
                            void handleOpenInObsidian({ relPosixPath: note.relPosixPath });
                          }}
                        >
                          打开
                        </a>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : null}

        {/* ==================== TAB 2: ARTICLE REVIEW & WRITING CONVENTIONS ==================== */}
        {snapshot && tab === "review" ? (
          <>
            {/* Top Priority: Candidate Conventions Awaiting Confirmation */}
            {renderCandidateConventionsCard()}

            {/* Card 1: Master-Detail Split View (Left Folder/Search Navigator + Right Reader & Feedback) */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-head">
                <div className="oak-ui-card-title">
                  <span>文章审阅与批注工作台</span>
                  <span className="oak-ui-badge">
                    共 {snapshot.collaboration.reviewableNotes.length} 篇可审阅笔记
                  </span>
                </div>
                <span className="oak-ui-card-desc">
                  左侧按智能视图、目录树或全库正文关键词定位文章，右侧直接阅读全文并提修改建议
                </span>
              </div>

              <div className="oak-ui-split">
                {/* LEFT COLUMN: Search + Smart Views + Folder Tree + Note List */}
                <div className="oak-ui-split-left">
                  {/* Search Input */}
                  <div className="oak-ui-row" style={{ gap: 4 }}>
                    <input
                      type="text"
                      className="oak-ui-input"
                      style={{ flex: 1, minWidth: 0 }}
                      placeholder="搜全库标题、标签或正文关键词..."
                      value={noteSearchQuery}
                      onChange={(e: ChangeEvent<HTMLInputElement>) => {
                        setNoteSearchQuery(e.target.value);
                        setNavPageLimit(80);
                      }}
                    />
                    {noteSearchQuery ? (
                      <button
                        type="button"
                        className="oak-ui-btn oak-ui-btn-sm"
                        onClick={() => {
                          setNoteSearchQuery("");
                          setNavPageLimit(80);
                        }}
                        title="清空搜索"
                      >
                        清空
                      </button>
                    ) : null}
                  </div>

                  {/* Smart Filter Pills */}
                  <div className="oak-ui-pill-bar">
                    {(
                      [
                        { key: "to_review", label: `待审阅 (${navCounts.toReview})` },
                        { key: "drafts", label: `待审草稿 (${navCounts.drafts})` },
                        { key: "pending_fb", label: `待改批注 (${navCounts.pendingFb})` },
                        { key: "all", label: `全部 (${navCounts.all})` },
                      ] as Array<{ key: NavSmartFilter; label: string }>
                    ).map((f) => (
                      <button
                        key={f.key}
                        type="button"
                        className={`oak-ui-pill ${navSmartFilter === f.key ? "oak-ui-pill-active" : ""}`}
                        onClick={() => {
                          setNavSmartFilter(f.key);
                          setNavPageLimit(80);
                        }}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>

                  {/* Folder Tree */}
                  <div className="oak-ui-folder-tree">
                    <button
                      type="button"
                      className={`oak-ui-folder-item ${navFolderFilter === "" ? "oak-ui-folder-item-active" : ""}`}
                      onClick={() => {
                        setNavFolderFilter("");
                        setNavPageLimit(80);
                      }}
                    >
                      <span>全部目录</span>
                      <span style={{ opacity: 0.7 }}>{navCounts.all}</span>
                    </button>
                    {folderTree.map((group) => {
                      const isTopActive = navFolderFilter === group.folder;
                      const showSubs =
                        group.children.size > 0 &&
                        (isTopActive || navFolderFilter.startsWith(`${group.folder}/`));
                      return (
                        <div key={group.folder} style={{ display: "flex", flexDirection: "column" }}>
                          <button
                            type="button"
                            className={`oak-ui-folder-item ${isTopActive ? "oak-ui-folder-item-active" : ""}`}
                            onClick={() => {
                              setNavFolderFilter(isTopActive ? "" : group.folder);
                              setNavPageLimit(80);
                            }}
                          >
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                              {group.folder}
                            </span>
                            <span style={{ opacity: 0.7 }}>{group.count}</span>
                          </button>
                          {showSubs
                            ? Array.from(group.children.entries())
                                .sort((a, b) => a[0].localeCompare(b[0]))
                                .map(([subPath, subCount]) => {
                                  const subName = subPath.slice(group.folder.length + 1);
                                  const isSubActive = navFolderFilter === subPath;
                                  return (
                                    <button
                                      key={subPath}
                                      type="button"
                                      className={`oak-ui-folder-item oak-ui-folder-sub ${isSubActive ? "oak-ui-folder-item-active" : ""}`}
                                      onClick={() => {
                                        setNavFolderFilter(isSubActive ? group.folder : subPath);
                                        setNavPageLimit(80);
                                      }}
                                    >
                                      <span>↳ {subName}</span>
                                      <span style={{ opacity: 0.7 }}>{subCount}</span>
                                    </button>
                                  );
                                })
                            : null}
                        </div>
                      );
                    })}
                  </div>

                  {/* Match Count Caption */}
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontSize: 11,
                      opacity: 0.72,
                      padding: "0 2px",
                    }}
                  >
                    <span>
                      {searchLoading
                        ? "正在检索全库正文..."
                        : noteSearchQuery.trim()
                          ? `检索命中 ${remoteSearchNotes ? remoteSearchTotal : filteredReviewNotes.length} 篇`
                          : `当前列表 ${filteredReviewNotes.length} 篇`}
                    </span>
                    {navFolderFilter ? (
                      <span className="oak-ui-mono">{navFolderFilter}</span>
                    ) : null}
                  </div>

                  {/* Scrollable Note List */}
                  <div className="oak-ui-nav-list">
                    {filteredReviewNotes.length === 0 ? (
                      <div className="oak-ui-card-desc" style={{ padding: "8px 4px" }}>
                        {navSmartFilter === "to_review" && navCounts.all > 0
                          ? "当前待审文章已全部看完！可点上方「全部」或左侧目录随时翻看历史文章。"
                          : "当前筛选条件下没有匹配的文章。"}
                      </div>
                    ) : (
                      <>
                        {filteredReviewNotes.slice(0, navPageLimit).map((n) => {
                          const isSelected = selectedNotePath === n.relPosixPath;
                          const fbCnt = pendingFbByPath.get(n.relPosixPath) ?? 0;
                          return (
                            <button
                              key={n.relPosixPath}
                              type="button"
                              className={`oak-ui-nav-item ${isSelected ? "oak-ui-nav-item-active" : ""}`}
                              onClick={() => {
                                setSelectedNotePath(n.relPosixPath);
                                void loadReviewNote(n.relPosixPath);
                              }}
                            >
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: 6,
                                  width: "100%",
                                }}
                              >
                                <span
                                  style={{
                                    fontWeight: isSelected ? 600 : 500,
                                    fontSize: 12.5,
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                  title={n.title}
                                >
                                  {n.title}
                                </span>
                                <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                                  {fbCnt > 0 ? (
                                    <span className="oak-ui-badge oak-ui-badge-warn">
                                      {fbCnt} 待改
                                    </span>
                                  ) : null}
                                  {n.reviewed ? (
                                    <span className="oak-ui-badge oak-ui-badge-ok">已审</span>
                                  ) : n.status === "draft" ? (
                                    <span className="oak-ui-badge">draft</span>
                                  ) : null}
                                </div>
                              </div>
                              <div
                                style={{
                                  display: "flex",
                                  justifyContent: "space-between",
                                  fontSize: 11,
                                  opacity: 0.65,
                                  width: "100%",
                                }}
                              >
                                <span className="oak-ui-mono">{n.subFolder || n.folder}</span>
                                <span>{formatShortNoteTime(n.mtimeMs)}</span>
                              </div>
                              {n.snippet ? (
                                <div
                                  style={{
                                    fontSize: 11,
                                    opacity: 0.8,
                                    marginTop: 2,
                                    lineHeight: 1.35,
                                    display: "-webkit-box",
                                    WebkitLineClamp: 2,
                                    WebkitBoxOrient: "vertical",
                                    overflow: "hidden",
                                  }}
                                >
                                  {n.snippet}
                                </div>
                              ) : null}
                            </button>
                          );
                        })}
                        {filteredReviewNotes.length > navPageLimit ? (
                          <button
                            type="button"
                            className="oak-ui-btn oak-ui-btn-sm"
                            onClick={() => setNavPageLimit((prev) => prev + 100)}
                          >
                            显示更多（剩余 {filteredReviewNotes.length - navPageLimit} 篇）
                          </button>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>

                {/* RIGHT COLUMN: Full-Text Reader + Inline Note Feedback History + Feedback Composer */}
                <div className="oak-ui-split-right">
                  {noteLoading ? (
                    <div className="oak-ui-card-desc">正在读取文章内容...</div>
                  ) : notePreview ? (
                    <>
                      {/* Reader Header */}
                      <div className="oak-ui-card-head">
                        <div style={{ display: "flex", flexDirection: "column", minWidth: 0, gap: 2 }}>
                          <div className="oak-ui-row">
                            <strong style={{ fontSize: 14 }}>{notePreview.title}</strong>
                            {notePreview.status ? (
                              <span
                                className={`oak-ui-badge ${notePreview.status === "verified" ? "oak-ui-badge-ok" : "oak-ui-badge-warn"}`}
                              >
                                {notePreview.status}
                              </span>
                            ) : null}
                            <span
                              className={`oak-ui-badge ${notePreview.writable ? "oak-ui-badge-ok" : "oak-ui-badge-warn"}`}
                            >
                              {notePreview.writable ? "AI 可直接改稿" : "只读保护区（改稿另存草稿）"}
                            </span>
                          </div>
                          <span className="oak-ui-subtitle oak-ui-mono">{notePreview.relPosixPath}</span>
                        </div>

                        <div className="oak-ui-row">
                          {!notePreview.reviewed ? (
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                              disabled={busy}
                              onClick={() =>
                                void handleMarkNoteReviewed(notePreview.relPosixPath, true)
                              }
                              title="确认本文无需修改（草稿卡同步转正为 verified），移出待审列表并自动跳至下一篇"
                            >
                              ✓ 确认无需修改
                            </button>
                          ) : (
                            <>
                              <span className="oak-ui-badge oak-ui-badge-ok">✓ 已确认无需修改</span>
                              <button
                                type="button"
                                className="oak-ui-btn oak-ui-btn-sm"
                                disabled={busy}
                                onClick={() =>
                                  void handleMarkNoteReviewed(notePreview.relPosixPath, false)
                                }
                              >
                                放回待审
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="oak-ui-btn oak-ui-btn-sm"
                            disabled={busy}
                            onClick={() => openInvestigateBox()}
                            title="带着本文疑点，在指定的源码或论文项目工作区里拉起排查会话核实根因并回写修正"
                          >
                            {showInvestigateBox ? "取消排查" : "去项目排查"}
                          </button>
                          {notePreview.writable ? (
                            <>
                              <button
                                type="button"
                                className="oak-ui-btn oak-ui-btn-sm"
                                disabled={busy}
                                onClick={() => setShowDiscardBox((v) => !v)}
                                title="觉得这篇没必要沉淀：移入 90_Archive/Deleted/ 归档（可找回），可选让 DSH 总结不建档边界"
                              >
                                {showDiscardBox ? "取消归档" : "没必要·归档"}
                              </button>
                              <button
                                type="button"
                                className="oak-ui-btn oak-ui-btn-sm"
                                disabled={busy}
                                onClick={() => setEditingNoteRaw((v) => !v)}
                                title="在面板内直接编辑 Markdown 原文，适合顺手改几个错别字或微调一句话"
                              >
                                {editingNoteRaw ? "取消手改" : "直接微调原文"}
                              </button>
                            </>
                          ) : null}
                          <button
                            type="button"
                            className="oak-ui-btn oak-ui-btn-sm"
                            disabled={noteLoading || busy}
                            onClick={() => void loadReviewNote(notePreview.relPosixPath)}
                          >
                            刷新全文
                          </button>
                          <a
                            className="oak-ui-btn oak-ui-btn-sm"
                            href={notePreview.obsidianUri}
                            onClick={(e: MouseEvent<HTMLAnchorElement>) => {
                              e.preventDefault();
                              void handleOpenInObsidian({ relPosixPath: notePreview.relPosixPath });
                            }}
                          >
                            在 Obsidian 打开
                          </a>
                        </div>
                      </div>

                      {/* Optional Discard & Archive Confirmation Strip */}
                      {showDiscardBox && notePreview.writable ? (
                        <div className="oak-ui-q-card oak-ui-candidate-card">
                          <div className="oak-ui-card-head">
                            <span className="oak-ui-label">
                              确认将《{notePreview.title}》移入 90_Archive/Deleted/（可随时在归档目录找回）
                            </span>
                          </div>
                          <div className="oak-ui-pill-bar">
                            {[
                              "一次性排查太琐碎，不值得单独建卡",
                              "基础常识或查官方文档即可，不用沉淀",
                              "与已有知识文档重复，无需保留",
                            ].map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                className={`oak-ui-pill ${discardReason === preset ? "oak-ui-pill-active" : ""}`}
                                onClick={() => setDiscardReason(preset)}
                              >
                                {preset}
                              </button>
                            ))}
                          </div>
                          <input
                            type="text"
                            className="oak-ui-input"
                            placeholder="可选：一句话说明为什么没必要（填了可让 DSH 提炼成「不建档边界」候选规范，留空则直接归档）"
                            value={discardReason}
                            disabled={busy}
                            onChange={(e: ChangeEvent<HTMLInputElement>) =>
                              setDiscardReason(e.target.value)
                            }
                          />
                          {discardReason.trim() ? (
                            <label className="oak-ui-row" style={{ cursor: "pointer", fontSize: 12 }}>
                              <input
                                type="checkbox"
                                className="oak-ui-todo-check"
                                style={{ marginTop: 0 }}
                                checked={discardExtractRule}
                                onChange={(e: ChangeEvent<HTMLInputElement>) =>
                                  setDiscardExtractRule(Boolean(e.target.checked))
                                }
                              />
                              <span>
                                同时让 DSH 抽象提炼一条「以后别再建这类文档」的候选规范，供我确认后长期生效
                              </span>
                            </label>
                          ) : null}
                          <div className="oak-ui-row">
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                              disabled={busy}
                              onClick={() => void handleArchiveDiscardNote()}
                            >
                              确认移入归档并跳下一篇
                            </button>
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-sm"
                              disabled={busy}
                              onClick={() => setShowDiscardBox(false)}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ) : null}

                      {/* Inline Investigate-in-Project Box */}
                      {showInvestigateBox ? (
                        <div
                          style={{
                            border: "1px solid var(--oak-border)",
                            borderRadius: 8,
                            padding: 10,
                            background: "var(--oak-surface-2)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 8,
                          }}
                        >
                          <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                            带本文疑点去项目工作区排查（自动对照源码 / 论文核实并回写文档）
                          </div>
                          <div className="oak-ui-field">
                            <label className="oak-ui-label">选择目标项目工作区（会话组）</label>
                            {(snapshot.workspaces ?? []).length > 0 ? (
                              <select
                                className="oak-ui-select"
                                value={investigateWorkspaceCwd}
                                disabled={busy}
                                onChange={(e: ChangeEvent<HTMLSelectElement>) =>
                                  setInvestigateWorkspaceCwd(e.target.value)
                                }
                              >
                                <option value="">请选择一个项目工作区...</option>
                                {(snapshot.workspaces ?? []).map((w) => (
                                  <option key={w.id} value={w.path}>
                                    {w.title}（{w.path}）
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type="text"
                                className="oak-ui-input oak-ui-mono"
                                placeholder="请输入目标项目本地目录路径"
                                value={investigateWorkspaceCwd}
                                disabled={busy}
                                onChange={(e: ChangeEvent<HTMLInputElement>) =>
                                  setInvestigateWorkspaceCwd(e.target.value)
                                }
                              />
                            )}
                          </div>
                          <textarea
                            className="oak-ui-textarea"
                            placeholder="写下你发现的疑点或要核查的问题（例如：第 2 节写的重试逻辑和源码不一致，请核对真实代码实现并修正本文）"
                            value={investigateQuestion}
                            disabled={busy}
                            onChange={(e: ChangeEvent<HTMLTextAreaElement>) =>
                              setInvestigateQuestion(e.target.value)
                            }
                          />
                          <label className="oak-ui-row" style={{ cursor: "pointer", fontSize: 12 }}>
                            <input
                              type="checkbox"
                              className="oak-ui-todo-check"
                              style={{ marginTop: 0 }}
                              checked={investigateRecordFeedback}
                              onChange={(e: ChangeEvent<HTMLInputElement>) =>
                                setInvestigateRecordFeedback(Boolean(e.target.checked))
                              }
                            />
                            <span>同步记入「待改队列」，排查并修正文档后自动标记闭环</span>
                          </label>
                          <div className="oak-ui-row">
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                              disabled={busy || !investigateWorkspaceCwd.trim() || !investigateQuestion.trim()}
                              onClick={() => void handleInvestigateInWorkspace()}
                            >
                              在该项目中拉起排查会话
                            </button>
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-sm"
                              disabled={busy}
                              onClick={() => setShowInvestigateBox(false)}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ) : null}

                      {/* Note Body or Raw Editor */}
                      {editingNoteRaw ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                          <textarea
                            className="oak-ui-textarea oak-ui-mono"
                            style={{ minHeight: 300 }}
                            value={noteRawDraft}
                            onChange={(e: ChangeEvent<HTMLTextAreaElement>) =>
                              setNoteRawDraft(e.target.value)
                            }
                          />
                          <div className="oak-ui-row">
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                              disabled={busy}
                              onClick={() => void handleSaveRawNote()}
                            >
                              保存原文修改
                            </button>
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-sm"
                              onClick={() => {
                                setNoteRawDraft(notePreview.content);
                                setEditingNoteRaw(false);
                              }}
                            >
                              放弃修改
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="oak-ui-preview-box">{notePreview.content}</div>
                      )}

                      {/* Existing Feedback on This Note */}
                      {(() => {
                        const noteFeedbacks = snapshot.collaboration.feedback.filter(
                          (f) => f.targetPath === notePreview.relPosixPath
                        );
                        if (noteFeedbacks.length === 0) return null;
                        return (
                          <div
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: 6,
                              padding: "8px 10px",
                              borderRadius: 7,
                              border: "0.5px solid var(--oak-border)",
                            }}
                          >
                            <div className="oak-ui-label">
                              本文关联批注记录 ({noteFeedbacks.length})
                            </div>
                            {noteFeedbacks.map((fb) => (
                              <div
                                key={fb.id}
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: 8,
                                  fontSize: 12,
                                  flexWrap: "wrap",
                                }}
                              >
                                <div className="oak-ui-row" style={{ flex: 1, minWidth: 180 }}>
                                  <span
                                    className={`oak-ui-badge ${fb.status === "applied" ? "oak-ui-badge-ok" : "oak-ui-badge-warn"}`}
                                  >
                                    {fb.status === "applied" ? "已改稿" : "待处理"}
                                  </span>
                                  <span className="oak-ui-badge">{SCOPE_LABELS[fb.scope]}</span>
                                  <span>{fb.comment}</span>
                                </div>
                                {fb.status === "pending" ? (
                                  <button
                                    type="button"
                                    className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                                    disabled={busy}
                                    onClick={() => void handleDispatchCollaboration("feedback", fb.id)}
                                  >
                                    立即改稿
                                  </button>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        );
                      })()}
                    </>
                  ) : (
                    <div className="oak-ui-card-desc" style={{ padding: "24px 8px" }}>
                      请在左侧文章列表点击任意一篇草稿、知识卡片、项目文档或工作日记，右侧将直接展示全文并可提交批注。
                    </div>
                  )}

                  {/* Feedback Submission Composer */}
                  <div
                    style={{
                      borderTop: "0.5px solid var(--oak-border)",
                      paddingTop: 10,
                      marginTop: "auto",
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <div className="oak-ui-row" style={{ justifyContent: "space-between" }}>
                      <span className="oak-ui-label">对当前选中文章提修改建议：</span>
                      <div className="oak-ui-row">
                        {(["general", "tone", "format", "content"] as FeedbackScope[]).map((sc) => (
                          <button
                            key={sc}
                            type="button"
                            className={`oak-ui-btn oak-ui-btn-sm ${fbScope === sc ? "oak-ui-btn-primary" : ""}`}
                            onClick={() => setFbScope(sc)}
                          >
                            {SCOPE_LABELS[sc]}
                          </button>
                        ))}
                      </div>
                    </div>

                    <textarea
                      className="oak-ui-textarea"
                      placeholder="写下你的修改意见（格式、语气、内容删减或补充细节，例如：把第 2 节代码压缩到 10 行以内；去掉铺垫套话直接给结论；补上超时边界说明）"
                      value={fbComment}
                      disabled={busy || !selectedNotePath}
                      onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setFbComment(e.target.value)}
                    />

                    <label className="oak-ui-row" style={{ cursor: "pointer", fontSize: 12 }}>
                      <input
                        type="checkbox"
                        className="oak-ui-todo-check"
                        style={{ marginTop: 0 }}
                        checked={fbPromoteSpec}
                        onChange={(e: ChangeEvent<HTMLInputElement>) =>
                          setFbPromoteSpec(Boolean(e.target.checked))
                        }
                      />
                      <span>
                        让 DSH 从这条修改意见中抽象提炼一条通用规则，生成「候选规范」待我确认后长期生效（不会照搬单篇原话）
                      </span>
                    </label>

                    <div className="oak-ui-row">
                      <button
                        type="button"
                        className="oak-ui-btn oak-ui-btn-primary"
                        disabled={busy || !selectedNotePath || !fbComment.trim()}
                        onClick={() => void handleSubmitFeedback(true)}
                      >
                        立即让 DSH 按意见改稿
                      </button>
                      <button
                        type="button"
                        className="oak-ui-btn"
                        disabled={busy || !selectedNotePath || !fbComment.trim()}
                        onClick={() => void handleSubmitFeedback(false)}
                        title="先记入待改队列，方便连续审阅完多篇后一键批量处理或等凌晨自动处理"
                      >
                        加入待改队列
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Card 2: Pending / Historical Feedback Queue across all notes */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-head">
                <div className="oak-ui-card-title">
                  <span>跨文章待改批注总队列</span>
                  <span className="oak-ui-badge">待处理 {pendingFeedbackCount}</span>
                </div>
                <div className="oak-ui-row">
                  {pendingFeedbackCount > 0 ? (
                    <button
                      type="button"
                      className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                      disabled={busy}
                      onClick={() => void handleDispatchCollaboration("feedback")}
                    >
                      批量让 DSH 处理全部待改 ({pendingFeedbackCount})
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="oak-ui-btn oak-ui-btn-sm"
                    onClick={() => setShowAllFeedback((v) => !v)}
                  >
                    {showAllFeedback
                      ? `只看待处理 (${pendingFeedbackCount})`
                      : `查看全部 (${snapshot.collaboration.feedback.length})`}
                  </button>
                  <a
                    className="oak-ui-btn oak-ui-btn-sm"
                    href={snapshot.collaboration.uris.feedback}
                    onClick={(e: MouseEvent<HTMLAnchorElement>) => {
                      e.preventDefault();
                      void handleOpenInObsidian({ relPosixPath: snapshot.collaboration.relPaths.feedbackRelPath });
                    }}
                  >
                    队列文件
                  </a>
                </div>
              </div>

              {(() => {
                const list = showAllFeedback
                  ? snapshot.collaboration.feedback
                  : snapshot.collaboration.feedback.filter((f) => f.status === "pending");
                if (list.length === 0) {
                  return <div className="oak-ui-card-desc">当前没有待处理的文章修改建议。</div>;
                }
                return (
                  <div className="oak-ui-note-list">
                    {list.map((fb) => (
                      <div key={fb.id} className="oak-ui-q-card">
                        <div className="oak-ui-card-head">
                          <div className="oak-ui-row">
                            <span className="oak-ui-badge oak-ui-mono">{fb.id}</span>
                            <span className="oak-ui-badge">{SCOPE_LABELS[fb.scope]}</span>
                            {fb.promoteToSpec ? (
                              <span className="oak-ui-badge oak-ui-badge-warn">含规范提炼</span>
                            ) : null}
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-sm oak-ui-mono"
                              onClick={() => jumpToReviewNote(fb.targetPath)}
                              title="在上方阅读器中定位并打开该文章"
                            >
                              {fb.targetTitle || fb.targetPath}
                            </button>
                          </div>
                          <div className="oak-ui-row">
                            {fb.status === "pending" ? (
                              <button
                                type="button"
                                className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                                disabled={busy}
                                onClick={() => void handleDispatchCollaboration("feedback", fb.id)}
                              >
                                让 DSH 改这篇
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-sm"
                              disabled={busy}
                              onClick={() => void handleExtractSpecFromFeedback(fb)}
                              title="让 DSH 从本条批注中抽象提炼通用规则存入「候选规范」，不会原样复制批注原文"
                            >
                              AI 提炼候选规范
                            </button>
                            <button
                              type="button"
                              className="oak-ui-btn oak-ui-btn-sm"
                              disabled={busy}
                              onClick={() => void handleToggleFeedbackStatus(fb)}
                            >
                              {fb.status === "applied" ? "标回待处理" : "标为已处理"}
                            </button>
                            <button
                              type="button"
                              className="oak-ui-chip-del"
                              disabled={busy}
                              onClick={() => void handleRemoveFeedback(fb.id)}
                            >
                              ×
                            </button>
                          </div>
                        </div>
                        <div style={{ fontSize: 12.5 }}>建议：{fb.comment}</div>
                        {fb.resolution ? (
                          <div className="oak-ui-card-desc">处理记录：{fb.resolution}</div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>

          </>
        ) : null}

        {/* ==================== TAB 3: NIGHTLY SCHEDULE ==================== */}
        {snapshot && tab === "nightly" ? (
          <div className="oak-ui-card">
            <div className="oak-ui-card-head">
              <div className="oak-ui-card-title">
                <span>每日凌晨跨工作区自动复盘</span>
                <span
                  className={`oak-ui-badge ${snapshot.nightlySchedule.status === "active" ? "oak-ui-badge-ok" : "oak-ui-badge-warn"}`}
                >
                  <span className="oak-ui-dot" />
                  <span>
                    {!snapshot.nightlySchedule.available
                      ? "宿主未启用 Schedule"
                      : snapshot.nightlySchedule.status === "active"
                        ? "运行中 (Active)"
                        : snapshot.nightlySchedule.configured
                          ? "已暂停 (Paused)"
                          : "未开启"}
                  </span>
                </span>
              </div>

              <button
                type="button"
                className="oak-ui-btn oak-ui-btn-primary"
                disabled={busy || !snapshot.nightlySchedule.available}
                onClick={() => void handleRunNightlyNow()}
              >
                立即触发一次跨会话复盘
              </button>
            </div>

            <div className="oak-ui-card-desc">
              自动扫描昨日 04:00 至今日 04:00 期间本机与远程 (dsh-remote) 工作区的活跃会话：先消化你在工作台留下的文章修改建议与问题决策，再按《文档编写规范》沉淀新卡片、归纳你强调的写作习惯、汇总需要你今早拍板的问题，最后收尾昨日日记并生成今日晨间待办。若夜间电脑休眠，次日早上唤醒 DSH 时会自动补跑。
            </div>

            <div className="oak-ui-switch-row" style={{ borderTop: "0.5px solid var(--oak-border)", paddingTop: 10 }}>
              <div>
                <div style={{ fontWeight: 600 }}>启用每日定时自动汇总</div>
                <div className="oak-ui-card-desc">
                  所有复盘会话均自动归入「{snapshot.nightlySchedule.targetWorkspaceTitle || "Obsidian 知识库"}」专属会话组，不落入未分组
                </div>
              </div>
              <SwitchControl
                label="启用每日定时自动汇总"
                checked={schedActive}
                disabled={busy || !snapshot.nightlySchedule.available}
                onChange={(next) => {
                  setSchedActive(next);
                  void handleSaveSchedule({ active: next });
                }}
              />
            </div>

            <div className="oak-ui-field-grid">
              <div className="oak-ui-field">
                <label className="oak-ui-label">每日触发时间 (HH:mm)</label>
                <div className="oak-ui-row">
                  <input
                    type="time"
                    className="oak-ui-input"
                    value={schedTime}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => setSchedTime(e.target.value)}
                  />
                  {["02:30", "03:30", "04:00"].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className="oak-ui-btn oak-ui-btn-sm"
                      onClick={() => setSchedTime(preset)}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div className="oak-ui-field">
                <label className="oak-ui-label">IANA 时区</label>
                <input
                  type="text"
                  className="oak-ui-input oak-ui-mono"
                  value={schedTz}
                  placeholder="Asia/Shanghai"
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setSchedTz(e.target.value)}
                />
              </div>
            </div>

            <div className="oak-ui-field">
              <label className="oak-ui-label">会话复用策略（配置一次，后续全自动）</label>
              <select
                className="oak-ui-select"
                value={schedPolicy}
                disabled={busy || !snapshot.nightlySchedule.available}
                onChange={(e: ChangeEvent<HTMLSelectElement>) =>
                  setSchedPolicy(e.target.value as OakNightlySessionPolicy)
                }
              >
                <option value="new">每次新建会话（每天全新干净上下文，最省 Token）</option>
                <option value="reuse">始终复用旧会话（首次自动建 1 个专属复盘会话，后续持续复用）</option>
                <option value="weekly">每周一个会话（周一～周日复用同一会话，每周自动换新）</option>
              </select>
              <div className="oak-ui-card-desc">
                {schedPolicy === "weekly"
                  ? `当前策略：每周一个会话（本周周期 ${snapshot.nightlySchedule.weeklySessionIsoWeek || "自动追踪"}），兼顾整周上下文连贯性与控制长度。`
                  : schedPolicy === "reuse"
                    ? "当前策略：始终复用同一个复盘会话，所有每日复盘记录集中在一处对话中。"
                    : "当前策略：每次触发独立新建干净会话，不累积历史上下文。"}
              </div>
            </div>

            <div className="oak-ui-switch-row" style={{ borderTop: "0.5px solid var(--oak-border)", paddingTop: 10 }}>
              <div>
                <div style={{ fontWeight: 600 }}>周日自动总结周报</div>
                <div className="oak-ui-card-desc">
                  每周日凌晨复盘时，顺带汇总本周一～周日全部日记与新沉淀卡片，在 50_Daily/ 生成本周周报（YYYY-Www-周报.md）
                </div>
              </div>
              <SwitchControl
                label="周日自动总结周报"
                checked={schedWeeklyReport}
                disabled={busy || !snapshot.nightlySchedule.available}
                onChange={(next) => {
                  setSchedWeeklyReport(next);
                  void handleSaveSchedule({ weeklyReportEnabled: next });
                }}
              />
            </div>

            <div className="oak-ui-row" style={{ justifyContent: "space-between", paddingTop: 4 }}>
              <div className="oak-ui-card-desc">
                策略：{formatPolicyLabel(snapshot.nightlySchedule.sessionPolicy ?? schedPolicy)}
                {snapshot.nightlySchedule.weeklyReportEnabled ? " ｜ 周日周报已开" : ""} ｜ 下次计划触发：
                {formatLocalTimestamp(snapshot.nightlySchedule.scheduledAt)} ｜ 上次投递：
                {formatLocalTimestamp(snapshot.nightlySchedule.lastDeliveredAt)}
              </div>
              <button
                type="button"
                className="oak-ui-btn"
                disabled={busy || !snapshot.nightlySchedule.available}
                onClick={() => void handleSaveSchedule()}
              >
                保存定时任务配置
              </button>
            </div>
          </div>
        ) : null}

        {/* ==================== TAB 3: VAULT & SECURITY CONFIG ==================== */}
        {snapshot && cfgDraft && tab === "config" ? (
          <>
            {/* 1. Vault Selector */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-head">
                <div className="oak-ui-card-title">1. 目标 Obsidian 知识库 (Vault) 绑定</div>
                <div className="oak-ui-row">
                  <button
                    type="button"
                    className="oak-ui-btn oak-ui-btn-sm"
                    disabled={busy}
                    onClick={() => void handleRefreshTemplates()}
                  >
                    刷新模板
                  </button>
                  <button
                    type="button"
                    className="oak-ui-btn oak-ui-btn-sm"
                    disabled={busy}
                    onClick={() => void handleAlignObsidian()}
                  >
                    一键补齐目录并对齐 .obsidian
                  </button>
                </div>
              </div>

              {snapshot.discoveredVaults.length > 0 ? (
                <div className="oak-ui-note-list">
                  {snapshot.discoveredVaults.map((v) => (
                    <div key={v.id} className="oak-ui-note-row">
                      <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
                        <div className="oak-ui-row">
                          <strong style={{ fontSize: 12.5 }}>{v.name}</strong>
                          {v.open ? <span className="oak-ui-badge">Obsidian 当前打开</span> : null}
                          {v.active ? (
                            <span className="oak-ui-badge oak-ui-badge-ok">当前已绑定</span>
                          ) : null}
                        </div>
                        <div className="oak-ui-subtitle oak-ui-mono">{v.path}</div>
                      </div>
                      {!v.active ? (
                        <button
                          type="button"
                          className="oak-ui-btn oak-ui-btn-sm"
                          disabled={busy}
                          onClick={() => void handleSwitchVault(v.path)}
                        >
                          切换到此库
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="oak-ui-card-desc">
                  未在系统 obsidian.json 探测到已注册知识库，可直接在下方填写路径初始化。
                </div>
              )}

              <div className="oak-ui-field">
                <label className="oak-ui-label">自定义或新建 Vault 路径</label>
                <div className="oak-ui-row">
                  <input
                    type="text"
                    className="oak-ui-input oak-ui-mono"
                    style={{ flex: 1, minWidth: 220 }}
                    value={customVaultPath}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => setCustomVaultPath(e.target.value)}
                  />
                  <button
                    type="button"
                    className="oak-ui-btn oak-ui-btn-sm"
                    disabled={busy || !customVaultPath.trim()}
                    onClick={() => void handleSwitchVault(customVaultPath)}
                  >
                    绑定并初始化该路径
                  </button>
                </div>
              </div>
            </div>

            {/* 2. Directory Mapping */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-title">2. 标准九宫格目录映射 (vault.dirs)</div>
              <div className="oak-ui-field-grid">
                {DIR_LABELS.map(({ key, label }) => (
                  <div key={key} className="oak-ui-field">
                    <label className="oak-ui-label">{label}</label>
                    <input
                      type="text"
                      className="oak-ui-input oak-ui-mono"
                      value={cfgDraft.vault.dirs[key]}
                      onChange={(e: ChangeEvent<HTMLInputElement>) =>
                        setCfgDraft({
                          ...cfgDraft,
                          vault: {
                            ...cfgDraft.vault,
                            dirs: {
                              ...cfgDraft.vault.dirs,
                              [key]: e.target.value,
                            },
                          },
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            </div>

            {/* 3. Security Guard & Backend Preferences */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-title">3. 目录权限护栏与读写通道偏好</div>

              <div className="oak-ui-field-grid">
                <div className="oak-ui-field">
                  <label className="oak-ui-label">读写通道模式 (backend.mode)</label>
                  <select
                    className="oak-ui-select"
                    value={cfgDraft.backend.mode}
                    onChange={(e: ChangeEvent<HTMLSelectElement>) =>
                      setCfgDraft({
                        ...cfgDraft,
                        backend: {
                          ...cfgDraft.backend,
                          mode: e.target.value as ObsidianKitConfig["backend"]["mode"],
                        },
                      })
                    }
                  >
                    <option value="auto">auto（自动选择最优通道）</option>
                    <option value="filesystem">filesystem（本地原子文件直写）</option>
                    <option value="rest-api">rest-api（Obsidian Local REST API）</option>
                    <option value="obsidian-cli">obsidian-cli（官方 CLI）</option>
                  </select>
                </div>

                <div className="oak-ui-field">
                  <label className="oak-ui-label">卡片文件命名风格 (notes.fileNameStyle)</label>
                  <select
                    className="oak-ui-select"
                    value={cfgDraft.notes.fileNameStyle}
                    onChange={(e: ChangeEvent<HTMLSelectElement>) =>
                      setCfgDraft({
                        ...cfgDraft,
                        notes: {
                          ...cfgDraft.notes,
                          fileNameStyle: e.target.value as "date-slug" | "title",
                        },
                      })
                    }
                  >
                    <option value="date-slug">date-slug（YYYY-MM-DD-标题）</option>
                    <option value="title">title（纯标题命名）</option>
                  </select>
                </div>
              </div>

              <div className="oak-ui-switch-row">
                <div>
                  <div style={{ fontWeight: 500 }}>写入前拦截 API Key / Token / 私钥凭据</div>
                  <div className="oak-ui-card-desc">发现 sk-*、ghp_*、AKIA*、PEM 私钥等敏感内容立即拒绝落盘</div>
                </div>
                <SwitchControl
                  label="写入前拦截敏感凭据"
                  checked={cfgDraft.security.blockSecretsOnWrite}
                  onChange={(next) =>
                    setCfgDraft({
                      ...cfgDraft,
                      security: { ...cfgDraft.security, blockSecretsOnWrite: next },
                    })
                  }
                />
              </div>

              <div className="oak-ui-switch-row">
                <div>
                  <div style={{ fontWeight: 500 }}>沉淀新卡时自动匹配已有卡片补齐 [[双链]]</div>
                  <div className="oak-ui-card-desc">开启后自动扫描同领域卡片标题并在相关卡片处建立双向链接</div>
                </div>
                <SwitchControl
                  label="自动补齐双链"
                  checked={cfgDraft.notes.autoLinkExistingNotes}
                  onChange={(next) =>
                    setCfgDraft({
                      ...cfgDraft,
                      notes: { ...cfgDraft.notes, autoLinkExistingNotes: next },
                    })
                  }
                />
              </div>

              <div className="oak-ui-field">
                <label className="oak-ui-label">
                  只读目录白名单 (security.readOnlyDirs — 允许 AI 检索参考，禁止修改/删除)
                </label>
                <TagListEditor
                  items={cfgDraft.security.readOnlyDirs}
                  placeholder="输入目录名（如 90_Archive），回车添加"
                  onChange={(next) =>
                    setCfgDraft({
                      ...cfgDraft,
                      security: { ...cfgDraft.security, readOnlyDirs: next },
                    })
                  }
                />
              </div>

              <div className="oak-ui-field">
                <label className="oak-ui-label">
                  隐私禁区黑名单 (security.denyDirs — AI 完全不可见、不可搜索、不可读写)
                </label>
                <TagListEditor
                  items={cfgDraft.security.denyDirs}
                  placeholder="输入隐私目录名（如 Private, Finance），回车添加"
                  onChange={(next) =>
                    setCfgDraft({
                      ...cfgDraft,
                      security: { ...cfgDraft.security, denyDirs: next },
                    })
                  }
                />
              </div>
            </div>

            {/* 4. Confirmed Active Persistent Writing Conventions */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-head">
                <div className="oak-ui-card-title">
                  <span>4. 已生效《文档编写规范与用户偏好》</span>
                  <span className="oak-ui-badge oak-ui-badge-ok">
                    已注入系统提示词 ({activeConventions.length})
                  </span>
                </div>
                <a
                  className="oak-ui-btn oak-ui-btn-sm"
                  href={snapshot.collaboration.uris.writingSpec}
                  onClick={(e: MouseEvent<HTMLAnchorElement>) => {
                    e.preventDefault();
                    void handleOpenInObsidian({ relPosixPath: snapshot.collaboration.relPaths.writingSpecRelPath });
                  }}
                >
                  在 Obsidian 打开 Writing_Spec.md
                </a>
              </div>

              <div className="oak-ui-card-desc">
                仅下方已确认启用的规范会实时注入 DSH 全局系统提示词（下一轮对话与凌晨复盘立即生效）。你在此处手动新增的规范直接生效；AI 自动提炼的规则一律先进入「审阅与规范」页的「候选规范」等你确认。
              </div>

              <div className="oak-ui-note-list">
                {activeConventions.map((conv) => (
                  <div key={conv.id} className="oak-ui-note-row">
                    {editingSpecId === conv.id ? (
                      <div style={{ display: "flex", flex: 1, gap: 6, flexWrap: "wrap" }}>
                        <select
                          className="oak-ui-select"
                          value={editingSpecCat}
                          onChange={(e: ChangeEvent<HTMLSelectElement>) =>
                            setEditingSpecCat(e.target.value as WritingConventionCategory)
                          }
                        >
                          {(["tone", "format", "content", "ban"] as WritingConventionCategory[]).map(
                            (cat) => (
                              <option key={cat} value={cat}>
                                {SPEC_CATEGORY_LABELS[cat]}
                              </option>
                            )
                          )}
                        </select>
                        <input
                          type="text"
                          className="oak-ui-input"
                          style={{ flex: 1, minWidth: 200 }}
                          value={editingSpecRule}
                          onChange={(e: ChangeEvent<HTMLInputElement>) =>
                            setEditingSpecRule(e.target.value)
                          }
                        />
                        <button
                          type="button"
                          className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                          disabled={busy}
                          onClick={() => void handleSaveEditConvention(conv.id)}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="oak-ui-btn oak-ui-btn-sm"
                          onClick={() => setEditingSpecId("")}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <>
                        <div
                          style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}
                        >
                          <div className="oak-ui-row">
                            <span className="oak-ui-badge">
                              {SPEC_CATEGORY_LABELS[conv.category]}
                            </span>
                            <span style={{ fontSize: 12.5, flex: 1 }}>{conv.rule}</span>
                          </div>
                          <div style={{ fontSize: 11, color: "var(--oak-text-sec)" }}>
                            修改时间：{conv.updatedAt || conv.createdAt || "—"} · 生效时间：
                            {conv.activatedAt || conv.createdAt || "—"}
                          </div>
                        </div>
                        <div className="oak-ui-row">
                          <button
                            type="button"
                            className="oak-ui-btn oak-ui-btn-sm"
                            disabled={busy}
                            onClick={() => {
                              setEditingSpecId(conv.id);
                              setEditingSpecCat(conv.category);
                              setEditingSpecRule(conv.rule);
                            }}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="oak-ui-chip-del"
                            disabled={busy}
                            title="删除该条规范"
                            onClick={() => void handleRemoveConvention(conv.id)}
                          >
                            ×
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>

              <div className="oak-ui-row">
                <select
                  className="oak-ui-select"
                  value={newSpecCategory}
                  onChange={(e: ChangeEvent<HTMLSelectElement>) =>
                    setNewSpecCategory(e.target.value as WritingConventionCategory)
                  }
                >
                  {(["tone", "format", "content", "ban"] as WritingConventionCategory[]).map(
                    (cat) => (
                      <option key={cat} value={cat}>
                        {SPEC_CATEGORY_LABELS[cat]}
                      </option>
                    )
                  )}
                </select>
                <input
                  type="text"
                  className="oak-ui-input"
                  style={{ flex: 1, minWidth: 200 }}
                  placeholder="+ 手动新增一条立即生效的写作规范（例如：代码示例不超过 15 行；不写反问句）"
                  value={newSpecRule}
                  disabled={busy}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setNewSpecRule(e.target.value)}
                  onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter" && !e.nativeEvent?.isComposing) {
                      e.preventDefault();
                      void handleAddConvention();
                    }
                  }}
                />
                <button
                  type="button"
                  className="oak-ui-btn oak-ui-btn-primary oak-ui-btn-sm"
                  disabled={busy || !newSpecRule.trim()}
                  onClick={() => void handleAddConvention()}
                >
                  添加并启用
                </button>
              </div>
            </div>

            {/* 4. Anti-buzzword & Anti-defensive Writing Guard */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-title">5. 文风禁用词与「终态直述」防流水账词库</div>
              <div className="oak-ui-card-desc">
                正式知识卡片与 SOP 写入时会扫描以下词组：严禁把多轮对话试错过程、防御性解释或周报空话写进正式文档。
              </div>

              <div className="oak-ui-field">
                <label className="oak-ui-label">反周报黑话禁用词 (notes.forbiddenPhrases)</label>
                <TagListEditor
                  items={cfgDraft.notes.forbiddenPhrases}
                  placeholder="输入禁用词（如 赋能、抓手），回车添加"
                  onChange={(next) =>
                    setCfgDraft({
                      ...cfgDraft,
                      notes: { ...cfgDraft.notes, forbiddenPhrases: next },
                    })
                  }
                  onResetDefaults={() =>
                    setCfgDraft({
                      ...cfgDraft,
                      notes: {
                        ...cfgDraft.notes,
                        forbiddenPhrases: [...snapshot.defaults.forbiddenPhrases],
                      },
                    })
                  }
                />
              </div>

              <div className="oak-ui-field">
                <label className="oak-ui-label">
                  反防御性演进/试错包袱词组 (notes.defensiveHistoryPhrases)
                </label>
                <TagListEditor
                  items={cfgDraft.notes.defensiveHistoryPhrases}
                  placeholder="输入防过程包袱短语（如 相比之前的方案），回车添加"
                  onChange={(next) =>
                    setCfgDraft({
                      ...cfgDraft,
                      notes: { ...cfgDraft.notes, defensiveHistoryPhrases: next },
                    })
                  }
                  onResetDefaults={() =>
                    setCfgDraft({
                      ...cfgDraft,
                      notes: {
                        ...cfgDraft.notes,
                        defensiveHistoryPhrases: [...snapshot.defaults.defensiveHistoryPhrases],
                      },
                    })
                  }
                />
              </div>

              <div className="oak-ui-row" style={{ justifyContent: "space-between", paddingTop: 6 }}>
                <span className="oak-ui-subtitle oak-ui-mono" title={snapshot.configPath}>
                  配置文件：{snapshot.configPath}
                </span>
                <button
                  type="button"
                  className="oak-ui-btn oak-ui-btn-primary"
                  disabled={busy}
                  onClick={() => void handleSaveFullConfig()}
                >
                  {busy ? "保存中..." : "保存全部配置"}
                </button>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

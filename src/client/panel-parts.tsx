import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent, ReactNode } from "react";
import type { OakPanelSnapshot } from "../adapters/dsh-api.js";
import type { ObsidianKitConfig } from "../config/schema.js";
import type { FeedbackScope, WritingConventionCategory } from "../core/collaboration.js";
import type { OakActivityHeatmapDay } from "../core/health.js";
import type { OakUsageSummary } from "../core/usage.js";
import type { OakSurfaceMode } from "./ObsidianPanel.js";

/** 面板里与主状态无关的叶子组件与格式化函数，从 ObsidianPanel.tsx 拆出以便单独维护。 */

export function formatShortNoteTime(mtimeMs: number): string {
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

export const SCOPE_LABELS: Record<FeedbackScope, string> = {
  general: "综合建议",
  tone: "语气文风",
  format: "格式排版",
  content: "内容增补/纠错",
};

export const SPEC_CATEGORY_LABELS: Record<WritingConventionCategory, string> = {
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

export function SwitchControl({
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

export const HEATMAP_DIMENSIONS = [
  { value: "all", label: "综合活跃" },
  { value: "notes", label: "知识产出" },
  { value: "ai", label: "AI 调用" },
] as const;
export const HEATMAP_SPANS = [{ weeks: 26, label: "半年" }, { weeks: 52, label: "全年" }] as const;
export const HEATMAP_WEEKDAYS = ["一", "", "三", "", "五", "", "日"];
export const HEATMAP_LEVELS = [0, 1, 2, 3, 4];
export type HeatmapDimension = (typeof HEATMAP_DIMENSIONS)[number]["value"];

export function buildHeatmapCalendarLayout(days: OakActivityHeatmapDay[]): {
  leadingBlanks: number;
  weeks: number;
  months: Array<{ key: string; column: number }>;
} {
  // Align columns to Monday–Sunday calendar weeks so weekday rows stay fixed
  // and today lands on its actual weekday in the final partial week column.
  const leadingBlanks = days.length ? (new Date(`${days[0].date}T00:00:00Z`).getUTCDay() + 6) % 7 : 0;
  const weeks = Math.ceil((days.length + leadingBlanks) / 7);
  const months: Array<{ key: string; column: number }> = [];
  for (const [index, day] of days.entries()) {
    const key = day.date.slice(0, 7);
    if (months.at(-1)?.key !== key) months.push({ key, column: Math.floor((leadingBlanks + index) / 7) + 1 });
  }
  if (months.length > 1 && months[1].column < 3) months.shift();
  return { leadingBlanks, weeks, months };
}

export function activityValue(day: OakActivityHeatmapDay, dimension: HeatmapDimension): number {
  if (dimension === "notes") return day.notes;
  if (dimension === "ai") return day.aiCalls;
  return day.notes + day.aiCalls + Number(day.hasDaily);
}

export function activityLevel(value: number): number {
  return value === 0 ? 0 : value === 1 ? 1 : value <= 3 ? 2 : value <= 6 ? 3 : 4;
}

export function ActivityHeatmap({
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

  const { leadingBlanks, weeks, months } = buildHeatmapCalendarLayout(days);
  const columns = `repeat(${weeks}, minmax(9px, 1fr))`;

  const handleCellKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const row = (leadingBlanks + index) % 7;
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
                {HEATMAP_WEEKDAYS.map((label, row) => (
                  <span key={row}>{label}</span>
                ))}
              </div>
              <div className="oak-hm-grid" style={{ gridTemplateColumns: columns }} role="group" aria-label="每日活跃记录">
                {Array.from({ length: leadingBlanks }, (_, blank) => (
                  <span key={`blank-${blank}`} className="oak-hm-spacer" aria-hidden="true" />
                ))}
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

export function UsageSparkBars({ daily }: { daily: OakUsageSummary["daily"] }): ReactNode {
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

export function TagListEditor({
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

export const NIGHTLY_UNCONFIRMED_GAP_MS = 6 * 60 * 60 * 1000;
/** 触发后给复盘 agent 的执行宽限期，避免运行中误报 */
export const NIGHTLY_RUN_GRACE_MS = 2 * 60 * 60 * 1000;

export function formatRelativeTime(iso: string | undefined, nowMs: number = Date.now()): string {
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
export function isNightlyCompletionMissing(review: OakPanelSnapshot["nightlyReview"], nowMs: number = Date.now()): boolean {
  if (review.executionActive || !review.lastDeliveredAt) return false;
  const delivered = Date.parse(review.lastDeliveredAt);
  if (Number.isNaN(delivered) || nowMs - delivered < NIGHTLY_RUN_GRACE_MS) return false;
  const completed = review.lastCompletedAt ? Date.parse(review.lastCompletedAt) : 0;
  return delivered - (Number.isNaN(completed) ? 0 : completed) > NIGHTLY_UNCONFIRMED_GAP_MS;
}

export function NightlyReviewBar({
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

export function formatLocalTimestamp(iso?: string): string {
  if (!iso) return "—";
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return iso;
    return dt.toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

export const DIR_LABELS: Array<{ key: keyof ObsidianKitConfig["vault"]["dirs"]; label: string }> = [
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

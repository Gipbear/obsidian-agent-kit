import { useCallback, useEffect, useState } from "react";
import type { ChangeEvent, KeyboardEvent, ReactNode } from "react";
import type { OakPanelSnapshot } from "../adapters/dsh-api.js";
import type { ObsidianKitConfig } from "../config/schema.js";
import { oakClientApi } from "./api.js";

export type OakSurfaceMode = "page" | "sidebar" | "embedded";
export type OakTabKey = "today" | "nightly" | "config";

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
}: {
  mode?: OakSurfaceMode;
  defaultTab?: OakTabKey;
}): ReactNode {
  const [tab, setTab] = useState<OakTabKey>(defaultTab);
  const [snapshot, setSnapshot] = useState<OakPanelSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Today tab local inputs
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [focusDraft, setFocusDraft] = useState<string>("");
  const [newTodoText, setNewTodoText] = useState<string>("");

  // Nightly schedule local inputs
  const [schedActive, setSchedActive] = useState<boolean>(false);
  const [schedTime, setSchedTime] = useState<string>("03:30");
  const [schedTz, setSchedTz] = useState<string>("Asia/Shanghai");

  // Config tab editable draft
  const [cfgDraft, setCfgDraft] = useState<ObsidianKitConfig | null>(null);
  const [customVaultPath, setCustomVaultPath] = useState<string>("");

  const applyIncomingSnapshot = useCallback((snap: OakPanelSnapshot) => {
    setSnapshot(snap);
    setSelectedDate(snap.daily.date);
    setFocusDraft(snap.daily.focus || "");
    setSchedActive(snap.nightlySchedule.configured && snap.nightlySchedule.status === "active");
    setSchedTime(snap.nightlySchedule.time || "03:30");
    setSchedTz(snap.nightlySchedule.timeZone || "Asia/Shanghai");
    setCfgDraft(JSON.parse(JSON.stringify(snap.config)) as ObsidianKitConfig);
    setCustomVaultPath(snap.config.vault.path);
  }, []);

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

  const handleDateChange = async (nextDate: string) => {
    setSelectedDate(nextDate);
    if (/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      await refresh(nextDate);
    }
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
      setSnapshot((prev) => (prev ? { ...prev, daily: res.daily } : prev));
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
      setSnapshot((prev) => (prev ? { ...prev, daily: res.daily } : prev));
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleTodo = async (index: number, checked: boolean) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.toggleTodo({
        date: selectedDate || undefined,
        index,
        checked,
      });
      setSnapshot((prev) => (prev ? { ...prev, daily: res.daily } : prev));
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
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
      setSnapshot((prev) => (prev ? { ...prev, daily: res.daily } : prev));
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveTodo = async (index: number) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.removeTodo({
        date: selectedDate || undefined,
        index,
      });
      setSnapshot((prev) => (prev ? { ...prev, daily: res.daily } : prev));
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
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

  const handleSaveSchedule = async (overrideActive?: boolean) => {
    const nextActive = overrideActive !== undefined ? overrideActive : schedActive;
    setBusy(true);
    setBanner(null);
    try {
      const res = await oakClientApi.configureSchedule({
        active: nextActive,
        time: schedTime,
        timeZone: schedTz,
      });
      setSchedActive(res.nightlySchedule.status === "active");
      setSnapshot((prev) => (prev ? { ...prev, nightlySchedule: res.nightlySchedule } : prev));
      setBanner({
        kind: "ok",
        text: nextActive
          ? `已开启每日 ${res.nightlySchedule.time} (${res.nightlySchedule.timeZone}) 跨会话自动复盘`
          : "已暂停每日凌晨自动复盘定时任务",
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
      });
      setSnapshot((prev) => (prev ? { ...prev, nightlySchedule: res.nightlySchedule } : prev));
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
                <a className="oak-ui-btn oak-ui-btn-sm" href={snapshot.todayObsidianUri}>
                  打开今日日记
                </a>
                <a className="oak-ui-btn oak-ui-btn-sm" href={snapshot.workOsObsidianUri}>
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
            {snapshot && snapshot.daily.todos.filter((t) => !t.checked).length > 0
              ? ` (${snapshot.daily.todos.filter((t) => !t.checked).length})`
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

        {!snapshot && loading ? (
          <div className="oak-ui-card">正在读取本机 Obsidian 知识库状态与定时复盘配置...</div>
        ) : null}

        {/* ==================== TAB 1: TODAY WORKBENCH ==================== */}
        {snapshot && tab === "today" ? (
          <>
            <div className="oak-ui-stats-grid">
              <div className="oak-ui-stat-box">
                <span className="oak-ui-stat-num">
                  {snapshot.daily.todos.filter((t) => !t.checked).length} / {snapshot.daily.todos.length}
                </span>
                <span className="oak-ui-stat-label">未完成今日待办</span>
              </div>
              <div className="oak-ui-stat-box">
                <span className="oak-ui-stat-num">{snapshot.vaultStats.byDir.devNotes}</span>
                <span className="oak-ui-stat-label">开发技术卡片</span>
              </div>
              <div className="oak-ui-stat-box">
                <span className="oak-ui-stat-num">{snapshot.vaultStats.byDir.workSops}</span>
                <span className="oak-ui-stat-label">职场 SOP 卡片</span>
              </div>
              <div className="oak-ui-stat-box">
                <span className="oak-ui-stat-num">{snapshot.vaultStats.byDir.dailyLogs}</span>
                <span className="oak-ui-stat-label">累计工作日记</span>
              </div>
            </div>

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
                    title="标记为述职高光日（自动汇入 WorkOS.base 述职台账）"
                  >
                    {snapshot.daily.highlight ? "★ 已标高光" : "☆ 标记述职高光"}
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
                          void handleToggleTodo(item.index, Boolean(e.target.checked))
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
                        onClick={() => void handleRemoveTodo(item.index)}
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
                        {note.status === "draft" ? (
                          <button
                            type="button"
                            className="oak-ui-btn oak-ui-btn-sm"
                            disabled={busy}
                            onClick={() => void handlePromoteDraft(note.relPosixPath)}
                            title="将 status 改为 verified 并移入正式目录"
                          >
                            转正归档
                          </button>
                        ) : null}
                        <a className="oak-ui-btn oak-ui-btn-sm" href={note.obsidianUri}>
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

        {/* ==================== TAB 2: NIGHTLY SCHEDULE ==================== */}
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
              自动扫描昨日 04:00 至今日 04:00 期间本机与全部远程 SSH (dsh-remote) 工作区的活跃会话：收尾更新昨日日记、提炼终态结论（不保留对话试错弯路），并将未闭环事项接力写入今日晨间待办。若夜间电脑休眠，次日早上唤醒 DSH 时会自动补跑。
            </div>

            <div className="oak-ui-switch-row" style={{ borderTop: "0.5px solid var(--oak-border)", paddingTop: 10 }}>
              <div>
                <div style={{ fontWeight: 600 }}>启用每日定时自动汇总</div>
                <div className="oak-ui-card-desc">
                  每次触发独立创建干净后台会话（target: new），不污染现有开发窗口上下文
                </div>
              </div>
              <SwitchControl
                label="启用每日定时自动汇总"
                checked={schedActive}
                disabled={busy || !snapshot.nightlySchedule.available}
                onChange={(next) => {
                  setSchedActive(next);
                  void handleSaveSchedule(next);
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

            <div className="oak-ui-row" style={{ justifyContent: "space-between", paddingTop: 4 }}>
              <div className="oak-ui-card-desc">
                下次计划触发：{formatLocalTimestamp(snapshot.nightlySchedule.scheduledAt)} ｜ 上次投递：
                {formatLocalTimestamp(snapshot.nightlySchedule.lastDeliveredAt)}
              </div>
              <button
                type="button"
                className="oak-ui-btn"
                disabled={busy || !snapshot.nightlySchedule.available}
                onClick={() => void handleSaveSchedule()}
              >
                保存触发时间配置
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

            {/* 4. Anti-buzzword & Anti-defensive Writing Guard */}
            <div className="oak-ui-card">
              <div className="oak-ui-card-title">4. 文风禁用词与「终态直述」防流水账词库</div>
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

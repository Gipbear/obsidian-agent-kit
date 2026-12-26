import { useState, type ChangeEvent, type ReactNode } from "react";
import type { BacklogAction, BacklogItem, DailyNoteSnapshot, DailyTodoItem } from "../core/daily.js";
import { oakClientApi } from "./api.js";

export function DailyAgenda({ daily, busy, toggle, remove, children }: {
  daily: DailyNoteSnapshot;
  busy: boolean;
  toggle: (index: number, checked: boolean, text: string, id?: string) => void;
  remove: (index: number, text: string, id?: string) => void;
  children?: ReactNode;
}) {
  const tasks = daily.todos.filter((item) => item.origin !== "ai-suggested" && item.disposition !== "dismissed");
  const active = tasks.filter((item) => !item.checked && !item.disposition && item.origin !== "carryover");
  const finished = tasks.filter((item) => item.checked);
  const row = (item: DailyTodoItem) => (
    <div key={item.id ?? item.index} className="oak-ui-todo-item">
      <label className="oak-agenda-task">
        <input type="checkbox" className="oak-ui-todo-check" checked={item.checked} disabled={busy}
          onChange={(e: ChangeEvent<HTMLInputElement>) => toggle(item.index, !!e.target.checked, item.text, item.id)} />
        <span className={`oak-ui-todo-text ${item.checked ? "oak-ui-todo-done" : ""}`}>{item.text}</span>
      </label>
      <button type="button" className="oak-ui-chip-del" disabled={busy} aria-label={`删除：${item.text}`}
        onClick={() => remove(item.index, item.text, item.id)}>×</button>
    </div>
  );
  return (
    <div className="oak-ui-todo-list">
      {active.length ? active.slice(0, 3).map(row) : (
        <div className="oak-agenda-muted">{finished.length ? "当天的重点都已完成。" : "还没有安排重点。"}</div>
      )}
      {active.length > 3 && <details className="oak-ui-fold">
        <summary>其余 {active.length - 3} 项</summary>
        {active.slice(3).map(row)}
      </details>}
      {children}
      {finished.length > 0 && <details className="oak-ui-fold">
        <summary>已完成 · {finished.length}</summary>
        {finished.map(row)}
      </details>}
    </div>
  );
}

const labels = { pending: "待确认", current: "当天", followup: "跟进中", dismissed: "不再需要" };
const actions = { done: "标为完成", followup: "继续跟进", dismissed: "不再需要", restore: "恢复" };

/** 只在用户展开时读取历史，不让远程 Vault 的批量读取阻塞首页。 */
export function BacklogReview({ date, busy, onChanged }: {
  date: string;
  busy: boolean;
  onChanged: () => Promise<void>;
}) {
  const [items, setItems] = useState<BacklogItem[]>([]);
  const [filter, setFilter] = useState<keyof typeof labels>("pending");
  const [selected, setSelected] = useState<BacklogItem[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const group = (item: BacklogItem) => item.disposition ??
    (item.date === date && item.origin !== "carryover" ? "current" : "pending");
  const visible = items.filter((item) => group(item) === filter);

  const load = async (operation?: BacklogAction) => {
    setPending(true);
    setError("");
    try {
      const result = operation
        ? await oakClientApi.reviewBacklog(date, selected, operation)
        : await oakClientApi.getBacklog(date);
      setItems(result.items);
      if (operation && selected.some((i) => i.date === date)) await onChanged();
    } catch (err) {
      setItems([]);
      setError(err instanceof Error ? err.message : String(err));
      // 不同日期分文件写入，部分日记有可能已成功。
      if (operation) await onChanged();
    } finally {
      setPending(false);
      setSelected([]);
    }
  };

  return (
    <details className="oak-ui-fold oak-agenda-history"
      onToggle={(e: { currentTarget: HTMLDetailsElement }) => {
        if (e.currentTarget.open && !pending) void load();
      }}>
      <summary>待跟进与历史整理</summary>
      <p className="oak-agenda-muted">截至 {date} 的 30 天内，直接更新原日记，不复制或删除任务。</p>
      <div className="oak-ui-row">
        {(Object.keys(labels) as Array<keyof typeof labels>).map((key) => (
          <button type="button" key={key} className="oak-ui-btn" aria-pressed={filter === key} disabled={pending}
            onClick={() => { setFilter(key); setSelected([]); }}>
            {labels[key]} · {items.filter((i) => group(i) === key).length}
          </button>
        ))}
      </div>
      {pending ? <p role="status">正在同步日记…</p> : error ? (
        <p role="alert">{error} <button className="oak-ui-btn" onClick={() => void load()}>重新读取</button></p>
      ) : visible.length === 0 ? <p className="oak-agenda-muted">这里暂无事项。</p> : (
        <>
          <div className="oak-agenda-backlog">
            {visible.map((item) => (
              <label className="oak-ui-todo-item" key={`${item.date}:${item.index}`}>
                <input className="oak-ui-todo-check" type="checkbox" checked={selected.includes(item)}
                  disabled={busy || (selected.length >= 100 && !selected.includes(item))}
                  onChange={() => setSelected((prev) => prev.includes(item)
                    ? prev.filter((i) => i !== item) : [...prev, item])} />
                <span className="oak-agenda-muted">{item.date.slice(5)}</span>
                <span className="oak-ui-todo-text">{item.text}</span>
              </label>
            ))}
          </div>
          <div className="oak-ui-row">
            <button type="button" className="oak-ui-btn" disabled={busy}
              onClick={() => setSelected(selected.length ? [] : visible.slice(0, 100))}>
              {selected.length ? `取消选择 (${selected.length})` : visible.length > 100 ? "选前 100 项" : "全选"}
            </button>
            {(Object.keys(actions) as BacklogAction[]).filter((op) =>
              filter === "dismissed" ? op === "restore" : op !== filter && op !== "restore"
            ).map((op) => (
              <button type="button" key={op} className="oak-ui-btn" disabled={busy || !selected.length}
                onClick={() => void load(op)}>{actions[op]}</button>
            ))}
          </div>
        </>
      )}
    </details>
  );
}

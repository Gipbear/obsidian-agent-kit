import type { ObsidianKitConfig } from "../config/schema.js";
import type { ObsidianBackend } from "../backends/index.js";
import type { VaultSecurityGuard } from "../security/guard.js";
import { listQuestions, type OakQuestionItem } from "./collaboration.js";
import {
  formatLocalDate,
  parseMarkdownNote,
  patchMarkdownFrontmatter,
  serializeMarkdownNote,
} from "./markdown.js";
import { modifyNote } from "./modify.js";

const DAILY_SECTIONS = {
  todos: "## 今日待办",
  progress: "## 今日进展",
  insights: "## 踩坑与转向",
  memos: "## 决策与备忘",
} as const;

const GOAL_HEADING = "## 今日目标";
const DEFAULT_FOCUS = "日常研发与协作推进";
const FOCUS_PLACEHOLDERS = new Set([
  "今日核心主线（25 字以内）",
  "今日核心主线（25字以内）",
  DEFAULT_FOCUS,
]);

/** 取「今日目标」小节第一条有效内容；为空或仍是占位文字时返回 undefined */
function pickGoalText(goalLines: string[]): string | undefined {
  for (const line of goalLines) {
    const text = line.trim().replace(/^[-*]\s*(\[[ xX]\]\s*)?/, "").trim();
    if (text && !FOCUS_PLACEHOLDERS.has(text)) return text;
  }
  return undefined;
}

type DailySectionKey = keyof typeof DAILY_SECTIONS;
type SectionKey = DailySectionKey | "goal";

/** 小节在日记里的规范顺序，新建缺失小节时据此决定插入位置。 */
const SECTION_ORDER: SectionKey[] = ["goal", "todos", "progress", "insights", "memos"];

export type DailyTodoOrigin = "manual" | "session" | "question" | "carryover" | "ai-suggested";

export interface DailyTodoMeta {
  id?: string;
  source?: string;
  origin?: DailyTodoOrigin;
  disposition?: "followup" | "dismissed";
  doneAt?: string;
  doneBy?: string;
}

export interface DailyTodoInput {
  text: string;
  id?: string;
  source?: string;
  origin?: DailyTodoOrigin;
}

export interface DailyTodoCheckedOffItem {
  id?: string;
  text: string;
  matchedBy: string;
  doneAt: string;
  doneBy?: string;
  alreadyDone?: boolean;
}

export interface DailyTodoUnmatchedItem {
  query: string;
  reason: "not_found" | "too_short" | "ambiguous";
  candidates?: Array<{ id?: string; text: string }>;
}

export interface DailyTodoAddedItem {
  id: string;
  text: string;
  source?: string;
  origin?: DailyTodoOrigin;
  deduplicated?: boolean;
}

export interface DailyReconcileSummary {
  reconciledDate?: string;
  reconciledDone: Array<{ date: string; id?: string; text: string; questionId: string; doneAt: string }>;
  carriedOverCount: number;
  skippedDuplicateCount: number;
  aiSuggestedCount: number;
  ignoredSuggestionCount: number;
}

export interface DailyQuestionSyncResult {
  questionId: string;
  checkedOff: Array<{ date: string; id?: string; text: string; doneAt: string; alreadyDone?: boolean }>;
  addedTodos: Array<{ date: string; id: string; text: string; deduplicated?: boolean }>;
}

export interface DailyAppendInput {
  date?: string;
  focus?: string;
  highlight?: boolean;
  yesterdayDate?: string;
  yesterdaySummary?: string[];
  progress?: string[];
  /** 收敛替换「今日进展」为最终态条目（不改动其它板块、frontmatter 或用户手写段落）。 */
  consolidateProgress?: string[];
  todos?: string[];
  todoItems?: DailyTodoInput[];
  doneIds?: string[];
  doneMatches?: string[];
  doneBy?: string;
  insights?: string[];
  memos?: string[];
  strictStyle?: boolean;
  /** Prepare the morning note without rewriting any existing sections or metadata. */
  todosOnly?: boolean;
  /** 兼容旧参数：只指定对账日期，不再复制任务。 */
  rolloverFromDate?: string;
}

export interface DailyAppendResult {
  absPath: string;
  relPosixPath: string;
  date: string;
  createdNew: boolean;
  checkedOffCount: number;
  checkedOff: DailyTodoCheckedOffItem[];
  unmatchedDone: DailyTodoUnmatchedItem[];
  addedTodos: DailyTodoAddedItem[];
  reconcileSummary?: DailyReconcileSummary;
  highlight: boolean;
  styleWarnings: string[];
}

export interface DailyTodoItem extends DailyTodoMeta {
  index: number;
  text: string;
  checked: boolean;
}

export type BacklogItem = DailyTodoItem & { date: string };
export type BacklogAction = "done" | "followup" | "dismissed" | "restore";

export interface DailyNoteSnapshot {
  date: string;
  relPosixPath: string;
  exists: boolean;
  focus: string;
  highlight: boolean;
  yesterdaySummary: string[];
  todos: DailyTodoItem[];
  progress: string[];
  insights: string[];
  memos: string[];
}

const DAILY_PLACEHOLDERS = new Set([
  "- 暂无记录",
  "- [ ] 暂无待办阻塞项",
  "- 暂无踩坑或拆卡苗头",
  "- 暂无踩坑或方案转向记录",
  "- 暂无会议拍板备忘",
  "- 暂无决策或备忘",
]);

const VALID_ORIGINS = new Set<DailyTodoOrigin>(["manual", "session", "question", "carryover", "ai-suggested"]);
const TODO_META_RE = /\s*<!--\s*([^>]+?)\s*-->$/;
const EXPLICIT_REF_RE = /\b((?:Q|F)-\d{8}-\d{2,})\b/g;
const EXACT_REF_RE = /^(?:T|Q|F)-\d{8}-\d{2,}$/;
const TODO_TAG_PREFIX_RE = /^(?:\[(?:昨日遗留|今日顺延|待确认|AI建议|AI 建议)\]\s*)+/i;

function nowReadableTimestamp(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export function previousCalendarDate(date: string, daysBack = 1): string {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(y!, m! - 1, d! - daysBack, 12);
  return formatLocalDate(dt);
}

function sanitizeMetaValue(val: string): string {
  return val.replace(/\r?\n+/g, " ").replace(/\|/g, "/").replace(/-->/g, "").trim();
}

export function parseTodoMeta(rawText: string): { text: string; meta: DailyTodoMeta } {
  const trimmed = rawText.trim();
  const match = TODO_META_RE.exec(trimmed);
  if (!match) {
    return { text: trimmed, meta: {} };
  }
  const text = trimmed.slice(0, match.index).trim();
  const meta: DailyTodoMeta = {};
  for (const part of match[1]!.split("|").map((p) => p.trim())) {
    if (part.startsWith("id:")) {
      const v = part.slice("id:".length).trim();
      if (v) meta.id = v;
    } else if (part.startsWith("src:")) {
      const v = part.slice("src:".length).trim();
      if (v) meta.source = v;
    } else if (part.startsWith("origin:")) {
      const v = part.slice("origin:".length).trim() as DailyTodoOrigin;
      if (VALID_ORIGINS.has(v)) meta.origin = v;
    } else if (part === "state:followup" || part === "state:dismissed") {
      meta.disposition = part === "state:followup" ? "followup" : "dismissed";
    } else if (part.startsWith("done:")) {
      const v = part.slice("done:".length).trim();
      if (v) meta.doneAt = v;
    } else if (part.startsWith("by:")) {
      const v = part.slice("by:".length).trim();
      if (v) meta.doneBy = v;
    }
  }
  return { text, meta };
}

function renderTodoMeta(meta: DailyTodoMeta): string {
  const parts: string[] = [];
  if (meta.id) parts.push(`id:${sanitizeMetaValue(meta.id)}`);
  if (meta.source) parts.push(`src:${sanitizeMetaValue(meta.source)}`);
  if (meta.origin) parts.push(`origin:${meta.origin}`);
  if (meta.disposition) parts.push(`state:${meta.disposition}`);
  if (meta.doneAt) parts.push(`done:${sanitizeMetaValue(meta.doneAt)}`);
  if (meta.doneBy) parts.push(`by:${sanitizeMetaValue(meta.doneBy)}`);
  return parts.length > 0 ? ` <!-- ${parts.join(" | ")} -->` : "";
}

function extractExplicitRefIds(text: string): string[] {
  const found: string[] = [];
  EXPLICIT_REF_RE.lastIndex = 0;
  for (let m = EXPLICIT_REF_RE.exec(text); m; m = EXPLICIT_REF_RE.exec(text)) {
    if (!found.includes(m[1]!)) found.push(m[1]!);
  }
  return found;
}

// 拍板只结束「待确认」，不能顺便勾掉由这次决策产生的执行任务。
function matchesReference(item: ParsedDocTodo, ref: string): boolean {
  if (item.meta.id === ref) return true;
  if (!EXACT_REF_RE.test(ref) || item.meta.source === `decision:${ref}`) return false;
  return item.meta.source === ref || item.explicitRefs.includes(ref);
}

function normalizeTodoForDedup(text: string): string {
  return text
    .replace(TODO_TAG_PREFIX_RE, "")
    .toLowerCase()
    .replace(/[\s，。；：！？、“”‘’"'`()（）【】\[\]\-—_·•:;,!?./\\]/g, "");
}

function allocateNextTodoId(date: string, existingIds: Iterable<string>): string {
  const prefix = `T-${date.replace(/-/g, "")}-`;
  let maxSeq = 0;
  for (const id of existingIds) {
    if (id.startsWith(prefix)) {
      const tail = Number(id.slice(prefix.length));
      if (Number.isInteger(tail) && tail > maxSeq) maxSeq = tail;
    }
  }
  return `${prefix}${String(maxSeq + 1).padStart(2, "0")}`;
}

function isKeywordTooShort(keyword: string): boolean {
  const compact = keyword.replace(/\s+/g, "");
  if (!compact) return true;
  if (EXACT_REF_RE.test(compact)) return false;
  const hasCjk = /[\u4e00-\u9fff]/.test(compact);
  return hasCjk ? compact.length < 2 : compact.length < 4;
}

/**
 * 把二级标题归类到日记的固定小节。
 * 只认规范标题及其历史写法（如「1. 今日待办与遗留接力（…）」），
 * 「会议记录」「完成度复盘」这类用户自建小节返回 null，写入时原样保留。
 */
function classifySection(headingText: string): SectionKey | null {
  const text = headingText
    .trim()
    .replace(/^\d+\s*[.、)）]\s*/, "")
    .replace(/\s*[（(][^）)]*[）)]\s*$/, "")
    .trim();
  if (/^(今日)?待办|待办.*接力/.test(text)) return "todos";
  if (/^今日.*(推进|进展)|^(推进|进展)|^今日完成/.test(text)) return "progress";
  if (/^踩坑|踩坑.*转向/.test(text)) return "insights";
  if (/^(会议)?拍板|决策.*备忘|^备忘/.test(text)) return "memos";
  if (/^(今日)?目标/.test(text)) return "goal";
  return null;
}

const lineText = (line: string) => line.replace(/\r?\n$/, "");

function formatBullet(text: string): string {
  if (text.startsWith("- ") || text.startsWith("* ")) {
    return `- ${text.slice(2).trim()}`;
  }
  return `- ${text}`;
}

function cleanTodoBody(raw: string): string {
  return raw
    .trim()
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/^[-*+]\s+\[[ xX]\]\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .trim();
}

function formatTodoLine(text: string, meta: DailyTodoMeta, checked = false): string {
  const mark = checked ? "[x]" : "[ ]";
  return `- ${mark} ${text}${renderTodoMeta(meta)}`;
}

function buildYesterdayCallout(
  existingLines: string[],
  yesterdayDate?: string,
  yesterdaySummary?: string[]
): string[] {
  const cleanSummary = (yesterdaySummary ?? []).map((s) => s.replace(/^[-*>\s]+/, "").trim()).filter(Boolean);
  if (cleanSummary.length === 0) {
    return existingLines;
  }
  const linkSuffix = yesterdayDate ? `（[[${yesterdayDate}|查看昨日完整日记]]）` : "";
  const header =
    existingLines.length > 0 && existingLines[0]!.trim().startsWith("> [!summary]")
      ? existingLines[0]!.trim()
      : `> [!summary] 昨日完成速览${linkSuffix}`;

  const existingItems = existingLines
    .slice(1)
    .map((l) => l.replace(/^>\s*[-*]?\s*/, "").trim())
    .filter(Boolean);
  const merged = [...existingItems];
  const seen = new Set(merged);
  for (const item of cleanSummary) {
    if (!seen.has(item)) {
      merged.push(item);
      seen.add(item);
    }
  }

  return [header, ...merged.map((item) => `> - ${item}`)];
}

export function getDailyLogRelPath(config: ObsidianKitConfig, date: string): string {
  return `${config.vault.dirs.dailyLogs.replace(/\/+$/, "")}/${date}.md`;
}

/** 待办行去掉列表符与复选框后的原始文本（可能含尾注）。 */
function rawTodoItemText(line: string): string {
  return line
    .trim()
    .replace(/^[-*+]\s+\[[ xX]\]\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .trim();
}

interface ParsedDocTodo {
  lineIndex: number;
  text: string;
  checked: boolean;
  meta: DailyTodoMeta;
  explicitRefs: string[];
}

// ---------------------------------------------------------------------------
// 日记文档模型：按行保留原文，只在目标小节内做定点插入 / 替换，
// 用户自建小节、标题下自由文本、嵌套列表、空行与 YAML 注释都不会被丢弃。
// ---------------------------------------------------------------------------

interface DocSection {
  key: SectionKey | null;
  /** 标题行下标 */
  heading: number;
  /** 小节结束位置（不含），即下一个 `#` / `##` 标题行或文末 */
  end: number;
}

class DailyDoc {
  public lines: string[];
  public readonly eol: string;
  private readonly yamlEnd: number;

  constructor(raw: string) {
    this.lines = raw.split(/(?<=\n)/);
    this.eol = raw.match(/\r?\n/)?.[0] ?? "\n";
    this.yamlEnd = /^\uFEFF?---\s*$/.test(lineText(this.lines[0] ?? ""))
      ? this.lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(lineText(line)))
      : -1;
  }

  public toString(): string {
    return this.lines.join("");
  }

  private ensureEol(index: number): void {
    const line = this.lines[index];
    if (line !== undefined && !line.endsWith("\n")) this.lines[index] = `${line}${this.eol}`;
  }

  /** 扫描标题（忽略代码围栏内的 `#`），返回每个 `#` / `##` 标题。 */
  private scan(): { fenced: boolean[]; headings: Array<{ idx: number; level: number; text: string }> } {
    const fenced = new Array<boolean>(this.lines.length).fill(false);
    const headings: Array<{ idx: number; level: number; text: string }> = [];
    let fence: string | undefined;
    for (let i = this.yamlEnd + 1; i < this.lines.length; i++) {
      const line = lineText(this.lines[i]!).replace(/^\uFEFF/, "");
      const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        fenced[i] = true;
        if (fenceLine && fenceLine[1]![0] === fence[0] && fenceLine[1]!.length >= fence.length && !fenceLine[2]!.trim()) {
          fence = undefined;
        }
        continue;
      }
      if (fenceLine) {
        fence = fenceLine[1]!;
        fenced[i] = true;
        continue;
      }
      const heading = /^ {0,3}(#{1,2})\s+(\S.*)$/.exec(line);
      if (heading) headings.push({ idx: i, level: heading[1]!.length, text: heading[2]!.trim() });
    }
    return { fenced, headings };
  }

  public sections(): DocSection[] {
    const { headings } = this.scan();
    const sections: DocSection[] = [];
    headings.forEach((heading, i) => {
      if (heading.level !== 2) return;
      sections.push({
        key: classifySection(heading.text),
        heading: heading.idx,
        end: headings[i + 1]?.idx ?? this.lines.length,
      });
    });
    return sections;
  }

  public section(key: SectionKey): DocSection | undefined {
    return this.sections().find((section) => section.key === key);
  }

  /** 小节内的正文行（排除标题行与代码围栏内行）。 */
  public bodyLines(section: DocSection | undefined): Array<{ index: number; text: string; fenced: boolean }> {
    if (!section) return [];
    const { fenced } = this.scan();
    const out: Array<{ index: number; text: string; fenced: boolean }> = [];
    for (let i = section.heading + 1; i < section.end; i++) {
      out.push({ index: i, text: lineText(this.lines[i]!), fenced: fenced[i]! });
    }
    return out;
  }

  /** 标题下方、第一个二级标题之前的区域（含一级标题与「昨日速览」callout）。 */
  private preambleEnd(): number {
    const first = this.sections()[0];
    return first ? first.heading : this.lines.length;
  }

  private insertSection(key: SectionKey): DocSection {
    const heading = key === "goal" ? GOAL_HEADING : DAILY_SECTIONS[key];
    const order = SECTION_ORDER.indexOf(key);
    const later = this.sections().find((s) => s.key !== null && SECTION_ORDER.indexOf(s.key) > order);
    let at = later ? later.heading : this.lines.length;
    if (at > 0 && at === this.lines.length) this.ensureEol(at - 1);
    const needBlankBefore = at > 0 && lineText(this.lines[at - 1]!).trim() !== "";
    const block = [...(needBlankBefore ? [this.eol] : []), `${heading}${this.eol}`, this.eol];
    this.lines.splice(at, 0, ...block);
    at += needBlankBefore ? 1 : 0;
    return this.section(key) ?? { key, heading: at, end: at + 2 };
  }

  private hasContent(section: DocSection): boolean {
    return this.bodyLines(section).some((line) => line.text.trim() !== "");
  }

  /** 把标题还原成规范标题（兼容历史写法，如「1. 今日待办与遗留接力」）。 */
  public normalizeHeadings(): void {
    const seen = new Set<SectionKey>();
    for (const section of this.sections()) {
      if (section.key === null || section.key === "goal" || seen.has(section.key)) continue;
      seen.add(section.key);
      const canonical = DAILY_SECTIONS[section.key];
      if (lineText(this.lines[section.heading]!).trim() !== canonical) {
        const eol = this.lines[section.heading]!.match(/\r?\n$/)?.[0] ?? "";
        this.lines[section.heading] = `${canonical}${eol}`;
      }
    }
  }

  /** 在小节末尾追加不重复的行；小节不存在时按规范顺序新建。 */
  public appendItems(key: SectionKey, items: string[], format: (item: string) => string): void {
    const clean = items.map((item) => item.trim()).filter(Boolean).map(format);
    if (clean.length === 0) return;
    const section = this.section(key) ?? this.insertSection(key);
    const existing = new Set(this.bodyLines(section).map((line) => line.text.trim()));
    const fresh: string[] = [];
    for (const line of clean) {
      if (!existing.has(line.trim())) {
        fresh.push(line);
        existing.add(line.trim());
      }
    }
    if (fresh.length === 0) return;
    this.insertLinesIntoSection(section, fresh);
    this.dropPlaceholders(key);
  }

  /** 将指定小节的正文收敛替换为去重后的最终态条目，不改动其它板块、frontmatter 或用户手写段落。 */
  public replaceItems(key: SectionKey, items: string[], format: (item: string) => string): void {
    const clean = items.map((item) => item.trim()).filter(Boolean).map(format);
    if (clean.length === 0) return;
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const line of clean) {
      const k = line.trim();
      if (!seen.has(k)) {
        seen.add(k);
        deduped.push(line);
      }
    }
    const section = this.section(key) ?? this.insertSection(key);
    this.ensureEol(section.heading);
    const hasNext = section.end < this.lines.length;
    this.lines.splice(
      section.heading + 1,
      section.end - section.heading - 1,
      this.eol,
      ...deduped.map((line) => `${line}${this.eol}`),
      ...(hasNext ? [this.eol] : [])
    );
  }

  private insertLinesIntoSection(section: DocSection, fresh: string[]): void {
    this.ensureEol(section.heading);
    if (!this.hasContent(section)) {
      const hasNext = section.end < this.lines.length;
      this.lines.splice(
        section.heading + 1,
        section.end - section.heading - 1,
        this.eol,
        ...fresh.map((line) => `${line}${this.eol}`),
        ...(hasNext ? [this.eol] : [])
      );
    } else {
      let insertAt = section.end;
      while (insertAt > section.heading + 1 && lineText(this.lines[insertAt - 1]!).trim() === "") insertAt--;
      this.ensureEol(insertAt - 1);
      this.lines.splice(insertAt, 0, ...fresh.map((line) => `${line}${this.eol}`));
    }
  }

  /** 结构化追加待办：分配稳定 ID，按 id → 显式 src(Q/F) → 规范化文本三级幂等去重。 */
  public appendTodosDetailed(date: string, inputs: DailyTodoInput[]): DailyTodoAddedItem[] {
    if (inputs.length === 0) return [];
    const existing = this.todoItems();
    const usedIds = new Set<string>(existing.map((i) => i.meta.id).filter((id): id is string => Boolean(id)));
    const existingById = new Map<string, ParsedDocTodo>();
    const existingByExplicitSrc = new Map<string, ParsedDocTodo>();
    const existingByNorm = new Map<string, ParsedDocTodo>();

    for (const item of existing) {
      if (item.meta.id) existingById.set(item.meta.id, item);
      if (item.meta.source && EXACT_REF_RE.test(item.meta.source)) {
        existingByExplicitSrc.set(item.meta.source, item);
      }
      for (const ref of item.explicitRefs) {
        if (!existingByExplicitSrc.has(ref)) existingByExplicitSrc.set(ref, item);
      }
      const norm = normalizeTodoForDedup(item.text);
      if (norm && !existingByNorm.has(norm)) existingByNorm.set(norm, item);
    }

    const freshLines: string[] = [];
    const added: DailyTodoAddedItem[] = [];

    for (const rawInput of inputs) {
      const { text: parsedText, meta: inlineMeta } = parseTodoMeta(cleanTodoBody(rawInput.text));
      if (!parsedText) continue;

      const explicitRefs = extractExplicitRefIds(parsedText);
      const source = rawInput.source?.trim() || inlineMeta.source || explicitRefs[0];
      const origin = rawInput.origin ?? inlineMeta.origin;
      const requestedId = rawInput.id?.trim() || inlineMeta.id;
      const norm = normalizeTodoForDedup(parsedText);

      const dup =
        (requestedId ? existingById.get(requestedId) : undefined) ??
        (source && EXACT_REF_RE.test(source) ? existingByExplicitSrc.get(source) : undefined) ??
        (norm ? existingByNorm.get(norm) : undefined);

      if (dup) {
        added.push({
          id: dup.meta.id ?? requestedId ?? "",
          text: dup.text,
          ...(dup.meta.source ? { source: dup.meta.source } : {}),
          ...(dup.meta.origin ? { origin: dup.meta.origin } : {}),
          deduplicated: true,
        });
        continue;
      }

      const id = requestedId && !usedIds.has(requestedId) ? requestedId : allocateNextTodoId(date, usedIds);
      usedIds.add(id);
      const meta: DailyTodoMeta = {
        id,
        ...(source ? { source } : {}),
        ...(origin ? { origin } : {}),
      };

      const synthetic: ParsedDocTodo = { lineIndex: -1, text: parsedText, checked: false, meta, explicitRefs };
      existingById.set(id, synthetic);
      if (source && EXACT_REF_RE.test(source)) existingByExplicitSrc.set(source, synthetic);
      for (const ref of explicitRefs) {
        if (!existingByExplicitSrc.has(ref)) existingByExplicitSrc.set(ref, synthetic);
      }
      if (norm) existingByNorm.set(norm, synthetic);

      freshLines.push(formatTodoLine(parsedText, meta, false));
      added.push({
        id,
        text: parsedText,
        ...(source ? { source } : {}),
        ...(origin ? { origin } : {}),
      });
    }

    if (freshLines.length > 0) {
      const section = this.section("todos") ?? this.insertSection("todos");
      this.insertLinesIntoSection(section, freshLines);
      this.dropPlaceholders("todos");
    }
    return added;
  }

  /** 小节已有真实内容时，移除「暂无记录」之类的占位行。 */
  public dropPlaceholders(key: SectionKey): void {
    const section = this.section(key);
    if (!section) return;
    const body = this.bodyLines(section).filter((line) => !line.fenced && line.text.trim() !== "");
    if (body.every((line) => DAILY_PLACEHOLDERS.has(line.text.trim()))) return;
    for (const line of body.filter((l) => DAILY_PLACEHOLDERS.has(l.text.trim())).reverse()) {
      this.lines.splice(line.index, 1);
    }
  }

  public goalText(): string | undefined {
    return pickGoalText(this.bodyLines(this.section("goal")).map((line) => line.text));
  }

  /** 替换「今日目标」的第一条内容；小节缺失时新建。 */
  public setGoal(focus: string): void {
    const section = this.section("goal") ?? this.insertSection("goal");
    const body = this.bodyLines(section).filter((line) => !line.fenced && line.text.trim() !== "");
    const first = body[0];
    if (first) {
      const eol = this.lines[first.index]!.match(/\r?\n$/)?.[0] ?? "";
      this.lines[first.index] = `- ${focus}${eol}`;
      return;
    }
    this.appendItems("goal", [focus], (item) => `- ${item}`);
  }

  public yesterdayCallout(): string[] {
    const end = this.preambleEnd();
    const start = this.lines.findIndex((line, i) => i > this.yamlEnd && i < end && /^\s*>\s*\[!summary\]/.test(line));
    if (start === -1) return [];
    const out: string[] = [];
    for (let i = start; i < end && /^\s*>/.test(this.lines[i]!); i++) out.push(lineText(this.lines[i]!));
    return out;
  }

  /** 合并「昨日完成速览」callout：已有则就地追加条目，没有则插在一级标题之后。 */
  public mergeYesterdayCallout(yesterdayDate?: string, yesterdaySummary?: string[]): void {
    const existing = this.yesterdayCallout();
    const next = buildYesterdayCallout(existing, yesterdayDate, yesterdaySummary);
    if (next.length === 0 || next.join("\n") === existing.join("\n")) return;
    const rendered = next.map((line) => `${line}${this.eol}`);
    const end = this.preambleEnd();
    const start = this.lines.findIndex((line, i) => i > this.yamlEnd && i < end && /^\s*>\s*\[!summary\]/.test(line));
    if (start !== -1) {
      this.lines.splice(start, existing.length, ...rendered);
      return;
    }
    const h1 = this.lines.findIndex((line, i) => i > this.yamlEnd && i < end && /^ {0,3}#\s+\S/.test(lineText(line)));
    const at = h1 === -1 ? this.yamlEnd + 1 : h1 + 1;
    if (at > 0) this.ensureEol(at - 1);
    this.lines.splice(at, 0, this.eol, ...rendered);
    const after = this.lines[at + 1 + rendered.length];
    if (after !== undefined && after.trim() !== "") this.lines.splice(at + 1 + rendered.length, 0, this.eol);
  }

  /** 待办小节里的列表项（不含占位行、代码围栏内行），顺序即面板里的序号。 */
  public todoItems(): ParsedDocTodo[] {
    return this.bodyLines(this.section("todos"))
      .filter((line) => !line.fenced && /^\s*[-*+]\s+\S/.test(line.text) && !DAILY_PLACEHOLDERS.has(line.text.trim()))
      .map((line) => {
        const { text, meta } = parseTodoMeta(rawTodoItemText(line.text));
        return {
          lineIndex: line.index,
          text,
          checked: /^\s*[-*+]\s+\[[xX]\]/.test(line.text),
          meta,
          explicitRefs: extractExplicitRefIds(text),
        };
      })
      .filter((item) => item.text !== "");
  }

  /** 将指定行勾选为已完成，并写入完成时间与来源（幂等：已勾选行绝不改写）。 */
  private markTodoLineDone(item: ParsedDocTodo, doneAt: string, doneBy?: string): boolean {
    if (item.meta.disposition === "dismissed") return false;
    const rawLine = this.lines[item.lineIndex]!;
    if (!/^\s*[-*+]\s+\[ \]\s+/.test(rawLine)) return false;
    const eol = rawLine.match(/\r?\n$/)?.[0] ?? "";
    const prefix = /^(\s*[-*+]\s+)\[ \](\s+)/.exec(rawLine);
    if (!prefix) return false;
    const nextMeta: DailyTodoMeta = {
      ...item.meta,
      doneAt: item.meta.doneAt ?? doneAt,
      ...(doneBy ? { doneBy: item.meta.doneBy ?? doneBy } : {}),
    };
    this.lines[item.lineIndex] = `${prefix[1]}[x]${prefix[2]}${item.text}${renderTodoMeta(nextMeta)}${eol}`;
    item.checked = true;
    item.meta = nextMeta;
    return true;
  }

  /**
   * 确定性勾选待办：
   * 1. `doneIds`：精确匹配 `id`（T-...）、`src`（Q-.../F-...）或正文中的完整 Q/F 编号；
   * 2. `doneMatches`：防过短关键词、防一条关键词误勾多条，并返回命中明细与未命中原因。
   */
  public checkOffTodosDetailed(options: {
    doneIds?: string[];
    doneMatches?: string[];
    doneBy?: string;
    doneAt?: string;
  }): {
    checkedOffCount: number;
    checkedOff: DailyTodoCheckedOffItem[];
    unmatchedDone: DailyTodoUnmatchedItem[];
  } {
    const doneAt = options.doneAt ?? nowReadableTimestamp();
    const items = this.todoItems();
    const checkedOff: DailyTodoCheckedOffItem[] = [];
    const unmatchedDone: DailyTodoUnmatchedItem[] = [];
    let checkedOffCount = 0;

    // 1. Exact ID / source reference matches (deterministic)
    for (const rawId of options.doneIds ?? []) {
      const ref = rawId.trim();
      if (!ref) continue;
      const matches = items.filter((item) => matchesReference(item, ref));
      if (matches.length === 0) {
        unmatchedDone.push({ query: ref, reason: "not_found" });
        continue;
      }
      const effectiveBy = options.doneBy ?? (EXACT_REF_RE.test(ref) ? ref : "doneId");
      for (const target of matches) {
        if (target.checked) {
          checkedOff.push({
            ...(target.meta.id ? { id: target.meta.id } : {}),
            text: target.text,
            matchedBy: `id:${ref}`,
            doneAt: target.meta.doneAt ?? doneAt,
            ...(target.meta.doneBy ? { doneBy: target.meta.doneBy } : {}),
            alreadyDone: true,
          });
          continue;
        }
        if (this.markTodoLineDone(target, doneAt, effectiveBy)) {
          checkedOffCount += 1;
          checkedOff.push({
            ...(target.meta.id ? { id: target.meta.id } : {}),
            text: target.text,
            matchedBy: `id:${ref}`,
            doneAt,
            doneBy: effectiveBy,
          });
        }
      }
    }

    // 2. Keyword matches (with short-keyword & ambiguity guards)
    for (const rawKw of options.doneMatches ?? []) {
      const kw = rawKw.trim();
      if (!kw) continue;
      if (isKeywordTooShort(kw)) {
        unmatchedDone.push({ query: kw, reason: "too_short" });
        continue;
      }

      // If caller passed a T-/Q-/F- exact ref inside doneMatches, handle deterministically.
      if (EXACT_REF_RE.test(kw)) {
        const refMatches = items.filter((item) => matchesReference(item, kw));
        if (refMatches.length === 0) {
          unmatchedDone.push({ query: kw, reason: "not_found" });
          continue;
        }
        const effectiveBy = options.doneBy ?? kw;
        for (const target of refMatches) {
          if (target.checked) {
            checkedOff.push({
              ...(target.meta.id ? { id: target.meta.id } : {}),
              text: target.text,
              matchedBy: `ref:${kw}`,
              doneAt: target.meta.doneAt ?? doneAt,
              ...(target.meta.doneBy ? { doneBy: target.meta.doneBy } : {}),
              alreadyDone: true,
            });
          } else if (this.markTodoLineDone(target, doneAt, effectiveBy)) {
            checkedOffCount += 1;
            checkedOff.push({
              ...(target.meta.id ? { id: target.meta.id } : {}),
              text: target.text,
              matchedBy: `ref:${kw}`,
              doneAt,
              doneBy: effectiveBy,
            });
          }
        }
        continue;
      }

      const lower = kw.toLowerCase();
      const uncheckedMatches = items.filter(
        (item) => !item.checked && item.text.toLowerCase().includes(lower)
      );
      if (uncheckedMatches.length === 1) {
        const target = uncheckedMatches[0]!;
        const effectiveBy = options.doneBy ?? `keyword:${kw}`;
        if (this.markTodoLineDone(target, doneAt, effectiveBy)) {
          checkedOffCount += 1;
          checkedOff.push({
            ...(target.meta.id ? { id: target.meta.id } : {}),
            text: target.text,
            matchedBy: `keyword:${kw}`,
            doneAt,
            doneBy: effectiveBy,
          });
        }
        continue;
      }
      if (uncheckedMatches.length > 1) {
        unmatchedDone.push({
          query: kw,
          reason: "ambiguous",
          candidates: uncheckedMatches.map((m) => ({ ...(m.meta.id ? { id: m.meta.id } : {}), text: m.text })),
        });
        continue;
      }

      // Check if it already matched a completed todo (idempotent)
      const alreadyChecked = items.filter((item) => item.checked && item.text.toLowerCase().includes(lower));
      if (alreadyChecked.length === 1) {
        const target = alreadyChecked[0]!;
        checkedOff.push({
          ...(target.meta.id ? { id: target.meta.id } : {}),
          text: target.text,
          matchedBy: `keyword:${kw}`,
          doneAt: target.meta.doneAt ?? doneAt,
          ...(target.meta.doneBy ? { doneBy: target.meta.doneBy } : {}),
          alreadyDone: true,
        });
      } else {
        unmatchedDone.push({ query: kw, reason: "not_found" });
      }
    }

    return { checkedOffCount, checkedOff, unmatchedDone };
  }

  public setTodoChecked(lineIndex: number, checked: boolean, doneBy?: string): void {
    const rawLine = this.lines[lineIndex]!;
    const eol = rawLine.match(/\r?\n$/)?.[0] ?? "";
    const content = lineText(rawLine);
    const { text, meta } = parseTodoMeta(rawTodoItemText(content));
    const hasExistingMeta = TODO_META_RE.test(content);
    const mark = checked ? "[x]" : "[ ]";
    const prefixMatch = /^(\s*[-*+]\s+)(?:\[[ xX]\]\s+)?/.exec(content);
    const prefix = prefixMatch ? prefixMatch[1]! : "- ";

    if (checked) {
      const nextMeta: DailyTodoMeta = {
        ...meta,
        doneAt: meta.doneAt ?? nowReadableTimestamp(),
        doneBy: meta.doneBy ?? doneBy ?? "manual",
      };
      this.lines[lineIndex] = `${prefix}${mark} ${text}${hasExistingMeta || doneBy ? renderTodoMeta(nextMeta) : ""}${eol}`;
    } else {
      const nextMeta: DailyTodoMeta = { ...meta };
      delete nextMeta.doneAt;
      delete nextMeta.doneBy;
      this.lines[lineIndex] = `${prefix}${mark} ${text}${renderTodoMeta(nextMeta)}${eol}`;
    }
  }

  /** 不删除历史，不把放弃伪装成已完成。仅编辑本插件的状态尾注。 */
  public setDisposition(item: ParsedDocTodo, state?: DailyTodoMeta["disposition"]): void {
    const raw = this.lines[item.lineIndex]!;
    const eol = raw.match(/\r?\n$/)?.[0] ?? "";
    const line = lineText(raw);
    const comment = TODO_META_RE.exec(line);
    const parts = comment?.[1]?.split("|").map((p) => p.trim())
      .filter((p) => p && p !== "state:followup" && p !== "state:dismissed") ?? [];
    if (state) parts.push(`state:${state}`);
    const body = comment ? line.slice(0, comment.index) : line;
    this.lines[item.lineIndex] = `${body}${parts.length ? ` <!-- ${parts.join(" | ")} -->` : ""}${eol}`;
  }

  public dismissConfirmation(ref: string): void {
    for (const item of this.todoItems()) {
      if (!item.checked && matchesReference(item, ref)) this.setDisposition(item, "dismissed");
    }
  }

  /** 删除一条待办及其缩进更深的子行。 */
  public removeTodo(lineIndex: number): void {
    const indent = /^\s*/.exec(lineText(this.lines[lineIndex]!))![0].length;
    let end = lineIndex + 1;
    while (end < this.lines.length) {
      const text = lineText(this.lines[end]!);
      if (text.trim() === "" || /^\s*/.exec(text)![0].length <= indent) break;
      end++;
    }
    this.lines.splice(lineIndex, end - lineIndex);
  }
}

function buildFreshDailySkeleton(date: string, focus: string, highlight: boolean): string {
  return serializeMarkdownNote(
    { date, type: "daily-log", ...(focus ? { focus } : {}), highlight, tags: ["daily"] },
    `# ${date} 工作日记` + (focus ? `\n\n${GOAL_HEADING}\n\n- ${focus}` : "")
  );
}

function readFrontmatterSafe(raw: string | undefined): { frontmatter: Record<string, unknown>; broken: boolean } {
  if (raw === undefined) return { frontmatter: {}, broken: false };
  const parsed = parseMarkdownNote(raw, { lenient: true });
  return { frontmatter: parsed.frontmatter, broken: parsed.frontmatterError !== undefined };
}

function collectIncomingTodos(input: DailyAppendInput): DailyTodoInput[] {
  const combined: DailyTodoInput[] = [];
  for (const text of input.todos ?? []) {
    if (text.trim()) combined.push({ text });
  }
  for (const item of input.todoItems ?? []) {
    if (item.text.trim()) combined.push(item);
  }
  return combined;
}

/**
 * 合并一次日记写入：已有日记只做定点编辑，不重排、不丢弃任何用户内容。
 * `highlight` 为三态：undefined=不改动原值（新日记默认 false），true=置高，false=显式清除。
 */
function mergeDailyDocument(
  raw: string | undefined,
  date: string,
  input: DailyAppendInput
): {
  markdown: string;
  checkedOffCount: number;
  checkedOff: DailyTodoCheckedOffItem[];
  unmatchedDone: DailyTodoUnmatchedItem[];
  addedTodos: DailyTodoAddedItem[];
  highlight: boolean;
} {
  const requestedFocus = input.focus?.trim();
  const base = raw ?? buildFreshDailySkeleton(date, requestedFocus || "", Boolean(input.highlight));
  const { frontmatter: fm, broken } = readFrontmatterSafe(base);
  const fmFocus = typeof fm.focus === "string" && fm.focus.trim() ? fm.focus.trim() : undefined;

  const mergedHighlight =
    input.highlight !== undefined ? input.highlight : Boolean(fm.highlight);

  const doc = new DailyDoc(base);
  const bodyGoal = raw === undefined ? undefined : doc.goalText();
  const focus = requestedFocus || bodyGoal || fmFocus;

  if (raw !== undefined) {
    if (requestedFocus) {
      doc.setGoal(requestedFocus);
    } else if (!bodyGoal && focus && !FOCUS_PLACEHOLDERS.has(focus)) {
      doc.setGoal(focus);
    }
    doc.normalizeHeadings();
  }

  doc.mergeYesterdayCallout(input.yesterdayDate, input.yesterdaySummary);
  const addedTodos = doc.appendTodosDetailed(date, collectIncomingTodos(input));
  const checkResult = doc.checkOffTodosDetailed({
    doneIds: input.doneIds,
    doneMatches: input.doneMatches,
    doneBy: input.doneBy,
  });
  if (input.consolidateProgress && input.consolidateProgress.length > 0) {
    doc.replaceItems("progress", input.consolidateProgress, formatBullet);
  }
  doc.appendItems("progress", input.progress ?? [], formatBullet);
  doc.appendItems("insights", input.insights ?? [], formatBullet);
  doc.appendItems("memos", input.memos ?? [], formatBullet);

  let markdown = doc.toString();
  if (!broken) {
    markdown = patchMarkdownFrontmatter(markdown, {
      ...(fm.date === undefined ? { date } : {}),
      ...(fm.type === undefined ? { type: "daily-log" } : {}),
      ...(focus && fm.focus !== focus ? { focus } : {}),
      ...(fm.highlight !== mergedHighlight ? { highlight: mergedHighlight } : {}),
      ...(fm.tags === undefined ? { tags: ["daily"] } : {}),
    });
  }
  return {
    markdown,
    checkedOffCount: checkResult.checkedOffCount,
    checkedOff: checkResult.checkedOff,
    unmatchedDone: checkResult.unmatchedDone,
    addedTodos,
    highlight: mergedHighlight,
  };
}

function extractDeterministicYesterdaySummary(yesterdayDoc: DailyDoc, maxItems = 3): string[] {
  const results: string[] = [];
  const seen = new Set<string>();

  const pushSummary = (rawText: string) => {
    if (results.length >= maxItems) return;
    const cleaned = rawText
      .replace(TODO_META_RE, "")
      .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || DAILY_PLACEHOLDERS.has(`- ${cleaned}`) || DAILY_PLACEHOLDERS.has(`- [ ] ${cleaned}`)) return;
    const norm = normalizeTodoForDedup(cleaned);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    results.push(cleaned.length > 100 ? `${cleaned.slice(0, 99)}…` : cleaned);
  };

  // 同一项目优先最后一条结果，避免当天的多次增量记录占满速览；保留原日记全文。
  const progressSection = yesterdayDoc.section("progress");
  if (progressSection) {
    const outcomes = new Map<string | number, string>();
    for (const line of yesterdayDoc.bodyLines(progressSection)) {
      if (line.fenced) continue;
      const text = /^[-*+]\s+(.+)$/.exec(line.text)?.[1];
      if (!text || /^\[[ xX]\]\s/.test(text)) continue;
      const project = /^\[([^\[\]]+)\]\s+/.exec(text)?.[1];
      outcomes.set(project ?? line.index, text);
    }
    for (const outcome of outcomes.values()) pushSummary(outcome);
  }

  // 2. 补充昨日已勾选 [x] 的完成待办
  for (const item of yesterdayDoc.todoItems()) {
    if (item.checked && !isSuggested(item.text, item.meta)) pushSummary(item.text);
  }

  return results;
}

/** 即使今天已手写日记或尚未运行复盘，面板也能只读展示昨日成果。 */
export async function readPreviousDaySummary(
  config: ObsidianKitConfig,
  backend: ObsidianBackend,
  date: string
): Promise<string[]> {
  const path = getDailyLogRelPath(config, previousCalendarDate(date));
  return await backend.exists(path) ? extractDeterministicYesterdaySummary(new DailyDoc(await backend.readNote(path))) : [];
}

async function reconcileMorning(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  yesterdayDate: string,
  ignoredSuggestionCount: number
): Promise<{ yesterdaySummary: string[]; summary: DailyReconcileSummary }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(yesterdayDate)) throw new Error("无效的对账日期");
  const reconciledDone: DailyReconcileSummary["reconciledDone"] = [];
  let yesterdaySummary: string[] = [];
  const yesterdayRel = getDailyLogRelPath(config, yesterdayDate);
  let yesterdayExists = false;

  if (await backend.exists(yesterdayRel)) {
    yesterdayExists = true;
    // 只处理有明确台账依据的确认项。
    let resolvedQuestions: OakQuestionItem[] = [];
    try {
      const allQuestions = await listQuestions(config, guard, backend);
      resolvedQuestions = allQuestions.filter(
        (q) => q.status === "decided" || q.status === "done" || q.status === "dropped" || q.status === "resolved"
      );
    } catch {
      resolvedQuestions = [];
    }

    if (resolvedQuestions.length > 0) {
      guard.assertCanWrite(yesterdayRel);
      const resolvedById = new Map(resolvedQuestions.map((q) => [q.id, q]));
      await modifyNote(backend, yesterdayRel, (raw) => {
        if (raw === undefined) return { content: undefined, result: undefined };
        const doc = new DailyDoc(raw);
        let changed = false;
        for (const item of doc.todoItems()) {
          if (item.checked || item.meta.disposition === "dismissed") continue;
          const refs = new Set<string>([
            ...(item.meta.source && EXACT_REF_RE.test(item.meta.source) ? [item.meta.source] : []),
            ...item.explicitRefs,
          ]);
          for (const ref of refs) {
            const q = resolvedById.get(ref);
            if (!q || !matchesReference(item, ref)) continue;
            if (q.status === "dropped") {
              doc.setDisposition(item, "dismissed");
              changed = true;
              break;
            }
            const doneAt = q.resolvedAt || nowReadableTimestamp();
            const res = doc.checkOffTodosDetailed({
              doneIds: [ref],
              doneBy: `nightly-reconcile:${ref}`,
              doneAt,
            });
            if (res.checkedOffCount > 0) {
              changed = true;
              for (const c of res.checkedOff.filter((x) => !x.alreadyDone)) {
                reconciledDone.push({
                  date: yesterdayDate,
                  ...(c.id ? { id: c.id } : {}),
                  text: c.text,
                  questionId: ref,
                  doneAt: c.doneAt,
                });
              }
            }
            break;
          }
        }
        if (!changed) return { content: undefined, result: undefined };
        const next = doc.toString();
        guard.assertContentSafeForWrite(next, { allowProcessNotes: true });
        return { content: next === raw ? undefined : next, result: undefined };
      });
    }

    yesterdaySummary = extractDeterministicYesterdaySummary(new DailyDoc(await backend.readNote(yesterdayRel)));
  }

  return {
    yesterdaySummary,
    summary: {
      ...(yesterdayExists ? { reconciledDate: yesterdayDate } : {}),
      reconciledDone,
      // 保留旧调用方依赖的计数字段。
      carriedOverCount: 0,
      skippedDuplicateCount: 0,
      aiSuggestedCount: 0,
      ignoredSuggestionCount,
    },
  };
}

export async function appendDailyLog(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: DailyAppendInput
): Promise<DailyAppendResult> {
  const date = input.date ?? formatLocalDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`日期格式必须为 YYYY-MM-DD，当前输入: "${date}"`);
  }

  const relPosixPath = getDailyLogRelPath(config, date);
  // 即使内容没有变化也要先过一遍写权限检查（只读区 / 隐私区照常拦截）
  const location = guard.assertCanWrite(relPosixPath);

  let morningYesterdayDate: string | undefined;
  let morningYesterdaySummary: string[] | undefined;
  let reconcileSummary: DailyReconcileSummary | undefined;
  if (input.todosOnly) {
    const yesterdayDate = input.rolloverFromDate ?? input.yesterdayDate ?? previousCalendarDate(date, 1);
    morningYesterdayDate = yesterdayDate;
    const prepared = await reconcileMorning(config, guard, backend, yesterdayDate, collectIncomingTodos(input).length);
    morningYesterdaySummary =
      input.yesterdaySummary && input.yesterdaySummary.length > 0
        ? input.yesterdaySummary
        : prepared.yesterdaySummary;
    reconcileSummary = prepared.summary;
  }

  // 读-改-写期间如果 Obsidian / 面板改动了同一篇日记，modifyNote 会基于最新内容重算，不覆盖对方的改动。
  const outcome = await modifyNote(backend, relPosixPath, (raw) => {
    if (input.todosOnly) {
      // 不改写已有晨记；待跟进事项在原日记处理，不复制到今天。
      const doc = new DailyDoc(raw ?? buildFreshDailySkeleton(date, "", false));
      if (raw === undefined) doc.mergeYesterdayCallout(morningYesterdayDate, morningYesterdaySummary);
      const markdown = doc.toString();
      const inspection = guard.assertContentSafeForWrite(markdown, {
        strictStyle: input.strictStyle,
        allowProcessNotes: true,
      });
      return {
        content: markdown === raw ? undefined : markdown,
        result: {
          checkedOffCount: 0,
          checkedOff: [] as DailyTodoCheckedOffItem[],
          unmatchedDone: [] as DailyTodoUnmatchedItem[],
          addedTodos: [] as DailyTodoAddedItem[],
          highlight: Boolean(readFrontmatterSafe(raw).frontmatter.highlight),
          styleWarnings: inspection.matchedForbiddenPhrases,
        },
      };
    }

    const merged = mergeDailyDocument(raw, date, input);
    const inspection = guard.assertContentSafeForWrite(merged.markdown, {
      strictStyle: input.strictStyle,
      allowProcessNotes: true,
    });
    return {
      content: merged.markdown === raw ? undefined : merged.markdown,
      result: {
        checkedOffCount: merged.checkedOffCount,
        checkedOff: merged.checkedOff,
        unmatchedDone: merged.unmatchedDone,
        addedTodos: merged.addedTodos,
        highlight: merged.highlight,
        styleWarnings: inspection.matchedForbiddenPhrases,
      },
    };
  });

  return {
    ...location,
    date,
    createdNew: !outcome.existed,
    ...outcome.result,
    ...(reconcileSummary ? { reconcileSummary } : {}),
  };
}

/**
 * 问题台账（Q-xxx）闭环时即时回写相关日记待办（同一次交互内完成）：
 * - 扫描当天及最近 lookbackDays 天（含问题创建日）中已存在的日记；
 * - 仅对显式关联该 Q-xxx（src:Q-xxx 或正文含完整 Q-YYYYMMDD-NN）的待办勾选并记录时间与来源；
 * - 可选把本次拍板产生的新行动项（actionItems）当天直接写入当天日记。
 */
export async function syncQuestionCompletionToDaily(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  question: OakQuestionItem,
  options: {
    todayDate?: string;
    lookbackDays?: number;
    actionItems?: string[];
    doneAt?: string;
  } = {}
): Promise<DailyQuestionSyncResult> {
  const todayDate = options.todayDate ?? formatLocalDate();
  const lookbackDays = options.lookbackDays ?? 7;
  const doneAt = options.doneAt ?? nowReadableTimestamp();

  const candidateDates: string[] = [];
  for (let offset = 0; offset <= lookbackDays; offset++) {
    candidateDates.push(previousCalendarDate(todayDate, offset));
  }
  const createdDate = /^(\d{4}-\d{2}-\d{2})/.exec(question.createdAt)?.[1];
  if (createdDate && !candidateDates.includes(createdDate)) {
    candidateDates.push(createdDate);
  }

  const checkedOff: DailyQuestionSyncResult["checkedOff"] = [];
  for (const date of candidateDates) {
    const relPosixPath = getDailyLogRelPath(config, date);
    if (!(await backend.exists(relPosixPath))) continue;
    try {
      guard.assertCanWrite(relPosixPath);
      const outcome = await modifyNote(backend, relPosixPath, (raw) => {
        if (raw === undefined) return { content: undefined, result: [] as DailyTodoCheckedOffItem[] };
        const doc = new DailyDoc(raw);
        if (question.status === "dropped") {
          doc.dismissConfirmation(question.id);
          const next = doc.toString();
          if (next !== raw) guard.assertContentSafeForWrite(next, { allowProcessNotes: true });
          return { content: next === raw ? undefined : next, result: [] as DailyTodoCheckedOffItem[] };
        }
        const res = doc.checkOffTodosDetailed({
          doneIds: [question.id],
          doneBy: question.id,
          doneAt,
        });
        if (res.checkedOffCount === 0) {
          return { content: undefined, result: res.checkedOff };
        }
        const next = doc.toString();
        guard.assertContentSafeForWrite(next, { allowProcessNotes: true });
        return { content: next === raw ? undefined : next, result: res.checkedOff };
      });
      for (const item of outcome.result) {
        checkedOff.push({
          date,
          ...(item.id ? { id: item.id } : {}),
          text: item.text,
          doneAt: item.doneAt,
          ...(item.alreadyDone ? { alreadyDone: true } : {}),
        });
      }
    } catch {
      // Do not fail question state update if a historical daily note is read-only or inaccessible.
    }
  }

  const addedTodos: DailyQuestionSyncResult["addedTodos"] = [];
  const cleanActions = question.status === "dropped" ? [] : (options.actionItems ?? []).map((a) => a.trim()).filter(Boolean);
  if (cleanActions.length > 0) {
    const appended = await appendDailyLog(config, guard, backend, {
      date: todayDate,
      todoItems: cleanActions.map((text) => ({
        text,
        source: `decision:${question.id}`,
        origin: "session",
      })),
    });
    for (const item of appended.addedTodos) {
      addedTodos.push({
        date: todayDate,
        id: item.id,
        text: item.text,
        ...(item.deduplicated ? { deduplicated: true } : {}),
      });
    }
  }

  return {
    questionId: question.id,
    checkedOff,
    addedTodos,
  };
}

/** 显式将某个重要待决策问题挂载到当天日记待办（由调用方传 syncDailyTodo: true 触发）。 */
export async function appendQuestionTodoToDaily(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  question: OakQuestionItem,
  date?: string
): Promise<DailyTodoAddedItem | undefined> {
  const targetDate = date ?? formatLocalDate();
  const res = await appendDailyLog(config, guard, backend, {
    date: targetDate,
    todoItems: [
      {
        text: `[待确认] ${question.question} (${question.id})`,
        source: question.id,
        origin: "question",
      },
    ],
  });
  return res.addedTodos[0];
}

function stripBulletPrefix(line: string): string {
  return line.trim().replace(/^[-*]\s+/, "").trim();
}

export async function inspectDailyNote(
  config: ObsidianKitConfig,
  _guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  targetDate?: string
): Promise<DailyNoteSnapshot> {
  const date = targetDate ?? formatLocalDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`日期格式必须为 YYYY-MM-DD，当前输入: "${date}"`);
  }
  const relPosixPath = getDailyLogRelPath(config, date);
  const exists = await backend.exists(relPosixPath);
  if (!exists) {
    return {
      date,
      relPosixPath,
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

  const raw = await backend.readNote(relPosixPath);
  const { frontmatter } = readFrontmatterSafe(raw);
  const doc = new DailyDoc(raw);

  const yesterdaySummary = doc
    .yesterdayCallout()
    .slice(1)
    .map((l) => l.replace(/^\s*>\s*[-*]?\s*/, "").trim())
    .filter(Boolean);

  const cleanList = (key: DailySectionKey) =>
    doc
      .bodyLines(doc.section(key))
      .filter((line) => line.text.trim() !== "" && !DAILY_PLACEHOLDERS.has(line.text.trim()))
      .map((line) => stripBulletPrefix(line.text))
      .filter(Boolean);

  return {
    date,
    relPosixPath,
    exists: true,
    focus: doc.goalText() ?? (typeof frontmatter.focus === "string" && !FOCUS_PLACEHOLDERS.has(frontmatter.focus) ? frontmatter.focus : ""),
    highlight: Boolean(frontmatter.highlight),
    yesterdaySummary,
    todos: doc.todoItems().map((item, index) => ({
      index,
      text: item.text,
      checked: item.checked,
      ...item.meta,
      ...(isSuggested(item.text, item.meta) ? { origin: "ai-suggested" as const } : {}),
    })),
    progress: cleanList("progress"),
    insights: cleanList("insights"),
    memos: cleanList("memos"),
  };
}

function isSuggested(text: string, meta: DailyTodoMeta): boolean {
  return meta.origin === "ai-suggested" || meta.source === "nightly-ai" ||
    /^(?:\[(?:昨日遗留|今日顺延)\]\s*)*\[AI\s*建议\]/i.test(text);
}

/** 按需读取近 30 天。旧版滚转的多个副本以最近一份为准，已关闭的 ID 不再冒出来。 */
export async function listDailyBacklog(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  date = formatLocalDate(),
  { includeDismissed = false, days = 30 }: { includeDismissed?: boolean; days?: number } = {}
): Promise<BacklogItem[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("无效的日记日期");
  const seen = new Set<string>();
  const result: BacklogItem[] = [];
  for (let offset = 0; offset < Math.min(days, 30); offset++) {
    const day = previousCalendarDate(date, offset);
    const rel = getDailyLogRelPath(config, day);
    guard.assertCanRead(rel);
    if (!(await backend.exists(rel))) continue;
    const doc = new DailyDoc(await backend.readNote(rel));
    for (const [index, item] of doc.todoItems().entries()) {
      const { meta, text, checked } = item;
      if (meta.id && seen.has(meta.id)) continue;
      if (meta.id) seen.add(meta.id);
      if (checked || isSuggested(text, meta) || (!includeDismissed && meta.disposition === "dismissed")) continue;
      if (!/^\s*[-*+]\s+\[ \]\s+/.test(doc.lines[item.lineIndex]!)) continue;
      result.push({ date: day, index, text, checked, ...meta });
    }
  }
  return result;
}

/** 一篇日记一次写入；同一批逐行校验原文、ID 和状态，避免误改手写内容。 */
export async function reviewDailyBacklog(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  items: BacklogItem[],
  action: BacklogAction
): Promise<void> {
  if (!["done", "followup", "dismissed", "restore"].includes(action) ||
      !Array.isArray(items) || !items.length || items.length > 100) throw new Error("无效的批量操作（每次 1–100 项）");
  const groups = new Map<string, BacklogItem[]>();
  for (const item of items) {
    if (!item || typeof item.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.date) ||
        typeof item.text !== "string" || !item.text.trim() || !Number.isInteger(item.index) || item.index < 0) {
      throw new Error("待办缺少有效日期、原文或序号");
    }
    const group = groups.get(item.date) ?? [];
    group.push(item);
    groups.set(item.date, group);
  }
  for (const [date, group] of groups) {
    await editExistingDaily(config, guard, backend, date, (doc) => {
      for (const input of group) {
        const target = resolveTodo(doc, input);
        if (target.meta.id !== input.id || target.text !== input.text || target.checked ||
            target.meta.disposition !== input.disposition || isSuggested(target.text, target.meta) ||
            !/^\s*[-*+]\s+\[ \]\s+/.test(doc.lines[target.lineIndex]!)) {
          throw new Error(`${date} 的待办有变化，请刷新后重试`);
        }
        if (action === "done") doc.setTodoChecked(target.lineIndex, true, "manual");
        else doc.setDisposition(target, action === "restore" ? undefined : action);
      }
    });
  }
}

/** 对已存在的日记做定点编辑；不存在时报错。读-改-写期间被外部改动会自动基于最新内容重算。 */
async function editExistingDaily(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  date: string,
  mutate: (doc: DailyDoc, raw: string) => void
): Promise<void> {
  const relPosixPath = getDailyLogRelPath(config, date);
  guard.assertCanWrite(relPosixPath);
  await modifyNote(backend, relPosixPath, (raw) => {
    if (raw === undefined) throw new Error(`当日日记尚未创建: ${relPosixPath}`);
    const doc = new DailyDoc(raw);
    mutate(doc, raw);
    const markdown = doc.toString();
    guard.assertContentSafeForWrite(markdown, { allowProcessNotes: true });
    return { content: markdown === raw ? undefined : markdown, result: undefined };
  });
}

function resolveTodo(doc: DailyDoc, input: { index: number; text?: string; id?: string }) {
  const items = doc.todoItems();
  if (input.id) {
    const byId = items.find((item) => item.meta.id === input.id);
    if (byId) return byId;
    throw new Error(`未找到待办 ${input.id}，日记可能已在 Obsidian 中被修改，请刷新后重试`);
  }
  if (input.index < 0 || input.index >= items.length) {
    throw new Error(`待办序号越界: ${input.index}（共 ${items.length} 条），日记可能已在 Obsidian 中被修改，请刷新后重试`);
  }
  const target = items[input.index]!;
  if (input.text !== undefined && input.text.trim() !== target.text.trim()) {
    throw new Error(`第 ${input.index + 1} 条待办已变化（当前为「${target.text}」），日记可能已在 Obsidian 中被修改，请刷新后重试`);
  }
  return target;
}

export async function toggleDailyTodo(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: {
    date?: string;
    index: number;
    checked?: boolean;
    /** 面板看到的待办文本，用于检测日记已被外部修改 */
    text?: string;
    /** 稳定待办 ID（存在时优先按 ID 精确定位） */
    id?: string;
  }
): Promise<DailyNoteSnapshot> {
  const date = input.date ?? formatLocalDate();
  await editExistingDaily(config, guard, backend, date, (doc) => {
    const target = resolveTodo(doc, input);
    doc.setTodoChecked(target.lineIndex, input.checked !== undefined ? input.checked : !target.checked);
  });
  return inspectDailyNote(config, guard, backend, date);
}

export async function addDailyTodo(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: { date?: string; text: string; source?: string; origin?: DailyTodoOrigin }
): Promise<DailyNoteSnapshot> {
  const text = input.text.trim();
  if (!text) {
    throw new Error("待办内容不能为空");
  }
  const date = input.date ?? formatLocalDate();
  await appendDailyLog(config, guard, backend, {
    date,
    todoItems: [{ text, source: input.source ?? "manual", origin: input.origin ?? "manual" }],
  });
  return inspectDailyNote(config, guard, backend, date);
}

export async function removeDailyTodo(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: { date?: string; index: number; text?: string; id?: string }
): Promise<DailyNoteSnapshot> {
  const date = input.date ?? formatLocalDate();
  await editExistingDaily(config, guard, backend, date, (doc) => {
    doc.removeTodo(resolveTodo(doc, input).lineIndex);
  });
  return inspectDailyNote(config, guard, backend, date);
}

export async function updateDailyMeta(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: { date?: string; focus?: string; highlight?: boolean }
): Promise<DailyNoteSnapshot> {
  const date = input.date ?? formatLocalDate();
  const relPosixPath = getDailyLogRelPath(config, date);
  guard.assertCanWrite(relPosixPath);
  await modifyNote(backend, relPosixPath, (raw) => {
    const merged = mergeDailyDocument(
      raw,
      date,
      {
        focus: input.focus !== undefined ? input.focus.trim() || DEFAULT_FOCUS : undefined,
        highlight: input.highlight,
      }
    );
    guard.assertContentSafeForWrite(merged.markdown, { allowProcessNotes: true });
    return { content: merged.markdown === raw ? undefined : merged.markdown, result: undefined };
  });
  return inspectDailyNote(config, guard, backend, date);
}

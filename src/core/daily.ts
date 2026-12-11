import type { ObsidianKitConfig } from "../config/schema.js";
import type { ObsidianBackend } from "../backends/index.js";
import type { VaultSecurityGuard } from "../security/guard.js";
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

export interface DailyAppendInput {
  date?: string;
  focus?: string;
  highlight?: boolean;
  yesterdayDate?: string;
  yesterdaySummary?: string[];
  progress?: string[];
  todos?: string[];
  doneMatches?: string[];
  insights?: string[];
  memos?: string[];
  strictStyle?: boolean;
  /** Prepare the morning note without rewriting any existing sections or metadata. */
  todosOnly?: boolean;
}

export interface DailyAppendResult {
  absPath: string;
  relPosixPath: string;
  date: string;
  createdNew: boolean;
  checkedOffCount: number;
  highlight: boolean;
  styleWarnings: string[];
}

export interface DailyTodoItem {
  index: number;
  text: string;
  checked: boolean;
}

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

function formatTodoBullet(text: string): string {
  if (/^-\s*\[[ xX]\]\s+/.test(text)) {
    return text;
  }
  if (text.startsWith("- ")) {
    return `- [ ] ${text.slice(2).trim()}`;
  }
  return `- [ ] ${text}`;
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

function todoText(line: string): string | undefined {
  return /^ {0,3}[-*+]\s+\[[ xX]\]\s+(.+)$/.exec(line)?.[1]?.trim();
}

/** 待办行去掉列表符与复选框后的文本。 */
function todoItemText(line: string): string {
  return line
    .trim()
    .replace(/^[-*+]\s+\[[ xX]\]\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .trim();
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
    this.dropPlaceholders(key);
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
  public todoItems(): Array<{ lineIndex: number; text: string; checked: boolean }> {
    return this.bodyLines(this.section("todos"))
      .filter((line) => !line.fenced && /^\s*[-*+]\s+\S/.test(line.text) && !DAILY_PLACEHOLDERS.has(line.text.trim()))
      .map((line) => ({
        lineIndex: line.index,
        text: todoItemText(line.text),
        checked: /^\s*[-*+]\s+\[[xX]\]/.test(line.text),
      }))
      .filter((item) => item.text !== "");
  }

  /** 勾选命中关键词的未完成待办，返回勾选条数。 */
  public checkOffTodos(keywords: string[]): number {
    const wanted = keywords.map((kw) => kw.trim().toLowerCase()).filter(Boolean);
    if (wanted.length === 0) return 0;
    let count = 0;
    for (const item of this.todoItems()) {
      const line = this.lines[item.lineIndex]!;
      if (!/^\s*[-*+]\s+\[ \]\s+/.test(line)) continue;
      if (wanted.some((kw) => line.toLowerCase().includes(kw))) {
        this.lines[item.lineIndex] = line.replace(/^(\s*[-*+]\s+)\[ \]/, "$1[x]");
        count += 1;
      }
    }
    return count;
  }

  public setTodoChecked(lineIndex: number, checked: boolean): void {
    const line = this.lines[lineIndex]!;
    const mark = checked ? "[x]" : "[ ]";
    this.lines[lineIndex] = /^\s*[-*+]\s+\[[ xX]\]/.test(line)
      ? line.replace(/^(\s*[-*+]\s+)\[[ xX]\]/, `$1${mark}`)
      : line.replace(/^(\s*[-*+]\s+)/, `$1${mark} `);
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
    { date, type: "daily-log", focus, highlight, tags: ["daily"] },
    [
      `# ${date} 工作日记`,
      `${GOAL_HEADING}\n\n- ${focus}`,
      `${DAILY_SECTIONS.todos}\n\n- [ ] 暂无待办阻塞项`,
      `${DAILY_SECTIONS.progress}\n\n- 暂无记录`,
      `${DAILY_SECTIONS.insights}\n\n- 暂无踩坑或方案转向记录`,
      `${DAILY_SECTIONS.memos}\n\n- 暂无会议拍板备忘`,
    ].join("\n\n")
  );
}

function readFrontmatterSafe(raw: string | undefined): { frontmatter: Record<string, unknown>; broken: boolean } {
  if (raw === undefined) return { frontmatter: {}, broken: false };
  const parsed = parseMarkdownNote(raw, { lenient: true });
  return { frontmatter: parsed.frontmatter, broken: parsed.frontmatterError !== undefined };
}

/**
 * 合并一次日记写入：已有日记只做定点编辑，不重排、不丢弃任何用户内容。
 * `highlightMode: "set"` 用于面板明确切换高光（允许关闭），默认 `or` 只会置真。
 */
function mergeDailyDocument(
  raw: string | undefined,
  date: string,
  input: DailyAppendInput,
  options: { highlightMode?: "or" | "set" } = {}
): { markdown: string; checkedOffCount: number; highlight: boolean } {
  const requestedFocus = input.focus?.trim();
  const base = raw ?? buildFreshDailySkeleton(date, requestedFocus || DEFAULT_FOCUS, Boolean(input.highlight));
  const { frontmatter: fm, broken } = readFrontmatterSafe(base);
  const fmFocus = typeof fm.focus === "string" && fm.focus.trim() ? fm.focus.trim() : undefined;

  const mergedHighlight =
    options.highlightMode === "set" && input.highlight !== undefined
      ? Boolean(input.highlight)
      : Boolean(fm.highlight) || Boolean(input.highlight);

  const doc = new DailyDoc(base);
  const bodyGoal = raw === undefined ? undefined : doc.goalText();
  const focus = requestedFocus || bodyGoal || fmFocus || DEFAULT_FOCUS;

  if (raw !== undefined) {
    if (requestedFocus) {
      doc.setGoal(requestedFocus);
    } else if (!doc.section("goal") || (!bodyGoal && focus !== DEFAULT_FOCUS)) {
      doc.setGoal(focus);
    }
    doc.normalizeHeadings();
  }

  doc.mergeYesterdayCallout(input.yesterdayDate, input.yesterdaySummary);
  const checkedOffCount = doc.checkOffTodos(input.doneMatches ?? []);
  doc.appendItems("todos", input.todos ?? [], formatTodoBullet);
  doc.appendItems("progress", input.progress ?? [], formatBullet);
  doc.appendItems("insights", input.insights ?? [], formatBullet);
  doc.appendItems("memos", input.memos ?? [], formatBullet);

  let markdown = doc.toString();
  if (!broken) {
    markdown = patchMarkdownFrontmatter(markdown, {
      ...(fm.date === undefined ? { date } : {}),
      ...(fm.type === undefined ? { type: "daily-log" } : {}),
      ...(fm.focus !== focus ? { focus } : {}),
      ...(fm.highlight !== mergedHighlight ? { highlight: mergedHighlight } : {}),
      ...(fm.tags === undefined ? { tags: ["daily"] } : {}),
    });
  }
  return { markdown, checkedOffCount, highlight: mergedHighlight };
}

function prepareMorningNote(date: string, raw: string | undefined, todos: string[]): string {
  const additions = new Map<string, string>();
  for (const todo of todos) {
    const text = todo.trim().replace(/\s*\r?\n\s*/g, " ");
    if (!text) continue;
    const line = formatTodoBullet(text);
    additions.set(todoText(line) ?? text, line);
  }
  if (raw === undefined) {
    return serializeMarkdownNote(
      { date, type: "daily-log", highlight: false, tags: ["daily"] },
      [
        `# ${date} 工作日记`,
        GOAL_HEADING,
        [DAILY_SECTIONS.todos, ...additions.values()].join("\n"),
        DAILY_SECTIONS.progress,
        DAILY_SECTIONS.insights,
        DAILY_SECTIONS.memos,
      ].join("\n\n")
    );
  }
  if (additions.size === 0) return raw;

  // Splice into the original Markdown instead of serializing it: custom sections,
  // callouts, spacing and even YAML comments must survive byte for byte.
  const lines = raw.split(/(?<=\n)/);
  const eol = raw.match(/\r?\n/)?.[0] ?? "\n";
  const yamlEnd = /^\uFEFF?---\s*$/.test(lines[0] ?? "")
    ? lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line))
    : -1;
  let sectionStart = -1;
  let sectionEnd = lines.length;
  let fence: { marker: string; index: number } | undefined;
  for (let i = yamlEnd + 1; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r?\n$/, "");
    const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (fenceLine && fenceLine[1]![0] === fence.marker[0] &&
          fenceLine[1]!.length >= fence.marker.length && !fenceLine[2]!.trim()) {
        fence = undefined;
      }
      continue;
    }
    if (fenceLine) {
      fence = { marker: fenceLine[1]!, index: i };
      continue;
    }
    const heading = /^ {0,3}(#{1,2})\s+(\S.*)$/.exec(line.replace(/^\uFEFF/, ""));
    if (heading) {
      if (sectionStart !== -1) {
        sectionEnd = i;
        break;
      }
      if (heading[1] === "##" && classifySection(heading[2]!) === "todos") sectionStart = i;
      continue;
    }
    if (sectionStart !== -1) {
      const text = todoText(line);
      if (text !== undefined) additions.delete(text);
    }
  }
  if (additions.size === 0) return raw;

  let insertAt = fence?.index ?? sectionEnd;
  while (insertAt > (sectionStart === -1 ? yamlEnd + 1 : sectionStart + 1) &&
         !lines[insertAt - 1]!.trim()) {
    insertAt--;
  }
  const before = lines.slice(0, insertAt).join("");
  const after = lines.slice(insertAt).join("");
  const section = sectionStart === -1 ? `${DAILY_SECTIONS.todos}${eol}${eol}` : "";
  const separator = !before || before.endsWith("\n") ? "" : eol;
  const headingGap = section && before && !/\n[ \t]*\r?\n$/.test(before) ? eol : "";
  return `${before}${separator}${headingGap}${section}${[...additions.values()].join(eol)}${eol}${after}`;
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

  // 读-改-写期间如果 Obsidian / 面板改动了同一篇日记，modifyNote 会基于最新内容重算，不覆盖对方的改动。
  const outcome = await modifyNote(backend, relPosixPath, (raw) => {
    if (input.todosOnly) {
      const markdown = prepareMorningNote(date, raw, input.todos ?? []);
      let highlight = false;
      try {
        highlight = raw !== undefined && Boolean(parseMarkdownNote(raw).frontmatter.highlight);
      } catch {
        // An existing malformed metadata block can still be preserved as-is.
      }
      const inspection = guard.assertContentSafeForWrite(markdown, {
        strictStyle: input.strictStyle,
        allowProcessNotes: true,
      });
      return {
        content: markdown === raw ? undefined : markdown,
        result: { checkedOffCount: 0, highlight, styleWarnings: inspection.matchedForbiddenPhrases },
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
  };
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
    focus: doc.goalText() ?? (typeof frontmatter.focus === "string" ? frontmatter.focus : ""),
    highlight: Boolean(frontmatter.highlight),
    yesterdaySummary,
    todos: doc.todoItems().map((item, index) => ({ index, text: item.text, checked: item.checked })),
    progress: cleanList("progress"),
    insights: cleanList("insights"),
    memos: cleanList("memos"),
  };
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

function resolveTodo(doc: DailyDoc, input: { index: number; text?: string }) {
  const items = doc.todoItems();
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
  input: { date?: string; index: number; checked?: boolean; /** 面板看到的待办文本，用于检测日记已被外部修改 */ text?: string }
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
  input: { date?: string; text: string }
): Promise<DailyNoteSnapshot> {
  const text = input.text.trim();
  if (!text) {
    throw new Error("待办内容不能为空");
  }
  const date = input.date ?? formatLocalDate();
  await appendDailyLog(config, guard, backend, {
    date,
    todos: [text],
  });
  return inspectDailyNote(config, guard, backend, date);
}

export async function removeDailyTodo(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: { date?: string; index: number; text?: string }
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
      },
      { highlightMode: "set" }
    );
    guard.assertContentSafeForWrite(merged.markdown, { allowProcessNotes: true });
    return { content: merged.markdown === raw ? undefined : merged.markdown, result: undefined };
  });
  return inspectDailyNote(config, guard, backend, date);
}

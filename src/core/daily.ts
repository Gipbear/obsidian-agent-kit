import type { ObsidianKitConfig } from "../config/schema.js";
import type { ObsidianBackend } from "../backends/index.js";
import type { VaultSecurityGuard } from "../security/guard.js";
import { formatLocalDate, parseMarkdownNote, serializeMarkdownNote } from "./markdown.js";

const DAILY_SECTIONS = {
  todos: "## 1. 今日待办与遗留接力（早上打开直接增删调整）",
  progress: "## 2. 今日实打实推进（结果与量化事实）",
  insights: "## 3. 今日踩坑与方案转向（过程留痕）",
  memos: "## 4. 关键拍板与随手备忘（防扯皮留痕）",
} as const;

type DailySectionKey = keyof typeof DAILY_SECTIONS;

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
]);

interface ParsedDailyBody {
  yesterdayCalloutLines: string[];
  buckets: Record<DailySectionKey, string[]>;
}

function classifyHeading(headingLine: string): DailySectionKey | null {
  if (/待办|接力/.test(headingLine)) return "todos";
  if (/推进|完成/.test(headingLine)) return "progress";
  if (/踩坑|苗头|转向/.test(headingLine)) return "insights";
  if (/拍板|备忘/.test(headingLine)) return "memos";
  return null;
}

function parseDailySections(body: string): ParsedDailyBody {
  const buckets: Record<DailySectionKey, string[]> = {
    todos: [],
    progress: [],
    insights: [],
    memos: [],
  };
  const yesterdayCalloutLines: string[] = [];

  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let currentKey: DailySectionKey | null = null;
  let inTopCallout = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("## ")) {
      inTopCallout = false;
      currentKey = classifyHeading(trimmed);
      continue;
    }
    if (trimmed.startsWith("# ")) {
      inTopCallout = false;
      continue;
    }

    if (currentKey === null) {
      if (trimmed.startsWith("> [!summary]") || (inTopCallout && trimmed.startsWith(">"))) {
        inTopCallout = true;
        yesterdayCalloutLines.push(rawLine);
      } else if (trimmed.length === 0 && inTopCallout) {
        inTopCallout = false;
      }
      continue;
    }

    if (trimmed.length > 0) {
      buckets[currentKey].push(rawLine);
    }
  }

  return { yesterdayCalloutLines, buckets };
}

function appendUniqueLines(existing: string[], additions: string[], formatter: (item: string) => string): void {
  const normalizedExisting = new Set(existing.map((line) => line.trim()));
  for (const rawItem of additions) {
    const clean = rawItem.trim();
    if (!clean) continue;
    const formatted = formatter(clean);
    if (!normalizedExisting.has(formatted.trim())) {
      existing.push(formatted);
      normalizedExisting.add(formatted.trim());
    }
  }
}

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

  const relPosixPath = `${config.vault.dirs.dailyLogs.replace(/\/+$/, "")}/${date}.md`;
  const alreadyExists = await backend.exists(relPosixPath);

  let existingFrontmatter: Record<string, unknown> = {};
  let yesterdayCalloutLines: string[] = [];
  let buckets: Record<DailySectionKey, string[]> = {
    todos: [],
    progress: [],
    insights: [],
    memos: [],
  };

  if (alreadyExists) {
    const rawExisting = await backend.readNote(relPosixPath);
    const parsed = parseMarkdownNote(rawExisting);
    existingFrontmatter = parsed.frontmatter;
    const parsedBody = parseDailySections(parsed.body);
    yesterdayCalloutLines = parsedBody.yesterdayCalloutLines;
    buckets = parsedBody.buckets;
  }

  let checkedOffCount = 0;
  if (input.doneMatches && input.doneMatches.length > 0) {
    buckets.todos = buckets.todos.map((line) => {
      if (!/^-\s*\[\s\]\s+/.test(line.trim())) {
        return line;
      }
      const matched = input.doneMatches!.some(
        (kw) => kw.trim().length > 0 && line.toLowerCase().includes(kw.trim().toLowerCase())
      );
      if (matched) {
        checkedOffCount += 1;
        return line.replace(/^(\s*-\s*)\[\s\]/, "$1[x]");
      }
      return line;
    });
  }

  appendUniqueLines(buckets.todos, input.todos ?? [], formatTodoBullet);
  appendUniqueLines(buckets.progress, input.progress ?? [], formatBullet);
  appendUniqueLines(buckets.insights, input.insights ?? [], formatBullet);
  appendUniqueLines(buckets.memos, input.memos ?? [], formatBullet);

  for (const key of Object.keys(buckets) as DailySectionKey[]) {
    if (buckets[key].length > 1) {
      buckets[key] = buckets[key].filter((line) => !DAILY_PLACEHOLDERS.has(line.trim()));
    }
  }

  const calloutLines = buildYesterdayCallout(
    yesterdayCalloutLines,
    input.yesterdayDate,
    input.yesterdaySummary
  );

  const mergedHighlight = Boolean(existingFrontmatter.highlight) || Boolean(input.highlight);
  const mergedFocus =
    input.focus?.trim() ||
    (typeof existingFrontmatter.focus === "string" && existingFrontmatter.focus.trim()
      ? existingFrontmatter.focus.trim()
      : "日常研发与协作推进");

  const frontmatter: Record<string, unknown> = {
    ...existingFrontmatter,
    date,
    type: "daily-log",
    focus: mergedFocus,
    highlight: mergedHighlight,
    tags: Array.isArray(existingFrontmatter.tags) ? existingFrontmatter.tags : ["daily"],
  };

  const renderSection = (heading: string, items: string[], emptyFallback: string) => {
    const content = items.length > 0 ? items.join("\n") : emptyFallback;
    return `${heading}\n\n${content}`;
  };

  const cleanedBody = [
    `# ${date} 工作日记`,
    ...(calloutLines.length > 0 ? ["", ...calloutLines] : []),
    "",
    renderSection(DAILY_SECTIONS.todos, buckets.todos, "- [ ] 暂无待办阻塞项"),
    "",
    renderSection(DAILY_SECTIONS.progress, buckets.progress, "- 暂无记录"),
    "",
    renderSection(DAILY_SECTIONS.insights, buckets.insights, "- 暂无踩坑或方案转向记录"),
    "",
    renderSection(DAILY_SECTIONS.memos, buckets.memos, "- 暂无会议拍板备忘"),
  ].join("\n");

  const finalMarkdown = serializeMarkdownNote(frontmatter, cleanedBody);
  const inspection = guard.assertContentSafeForWrite(finalMarkdown, {
    strictStyle: input.strictStyle,
    allowProcessNotes: true,
  });

  const written = await backend.writeNote(relPosixPath, finalMarkdown);
  return {
    ...written,
    date,
    createdNew: !alreadyExists,
    checkedOffCount,
    highlight: mergedHighlight,
    styleWarnings: inspection.matchedForbiddenPhrases,
  };
}

function stripBulletPrefix(line: string): string {
  return line.trim().replace(/^[-*]\s+/, "").trim();
}

function serializeDailyDocument(
  date: string,
  existingFrontmatter: Record<string, unknown>,
  yesterdayCalloutLines: string[],
  buckets: Record<DailySectionKey, string[]>
): string {
  const renderSection = (heading: string, items: string[], emptyFallback: string) => {
    const realItems = items.filter((l) => !DAILY_PLACEHOLDERS.has(l.trim()));
    const content = realItems.length > 0 ? realItems.join("\n") : emptyFallback;
    return `${heading}\n\n${content}`;
  };

  const frontmatter: Record<string, unknown> = {
    ...existingFrontmatter,
    date,
    type: "daily-log",
    focus:
      typeof existingFrontmatter.focus === "string" && existingFrontmatter.focus.trim()
        ? existingFrontmatter.focus.trim()
        : "日常研发与协作推进",
    highlight: Boolean(existingFrontmatter.highlight),
    tags: Array.isArray(existingFrontmatter.tags) ? existingFrontmatter.tags : ["daily"],
  };

  const body = [
    `# ${date} 工作日记`,
    ...(yesterdayCalloutLines.length > 0 ? ["", ...yesterdayCalloutLines] : []),
    "",
    renderSection(DAILY_SECTIONS.todos, buckets.todos, "- [ ] 暂无待办阻塞项"),
    "",
    renderSection(DAILY_SECTIONS.progress, buckets.progress, "- 暂无记录"),
    "",
    renderSection(DAILY_SECTIONS.insights, buckets.insights, "- 暂无踩坑或方案转向记录"),
    "",
    renderSection(DAILY_SECTIONS.memos, buckets.memos, "- 暂无会议拍板备忘"),
  ].join("\n");

  return serializeMarkdownNote(frontmatter, body);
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
  const relPosixPath = `${config.vault.dirs.dailyLogs.replace(/\/+$/, "")}/${date}.md`;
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
  const parsed = parseMarkdownNote(raw);
  const { yesterdayCalloutLines, buckets } = parseDailySections(parsed.body);

  const yesterdaySummary = yesterdayCalloutLines
    .slice(1)
    .map((l) => l.replace(/^>\s*[-*]?\s*/, "").trim())
    .filter(Boolean);

  const realTodoLines = buckets.todos.filter((l) => !DAILY_PLACEHOLDERS.has(l.trim()));
  const todos: DailyTodoItem[] = realTodoLines.map((line, index) => {
    const trimmed = line.trim();
    const checked = /^-\s*\[[xX]\]/.test(trimmed);
    const text = trimmed
      .replace(/^-\s*\[[ xX]\]\s*/, "")
      .replace(/^[-*]\s+/, "")
      .trim();
    return { index, text, checked };
  });

  const cleanList = (lines: string[]) =>
    lines
      .filter((l) => !DAILY_PLACEHOLDERS.has(l.trim()))
      .map(stripBulletPrefix)
      .filter(Boolean);

  return {
    date,
    relPosixPath,
    exists: true,
    focus: typeof parsed.frontmatter.focus === "string" ? parsed.frontmatter.focus : "",
    highlight: Boolean(parsed.frontmatter.highlight),
    yesterdaySummary,
    todos,
    progress: cleanList(buckets.progress),
    insights: cleanList(buckets.insights),
    memos: cleanList(buckets.memos),
  };
}

export async function toggleDailyTodo(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: { date?: string; index: number; checked?: boolean }
): Promise<DailyNoteSnapshot> {
  const date = input.date ?? formatLocalDate();
  const relPosixPath = `${config.vault.dirs.dailyLogs.replace(/\/+$/, "")}/${date}.md`;
  if (!(await backend.exists(relPosixPath))) {
    throw new Error(`当日日记尚未创建: ${relPosixPath}`);
  }

  const raw = await backend.readNote(relPosixPath);
  const parsed = parseMarkdownNote(raw);
  const { yesterdayCalloutLines, buckets } = parseDailySections(parsed.body);
  const realTodos = buckets.todos.filter((l) => !DAILY_PLACEHOLDERS.has(l.trim()));

  if (input.index < 0 || input.index >= realTodos.length) {
    throw new Error(`待办序号越界: ${input.index}（共 ${realTodos.length} 条）`);
  }

  const targetLine = realTodos[input.index]!.trim();
  const currentlyChecked = /^-\s*\[[xX]\]/.test(targetLine);
  const nextChecked = input.checked !== undefined ? input.checked : !currentlyChecked;
  const text = targetLine
    .replace(/^-\s*\[[ xX]\]\s*/, "")
    .replace(/^[-*]\s+/, "")
    .trim();
  realTodos[input.index] = `- [${nextChecked ? "x" : " "}] ${text}`;
  buckets.todos = realTodos;

  const finalMd = serializeDailyDocument(date, parsed.frontmatter, yesterdayCalloutLines, buckets);
  guard.assertContentSafeForWrite(finalMd, { allowProcessNotes: true });
  await backend.writeNote(relPosixPath, finalMd);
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
  input: { date?: string; index: number }
): Promise<DailyNoteSnapshot> {
  const date = input.date ?? formatLocalDate();
  const relPosixPath = `${config.vault.dirs.dailyLogs.replace(/\/+$/, "")}/${date}.md`;
  if (!(await backend.exists(relPosixPath))) {
    throw new Error(`当日日记尚未创建: ${relPosixPath}`);
  }
  const raw = await backend.readNote(relPosixPath);
  const parsed = parseMarkdownNote(raw);
  const { yesterdayCalloutLines, buckets } = parseDailySections(parsed.body);
  const realTodos = buckets.todos.filter((l) => !DAILY_PLACEHOLDERS.has(l.trim()));

  if (input.index < 0 || input.index >= realTodos.length) {
    throw new Error(`待办序号越界: ${input.index}（共 ${realTodos.length} 条）`);
  }
  realTodos.splice(input.index, 1);
  buckets.todos = realTodos;

  const finalMd = serializeDailyDocument(date, parsed.frontmatter, yesterdayCalloutLines, buckets);
  guard.assertContentSafeForWrite(finalMd, { allowProcessNotes: true });
  await backend.writeNote(relPosixPath, finalMd);
  return inspectDailyNote(config, guard, backend, date);
}

export async function updateDailyMeta(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: { date?: string; focus?: string; highlight?: boolean }
): Promise<DailyNoteSnapshot> {
  const date = input.date ?? formatLocalDate();
  const relPosixPath = `${config.vault.dirs.dailyLogs.replace(/\/+$/, "")}/${date}.md`;
  if (!(await backend.exists(relPosixPath))) {
    await appendDailyLog(config, guard, backend, {
      date,
      focus: input.focus,
      highlight: input.highlight,
    });
    return inspectDailyNote(config, guard, backend, date);
  }
  const raw = await backend.readNote(relPosixPath);
  const parsed = parseMarkdownNote(raw);
  const { yesterdayCalloutLines, buckets } = parseDailySections(parsed.body);
  if (input.focus !== undefined) {
    parsed.frontmatter.focus = input.focus.trim() || "日常研发与协作推进";
  }
  if (input.highlight !== undefined) {
    parsed.frontmatter.highlight = Boolean(input.highlight);
  }
  const finalMd = serializeDailyDocument(date, parsed.frontmatter, yesterdayCalloutLines, buckets);
  guard.assertContentSafeForWrite(finalMd, { allowProcessNotes: true });
  await backend.writeNote(relPosixPath, finalMd);
  return inspectDailyNote(config, guard, backend, date);
}

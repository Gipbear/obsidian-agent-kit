import type { ObsidianKitConfig } from "../config/schema.js";
import type { ObsidianBackend } from "../backends/index.js";
import type { VaultSecurityGuard } from "../security/guard.js";
import { formatLocalDate, parseMarkdownNote, serializeMarkdownNote } from "./markdown.js";

const DAILY_SECTIONS = {
  progress: "## 1. 今日实打实推进（结果与量化事实）",
  todos: "## 2. 卡点与明日接力（明早打开直接干）",
  insights: "## 3. 今日踩坑与经验苗头（知识复利池）",
  memos: "## 4. 关键拍板与随手备忘（防扯皮留痕）",
} as const;

type DailySectionKey = keyof typeof DAILY_SECTIONS;

export interface DailyAppendInput {
  date?: string;
  focus?: string;
  highlight?: boolean;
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

function parseDailySections(body: string): Record<DailySectionKey, string[]> {
  const buckets: Record<DailySectionKey, string[]> = {
    progress: [],
    todos: [],
    insights: [],
    memos: [],
  };

  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let currentKey: DailySectionKey | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("## 1.")) {
      currentKey = "progress";
      continue;
    }
    if (trimmed.startsWith("## 2.")) {
      currentKey = "todos";
      continue;
    }
    if (trimmed.startsWith("## 3.")) {
      currentKey = "insights";
      continue;
    }
    if (trimmed.startsWith("## 4.")) {
      currentKey = "memos";
      continue;
    }
    if (trimmed.startsWith("# ")) {
      continue;
    }

    if (currentKey && trimmed.length > 0) {
      buckets[currentKey].push(rawLine);
    }
  }

  return buckets;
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
  let buckets: Record<DailySectionKey, string[]> = {
    progress: [],
    todos: [],
    insights: [],
    memos: [],
  };

  if (alreadyExists) {
    const rawExisting = await backend.readNote(relPosixPath);
    const parsed = parseMarkdownNote(rawExisting);
    existingFrontmatter = parsed.frontmatter;
    buckets = parseDailySections(parsed.body);
  }

  let checkedOffCount = 0;
  if (input.doneMatches && input.doneMatches.length > 0) {
    buckets.todos = buckets.todos.map((line) => {
      if (!/^-\s*\[\s\]\s+/.test(line.trim())) {
        return line;
      }
      const matched = input.doneMatches!.some((kw) =>
        kw.trim().length > 0 && line.toLowerCase().includes(kw.trim().toLowerCase())
      );
      if (matched) {
        checkedOffCount += 1;
        return line.replace(/^(\s*-\s*)\[\s\]/, "$1[x]");
      }
      return line;
    });
  }

  appendUniqueLines(buckets.progress, input.progress ?? [], formatBullet);
  appendUniqueLines(buckets.todos, input.todos ?? [], formatTodoBullet);
  appendUniqueLines(buckets.insights, input.insights ?? [], formatBullet);
  appendUniqueLines(buckets.memos, input.memos ?? [], formatBullet);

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

  const body = [
    `# ${date} 工作日记`,
    "",
    renderSection(DAILY_SECTIONS.progress, buckets.progress, "- 暂无记录"),
    "",
    renderSection(DAILY_SECTIONS.todos, buckets.todos, "- [ ] 暂无待办阻塞项"),
    "",
    renderSection(DAILY_SECTIONS.insights, buckets.insights, "- 暂无踩坑或拆卡苗头"),
    "",
    renderSection(DAILY_SECTIONS.memos, buckets.memos, "- 暂无会议拍板备忘"),
  ].join("\n");

  for (const key of Object.keys(buckets) as DailySectionKey[]) {
    if (buckets[key].length > 1) {
      buckets[key] = buckets[key].filter(
        (line) =>
          line.trim() !== "- 暂无记录" &&
          line.trim() !== "- [ ] 暂无待办阻塞项" &&
          line.trim() !== "- 暂无踩坑或拆卡苗头" &&
          line.trim() !== "- 暂无会议拍板备忘"
      );
    }
  }

  const cleanedBody = [
    `# ${date} 工作日记`,
    "",
    renderSection(DAILY_SECTIONS.progress, buckets.progress, "- 暂无记录"),
    "",
    renderSection(DAILY_SECTIONS.todos, buckets.todos, "- [ ] 暂无待办阻塞项"),
    "",
    renderSection(DAILY_SECTIONS.insights, buckets.insights, "- 暂无踩坑或拆卡苗头"),
    "",
    renderSection(DAILY_SECTIONS.memos, buckets.memos, "- 暂无会议拍板备忘"),
  ].join("\n");

  const finalMarkdown = serializeMarkdownNote(frontmatter, cleanedBody);
  const inspection = guard.assertContentSafeForWrite(finalMarkdown, {
    strictStyle: input.strictStyle,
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

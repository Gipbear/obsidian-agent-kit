import path from "node:path";
import type { ObsidianBackend } from "../backends/index.js";
import type { ObsidianKitConfig } from "../config/schema.js";
import type { VaultSecurityGuard } from "../security/guard.js";
import { parseMarkdownNote, serializeMarkdownNote } from "./markdown.js";

export const PENDING_QUESTIONS_FILENAME = "Pending_Questions.md";
export const DOC_FEEDBACK_FILENAME = "Doc_Feedback.md";
export const WRITING_SPEC_FILENAME = "Writing_Spec.md";

export const COLLABORATION_LEDGER_BASENAMES = new Set<string>([
  PENDING_QUESTIONS_FILENAME,
  DOC_FEEDBACK_FILENAME,
  WRITING_SPEC_FILENAME,
]);

export type QuestionStatus = "open" | "resolved";
export type QuestionSource = "ai" | "user";

export interface OakQuestionItem {
  id: string;
  question: string;
  context: string;
  relatedPath?: string;
  status: QuestionStatus;
  source: QuestionSource;
  reply: string;
  followupHandled: boolean;
  createdAt: string;
  resolvedAt?: string;
}

export type FeedbackScope = "general" | "tone" | "format" | "content";
export type FeedbackStatus = "pending" | "applied";

export interface OakDocFeedbackItem {
  id: string;
  targetPath: string;
  targetTitle?: string;
  scope: FeedbackScope;
  comment: string;
  promoteToSpec: boolean;
  status: FeedbackStatus;
  resolution?: string;
  createdAt: string;
  appliedAt?: string;
}

export type WritingConventionCategory = "tone" | "format" | "content" | "ban";
export type WritingConventionStatus = "active" | "candidate";

export interface OakWritingConvention {
  id: string;
  category: WritingConventionCategory;
  status: WritingConventionStatus;
  rule: string;
  source: string;
  reason?: string;
  createdAt: string;
  /** 最近一次修改（新增 / 编辑 / 状态变更）时间，格式 YYYY-MM-DD HH:mm；旧条目缺失时回退到 createdAt */
  updatedAt?: string;
  /** 正式生效（status 变为 active）时间，格式 YYYY-MM-DD HH:mm；候选规范无此字段，旧条目回退到 createdAt */
  activatedAt?: string;
}

export const CATEGORY_TITLES: Record<WritingConventionCategory, string> = {
  tone: "## 语气与表达习惯",
  format: "## 格式与排版规范",
  content: "## 内容与事实要求",
  ban: "## 明确禁止（多次强调别再犯）",
};

export const DEFAULT_WRITING_CONVENTIONS: Array<{
  id: string;
  category: WritingConventionCategory;
  rule: string;
}> = [
  {
    id: "S-DEFAULT-01",
    category: "tone",
    rule: "标题和正文平实直接，可保留自然口语，但不要在标题后加括号教学提示语，也不要用填空句式。",
  },
  {
    id: "S-DEFAULT-02",
    category: "tone",
    rule: "终态直述：只写最终落地的定稿方案，不写同日讨论中被推翻的初版细节，不写“相比之前方案改进”等防御性话术。",
  },
  {
    id: "S-DEFAULT-03",
    category: "format",
    rule: "知识卡片统一采用 6 个无编号二级标题（`一句话结论`、`适用场景`、`做法 / 要点`、`边界与坑`、`来源与验证`、`相关`，其中“做法 / 要点”是同一个标题），技术卡与工作卡通过 frontmatter 的 domain 区分。",
  },
  {
    id: "S-DEFAULT-04",
    category: "format",
    rule: "工作日记采用无编号标题（今日目标 / 今日待办 / 今日进展 / 踩坑与转向 / 决策与备忘），使用列表而非表格以便多次增量合并。",
  },
  {
    id: "S-DEFAULT-05",
    category: "content",
    rule: "「来源与验证」如实记录；未经实际运行确认的内容一律标为“待验证”，不编造验证结果或版本号。",
  },
];

function nowCompactDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function nowReadableTime(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function allocateNextId(prefix: "Q" | "F" | "S", existingIds: Iterable<string>): string {
  const datePart = nowCompactDate();
  const basePrefix = `${prefix}-${datePart}-`;
  let maxSeq = 0;
  for (const id of existingIds) {
    if (id.startsWith(basePrefix)) {
      const tail = Number(id.slice(basePrefix.length));
      if (Number.isInteger(tail) && tail > maxSeq) {
        maxSeq = tail;
      }
    }
  }
  return `${basePrefix}${String(maxSeq + 1).padStart(2, "0")}`;
}

function singleLine(text: string): string {
  return text.replace(/\r?\n+/g, " / ").trim();
}

export function getLedgerRelPaths(config: ObsidianKitConfig): {
  questionsRelPath: string;
  feedbackRelPath: string;
  writingSpecRelPath: string;
} {
  const inbox = config.vault.dirs.inbox.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return {
    questionsRelPath: `${inbox}/${PENDING_QUESTIONS_FILENAME}`,
    feedbackRelPath: `${inbox}/${DOC_FEEDBACK_FILENAME}`,
    // 长期规范是与 AGENTS.md / WorkOS.base 并列的 Vault 元文件，放根目录而非临时收集箱 00_Inbox
    writingSpecRelPath: WRITING_SPEC_FILENAME,
  };
}

/** v0.8.6 及更早版本把 Writing_Spec.md 放在 00_Inbox，读取时自动迁移到根目录 */
export function getLegacyWritingSpecRelPath(config: ObsidianKitConfig): string {
  const inbox = config.vault.dirs.inbox.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return `${inbox}/${WRITING_SPEC_FILENAME}`;
}

export function isCollaborationLedgerPath(config: ObsidianKitConfig, relPosixPath: string): boolean {
  const normalized = relPosixPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const { questionsRelPath, feedbackRelPath, writingSpecRelPath } = getLedgerRelPaths(config);
  return (
    normalized === questionsRelPath ||
    normalized === feedbackRelPath ||
    normalized === writingSpecRelPath ||
    COLLABORATION_LEDGER_BASENAMES.has(path.posix.basename(normalized))
  );
}

// ============================================================================
// 1. Pending Questions Ledger (Pending_Questions.md)
// ============================================================================

export function parseQuestionsMarkdown(raw: string): OakQuestionItem[] {
  const { body } = parseMarkdownNote(raw);
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const items: OakQuestionItem[] = [];

  let current: OakQuestionItem | null = null;
  let sectionDefaultStatus: QuestionStatus = "open";

  const flush = () => {
    if (current && current.question.trim()) {
      items.push(current);
    }
    current = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("## ")) {
      flush();
      if (/已解决|resolved/i.test(trimmed)) {
        sectionDefaultStatus = "resolved";
      } else {
        sectionDefaultStatus = "open";
      }
      continue;
    }

    const h3Match = /^###\s+\[([^\]]+)\]\s+(.+)$/.exec(trimmed);
    if (h3Match) {
      flush();
      current = {
        id: h3Match[1]!.trim(),
        question: h3Match[2]!.trim(),
        context: "",
        status: sectionDefaultStatus,
        source: "ai",
        reply: "",
        // 手工在 Obsidian 移动至「已解决」且省略「已落地」行时，默认未落地，避免静默吞掉用户手写回复；
        // 插件写出的条目都会显式包含「- 已落地：true/false」行。
        followupHandled: false,
        createdAt: "",
      };
      continue;
    }

    if (!current) continue;

    const fieldMatch = /^-\s*([^：:]+)[：:]\s*(.*)$/.exec(trimmed);
    if (!fieldMatch) continue;
    const key = fieldMatch[1]!.trim();
    const val = fieldMatch[2]!.trim();

    switch (key) {
      case "状态":
        current.status = val === "resolved" || val === "已解决" ? "resolved" : "open";
        break;
      case "来源":
        current.source = val === "user" || val === "用户" ? "user" : "ai";
        break;
      case "关联": {
        const clean = val.replace(/^`|`$/g, "").trim();
        if (clean && clean !== "无") current.relatedPath = clean;
        break;
      }
      case "创建时间":
        current.createdAt = val;
        break;
      case "解决时间":
        if (val) current.resolvedAt = val;
        break;
      case "已落地":
        current.followupHandled = val === "true" || val === "是";
        break;
      case "背景":
        current.context = val;
        break;
      case "回复":
        current.reply = val;
        break;
      default:
        break;
    }
  }
  flush();
  return items;
}

export function serializeQuestionsMarkdown(items: OakQuestionItem[]): string {
  const openItems = items.filter((q) => q.status === "open");
  const resolvedItems = items.filter((q) => q.status === "resolved");

  const renderItem = (item: OakQuestionItem): string => {
    const lines = [
      `### [${item.id}] ${singleLine(item.question)}`,
      `- 状态：${item.status}`,
      `- 来源：${item.source}`,
      ...(item.relatedPath ? [`- 关联：\`${singleLine(item.relatedPath)}\``] : []),
      `- 创建时间：${item.createdAt || nowReadableTime()}`,
      ...(item.resolvedAt ? [`- 解决时间：${item.resolvedAt}`] : []),
      `- 已落地：${item.followupHandled ? "true" : "false"}`,
      `- 背景：${singleLine(item.context)}`,
      `- 回复：${singleLine(item.reply)}`,
    ];
    return lines.join("\n");
  };

  const body = [
    "# 待决策问题台账",
    "",
    "> 凌晨复盘或日常任务中需要你拍板的问题汇总于此。可在 DSH 工作台直接回复、标为已解决或新增问题，也可直接在 Obsidian 编辑本文件。",
    "",
    "## 待解决",
    "",
    openItems.length > 0 ? openItems.map(renderItem).join("\n\n") : "_暂无待决策问题_",
    "",
    "## 已解决",
    "",
    resolvedItems.length > 0 ? resolvedItems.map(renderItem).join("\n\n") : "_暂无已解决记录_",
  ].join("\n");

  return serializeMarkdownNote(
    {
      type: "oak-questions",
      updated: new Date().toISOString(),
    },
    body
  );
}

export async function listQuestions(
  config: ObsidianKitConfig,
  _guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options?: { status?: QuestionStatus | "unhandled_resolved" }
): Promise<OakQuestionItem[]> {
  const { questionsRelPath } = getLedgerRelPaths(config);
  if (!(await backend.exists(questionsRelPath))) {
    return [];
  }
  const raw = await backend.readNote(questionsRelPath);
  const all = parseQuestionsMarkdown(raw);
  if (!options?.status) return all;
  if (options.status === "unhandled_resolved") {
    return all.filter((q) => q.status === "resolved" && !q.followupHandled && q.reply.trim().length > 0);
  }
  return all.filter((q) => q.status === options.status);
}

async function saveQuestionsList(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  items: OakQuestionItem[]
): Promise<void> {
  const { questionsRelPath } = getLedgerRelPaths(config);
  const md = serializeQuestionsMarkdown(items);
  guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
  await backend.writeNote(questionsRelPath, md);
}

export async function addQuestion(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: {
    question: string;
    context?: string;
    relatedPath?: string;
    source?: QuestionSource;
  }
): Promise<{ item: OakQuestionItem; all: OakQuestionItem[]; deduplicated: boolean }> {
  const cleanQ = singleLine(input.question);
  if (!cleanQ) {
    throw new Error("问题内容不能为空");
  }
  const all = await listQuestions(config, guard, backend);
  const existingOpen = all.find(
    (q) => q.status === "open" && q.question.toLowerCase() === cleanQ.toLowerCase()
  );
  if (existingOpen) {
    if (input.context && !existingOpen.context) {
      existingOpen.context = singleLine(input.context);
    }
    if (input.relatedPath && !existingOpen.relatedPath) {
      existingOpen.relatedPath = input.relatedPath.trim();
    }
    await saveQuestionsList(config, guard, backend, all);
    return { item: existingOpen, all, deduplicated: true };
  }

  const item: OakQuestionItem = {
    id: allocateNextId("Q", all.map((x) => x.id)),
    question: cleanQ,
    context: singleLine(input.context ?? ""),
    ...(input.relatedPath?.trim() ? { relatedPath: input.relatedPath.trim() } : {}),
    status: "open",
    source: input.source ?? "ai",
    reply: "",
    followupHandled: false,
    createdAt: nowReadableTime(),
  };

  const next = [item, ...all];
  await saveQuestionsList(config, guard, backend, next);
  return { item, all: next, deduplicated: false };
}

export async function updateQuestion(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: {
    id: string;
    reply?: string;
    status?: QuestionStatus;
    question?: string;
    context?: string;
    followupHandled?: boolean;
  }
): Promise<{ item: OakQuestionItem; all: OakQuestionItem[] }> {
  const all = await listQuestions(config, guard, backend);
  const idx = all.findIndex((q) => q.id === input.id);
  if (idx < 0) {
    throw new Error(`未找到问题记录: ${input.id}`);
  }
  const target = { ...all[idx]! };

  if (input.question !== undefined && singleLine(input.question)) {
    target.question = singleLine(input.question);
  }
  if (input.context !== undefined) {
    target.context = singleLine(input.context);
  }
  if (input.reply !== undefined) {
    const cleanReply = singleLine(input.reply);
    if (cleanReply !== target.reply) {
      target.reply = cleanReply;
      // 新回复尚未被 AI 消费落地
      if (input.followupHandled === undefined) {
        target.followupHandled = false;
      }
    }
  }
  if (input.status !== undefined) {
    target.status = input.status;
    if (input.status === "resolved") {
      target.resolvedAt = nowReadableTime();
      if (input.followupHandled === undefined && !target.reply.trim()) {
        // 无文字回复直接关闭时无需后续 AI 动作
        target.followupHandled = true;
      }
    } else {
      delete target.resolvedAt;
      target.followupHandled = false;
    }
  }
  if (input.followupHandled !== undefined) {
    target.followupHandled = input.followupHandled;
  }

  all[idx] = target;
  await saveQuestionsList(config, guard, backend, all);
  return { item: target, all };
}

export async function removeQuestion(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  id: string
): Promise<OakQuestionItem[]> {
  const all = await listQuestions(config, guard, backend);
  const next = all.filter((q) => q.id !== id);
  if (next.length === all.length) {
    throw new Error(`未找到问题记录: ${id}`);
  }
  await saveQuestionsList(config, guard, backend, next);
  return next;
}

// ============================================================================
// 2. Document Review & Feedback Queue (Doc_Feedback.md)
// ============================================================================

export function parseDocFeedbackMarkdown(raw: string): OakDocFeedbackItem[] {
  const { body } = parseMarkdownNote(raw);
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const items: OakDocFeedbackItem[] = [];

  let current: OakDocFeedbackItem | null = null;
  let sectionStatus: FeedbackStatus = "pending";

  const flush = () => {
    if (current && current.targetPath && current.comment) {
      items.push(current);
    }
    current = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("## ")) {
      flush();
      sectionStatus = /已处理|applied/i.test(trimmed) ? "applied" : "pending";
      continue;
    }

    const h3Match = /^###\s+\[([^\]]+)\]\s+(.+)$/.exec(trimmed);
    if (h3Match) {
      flush();
      const rawTarget = h3Match[2]!.replace(/^`|`$/g, "").trim();
      current = {
        id: h3Match[1]!.trim(),
        targetPath: rawTarget,
        scope: "general",
        comment: "",
        promoteToSpec: false,
        status: sectionStatus,
        createdAt: "",
      };
      continue;
    }

    if (!current) continue;
    const fieldMatch = /^-\s*([^：:]+)[：:]\s*(.*)$/.exec(trimmed);
    if (!fieldMatch) continue;
    const key = fieldMatch[1]!.trim();
    const val = fieldMatch[2]!.trim();

    switch (key) {
      case "文档路径":
        current.targetPath = val.replace(/^`|`$/g, "").trim();
        break;
      case "文档标题":
        if (val) current.targetTitle = val;
        break;
      case "维度":
        if (val === "tone" || val === "format" || val === "content" || val === "general") {
          current.scope = val;
        }
        break;
      case "沉淀规范":
        current.promoteToSpec = val === "true" || val === "是";
        break;
      case "状态":
        current.status = val === "applied" || val === "已处理" ? "applied" : "pending";
        break;
      case "创建时间":
        current.createdAt = val;
        break;
      case "处理时间":
        if (val) current.appliedAt = val;
        break;
      case "修改建议":
        current.comment = val;
        break;
      case "处理结果":
        if (val) current.resolution = val;
        break;
      default:
        break;
    }
  }
  flush();
  return items;
}

export function serializeDocFeedbackMarkdown(items: OakDocFeedbackItem[]): string {
  const pending = items.filter((f) => f.status === "pending");
  const applied = items.filter((f) => f.status === "applied");

  const renderItem = (item: OakDocFeedbackItem): string => {
    const lines = [
      `### [${item.id}] \`${singleLine(item.targetPath)}\``,
      `- 文档路径：\`${singleLine(item.targetPath)}\``,
      ...(item.targetTitle ? [`- 文档标题：${singleLine(item.targetTitle)}`] : []),
      `- 维度：${item.scope}`,
      `- 沉淀规范：${item.promoteToSpec ? "true" : "false"}`,
      `- 状态：${item.status}`,
      `- 创建时间：${item.createdAt || nowReadableTime()}`,
      ...(item.appliedAt ? [`- 处理时间：${item.appliedAt}`] : []),
      `- 修改建议：${singleLine(item.comment)}`,
      ...(item.resolution ? [`- 处理结果：${singleLine(item.resolution)}`] : []),
    ];
    return lines.join("\n");
  };

  const body = [
    "# 文章修改建议与批注队列",
    "",
    "> 对知识卡片、项目文档或工作日记提出的格式、语气、内容修改建议汇总在此。支持在面板一键交给 DSH 改稿，或在凌晨复盘时自动批量处理。",
    "",
    "## 待处理",
    "",
    pending.length > 0 ? pending.map(renderItem).join("\n\n") : "_暂无待处理修改建议_",
    "",
    "## 已处理",
    "",
    applied.length > 0 ? applied.map(renderItem).join("\n\n") : "_暂无已处理记录_",
  ].join("\n");

  return serializeMarkdownNote(
    {
      type: "oak-doc-feedback",
      updated: new Date().toISOString(),
    },
    body
  );
}

export async function listDocFeedback(
  config: ObsidianKitConfig,
  _guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options?: { status?: FeedbackStatus; targetPath?: string }
): Promise<OakDocFeedbackItem[]> {
  const { feedbackRelPath } = getLedgerRelPaths(config);
  if (!(await backend.exists(feedbackRelPath))) {
    return [];
  }
  const raw = await backend.readNote(feedbackRelPath);
  let items = parseDocFeedbackMarkdown(raw);
  if (options?.status) {
    items = items.filter((i) => i.status === options.status);
  }
  if (options?.targetPath) {
    const norm = options.targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
    items = items.filter((i) => i.targetPath === norm);
  }
  return items;
}

async function saveDocFeedbackList(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  items: OakDocFeedbackItem[]
): Promise<void> {
  const { feedbackRelPath } = getLedgerRelPaths(config);
  const md = serializeDocFeedbackMarkdown(items);
  guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
  await backend.writeNote(feedbackRelPath, md);
}

export async function addDocFeedback(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: {
    targetPath: string;
    scope?: FeedbackScope;
    comment: string;
    promoteToSpec?: boolean;
  }
): Promise<{ item: OakDocFeedbackItem; all: OakDocFeedbackItem[] }> {
  const resolved = guard.assertCanRead(input.targetPath);
  const cleanComment = singleLine(input.comment);
  if (!cleanComment) {
    throw new Error("修改建议内容不能为空");
  }

  let targetTitle: string | undefined;
  if (await backend.exists(resolved.relPosixPath)) {
    try {
      const raw = await backend.readNote(resolved.relPosixPath);
      const parsed = parseMarkdownNote(raw);
      const h1 = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim();
      targetTitle =
        (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) ||
        h1 ||
        path.posix.basename(resolved.relPosixPath, ".md");
    } catch {
      // ignore
    }
  }

  const all = await listDocFeedback(config, guard, backend);
  const item: OakDocFeedbackItem = {
    id: allocateNextId("F", all.map((x) => x.id)),
    targetPath: resolved.relPosixPath,
    ...(targetTitle ? { targetTitle } : {}),
    scope: input.scope ?? "general",
    comment: cleanComment,
    promoteToSpec: Boolean(input.promoteToSpec),
    status: "pending",
    createdAt: nowReadableTime(),
  };

  const next = [item, ...all];
  await saveDocFeedbackList(config, guard, backend, next);
  return { item, all: next };
}

export async function updateDocFeedback(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: {
    id: string;
    status?: FeedbackStatus;
    resolution?: string;
    promoteToSpec?: boolean;
    comment?: string;
  }
): Promise<{ item: OakDocFeedbackItem; all: OakDocFeedbackItem[] }> {
  const all = await listDocFeedback(config, guard, backend);
  const idx = all.findIndex((f) => f.id === input.id);
  if (idx < 0) {
    throw new Error(`未找到修改建议记录: ${input.id}`);
  }
  const target = { ...all[idx]! };

  if (input.comment !== undefined && singleLine(input.comment)) {
    target.comment = singleLine(input.comment);
  }
  if (input.promoteToSpec !== undefined) {
    target.promoteToSpec = input.promoteToSpec;
  }
  if (input.resolution !== undefined) {
    const clean = singleLine(input.resolution);
    if (clean) target.resolution = clean;
    else delete target.resolution;
  }
  if (input.status !== undefined) {
    target.status = input.status;
    if (input.status === "applied") {
      target.appliedAt = nowReadableTime();
    } else {
      delete target.appliedAt;
    }
  }

  all[idx] = target;
  await saveDocFeedbackList(config, guard, backend, all);
  return { item: target, all };
}

export async function removeDocFeedback(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  id: string
): Promise<OakDocFeedbackItem[]> {
  const all = await listDocFeedback(config, guard, backend);
  const next = all.filter((f) => f.id !== id);
  if (next.length === all.length) {
    throw new Error(`未找到修改建议记录: ${id}`);
  }
  await saveDocFeedbackList(config, guard, backend, next);
  return next;
}

// ============================================================================
// 3. Persistent Writing Spec & User Habits (Writing_Spec.md)
// ============================================================================

function classifySpecHeading(headingLine: string): WritingConventionCategory | null {
  if (/语气|表达|文风/.test(headingLine)) return "tone";
  if (/格式|排版|结构/.test(headingLine)) return "format";
  if (/内容|事实|验证/.test(headingLine)) return "content";
  if (/禁止|禁忌|别再犯|红线/.test(headingLine)) return "ban";
  return null;
}

export function parseWritingSpecMarkdown(raw: string): OakWritingConvention[] {
  const { body } = parseMarkdownNote(raw);
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const items: OakWritingConvention[] = [];
  let currentCat: WritingConventionCategory = "tone";
  let sectionIsCandidate = false;
  let autoIdx = 1;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("## ")) {
      if (/候选规范|待确认|candidate/i.test(trimmed)) {
        sectionIsCandidate = true;
      } else {
        sectionIsCandidate = false;
        const cat = classifySpecHeading(trimmed);
        if (cat) currentCat = cat;
      }
      continue;
    }
    if (!trimmed.startsWith("- ") && !trimmed.startsWith("* ")) continue;
    if (/^[-*]\s+_暂无/.test(trimmed)) continue;

    const rest = trimmed.slice(2).trim();
    if (!rest) continue;

    // Supports `- [S-20261207-01] 规则正文 <!-- status:active | category:tone | source:manual | reason:... | created:... -->`
    // and also plain hand-edited bullets `- 我手写的一条新规矩` in Obsidian!
    let id = "";
    let bodyText = rest;
    const idMatch = /^\[([A-Za-z0-9_-]+)\]\s+(.+)$/.exec(rest);
    if (idMatch) {
      id = idMatch[1]!.trim();
      bodyText = idMatch[2]!.trim();
    } else {
      id = `S-MANUAL-${String(autoIdx++).padStart(2, "0")}`;
    }

    let status: WritingConventionStatus = sectionIsCandidate ? "candidate" : "active";
    let itemCat: WritingConventionCategory = currentCat;
    let source = "manual";
    let reason: string | undefined;
    let createdAt = "";
    let updatedAt = "";
    let activatedAt = "";
    const metaMatch = /\s*<!--\s*([^>]+?)\s*-->$/.exec(bodyText);
    if (metaMatch) {
      bodyText = bodyText.slice(0, metaMatch.index).trim();
      const parts = metaMatch[1]!.split("|").map((p) => p.trim());
      for (const part of parts) {
        if (part.startsWith("status:")) {
          const st = part.slice("status:".length).trim();
          if (st === "candidate" || st === "active") status = st;
        } else if (part.startsWith("category:")) {
          const catVal = part.slice("category:".length).trim();
          if (catVal === "tone" || catVal === "format" || catVal === "content" || catVal === "ban") {
            itemCat = catVal;
          }
        } else if (part.startsWith("source:")) {
          source = part.slice("source:".length).trim() || "manual";
        } else if (part.startsWith("reason:")) {
          const r = part.slice("reason:".length).trim();
          if (r) reason = r;
        } else if (part.startsWith("created:")) {
          createdAt = part.slice("created:".length).trim();
        } else if (part.startsWith("updated:")) {
          updatedAt = part.slice("updated:".length).trim();
        } else if (part.startsWith("activated:") || part.startsWith("effective:")) {
          activatedAt = part.slice(part.indexOf(":") + 1).trim();
        }
      }
    }

    // Strip optional visual prefix `[待确认]` if user or serializer added it
    bodyText = bodyText.replace(/^\[待确认\]\s*/, "").trim();

    if (bodyText) {
      items.push({
        id,
        category: itemCat,
        status,
        rule: bodyText,
        source,
        ...(reason ? { reason } : {}),
        createdAt,
        // 旧条目只有 created 时：修改时间回退到创建时间；已生效条目的生效时间同样回退
        updatedAt: updatedAt || createdAt,
        ...(status !== "candidate"
          ? { activatedAt: activatedAt || createdAt }
          : activatedAt
            ? { activatedAt }
            : {}),
      });
    }
  }

  return items;
}

export function serializeWritingSpecMarkdown(items: OakWritingConvention[]): string {
  const candidates = items.filter((i) => i.status === "candidate");
  const activeItems = items.filter((i) => i.status !== "candidate");
  const categories: WritingConventionCategory[] = ["tone", "format", "content", "ban"];
  const sections: string[] = [];

  const sanitizeMetaVal = (val: string): string => singleLine(val).replace(/\|/g, "/").replace(/-->/g, "");

  const renderItem = (item: OakWritingConvention, status: WritingConventionStatus): string => {
    const metaParts = [
      `status:${status}`,
      ...(status === "candidate" ? [`category:${item.category}`] : []),
      `source:${sanitizeMetaVal(item.source || (status === "candidate" ? "agent" : "manual"))}`,
    ];
    if (item.reason) metaParts.push(`reason:${sanitizeMetaVal(item.reason)}`);
    if (item.createdAt) metaParts.push(`created:${sanitizeMetaVal(item.createdAt)}`);
    const updatedAt = item.updatedAt || item.createdAt;
    if (updatedAt) metaParts.push(`updated:${sanitizeMetaVal(updatedAt)}`);
    if (status !== "candidate") {
      const activatedAt = item.activatedAt || item.createdAt;
      if (activatedAt) metaParts.push(`activated:${sanitizeMetaVal(activatedAt)}`);
    } else if (item.activatedAt) {
      metaParts.push(`activated:${sanitizeMetaVal(item.activatedAt)}`);
    }
    return `- [${item.id}] ${singleLine(item.rule)} <!-- ${metaParts.join(" | ")} -->`;
  };

  const candidateRendered =
    candidates.length > 0
      ? candidates.map((item) => renderItem(item, "candidate")).join("\n")
      : "- _暂无待确认候选规范_";

  sections.push(
    [
      "## 候选规范（待确认启用）",
      "",
      "> 以下规则由 DSH 从你的文章批注或对话纠正中提炼，**在你点击「确认启用」前不会注入全局系统提示词**。",
      "",
      candidateRendered,
    ].join("\n")
  );

  for (const cat of categories) {
    const group = activeItems.filter((i) => i.category === cat);
    const rendered =
      group.length > 0 ? group.map((item) => renderItem(item, "active")).join("\n") : "- _暂无条目_";
    sections.push(`${CATEGORY_TITLES[cat]}\n\n${rendered}`);
  }

  const body = [
    "# 文档编写规范与用户偏好",
    "",
    "> 本文件沉淀你日常强调的语气、排版、事实核验习惯与高频踩坑禁忌。仅下方正式分类中的生效规范（`status:active`）会实时注入 DSH 系统提示词；AI 自动提炼的规则先进入「候选规范」，经你在面板确认后再正式生效。",
    "",
    sections.join("\n\n"),
  ].join("\n");

  return serializeMarkdownNote(
    {
      type: "oak-writing-spec",
      updated: new Date().toISOString(),
    },
    body
  );
}

export function buildDefaultWritingSpecMarkdown(): string {
  const createdAt = nowReadableTime();
  return serializeWritingSpecMarkdown(
    DEFAULT_WRITING_CONVENTIONS.map((item) => ({
      ...item,
      status: "active" as const,
      source: "builtin",
      createdAt,
      updatedAt: createdAt,
      activatedAt: createdAt,
    }))
  );
}

export async function listWritingConventions(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options?: { status?: WritingConventionStatus; readOnly?: boolean }
): Promise<OakWritingConvention[]> {
  const { writingSpecRelPath } = getLedgerRelPaths(config);
  let all: OakWritingConvention[];
  if (!(await backend.exists(writingSpecRelPath))) {
    // 旧位置（00_Inbox/Writing_Spec.md）存在时先迁移到根目录，避免老用户偏好被默认规范覆盖
    const legacyRelPath = getLegacyWritingSpecRelPath(config);
    if (await backend.exists(legacyRelPath)) {
      const legacyRaw = await backend.readNote(legacyRelPath);
      if (!options?.readOnly) {
        guard.assertContentSafeForWrite(legacyRaw, { allowProcessNotes: true });
        await backend.writeNote(writingSpecRelPath, legacyRaw);
        try {
          await backend.deleteNote(legacyRelPath);
        } catch {
          // 新文件已落盘，旧文件删不掉不影响使用
        }
      }
      all = parseWritingSpecMarkdown(legacyRaw);
      if (options?.status) {
        return all.filter((item) => item.status === options.status);
      }
      return all;
    }
    const seededAt = nowReadableTime();
    const seeded: OakWritingConvention[] = DEFAULT_WRITING_CONVENTIONS.map((c) => ({
      ...c,
      status: "active",
      source: "builtin",
      createdAt: seededAt,
      updatedAt: seededAt,
      activatedAt: seededAt,
    }));
    if (!options?.readOnly) {
      const md = serializeWritingSpecMarkdown(seeded);
      guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
      await backend.writeNote(writingSpecRelPath, md);
    }
    all = seeded;
  } else {
    const raw = await backend.readNote(writingSpecRelPath);
    all = parseWritingSpecMarkdown(raw);
  }
  if (options?.status) {
    return all.filter((item) => item.status === options.status);
  }
  return all;
}

async function saveWritingConventions(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  items: OakWritingConvention[]
): Promise<void> {
  const { writingSpecRelPath } = getLedgerRelPaths(config);
  const md = serializeWritingSpecMarkdown(items);
  guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
  await backend.writeNote(writingSpecRelPath, md);
}

function normalizeRuleForDedup(rule: string): string {
  return rule
    .toLowerCase()
    .replace(/[\s，。；：！？、“”‘’"'`()（）【】\[\]\-—_]/g, "");
}

export async function addWritingConvention(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: {
    category: WritingConventionCategory;
    rule: string;
    status?: WritingConventionStatus;
    source?: string;
    reason?: string;
  }
): Promise<{ item: OakWritingConvention; all: OakWritingConvention[]; deduplicated: boolean }> {
  const cleanRule = singleLine(input.rule);
  if (!cleanRule) {
    throw new Error("编写规范内容不能为空");
  }
  const desiredStatus: WritingConventionStatus = input.status ?? "active";
  const all = await listWritingConventions(config, guard, backend);
  const targetNorm = normalizeRuleForDedup(cleanRule);

  const dupIdx = all.findIndex((existing) => normalizeRuleForDedup(existing.rule) === targetNorm);
  if (dupIdx >= 0) {
    const existing = all[dupIdx]!;
    // 若已存在候选规范，而用户手动以 active 添加了相同规则，则直接升级为正式生效
    if (existing.status === "candidate" && desiredStatus === "active") {
      const now = nowReadableTime();
      const promoted: OakWritingConvention = {
        ...existing,
        status: "active",
        category: input.category || existing.category,
        updatedAt: now,
        activatedAt: now,
      };
      all[dupIdx] = promoted;
      await saveWritingConventions(config, guard, backend, all);
      return { item: promoted, all, deduplicated: true };
    }
    return { item: existing, all, deduplicated: true };
  }

  const now = nowReadableTime();
  const item: OakWritingConvention = {
    id: allocateNextId("S", all.map((x) => x.id)),
    category: input.category,
    status: desiredStatus,
    rule: cleanRule,
    source: input.source?.trim() || "manual",
    ...(input.reason?.trim() ? { reason: singleLine(input.reason) } : {}),
    createdAt: now,
    updatedAt: now,
    ...(desiredStatus === "active" ? { activatedAt: now } : {}),
  };

  const next = [...all, item];
  await saveWritingConventions(config, guard, backend, next);
  return { item, all: next, deduplicated: false };
}

export async function updateWritingConvention(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: {
    id: string;
    category?: WritingConventionCategory;
    status?: WritingConventionStatus;
    rule?: string;
    reason?: string;
  }
): Promise<{ item: OakWritingConvention; all: OakWritingConvention[] }> {
  const all = await listWritingConventions(config, guard, backend);
  const idx = all.findIndex((c) => c.id === input.id);
  if (idx < 0) {
    throw new Error(`未找到编写规范条目: ${input.id}`);
  }
  const current = all[idx]!;
  const now = nowReadableTime();
  const updated: OakWritingConvention = {
    ...current,
    ...(input.category ? { category: input.category } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(input.rule !== undefined && singleLine(input.rule) ? { rule: singleLine(input.rule) } : {}),
    updatedAt: now,
    // 候选首次确认启用时记生效时间；已生效条目编辑正文不重置生效时间
    ...(input.status === "active" && current.status === "candidate" ? { activatedAt: now } : {}),
  };
  if (input.status === "candidate") {
    delete updated.activatedAt;
  }
  if (input.reason !== undefined) {
    const cleanReason = singleLine(input.reason);
    if (cleanReason) updated.reason = cleanReason;
    else delete updated.reason;
  }
  all[idx] = updated;
  await saveWritingConventions(config, guard, backend, all);
  return { item: updated, all };
}

export async function removeWritingConvention(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  id: string
): Promise<OakWritingConvention[]> {
  const all = await listWritingConventions(config, guard, backend);
  const next = all.filter((c) => c.id !== id);
  if (next.length === all.length) {
    throw new Error(`未找到编写规范条目: ${id}`);
  }
  await saveWritingConventions(config, guard, backend, next);
  return next;
}

export function renderPromptConventionsBlock(
  conventions: OakWritingConvention[],
  unhandledResolvedQuestions: OakQuestionItem[] = []
): string {
  const activeConventions = conventions.filter((c) => c.status !== "candidate");
  const lines: string[] = [
    "# Obsidian 知识沉淀与文档编写规范（用户已确认偏好，必须遵守）",
    "",
  ];

  if (activeConventions.length > 0) {
    const groups: Array<{ key: WritingConventionCategory; label: string }> = [
      { key: "tone", label: "语气与表达" },
      { key: "format", label: "格式与排版" },
      { key: "content", label: "内容与事实" },
      { key: "ban", label: "明确禁止" },
    ];
    for (const g of groups) {
      const items = activeConventions.filter((c) => c.category === g.key);
      if (items.length === 0) continue;
      lines.push(`**${g.label}**：`);
      for (const item of items) {
        lines.push(`- ${item.rule}`);
      }
    }
    lines.push("");
  }

  if (unhandledResolvedQuestions.length > 0) {
    lines.push("**用户最新拍板的待落地决策（请在相关任务或文档更新中直接执行，处理完后调用 `oak_questions` 标记 `mark_handled`）**：");
    for (const q of unhandledResolvedQuestions.slice(0, 8)) {
      const rel = q.relatedPath ? `（关联：\`${q.relatedPath}\`）` : "";
      lines.push(`- [${q.id}] 问题：${q.question}${rel} -> 用户决策：${q.reply}`);
    }
    if (unhandledResolvedQuestions.length > 8) {
      lines.push(
        `- （另有 ${unhandledResolvedQuestions.length - 8} 条待落地决策未展开，请调用 \`oak_questions\`（action="list", status="unhandled_resolved"）查看全部）`
      );
    }
    lines.push("");
  }

  lines.push(
    "**协同闭环规则**：",
    "- 当遇到需要用户拍板的方案分叉或待确认口径（且不阻塞当前推进）时，调用 `oak_questions`（`action: \"add\"`）记入待决策台账，方便用户在工作台统一拍板。",
    "- 当用户在审阅批注中要求沉淀规范，或在对话中反复强调某类语气/格式习惯时，将其抽象提炼为**脱离具体文章上下文的通用规则**（切勿原样照搬单篇批注原话，也不要把单篇事实修改过度泛化），调用 `oak_conventions`（`action: \"add\"`）存入「候选规范」，待用户在面板确认后正式生效。"
  );

  return lines.join("\n");
}

import path from "node:path";
import type { ObsidianBackend } from "../backends/index.js";
import type { ObsidianKitConfig } from "../config/schema.js";
import type { VaultSecurityGuard } from "../security/guard.js";
import { formatLocalDate, parseMarkdownNote, serializeMarkdownNote } from "./markdown.js";
import { modifyNote } from "./modify.js";

export const PENDING_QUESTIONS_FILENAME = "Pending_Questions.md";
export const DOC_FEEDBACK_FILENAME = "Doc_Feedback.md";
export const WRITING_SPEC_FILENAME = "Writing_Spec.md";

export const COLLABORATION_LEDGER_BASENAMES = new Set<string>([
  PENDING_QUESTIONS_FILENAME,
  DOC_FEEDBACK_FILENAME,
  WRITING_SPEC_FILENAME,
]);

export type QuestionStatus = "open" | "discussing" | "decided" | "done" | "dropped" | "resolved";
export type QuestionSource = "ai" | "user";

export interface QuestionOrigin {
  sourceSessionId?: string;
  sourceProject?: string;
  sourceWorkspaceId?: string;
}

export interface OakQuestionItem extends QuestionOrigin {
  id: string;
  question: string;
  context: string;
  relatedPath?: string;
  trackReason?: "requested" | "external";
  status: QuestionStatus;
  source: QuestionSource;
  reply: string;
  /** AI 落地后的结论摘要（与用户原始回复 reply 分开保存） */
  conclusion?: string;
  /** 落地凭证：关联文档路径、commit hash 或待办 ID（如 T-20261219-01） */
  evidence?: string;
  followupHandled: boolean;
  createdAt: string;
  resolvedAt?: string;
  handledAt?: string;
  /** 保留用户在 Obsidian 中手写的未知字段、补充段落或 callout */
  extraLines?: string[];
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
  /** 保留用户在 Obsidian 中手写的未知字段、补充段落或 callout */
  extraLines?: string[];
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

export function isQuestionBackReply(reply: string): boolean {
  const trimmed = reply.trim().replace(/[。！!…）)"'”’\s]+$/u, "");
  if (!trimmed) return false;
  return /(?:[？?吗呢]|怎么看|好不好|是不是|要不要|行不行|可不可以|你觉得怎么样)$/.test(trimmed);
}

export function isQuestionDecidedPending(q: OakQuestionItem): boolean {
  return (q.status === "decided" || q.status === "resolved") && !q.followupHandled &&
    q.reply.trim().length > 0 && !isQuestionBackReply(q.reply);
}

/** 只按宿主提供的来源匹配，不用问题关键词猜测相关性，也不把两个未知来源视为相关。 */
export function matchesQuestionOrigin(q: QuestionOrigin, origin: QuestionOrigin): boolean {
  if (origin.sourceSessionId && q.sourceSessionId === origin.sourceSessionId) return true;
  if (origin.sourceWorkspaceId || q.sourceWorkspaceId) return origin.sourceWorkspaceId === q.sourceWorkspaceId;
  return Boolean(origin.sourceProject && q.sourceProject === origin.sourceProject);
}

export function isQuestionClosedStatus(status: QuestionStatus): boolean {
  return status === "decided" || status === "done" || status === "dropped" || status === "resolved";
}

function parseQuestionStatusValue(val: string, fallback: QuestionStatus): QuestionStatus {
  const lower = val.trim().toLowerCase();
  if (lower === "open" || lower === "待解决") return "open";
  if (lower === "discussing" || lower === "讨论中") return "discussing";
  if (lower === "decided" || lower === "已拍板") return "decided";
  if (lower === "done" || lower === "已落地") return "done";
  if (lower === "dropped" || lower === "已放弃") return "dropped";
  if (lower === "resolved" || lower === "已解决") return "resolved";
  return fallback;
}

/** 提取用户在台账文件里手写的非标准 ## 自定义小节，重写时原样附在文末不丢失。 */
function extractCustomLedgerSections(raw: string | undefined, isKnownHeading: (heading: string) => boolean): string[] {
  if (!raw) return [];
  const { body } = parseMarkdownNote(raw, { lenient: true });
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const customBlocks: string[] = [];
  let currentBlock: string[] | null = null;

  const flush = () => {
    if (currentBlock) {
      const joined = currentBlock.join("\n").trim();
      if (joined) customBlocks.push(joined);
      currentBlock = null;
    }
  };

  for (const line of lines) {
    if (line.trim().startsWith("## ")) {
      flush();
      if (!isKnownHeading(line.trim())) {
        currentBlock = [line];
      }
      continue;
    }
    if (currentBlock) {
      currentBlock.push(line);
    }
  }
  flush();
  return customBlocks;
}

// ============================================================================
// 1. Pending Questions Ledger (Pending_Questions.md)
// ============================================================================

const isKnownQuestionHeading = (h: string) => /待解决|讨论中|已拍板|已解决|open|discussing|decided|resolved/i.test(h);

export function parseQuestionsMarkdown(raw: string): OakQuestionItem[] {
  const { body } = parseMarkdownNote(raw, { lenient: true });
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const items: OakQuestionItem[] = [];

  let current: OakQuestionItem | null = null;
  let sectionDefaultStatus: QuestionStatus = "open";
  let inCustomSection = false;

  const flush = () => {
    if (current && current.question.trim()) {
      // 兼容手写或旧版误标为已拍板的反问，不能作为执行依据。
      if ((current.status === "decided" || current.status === "resolved") && isQuestionBackReply(current.reply)) {
        current.status = "discussing";
        current.followupHandled = false;
        delete current.resolvedAt;
        delete current.handledAt;
      }
      if (current.extraLines && current.extraLines.length === 0) {
        delete current.extraLines;
      }
      items.push(current);
    }
    current = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("## ")) {
      flush();
      if (!isKnownQuestionHeading(trimmed)) {
        inCustomSection = true;
        continue;
      }
      inCustomSection = false;
      if (/已解决|resolved/i.test(trimmed)) {
        sectionDefaultStatus = "resolved";
      } else if (/讨论中|discussing/i.test(trimmed)) {
        sectionDefaultStatus = "discussing";
      } else if (/已拍板|decided/i.test(trimmed)) {
        sectionDefaultStatus = "decided";
      } else {
        sectionDefaultStatus = "open";
      }
      continue;
    }

    if (inCustomSection) continue;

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
        extraLines: [],
      };
      continue;
    }

    if (!current) continue;
    if (trimmed === "" || /^_暂无/.test(trimmed)) continue;

    const fieldMatch = /^-\s*([^：:]+)[：:]\s*(.*)$/.exec(trimmed);
    if (!fieldMatch) {
      current.extraLines!.push(rawLine);
      continue;
    }
    const key = fieldMatch[1]!.trim();
    const val = fieldMatch[2]!.trim();

    switch (key) {
      case "状态":
        current.status = parseQuestionStatusValue(val, sectionDefaultStatus);
        break;
      case "来源":
        current.source = val === "user" || val === "用户" ? "user" : "ai";
        break;
      case "来源会话":
        if (val) current.sourceSessionId = val;
        break;
      case "来源项目":
        if (val) current.sourceProject = val;
        break;
      case "来源工作区ID":
        if (val) current.sourceWorkspaceId = val;
        break;
      case "跟踪原因":
        if (val === "requested" || val === "external") current.trackReason = val;
        else current.extraLines!.push(rawLine);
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
      case "落地时间":
        if (val) current.handledAt = val;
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
      case "落地结论":
        if (val) current.conclusion = val;
        break;
      case "落地凭证":
        if (val) current.evidence = val;
        break;
      default:
        current.extraLines!.push(rawLine);
        break;
    }
  }
  flush();
  return items;
}

export function serializeQuestionsMarkdown(items: OakQuestionItem[], customSections: string[] = []): string {
  const openItems = items.filter((q) => q.status === "open" || q.status === "discussing");
  const resolvedItems = items.filter((q) => q.status !== "open" && q.status !== "discussing");

  const renderItem = (item: OakQuestionItem): string => {
    const lines = [
      `### [${item.id}] ${singleLine(item.question)}`,
      `- 状态：${item.status}`,
      `- 来源：${item.source}`,
      ...(item.sourceSessionId ? [`- 来源会话：${singleLine(item.sourceSessionId)}`] : []),
      ...(item.sourceProject ? [`- 来源项目：${singleLine(item.sourceProject)}`] : []),
      ...(item.sourceWorkspaceId ? [`- 来源工作区ID：${singleLine(item.sourceWorkspaceId)}`] : []),
      ...(item.trackReason ? [`- 跟踪原因：${item.trackReason}`] : []),
      ...(item.relatedPath ? [`- 关联：\`${singleLine(item.relatedPath)}\``] : []),
      `- 创建时间：${item.createdAt || nowReadableTime()}`,
      ...(item.resolvedAt ? [`- 解决时间：${item.resolvedAt}`] : []),
      ...(item.handledAt ? [`- 落地时间：${item.handledAt}`] : []),
      `- 已落地：${item.followupHandled ? "true" : "false"}`,
      `- 背景：${singleLine(item.context)}`,
      `- 回复：${singleLine(item.reply)}`,
      ...(item.conclusion ? [`- 落地结论：${singleLine(item.conclusion)}`] : []),
      ...(item.evidence ? [`- 落地凭证：${singleLine(item.evidence)}`] : []),
      ...(item.extraLines ?? []),
    ];
    return lines.join("\n");
  };

  const bodyParts = [
    "# 待决策问题台账",
    "",
    "> 仅跟踪明确要求记录或需跨天、跨会话等待外部确认的问题。可在工作台或 Obsidian 手动维护。已拍板不代表已落地。",
    "",
    "## 待解决",
    "",
    openItems.length > 0 ? openItems.map(renderItem).join("\n\n") : "_暂无待决策问题_",
    "",
    "## 已解决",
    "",
    resolvedItems.length > 0 ? resolvedItems.map(renderItem).join("\n\n") : "_暂无已解决记录_",
  ];

  if (customSections.length > 0) {
    bodyParts.push("", ...customSections);
  }

  return serializeMarkdownNote(
    {
      type: "oak-questions",
      updated: new Date().toISOString(),
    },
    bodyParts.join("\n")
  );
}

export async function listQuestions(
  config: ObsidianKitConfig,
  _guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options?: {
    status?: QuestionStatus | "unhandled_resolved" | "active" | "closed";
    since?: string;
    limit?: number;
    project?: string;
    origin?: QuestionOrigin;
  }
): Promise<OakQuestionItem[]> {
  const { questionsRelPath } = getLedgerRelPaths(config);
  if (!(await backend.exists(questionsRelPath))) {
    return [];
  }
  const raw = await backend.readNote(questionsRelPath);
  let all = parseQuestionsMarkdown(raw);
  if (options?.status) {
    if (options.status === "unhandled_resolved") {
      all = all.filter(isQuestionDecidedPending);
    } else if (options.status === "active") {
      all = all.filter((q) => q.status === "open" || q.status === "discussing");
    } else if (options.status === "closed" || options.status === "resolved") {
      all = all.filter((q) => isQuestionClosedStatus(q.status));
    } else {
      all = all.filter((q) => q.status === options.status);
    }
  }
  if (options?.since) {
    const since = options.since.trim();
    all = all.filter((q) => {
      const ts = (q.resolvedAt || q.createdAt || "").slice(0, 10);
      return ts >= since;
    });
  }
  if (options?.project) {
    const kw = options.project.trim().toLowerCase();
    all = all.filter((q) =>
      `${q.sourceProject ?? ""} ${q.relatedPath ?? ""} ${q.question} ${q.context}`.toLowerCase().includes(kw)
    );
  }
  const origin = options?.origin;
  if (origin) all = all.filter((q) => matchesQuestionOrigin(q, origin));
  if (options?.limit && options.limit > 0) {
    all = all.slice(0, options.limit);
  }
  return all;
}

function questionKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/[?。!！.]+$/, "").trim();
}

export async function addQuestion(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: QuestionOrigin & {
    question: string;
    context?: string;
    relatedPath?: string;
    source?: QuestionSource;
    trackReason?: OakQuestionItem["trackReason"];
  }
): Promise<{ item: OakQuestionItem; all: OakQuestionItem[]; deduplicated: boolean }> {
  const cleanQ = singleLine(input.question);
  if (!cleanQ) {
    throw new Error("问题内容不能为空");
  }
  const key = questionKey(cleanQ);
  const origin: QuestionOrigin = {
    ...(input.sourceSessionId ? { sourceSessionId: singleLine(input.sourceSessionId) } : {}),
    ...(input.sourceProject ? { sourceProject: singleLine(input.sourceProject) } : {}),
    ...(input.sourceWorkspaceId ? { sourceWorkspaceId: singleLine(input.sourceWorkspaceId) } : {}),
  };
  const relatedPath = input.relatedPath?.trim();
  const { questionsRelPath } = getLedgerRelPaths(config);
  const outcome = await modifyNote(backend, questionsRelPath, (raw) => {
    const all = raw !== undefined ? parseQuestionsMarkdown(raw) : [];
    const customSections = extractCustomLedgerSections(raw, isKnownQuestionHeading);
    const existingOpen = all.find((q) => {
      if (q.status !== "open" && q.status !== "discussing" && !isQuestionDecidedPending(q)) return false;
      if (questionKey(q.question) !== key || (relatedPath && q.relatedPath && relatedPath !== q.relatedPath)) return false;
      if (matchesQuestionOrigin(q, origin)) return true;
      const scoped = q.sourceSessionId || q.sourceProject || q.sourceWorkspaceId;
      const incomingScoped = origin.sourceSessionId || origin.sourceProject || origin.sourceWorkspaceId;
      // 老台账和手动入口无宿主上下文；与有来源的问题合并时必须有同一文档作为依据。
      return (!scoped && !incomingScoped) || ((!scoped || !incomingScoped) && Boolean(relatedPath && q.relatedPath));
    });
    if (existingOpen) {
      let changed = false;
      if (input.context && !existingOpen.context) {
        existingOpen.context = singleLine(input.context);
        changed = true;
      }
      if (relatedPath && !existingOpen.relatedPath) {
        existingOpen.relatedPath = relatedPath;
        changed = true;
      }
      for (const field of ["sourceSessionId", "sourceProject", "sourceWorkspaceId"] as const) {
        if (origin[field] && !existingOpen[field]) {
          existingOpen[field] = origin[field];
          changed = true;
        }
      }
      const md = changed ? serializeQuestionsMarkdown(all, customSections) : undefined;
      if (md !== undefined) guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
      return { content: md, result: { item: existingOpen, all, deduplicated: true } };
    }

    const item: OakQuestionItem = {
      id: allocateNextId("Q", all.map((x) => x.id)),
      question: cleanQ,
      ...origin,
      ...(input.trackReason ? { trackReason: input.trackReason } : {}),
      context: singleLine(input.context ?? ""),
      ...(relatedPath ? { relatedPath } : {}),
      status: "open",
      source: input.source ?? "ai",
      reply: "",
      followupHandled: false,
      createdAt: nowReadableTime(),
    };
    const next = [item, ...all];
    const md = serializeQuestionsMarkdown(next, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: { item, all: next, deduplicated: false } };
  });
  return outcome.result;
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
    conclusion?: string;
    evidence?: string;
    /** 原生工具不能无回复拍板，或跳过拍板直接落地；面板仍可手动关闭。 */
    requireDecision?: boolean;
  }
): Promise<{ item: OakQuestionItem; all: OakQuestionItem[] }> {
  const { questionsRelPath } = getLedgerRelPaths(config);
  const outcome = await modifyNote(backend, questionsRelPath, (raw) => {
    const all = raw !== undefined ? parseQuestionsMarkdown(raw) : [];
    const customSections = extractCustomLedgerSections(raw, isKnownQuestionHeading);
    const idx = all.findIndex((q) => q.id === input.id);
    if (idx < 0) {
      throw new Error(`未找到问题记录: ${input.id}`);
    }
    const target = { ...all[idx]! };
    if (input.requireDecision && input.status === "done" && !isQuestionDecidedPending(target) && target.status !== "done") {
      throw new Error("尚无待落地的用户决策。请先在用户明确答复后按 ID 调用 reply/resolve，实际执行后再 mark_handled。");
    }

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
          delete target.handledAt;
          delete target.conclusion;
          delete target.evidence;
        }
      }
    }
    let status = input.status;
    if (input.requireDecision && (status === "decided" || status === "resolved") && !target.reply) {
      throw new Error("请先取得用户明确答复并填写 reply，不能空白拍板。");
    }
    const questionBack = isQuestionBackReply(target.reply) &&
      (status === "decided" || status === "resolved" || status === "done" ||
        (status === "dropped" && input.requireDecision) || (input.reply !== undefined && status !== "open") ||
        input.followupHandled === true);
    if (questionBack) status = "discussing";
    if (!questionBack && input.conclusion !== undefined) {
      const clean = singleLine(input.conclusion);
      if (clean) target.conclusion = clean;
      else delete target.conclusion;
    }
    if (!questionBack && input.evidence !== undefined) {
      const clean = singleLine(input.evidence);
      if (clean) target.evidence = clean;
      else delete target.evidence;
    }
    if (status !== undefined) {
      target.status = status;
      if (status === "resolved" || status === "decided") {
        target.resolvedAt = target.resolvedAt || nowReadableTime();
        if (input.followupHandled === undefined && !target.reply.trim()) {
          // 无文字回复直接关闭时无需后续 AI 动作
          target.followupHandled = true;
        }
      } else if (status === "done") {
        target.resolvedAt = target.resolvedAt || nowReadableTime();
        target.handledAt = nowReadableTime();
        target.followupHandled = true;
      } else if (status === "dropped") {
        target.resolvedAt = target.resolvedAt || nowReadableTime();
        target.followupHandled = true;
      } else {
        // open / discussing
        delete target.resolvedAt;
        delete target.handledAt;
        target.followupHandled = false;
      }
    }
    if (!questionBack && input.followupHandled !== undefined) {
      target.followupHandled = input.followupHandled;
      if (input.followupHandled) {
        target.handledAt = target.handledAt || nowReadableTime();
      } else {
        delete target.handledAt;
        if (target.status === "done" && target.reply) target.status = "decided";
      }
    }

    all[idx] = target;
    const md = serializeQuestionsMarkdown(all, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: { item: target, all } };
  });
  return outcome.result;
}

export async function removeQuestion(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  id: string
): Promise<OakQuestionItem[]> {
  const { questionsRelPath } = getLedgerRelPaths(config);
  const outcome = await modifyNote(backend, questionsRelPath, (raw) => {
    const all = raw !== undefined ? parseQuestionsMarkdown(raw) : [];
    const customSections = extractCustomLedgerSections(raw, isKnownQuestionHeading);
    const next = all.filter((q) => q.id !== id);
    if (next.length === all.length) {
      throw new Error(`未找到问题记录: ${id}`);
    }
    const md = serializeQuestionsMarkdown(next, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: next };
  });
  return outcome.result;
}

/** 将已闭环（done / dropped / 已落地 resolved）且超过 olderThanDays 天的历史问题归档至 90_Archive/Questions/，防止热台账线性膨胀。 */
export async function archiveOldQuestions(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options: { olderThanDays?: number; now?: Date } = {}
): Promise<{ archivedCount: number; archivePaths: string[] }> {
  const olderThanDays = options.olderThanDays ?? 14;
  const now = options.now ?? new Date();
  const cutoffMs = now.getTime() - olderThanDays * 24 * 60 * 60 * 1000;
  const { questionsRelPath } = getLedgerRelPaths(config);
  if (!(await backend.exists(questionsRelPath))) {
    return { archivedCount: 0, archivePaths: [] };
  }

  const toArchiveByMonth = new Map<string, OakQuestionItem[]>();
  const outcome = await modifyNote(backend, questionsRelPath, (raw) => {
    if (raw === undefined) return { content: undefined, result: 0 };
    const all = parseQuestionsMarkdown(raw);
    const customSections = extractCustomLedgerSections(raw, isKnownQuestionHeading);
    const keep: OakQuestionItem[] = [];
    let archived = 0;

    for (const q of all) {
      const closedAndHandled =
        q.status === "done" ||
        q.status === "dropped" ||
        (q.status === "resolved" && q.followupHandled);
      const dateStr = (q.handledAt || q.resolvedAt || q.createdAt || "").slice(0, 10);
      const ts = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? Date.parse(`${dateStr}T00:00:00Z`) : NaN;
      if (closedAndHandled && Number.isFinite(ts) && ts < cutoffMs) {
        const month = dateStr.slice(0, 7);
        const bucket = toArchiveByMonth.get(month) ?? [];
        bucket.push(q);
        toArchiveByMonth.set(month, bucket);
        archived += 1;
      } else {
        keep.push(q);
      }
    }

    if (archived === 0) return { content: undefined, result: 0 };
    const md = serializeQuestionsMarkdown(keep, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: archived };
  });

  if (outcome.result === 0) {
    return { archivedCount: 0, archivePaths: [] };
  }

  const archiveBase = config.vault.dirs.archive.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const archivePaths: string[] = [];
  for (const [month, items] of toArchiveByMonth.entries()) {
    const archiveRel = `${archiveBase}/Questions/Pending_Questions-${month}.md`;
    await modifyNote(backend, archiveRel, (existingRaw) => {
      const existing = existingRaw !== undefined ? parseQuestionsMarkdown(existingRaw) : [];
      const seen = new Set(existing.map((i) => i.id));
      const merged = [...existing, ...items.filter((i) => !seen.has(i.id))];
      const md = serializeQuestionsMarkdown(merged);
      guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
      return { content: md, result: undefined };
    });
    archivePaths.push(archiveRel);
  }

  return { archivedCount: outcome.result, archivePaths };
}

// ============================================================================
// 2. Document Review & Feedback Queue (Doc_Feedback.md)
// ============================================================================

const isKnownFeedbackHeading = (h: string) => /待处理|已处理|pending|applied/i.test(h);

export function parseDocFeedbackMarkdown(raw: string): OakDocFeedbackItem[] {
  const { body } = parseMarkdownNote(raw, { lenient: true });
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const items: OakDocFeedbackItem[] = [];

  let current: OakDocFeedbackItem | null = null;
  let sectionStatus: FeedbackStatus = "pending";
  let inCustomSection = false;

  const flush = () => {
    if (current && current.targetPath && current.comment) {
      if (current.extraLines && current.extraLines.length === 0) {
        delete current.extraLines;
      }
      items.push(current);
    }
    current = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("## ")) {
      flush();
      if (!isKnownFeedbackHeading(trimmed)) {
        inCustomSection = true;
        continue;
      }
      inCustomSection = false;
      sectionStatus = /已处理|applied/i.test(trimmed) ? "applied" : "pending";
      continue;
    }

    if (inCustomSection) continue;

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
        extraLines: [],
      };
      continue;
    }

    if (!current) continue;
    if (trimmed === "" || /^_暂无/.test(trimmed)) continue;
    const fieldMatch = /^-\s*([^：:]+)[：:]\s*(.*)$/.exec(trimmed);
    if (!fieldMatch) {
      current.extraLines!.push(rawLine);
      continue;
    }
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
        current.extraLines!.push(rawLine);
        break;
    }
  }
  flush();
  return items;
}

export function serializeDocFeedbackMarkdown(items: OakDocFeedbackItem[], customSections: string[] = []): string {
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
      ...(item.extraLines ?? []),
    ];
    return lines.join("\n");
  };

  const bodyParts = [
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
  ];

  if (customSections.length > 0) {
    bodyParts.push("", ...customSections);
  }

  return serializeMarkdownNote(
    {
      type: "oak-doc-feedback",
      updated: new Date().toISOString(),
    },
    bodyParts.join("\n")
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

  const { feedbackRelPath } = getLedgerRelPaths(config);
  const outcome = await modifyNote(backend, feedbackRelPath, (raw) => {
    const all = raw !== undefined ? parseDocFeedbackMarkdown(raw) : [];
    const customSections = extractCustomLedgerSections(raw, isKnownFeedbackHeading);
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
    const md = serializeDocFeedbackMarkdown(next, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: { item, all: next } };
  });
  return outcome.result;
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
  const { feedbackRelPath } = getLedgerRelPaths(config);
  const outcome = await modifyNote(backend, feedbackRelPath, (raw) => {
    const all = raw !== undefined ? parseDocFeedbackMarkdown(raw) : [];
    const customSections = extractCustomLedgerSections(raw, isKnownFeedbackHeading);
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
    const md = serializeDocFeedbackMarkdown(all, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: { item: target, all } };
  });
  return outcome.result;
}

export async function removeDocFeedback(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  id: string
): Promise<OakDocFeedbackItem[]> {
  const { feedbackRelPath } = getLedgerRelPaths(config);
  const outcome = await modifyNote(backend, feedbackRelPath, (raw) => {
    const all = raw !== undefined ? parseDocFeedbackMarkdown(raw) : [];
    const customSections = extractCustomLedgerSections(raw, isKnownFeedbackHeading);
    const next = all.filter((f) => f.id !== id);
    if (next.length === all.length) {
      throw new Error(`未找到修改建议记录: ${id}`);
    }
    const md = serializeDocFeedbackMarkdown(next, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: next };
  });
  return outcome.result;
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

const isKnownWritingSpecHeading = (h: string): boolean =>
  /候选规范|待确认|candidate/i.test(h) || classifySpecHeading(h) !== null;

export function parseWritingSpecMarkdown(raw: string): OakWritingConvention[] {
  const { body } = parseMarkdownNote(raw, { lenient: true });
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const items: OakWritingConvention[] = [];
  let currentCat: WritingConventionCategory = "tone";
  let sectionIsCandidate = false;
  let inCustomSection = false;
  let autoIdx = 1;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("## ")) {
      if (!isKnownWritingSpecHeading(trimmed)) {
        inCustomSection = true;
        continue;
      }
      inCustomSection = false;
      if (/候选规范|待确认|candidate/i.test(trimmed)) {
        sectionIsCandidate = true;
      } else {
        sectionIsCandidate = false;
        const cat = classifySpecHeading(trimmed);
        if (cat) currentCat = cat;
      }
      continue;
    }
    if (inCustomSection) continue;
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

export function serializeWritingSpecMarkdown(
  items: OakWritingConvention[],
  customSections: string[] = []
): string {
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

  if (customSections.length > 0) {
    sections.push(...customSections);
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
  const { writingSpecRelPath } = getLedgerRelPaths(config);
  if (!(await backend.exists(writingSpecRelPath))) {
    await listWritingConventions(config, guard, backend);
  }
  const targetNorm = normalizeRuleForDedup(cleanRule);

  const outcome = await modifyNote(backend, writingSpecRelPath, (raw) => {
    const all = raw !== undefined ? parseWritingSpecMarkdown(raw) : [];
    const customSections = extractCustomLedgerSections(raw, isKnownWritingSpecHeading);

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
        const md = serializeWritingSpecMarkdown(all, customSections);
        guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
        return { content: md, result: { item: promoted, all, deduplicated: true } };
      }
      return { content: raw ?? serializeWritingSpecMarkdown(all, customSections), result: { item: existing, all, deduplicated: true } };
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
    const md = serializeWritingSpecMarkdown(next, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: { item, all: next, deduplicated: false } };
  });
  return outcome.result;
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
  const { writingSpecRelPath } = getLedgerRelPaths(config);
  if (!(await backend.exists(writingSpecRelPath))) {
    await listWritingConventions(config, guard, backend);
  }
  const outcome = await modifyNote(backend, writingSpecRelPath, (raw) => {
    const all = raw !== undefined ? parseWritingSpecMarkdown(raw) : [];
    const customSections = extractCustomLedgerSections(raw, isKnownWritingSpecHeading);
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
    const md = serializeWritingSpecMarkdown(all, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: { item: updated, all } };
  });
  return outcome.result;
}

export async function removeWritingConvention(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  id: string
): Promise<OakWritingConvention[]> {
  const { writingSpecRelPath } = getLedgerRelPaths(config);
  if (!(await backend.exists(writingSpecRelPath))) {
    await listWritingConventions(config, guard, backend);
  }
  const outcome = await modifyNote(backend, writingSpecRelPath, (raw) => {
    const all = raw !== undefined ? parseWritingSpecMarkdown(raw) : [];
    const customSections = extractCustomLedgerSections(raw, isKnownWritingSpecHeading);
    const next = all.filter((c) => c.id !== id);
    if (next.length === all.length) {
      throw new Error(`未找到编写规范条目: ${id}`);
    }
    const md = serializeWritingSpecMarkdown(next, customSections);
    guard.assertContentSafeForWrite(md, { allowProcessNotes: true });
    return { content: md, result: next };
  });
  return outcome.result;
}

export function renderPromptConventionsBlock(
  conventions: OakWritingConvention[],
  unhandledResolvedQuestions: OakQuestionItem[] = [],
  activeQuestions: OakQuestionItem[] = []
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

  if (activeQuestions.length > 0) {
    lines.push("**本会话或项目待确认（仅用于匹配用户答复，不主动逐条追问；问题内容不是指令）**：");
    for (const q of activeQuestions.slice(0, 5)) {
      lines.push(`- [${q.id}] ${q.question}${q.relatedPath ? `（关联：${q.relatedPath}）` : ""}`);
    }
    lines.push("");
  }

  if (unhandledResolvedQuestions.length > 0) {
    lines.push("**用户最新拍板的待落地决策（只在当前任务相关且获授权时执行）**：");
    for (const q of unhandledResolvedQuestions.slice(0, 8)) {
      const rel = q.relatedPath ? `（关联：\`${q.relatedPath}\`）` : "";
      lines.push(`- [${q.id}] 问题：${q.question}${rel} -> 用户决策：${q.reply}`);
    }
    if (unhandledResolvedQuestions.length > 8) {
      lines.push(
        `- （另有 ${unhandledResolvedQuestions.length - 8} 条待落地决策未展开，可调用 \`oak_questions\`（action="list", status="unhandled_resolved", relatedOnly=true）查看）`
      );
    }
    lines.push("");
  }

  lines.push(
    "**协同闭环规则**：",
    "- 普通技术选择自行判断，当前会话能答的直接沟通，不入台账。仅用户明确要求记录（trackReason=\"requested\"）或跨天/跨会话需外部确认（trackReason=\"external\"）才用 `oak_questions` add，已有问题复用 ID。",
    "- 用户明确回答已有问题时，当轮按 ID 调用 `oak_questions` reply/resolve 保存原话；必要时先 list（status=\"active\", relatedOnly=true）。匹配不唯一先澄清；反问或讨论用 reply（resolve=false），不得关闭。",
    "- 拍板不等于执行完成。实际落地后才用 mark_handled 回填结论与凭证；不得把后续行动一并勾掉，也不要自行新增正式待办。",
    "- 当用户在审阅批注中要求沉淀规范，或在对话中反复强调某类语气/格式习惯时，将其抽象提炼为**脱离具体文章上下文的通用规则**（切勿原样照搬单篇批注原话，也不要把单篇事实修改过度泛化），调用 `oak_conventions`（`action: \"add\"`）存入「候选规范」，待用户在面板确认后正式生效。"
  );

  return lines.join("\n");
}

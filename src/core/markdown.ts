import YAML from "yaml";

export interface ParsedNote {
  frontmatter: Record<string, unknown>;
  body: string;
  /** 仅宽松模式：frontmatter 无法解析时的错误说明（此时 frontmatter 为空对象，正文仍可用） */
  frontmatterError?: string;
}

/** 匹配文件开头的 YAML frontmatter，兼容 CRLF、BOM、末尾无换行的 `---`。 */
const FRONTMATTER_RE = /^(\uFEFF?---[ \t]*\r?\n)(?:([\s\S]*?)\r?\n)?(---[ \t]*(?:\r?\n|$))/;

/**
 * 解析 Markdown 笔记。
 * 默认严格：frontmatter 的 YAML 损坏时抛错（写入类调用据此拒绝覆盖，避免丢数据）。
 * 传 `{ lenient: true }` 时只读类调用可继续使用正文，并通过 `frontmatterError` 感知问题。
 */
export function parseMarkdownNote(raw: string, options?: { lenient?: boolean }): ParsedNote {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) {
    return { frontmatter: {}, body: normalized.replace(/^\uFEFF/, "") };
  }

  const yamlBlock = match[2] ?? "";
  const body = normalized.slice(match[0].length).replace(/^\n+/, "");
  let parsed: unknown;
  try {
    parsed = YAML.parse(yamlBlock);
  } catch (error) {
    if (!options?.lenient) throw error;
    return {
      frontmatter: {},
      body,
      frontmatterError: error instanceof Error ? error.message : String(error),
    };
  }
  const frontmatter =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};

  return { frontmatter, body };
}

export function serializeMarkdownNote(frontmatter: Record<string, unknown>, body: string): string {
  const yamlText = YAML.stringify(frontmatter, { indent: 2 }).trimEnd();
  const cleanBody = body.replace(/\r\n/g, "\n").trim();
  return `---\n${yamlText}\n---\n\n${cleanBody}\n`;
}

/**
 * 只修改指定 frontmatter 字段，其余内容（正文、其他字段的顺序与 YAML 注释、换行风格）原样保留。
 * 值为 undefined 的字段会被忽略；frontmatter 的 YAML 已损坏时抛错，调用方不应继续写入。
 */
export function patchMarkdownFrontmatter(raw: string, patch: Record<string, unknown>): string {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return raw;

  const match = FRONTMATTER_RE.exec(raw);
  if (!match) {
    const yamlText = YAML.stringify(Object.fromEntries(entries), { indent: 2 }).trimEnd();
    const body = raw.replace(/^\uFEFF/, "").replace(/^(\r?\n)+/, "");
    return `---\n${yamlText}\n---\n\n${body}`;
  }

  const parsedDoc = YAML.parseDocument(match[2] ?? "");
  if (parsedDoc.errors.length > 0) {
    throw new Error(`frontmatter YAML 无法解析，已拒绝改写: ${parsedDoc.errors[0]!.message}`);
  }
  let doc: YAML.Document = parsedDoc;
  if (parsedDoc.contents === null) {
    doc = new YAML.Document({});
  } else if (!YAML.isMap(parsedDoc.contents)) {
    throw new Error("frontmatter 不是键值映射，已拒绝改写");
  }
  for (const [key, value] of entries) doc.set(key, value);

  const eol = match[1]!.endsWith("\r\n") ? "\r\n" : "\n";
  const yamlText = doc.toString({ indent: 2 }).trimEnd().replace(/\r?\n/g, eol);
  const closing = match[3]!.endsWith("\n") || match[3]!.endsWith("\r") ? match[3]! : `${match[3]!}${eol}`;
  return `${match[1]!}${yamlText}${eol}${closing}${raw.slice(match[0].length)}`;
}

export function formatLocalDate(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function sanitizeNoteSlug(title: string): string {
  return title
    .trim()
    .replace(/[\\/:*?"<>|#[\]^]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

export function buildCardFileName(
  title: string,
  style: "date-slug" | "title",
  createdDate: string
): string {
  const slug = sanitizeNoteSlug(title);
  if (!slug) {
    throw new Error("卡片标题不能为空或仅包含特殊符号");
  }
  if (style === "title") {
    return `${slug}.md`;
  }
  if (slug.startsWith(`${createdDate}-`)) {
    return `${slug}.md`;
  }
  return `${createdDate}-${slug}.md`;
}

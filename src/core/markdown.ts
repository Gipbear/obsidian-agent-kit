import YAML from "yaml";

export interface ParsedNote {
  frontmatter: Record<string, unknown>;
  body: string;
}

export function parseMarkdownNote(raw: string): ParsedNote {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: {}, body: normalized };
  }

  const closingIndex = normalized.indexOf("\n---\n", 4);
  if (closingIndex === -1) {
    return { frontmatter: {}, body: normalized };
  }

  const yamlBlock = normalized.slice(4, closingIndex);
  const body = normalized.slice(closingIndex + 5).replace(/^\n+/, "");
  const parsed = YAML.parse(yamlBlock);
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

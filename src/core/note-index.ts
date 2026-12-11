import path from "node:path";
import type { ObsidianBackend } from "../backends/index.js";
import { parseMarkdownNote } from "./markdown.js";

export interface IndexedNoteMeta {
  relPosixPath: string;
  stamp: string;
  title: string;
  domain?: string;
  kind?: string;
  tldr?: string;
  tags: string[];
  aliases: string[];
  titleLower: string;
  tldrLower: string;
  tagsLower: string;
  bodyLower: string;
}

/**
 * 按 (Vault, 路径) 缓存每篇笔记的检索字段，修改戳（mtime+大小）不变就不重新读盘、不重新解析 YAML。
 * 搜索、自动双链、查重都读同一份索引，笔记多了也只需要对全库做一遍 stat。
 */
const cache = new Map<string, IndexedNoteMeta>();
const CACHE_LIMIT = 8000;

export function clearNoteIndexCache(): void {
  cache.clear();
}

function asStringList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return items
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

export async function getNoteMeta(
  backend: ObsidianBackend,
  relPosixPath: string
): Promise<IndexedNoteMeta | undefined> {
  const stamp = await backend.stampNote(relPosixPath);
  if (stamp === undefined) return undefined;
  const key = `${backend.vaultRoot}\0${relPosixPath}`;
  const hit = cache.get(key);
  if (hit && hit.stamp === stamp) return hit;

  const raw = await backend.readNote(relPosixPath);
  const { frontmatter, body } = parseMarkdownNote(raw, { lenient: true });
  const h1 = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const title = h1 || path.posix.basename(relPosixPath, ".md");
  const tldr =
    typeof frontmatter.tldr === "string"
      ? frontmatter.tldr
      : typeof frontmatter.focus === "string"
        ? frontmatter.focus
        : undefined;
  const tags = asStringList(frontmatter.tags);
  const meta: IndexedNoteMeta = {
    relPosixPath,
    stamp,
    title,
    ...(typeof frontmatter.domain === "string" ? { domain: frontmatter.domain } : {}),
    ...(typeof frontmatter.kind === "string"
      ? { kind: frontmatter.kind }
      : typeof frontmatter.type === "string"
        ? { kind: frontmatter.type }
        : {}),
    ...(tldr ? { tldr } : {}),
    tags,
    aliases: [...asStringList(frontmatter.aliases), ...asStringList(frontmatter.alias)],
    titleLower: title.toLowerCase(),
    tldrLower: (tldr ?? "").toLowerCase(),
    tagsLower: tags.join(" ").toLowerCase(),
    bodyLower: body.toLowerCase(),
  };
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, meta);
  return meta;
}

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

export interface QueryGroup {
  /** 查询里的一个词：空白分隔的西文词，或一段连续的中日韩文字 */
  term: string;
  /** 中日韩文字段（≥3 字）拆成的 2 字片段，用来容忍“词序不同 / 只命中部分”的情况 */
  bigrams: string[];
}

/** 把查询拆成词组：西文按空白切，连续汉字整段保留并补 2-gram（没有分词器时的轻量替代）。 */
export function buildQueryGroups(query: string): QueryGroup[] {
  const groups: QueryGroup[] = [];
  for (const token of query.trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    // 把 token 切成「连续汉字段」和「其他字符段」
    const parts = token.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+|[^\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g) ?? [];
    for (const part of parts) {
      if (!CJK.test(part)) {
        const clean = part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
        if (clean) groups.push({ term: clean, bigrams: [] });
        continue;
      }
      const bigrams: string[] = [];
      if (part.length >= 3) {
        for (let i = 0; i < part.length - 1; i++) bigrams.push(part.slice(i, i + 2));
      }
      groups.push({ term: part, bigrams });
    }
  }
  return groups;
}

/** 单个词组在某段文本里的命中强度：0 = 未命中，1 = 整词命中，(0,1) = 仅部分 2-gram 命中。 */
export function groupHitRatio(group: QueryGroup, haystackLower: string): number {
  if (haystackLower.includes(group.term)) return 1;
  if (group.bigrams.length === 0) return 0;
  const hits = group.bigrams.filter((gram) => haystackLower.includes(gram)).length;
  const ratio = hits / group.bigrams.length;
  return ratio >= 0.6 ? ratio * 0.5 : 0;
}

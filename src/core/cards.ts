import path from "node:path";
import type { ObsidianKitConfig } from "../config/schema.js";
import type { ObsidianBackend } from "../backends/index.js";
import type { VaultSecurityGuard } from "../security/guard.js";
import {
  buildCardFileName,
  formatLocalDate,
  parseMarkdownNote,
  serializeMarkdownNote,
} from "./markdown.js";
import { COLLABORATION_LEDGER_BASENAMES } from "./collaboration.js";
import { getNoteMeta, buildQueryGroups, groupHitRatio } from "./note-index.js";

export type CardDomain = "dev" | "work";
export type DevCardKind = "troubleshooting" | "pattern" | "mechanism";
export type WorkCardKind = "sop" | "communication" | "retro" | "efficiency";

export interface StructuredCardInput {
  domain: CardDomain;
  kind: DevCardKind | WorkCardKind;
  title: string;
  tldr: string;
  oneLineRule?: string;
  scenario: string;
  solution: string;
  /** 可选：做法背后的原理，会并入「做法 / 要点」 */
  rationale?: string;
  boundaries: string;
  /** 可选：「来源与验证」正文；缺省写“待补充 / 待验证” */
  verification?: string;
  stack?: string[];
  /** 知识来源：会话日期、提交号、文档链接等，写入 frontmatter `source` */
  source?: string;
  /** 把握程度，写入 frontmatter `confidence`；缺省不写 */
  confidence?: "high" | "medium" | "low";
  tags?: string[];
  relatedLinks?: string[];
  created?: string;
  strictStyle?: boolean;
  overwrite?: boolean;
}

export interface RawMarkdownCardInput {
  domain: CardDomain;
  title?: string;
  rawMarkdown: string;
  strictStyle?: boolean;
  overwrite?: boolean;
}

export interface CreatedCardResult {
  absPath: string;
  relPosixPath: string;
  title: string;
  domain: CardDomain;
  kind: string;
  autoDiscoveredLinks: string[];
  styleWarnings: string[];
  /** 同领域里已存在的相似卡片：确属同一知识点时应更新旧卡（oak_note_update），而不是再建一张 */
  similarCards: SimilarCard[];
}

export interface SimilarCard {
  relPosixPath: string;
  title: string;
  tldr?: string;
  score: number;
}

export const CARD_HEADINGS = {
  conclusion: "## 一句话结论",
  scenario: "## 适用场景",
  practice: "## 做法 / 要点",
  boundaries: "## 边界与坑",
  verification: "## 来源与验证",
  related: "## 相关",
} as const;

function hasHeading(body: string, heading: string): boolean {
  const title = heading.replace(/^##\s+/, "");
  const pattern = title
    .split(/\s*\/\s*/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s*/\\s*");
  return new RegExp(`^##\\s+${pattern}\\s*$`, "m").test(body);
}

/** 西文词要求前后不是字母数字（避免 "api" 命中 "capital"）；中文直接按子串匹配。 */
function textContainsTerm(textLower: string, termLower: string): boolean {
  if (!/^[\x00-\x7f]+$/.test(termLower)) return textLower.includes(termLower);
  let from = 0;
  for (;;) {
    const at = textLower.indexOf(termLower, from);
    if (at === -1) return false;
    const before = textLower[at - 1];
    const after = textLower[at + termLower.length];
    if (!(before && /[a-z0-9]/.test(before)) && !(after && /[a-z0-9]/.test(after))) return true;
    from = at + 1;
  }
}

export async function discoverExistingWikiLinks(
  backend: ObsidianBackend,
  textToScan: string,
  excludeTitle: string,
  options?: { excludeDirs?: string[]; limit?: number }
): Promise<string[]> {
  const files = await backend.listMarkdownFiles();
  const lowerScan = textToScan.toLowerCase();
  const excluded = (options?.excludeDirs ?? [])
    .map((dir) => dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase())
    .filter(Boolean);
  const matched: Array<{ linkTarget: string; specificity: number }> = [];

  for (const relFile of files) {
    const fileName = path.posix.basename(relFile.replace(/\\/g, "/"));
    const lowerRel = relFile.toLowerCase();
    if (
      COLLABORATION_LEDGER_BASENAMES.has(fileName) ||
      relFile.startsWith("99_Templates/") ||
      relFile.includes("/templates-legacy/") ||
      excluded.some((dir) => lowerRel === dir || lowerRel.startsWith(`${dir}/`))
    ) {
      continue;
    }
    const baseName = path.basename(relFile, ".md");
    const strippedName = baseName.replace(/^\d{4}-\d{2}-\d{2}-/, "");
    if (baseName === excludeTitle || strippedName === excludeTitle) {
      continue;
    }

    const terms = new Set<string>();
    if (strippedName.length >= 3) {
      terms.add(strippedName);
    }
    try {
      const meta = await getNoteMeta(backend, relFile);
      for (const alias of meta?.aliases ?? []) {
        if (alias.length >= 3) terms.add(alias);
      }
    } catch {
      // Ignore unreadable files during link discovery
    }

    // 命中的词越长越具体：按最长命中词排序，避免只因文件名排在前面就占满名额
    let best = 0;
    for (const term of terms) {
      if (term.length > best && textContainsTerm(lowerScan, term.toLowerCase())) best = term.length;
    }
    if (best > 0) matched.push({ linkTarget: baseName, specificity: best });
  }

  matched.sort((a, b) => b.specificity - a.specificity || a.linkTarget.localeCompare(b.linkTarget));
  return matched.slice(0, options?.limit ?? 5).map((item) => item.linkTarget);
}

export function renderStructuredCardMarkdown(
  input: StructuredCardInput,
  autoLinks: string[]
): { markdown: string; createdDate: string } {
  const createdDate = input.created ?? formatLocalDate();
  const mergedLinks = new Set<string>(
    (input.relatedLinks ?? []).map((l) => (l.startsWith("[[") ? l : `[[${l}]]`))
  );
  for (const autoTarget of autoLinks) {
    mergedLinks.add(`[[${autoTarget}]]`);
  }

  const frontmatter: Record<string, unknown> = {
    created: createdDate,
    domain: input.domain,
    kind: input.kind,
    status: "draft",
    updated: createdDate,
    ...(input.source?.trim() ? { source: input.source.trim() } : {}),
    ...(input.confidence ? { confidence: input.confidence } : {}),
    ...(input.domain === "dev" && input.stack && input.stack.length > 0
      ? { stack: input.stack }
      : {}),
    tags: input.tags && input.tags.length > 0 ? input.tags.slice(0, 5) : [input.domain === "dev" ? "dev-note" : "work-sop"],
    tldr: input.tldr.trim(),
    ai_assisted: true,
  };

  const topLine = input.oneLineRule?.trim() || input.tldr.trim();

  const linksBlock =
    mergedLinks.size > 0
      ? [...mergedLinks].map((link) => `- ${link}`).join("\n")
      : "- 待补充";

  const rationale = input.rationale?.trim();
  const solutionBlock = rationale
    ? `${input.solution.trim()}\n\n**原理**：\n\n${rationale}`
    : input.solution.trim();

  const verification =
    input.verification?.trim() || "- 来源：待补充\n- 验证：待验证";

  const body = [
    `# ${input.title.trim()}`,
    "",
    CARD_HEADINGS.conclusion,
    "",
    topLine,
    "",
    CARD_HEADINGS.scenario,
    "",
    input.scenario.trim(),
    "",
    CARD_HEADINGS.practice,
    "",
    solutionBlock,
    "",
    CARD_HEADINGS.boundaries,
    "",
    input.boundaries.trim(),
    "",
    CARD_HEADINGS.verification,
    "",
    verification,
    "",
    CARD_HEADINGS.related,
    "",
    linksBlock,
  ].join("\n");

  return {
    markdown: serializeMarkdownNote(frontmatter, body),
    createdDate,
  };
}

/** 用标题 + 一句话结论在同领域卡片里找相似项，供创建前提醒“已有类似卡片”。 */
export async function findSimilarCards(
  config: ObsidianKitConfig,
  backend: ObsidianBackend,
  query: { domain: CardDomain; title: string; tldr?: string; excludeRelPath?: string }
): Promise<SimilarCard[]> {
  const groups = buildQueryGroups(`${query.title} ${query.tldr ?? ""}`);
  if (groups.length === 0) return [];
  const dir = (query.domain === "dev" ? config.vault.dirs.devNotes : config.vault.dirs.workSops)
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
  const titleGroups = buildQueryGroups(query.title);
  const out: SimilarCard[] = [];
  for (const rel of await backend.listMarkdownFiles()) {
    const lower = rel.toLowerCase();
    if (!lower.startsWith(`${dir}/`) || rel === query.excludeRelPath) continue;
    let meta;
    try {
      meta = await getNoteMeta(backend, rel);
    } catch {
      continue;
    }
    if (!meta) continue;
    // 标题或结论里同一个词组高强度命中才算“相似”，正文里的零星词不计
    const haystack = `${meta.titleLower}\n${meta.tldrLower}`;
    const strong = titleGroups.filter((group) => groupHitRatio(group, haystack) >= 0.5).length;
    const ratio = titleGroups.length === 0 ? 0 : strong / titleGroups.length;
    if (ratio >= 0.6 || (meta.titleLower.length >= 4 && query.title.toLowerCase().includes(meta.titleLower))) {
      out.push({ relPosixPath: rel, title: meta.title, ...(meta.tldr ? { tldr: meta.tldr } : {}), score: Math.round(ratio * 100) / 100 });
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 3);
}

export async function saveStructuredCard(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: StructuredCardInput
): Promise<CreatedCardResult> {
  const scanText = `${input.title}\n${input.scenario}\n${input.solution}\n${input.rationale ?? ""}`;
  const autoLinks = config.notes.autoLinkExistingNotes
    ? await discoverExistingWikiLinks(backend, scanText, input.title, { excludeDirs: [config.vault.dirs.archive] })
    : [];

  const { markdown, createdDate } = renderStructuredCardMarkdown(input, autoLinks);
  const inspection = guard.assertContentSafeForWrite(markdown, {
    strictStyle: input.strictStyle,
  });

  const targetDir = input.domain === "dev" ? config.vault.dirs.devNotes : config.vault.dirs.workSops;
  const fileName = buildCardFileName(input.title, config.notes.fileNameStyle, createdDate);
  const relPosixPath = `${targetDir.replace(/\/+$/, "")}/${fileName}`;

  if (!input.overwrite && (await backend.exists(relPosixPath))) {
    throw new Error(`目标卡片已存在 (${relPosixPath})，如需覆盖请显式传入 --overwrite`);
  }

  const similarCards = await findSimilarCards(config, backend, {
    domain: input.domain,
    title: input.title,
    tldr: input.tldr,
    excludeRelPath: relPosixPath,
  });
  const written = await backend.writeNote(relPosixPath, markdown);
  return {
    ...written,
    title: input.title,
    domain: input.domain,
    kind: input.kind,
    autoDiscoveredLinks: autoLinks,
    styleWarnings: inspection.matchedForbiddenPhrases,
    similarCards,
  };
}

export async function saveValidatedRawCard(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: RawMarkdownCardInput
): Promise<CreatedCardResult> {
  const { frontmatter, body } = parseMarkdownNote(input.rawMarkdown);
  const missingHeadings = Object.values(CARD_HEADINGS).filter((heading) => !hasHeading(body, heading));
  if (missingHeadings.length > 0) {
    throw new Error(
      `知识卡片结构校验失败：缺少固定二级标题 (${missingHeadings.join(", ")})，严禁自由发挥章节结构`
    );
  }

  const h1Match = body.match(/^#\s+(.+)$/m);
  const inferredTitle = input.title?.trim() || h1Match?.[1]?.trim();
  if (!inferredTitle) {
    throw new Error("无法从 Markdown 中识别一级标题 (# 标题)，请补充标题或传入 --title");
  }

  const createdDate =
    typeof frontmatter.created === "string" && /^\d{4}-\d{2}-\d{2}$/.test(frontmatter.created)
      ? frontmatter.created
      : formatLocalDate();

  const normalizedFrontmatter: Record<string, unknown> = {
    created: createdDate,
    domain: input.domain,
    kind:
      typeof frontmatter.kind === "string" && frontmatter.kind.trim().length > 0
        ? frontmatter.kind
        : input.domain === "dev"
          ? "troubleshooting"
          : "sop",
    status:
      typeof frontmatter.status === "string" && frontmatter.status.trim().length > 0
        ? frontmatter.status
        : "draft",
    ...frontmatter,
    ai_assisted: true,
  };
  normalizedFrontmatter.domain = input.domain;
  if (typeof normalizedFrontmatter.tldr !== "string" || !normalizedFrontmatter.tldr.trim()) {
    throw new Error("知识卡片 Frontmatter 缺少必填的 `tldr`（一句话结论）字段");
  }

  const autoLinks = config.notes.autoLinkExistingNotes
    ? await discoverExistingWikiLinks(backend, body, inferredTitle, { excludeDirs: [config.vault.dirs.archive] })
    : [];

  let updatedBody = body;
  const freshLinks = autoLinks.filter((target) => !body.includes(`[[${target}`));
  if (freshLinks.length > 0) {
    updatedBody = `${body.trimEnd()}\n${freshLinks.map((t) => `- [[${t}]]`).join("\n")}\n`;
  }

  const finalMarkdown = serializeMarkdownNote(normalizedFrontmatter, updatedBody);
  const inspection = guard.assertContentSafeForWrite(finalMarkdown, {
    strictStyle: input.strictStyle,
  });

  const targetDir = input.domain === "dev" ? config.vault.dirs.devNotes : config.vault.dirs.workSops;
  const fileName = buildCardFileName(inferredTitle, config.notes.fileNameStyle, createdDate);
  const relPosixPath = `${targetDir.replace(/\/+$/, "")}/${fileName}`;

  if (!input.overwrite && (await backend.exists(relPosixPath))) {
    throw new Error(`目标卡片已存在 (${relPosixPath})，如需覆盖请显式传入 --overwrite`);
  }

  const similarCards = await findSimilarCards(config, backend, {
    domain: input.domain,
    title: inferredTitle,
    tldr: String(normalizedFrontmatter.tldr),
    excludeRelPath: relPosixPath,
  });
  const written = await backend.writeNote(relPosixPath, finalMarkdown);
  return {
    ...written,
    title: inferredTitle,
    domain: input.domain,
    kind: String(normalizedFrontmatter.kind),
    autoDiscoveredLinks: freshLinks,
    styleWarnings: inspection.matchedForbiddenPhrases,
    similarCards,
  };
}

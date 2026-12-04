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
  rationale: string;
  boundaries: string;
  stack?: string[];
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
}

const REQUIRED_DEV_HEADINGS = [
  "## 1.",
  "## 2.",
  "## 3.",
  "## 4.",
  "## 5.",
];

export async function discoverExistingWikiLinks(
  backend: ObsidianBackend,
  textToScan: string,
  excludeTitle: string
): Promise<string[]> {
  const files = await backend.listMarkdownFiles();
  const candidates: Array<{ linkTarget: string; matchTerms: string[] }> = [];

  for (const relFile of files) {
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
      const raw = await backend.readNote(relFile);
      const { frontmatter } = parseMarkdownNote(raw);
      const aliases = frontmatter.aliases;
      if (Array.isArray(aliases)) {
        for (const alias of aliases) {
          if (typeof alias === "string" && alias.trim().length >= 3) {
            terms.add(alias.trim());
          }
        }
      }
    } catch {
      // Ignore unreadable files during link discovery
    }

    if (terms.size > 0) {
      candidates.push({ linkTarget: baseName, matchTerms: [...terms] });
    }
  }

  const matchedTargets: string[] = [];
  const lowerScan = textToScan.toLowerCase();
  for (const candidate of candidates) {
    if (candidate.matchTerms.some((term) => lowerScan.includes(term.toLowerCase()))) {
      matchedTargets.push(candidate.linkTarget);
    }
    if (matchedTargets.length >= 5) {
      break;
    }
  }
  return matchedTargets;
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
    ...(input.domain === "dev" && input.stack && input.stack.length > 0
      ? { stack: input.stack }
      : {}),
    tags: input.tags && input.tags.length > 0 ? input.tags.slice(0, 5) : [input.domain === "dev" ? "dev-note" : "work-sop"],
    tldr: input.tldr.trim(),
    ai_assisted: true,
  };

  const calloutLabel = input.domain === "dev" ? "一句话人话结论" : "一句话实战口诀";
  const topCallout = input.oneLineRule?.trim() || input.tldr.trim();

  const s1Title =
    input.domain === "dev"
      ? "## 1. 什么时候会用到 / 撞见它？"
      : "## 1. 适用局面（什么时候掏出这招？）";
  const s2Title =
    input.domain === "dev"
      ? "## 2. 直接抄的解法（最小可用代码）"
      : "## 2. 实操打法（照着抄的步骤 / 现成话术清单）";
  const s3Title =
    input.domain === "dev"
      ? "## 3. 为什么会这样？（大白话底层逻辑）"
      : "## 3. 为什么这招管用？（点破本质）";
  const s4Title =
    input.domain === "dev"
      ? "## 4. 边界与踩坑红线"
      : "## 4. 翻车红线（什么时候别硬套？）";

  const linksBlock =
    mergedLinks.size > 0
      ? [...mergedLinks].map((link) => `- ${link}`).join("\n")
      : "- 待补充关联卡片";

  const body = [
    `# ${input.title.trim()}`,
    "",
    `> [!abstract] ${calloutLabel}`,
    `> ${topCallout.replace(/\n/g, "\n> ")}`,
    "",
    s1Title,
    "",
    input.scenario.trim(),
    "",
    s2Title,
    "",
    input.solution.trim(),
    "",
    s3Title,
    "",
    input.rationale.trim(),
    "",
    s4Title,
    "",
    input.boundaries.trim(),
    "",
    "## 5. 关联卡片",
    "",
    linksBlock,
  ].join("\n");

  return {
    markdown: serializeMarkdownNote(frontmatter, body),
    createdDate,
  };
}

export async function saveStructuredCard(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: StructuredCardInput
): Promise<CreatedCardResult> {
  const scanText = `${input.title}\n${input.scenario}\n${input.solution}\n${input.rationale}`;
  const autoLinks = config.notes.autoLinkExistingNotes
    ? await discoverExistingWikiLinks(backend, scanText, input.title)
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

  const written = await backend.writeNote(relPosixPath, markdown);
  return {
    ...written,
    title: input.title,
    domain: input.domain,
    kind: input.kind,
    autoDiscoveredLinks: autoLinks,
    styleWarnings: inspection.matchedForbiddenPhrases,
  };
}

export async function saveValidatedRawCard(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  input: RawMarkdownCardInput
): Promise<CreatedCardResult> {
  const { frontmatter, body } = parseMarkdownNote(input.rawMarkdown);
  const missingHeadings = REQUIRED_DEV_HEADINGS.filter((prefix) => !body.includes(prefix));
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
    ...frontmatter,
    ai_assisted: true,
  };
  normalizedFrontmatter.domain = input.domain;
  if (typeof normalizedFrontmatter.tldr !== "string" || !normalizedFrontmatter.tldr.trim()) {
    throw new Error("知识卡片 Frontmatter 缺少必填的 `tldr`（一句话人话结论）字段");
  }

  const autoLinks = config.notes.autoLinkExistingNotes
    ? await discoverExistingWikiLinks(backend, body, inferredTitle)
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

  const written = await backend.writeNote(relPosixPath, finalMarkdown);
  return {
    ...written,
    title: inferredTitle,
    domain: input.domain,
    kind: String(normalizedFrontmatter.kind),
    autoDiscoveredLinks: freshLinks,
    styleWarnings: inspection.matchedForbiddenPhrases,
  };
}

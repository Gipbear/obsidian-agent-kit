import fs from "node:fs";
import path from "node:path";
import type { ObsidianKitConfig } from "../config/schema.js";
import type { ObsidianBackend } from "../backends/index.js";
import type { VaultSecurityGuard } from "../security/guard.js";
import { parseMarkdownNote } from "./markdown.js";

export interface VaultSearchHit {
  relPosixPath: string;
  title: string;
  domain?: string;
  kind?: string;
  tldr?: string;
  score: number;
}

export async function searchVaultNotes(
  backend: ObsidianBackend,
  query: string,
  options?: { domain?: string; limit?: number }
): Promise<VaultSearchHit[]> {
  const q = query.trim().toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  const files = await backend.listMarkdownFiles();
  const hits: VaultSearchHit[] = [];

  for (const relPosixPath of files) {
    let raw: string;
    try {
      raw = await backend.readNote(relPosixPath);
    } catch {
      continue;
    }

    const { frontmatter, body } = parseMarkdownNote(raw);
    if (options?.domain && frontmatter.domain !== options.domain) {
      continue;
    }

    const h1 = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
    const title = h1 || path.basename(relPosixPath, ".md");
    const tldr = typeof frontmatter.tldr === "string" ? frontmatter.tldr : typeof frontmatter.focus === "string" ? frontmatter.focus : undefined;
    const tagsStr = Array.isArray(frontmatter.tags) ? frontmatter.tags.join(" ") : "";

    let score = 0;
    if (terms.length === 0) {
      score = 1;
    } else {
      const titleLower = title.toLowerCase();
      const tldrLower = (tldr ?? "").toLowerCase();
      const tagsLower = tagsStr.toLowerCase();
      const bodyLower = body.toLowerCase();

      for (const term of terms) {
        if (titleLower.includes(term)) score += 10;
        if (tagsLower.includes(term)) score += 6;
        if (tldrLower.includes(term)) score += 5;
        if (bodyLower.includes(term)) score += 2;
      }
    }

    if (score > 0) {
      hits.push({
        relPosixPath,
        title,
        domain: typeof frontmatter.domain === "string" ? frontmatter.domain : undefined,
        kind: typeof frontmatter.kind === "string" ? frontmatter.kind : typeof frontmatter.type === "string" ? frontmatter.type : undefined,
        tldr,
        score,
      });
    }
  }

  hits.sort((a, b) => b.score - a.score || a.relPosixPath.localeCompare(b.relPosixPath));
  return hits.slice(0, options?.limit ?? 10);
}

const WORK_OS_BASE_YAML = `views:
  - type: table
    name: 全库经验卡片速查 (技术 + 职场)
    filters:
      and:
        - 'domain != ""'
    order:
      - file.name
      - domain
      - kind
      - tldr
      - created
  - type: kanban
    name: 经验分类看板
    filters:
      and:
        - 'domain != ""'
    groupBy: kind
    order:
      - file.name
      - domain
      - tldr
  - type: table
    name: 每日工作日记时间线
    filters:
      and:
        - 'type == "daily-log"'
    order:
      - file.name
      - focus
      - highlight
      - date
  - type: table
    name: 述职高光台账 (Brag Doc)
    filters:
      and:
        - 'type == "daily-log"'
        - 'highlight == true'
    order:
      - file.name
      - focus
      - date
`;

const VAULT_GITIGNORE = `.obsidian/workspace.json
.obsidian/workspace-mobile.json
.obsidian/cache
.smart-env/
.smtcmp_vector_db*
.copilot-index/
.obsidian/plugins/obsidian-local-rest-api/data.json
.obsidian/plugins/copilot/data.json
.obsidian/plugins/obsidian-yolo/data.json
.obsidian/plugins/remotely-save/data.json
.DS_Store
Thumbs.db
`;

export function scaffoldVaultDirectories(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  options?: { force?: boolean }
): { createdDirs: string[]; writtenFiles: string[] } {
  fs.mkdirSync(guard.vaultRoot, { recursive: true });
  const createdDirs: string[] = [];
  const writtenFiles: string[] = [];

  for (const relDir of Object.values(config.vault.dirs)) {
    const absDir = path.resolve(guard.vaultRoot, relDir);
    if (!fs.existsSync(absDir)) {
      fs.mkdirSync(absDir, { recursive: true });
      createdDirs.push(relDir);
    }
  }

  const baseFile = path.join(guard.vaultRoot, "WorkOS.base");
  if (options?.force || !fs.existsSync(baseFile)) {
    fs.writeFileSync(baseFile, WORK_OS_BASE_YAML, "utf8");
    writtenFiles.push("WorkOS.base");
  }

  const gitignoreFile = path.join(guard.vaultRoot, ".gitignore");
  if (options?.force || !fs.existsSync(gitignoreFile)) {
    fs.writeFileSync(gitignoreFile, VAULT_GITIGNORE, "utf8");
    writtenFiles.push(".gitignore");
  }

  return { createdDirs, writtenFiles };
}

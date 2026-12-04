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

const VAULT_AGENTS_MD = `# Vault 架构与 AI 协作宪章 (AGENTS.md)

本知识库遵循 **File over App** 与 **人机边界清晰** 原则。所有接入本目录的 AI 智能体（DSH、OpenCode、Cursor、Claude Code 等）必须遵守以下规范。

## 1. 目录职责与读写权限契约

- \`00_Inbox/\`：临时收集箱与未分类速记。【允许读取与归档移动】
- \`10_Sources/\`：外部原始资料（网页剪藏、论文解析、会议逐字稿）。【绝对只读】
- \`20_Permanent/\`：本人亲手撰写的永久卡片与核心洞见。【受保护只读区】严禁静默改写正文。
- \`30_Projects/\`：活跃项目主页、架构决策记录（ADR）与任务追踪。【受控读写】
- \`40_AI_Drafts/Dev/\` 与 \`40_AI_Drafts/Work/\`：AI 生成的技术卡片与工作 SOP 卡。【唯一默认新建卡片区】
- \`50_Daily/\`：每日工作日记（\`YYYY-MM-DD.md\`）。【增量合并区】严禁暴力覆盖早间记录。
- \`90_Archive/\`：历史归档区。【禁止物理删除】

## 2. 确定性落盘约定

- 优先调用 \`obsidian-agent-kit\`（\`oak\` CLI 或 \`oak_*\` 原生工具）创建卡片与追加日记，确保 5 段式结构校验、脱敏审查与 \`[[WikiLinks]]\` 双链自动关联生效。
- 严禁访问 \`Private/\`、\`Finance/\`、\`Secrets/\` 等隐私目录。
`;

const DEV_TEMPLATE_MD = `---
created: "{{date:YYYY-MM-DD}}"
domain: dev
kind: troubleshooting
stack:
  - 待填技术栈
tags:
  - dev-note
tldr: 一句话人话结论（不超过 45 字，供 WorkOS.base 表格直接预览）
ai_assisted: false
---

# {{title}}

> [!abstract] 一句话人话结论
> 遇到 **【具体场景或报错】** 时，别 **【踩坑做法】**，直接 **【正确做法】**；因为 **【一句大白话本质原因】**。

## 1. 什么时候会用到 / 撞见它？

- **触发场景**：
- **典型症状 / 报错**：

## 2. 直接抄的解法（最小可用代码）

\`\`\`python
# [反例 - 踩坑写法]

# [正例 - 推荐写法]
\`\`\`

## 3. 为什么会这样？（大白话底层逻辑）

1. **直觉误区**：
2. **底层真相**：

## 4. 边界与踩坑红线

- **适用前提**：
- **什么时候别这么干**：

## 5. 关联卡片

- [[待关联核心概念]]
`;

const WORK_TEMPLATE_MD = `---
created: "{{date:YYYY-MM-DD}}"
domain: work
kind: sop
tags:
  - work-sop
tldr: 一句话实战口诀（不超过 45 字，供 WorkOS.base 表格预览）
ai_assisted: false
---

# {{title}}

> [!abstract] 一句话实战口诀
> 碰到 **【什么具体工作局面】** 时，千万别 **【本能踩坑做法】**，直接 **【最管用的核心动作】**。

## 1. 适用局面（什么时候掏出这招？）

- **典型场景**：
- **危险信号**：

## 2. 实操打法（照着抄的步骤 / 现成话术清单）

1. **第一步**：
2. **第二步**：
3. **现成话术 / 检查清单**：
   > 「……」

## 3. 为什么这招管用？（点破本质）

- **以前为什么翻车**：
- **这招解决了什么**：

## 4. 翻车红线（什么时候别硬套？）

- 

## 5. 关联卡片

- [[相关项目或流程卡片]]
`;

const DAILY_TEMPLATE_MD = `---
date: "{{date:YYYY-MM-DD}}"
type: daily-log
focus: 今日核心主线（25字以内）
highlight: false
tags:
  - daily
---

# {{date:YYYY-MM-DD}} 工作日记

## 1. 今日实打实推进（结果与量化事实）

- 

## 2. 卡点与明日接力（明早打开直接干）

- [ ] 

## 3. 今日踩坑与经验苗头（知识复利池）

- 

## 4. 关键拍板与随手备忘（防扯皮留痕）

- 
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

  const seedFiles: Array<{ relPath: string; content: string }> = [
    { relPath: "WorkOS.base", content: WORK_OS_BASE_YAML },
    { relPath: ".gitignore", content: VAULT_GITIGNORE },
    { relPath: "AGENTS.md", content: VAULT_AGENTS_MD },
    { relPath: `${config.vault.dirs.templates}/dev-knowledge-card.md`, content: DEV_TEMPLATE_MD },
    { relPath: `${config.vault.dirs.templates}/work-sop-card.md`, content: WORK_TEMPLATE_MD },
    { relPath: `${config.vault.dirs.templates}/daily-work-log.md`, content: DAILY_TEMPLATE_MD },
  ];

  for (const item of seedFiles) {
    const absTarget = path.resolve(guard.vaultRoot, item.relPath);
    fs.mkdirSync(path.dirname(absTarget), { recursive: true });
    if (options?.force || !fs.existsSync(absTarget)) {
      fs.writeFileSync(absTarget, item.content, "utf8");
      writtenFiles.push(item.relPath.replace(/\\/g, "/"));
    }
  }

  return { createdDirs, writtenFiles };
}

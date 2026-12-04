import fs from "node:fs";
import path from "node:path";
import type { ObsidianKitConfig } from "../config/schema.js";
import {
  discoverSystemObsidianVaults,
  getDefaultGlobalConfigPath,
  loadConfig,
  resolveConfigCandidates,
  selectAutoDiscoveredVault,
  writeConfigFile,
  type LoadedConfigResult,
} from "../config/loader.js";
import type { ObsidianBackend } from "../backends/index.js";
import { VaultSecurityGuard } from "../security/guard.js";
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

## 2. 确定性落盘与写作铁律

- 优先调用 \`obsidian-agent-kit\`（\`oak\` CLI 或 \`oak_*\` 原生工具）创建卡片与追加日记，确保 5 段式结构校验、脱敏审查与 \`[[WikiLinks]]\` 双链自动关联生效。
- 严禁访问 \`Private/\`、\`Finance/\`、\`Secrets/\` 等隐私目录。
- **终态直述原则（禁带试错历史包袱与防御性描述）**：
  - 撰写技术卡片、SOP 或项目方案文档时，**只直接陈述最终敲定落地的方案本身**。当天讨论中途被否决的初版想法、临时写错又当场修掉的细节，严禁写进文档，更不要把“一开始没想周全、中途换了个方法”包装成“相比之前方案一改进/升级为方案二”。
  - 若被弃方案确实具有普适避坑价值，最多保留客观静态的「方案选型对比」，绝不写时间线流水账或免责式补丁说明（如“注意这里已不再采用…”、“为防止再次出现此前的…”）。
  - 当日试错与方案转向如值得留痕，仅在 \`50_Daily/\` 工作日记的「今日踩坑与方案转向」板块用一句话简记取舍结果。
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

## 1. 今日待办与遗留接力（早上打开直接增删调整）

- [ ] 

## 2. 今日实打实推进（结果与量化事实）

- 

## 3. 今日踩坑与方案转向（过程留痕）

- 

## 4. 关键拍板与随手备忘（防扯皮留痕）

- 
`;

export interface ScaffoldVaultResult {
  createdDirs: string[];
  writtenFiles: string[];
  configuredObsidianFiles: string[];
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function configureObsidianVaultSettings(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  options?: { force?: boolean }
): string[] {
  const obsidianDir = path.join(guard.vaultRoot, ".obsidian");
  fs.mkdirSync(obsidianDir, { recursive: true });

  const configuredFiles: string[] = [];
  const dailyFolder = config.vault.dirs.dailyLogs.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const templatesFolder = config.vault.dirs.templates.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const dailyTemplateRel = `${templatesFolder}/daily-work-log`;

  // 1. Align .obsidian/daily-notes.json (non-destructive merge)
  const dailyNotesPath = path.join(obsidianDir, "daily-notes.json");
  const existingDaily = readJsonObjectSafe(dailyNotesPath);
  if (existingDaily !== null || !fs.existsSync(dailyNotesPath)) {
    const base = existingDaily ?? {};
    const nextDaily: Record<string, unknown> = { ...base };
    let changed = !fs.existsSync(dailyNotesPath);

    if (options?.force || !nextDaily.folder) {
      if (nextDaily.folder !== dailyFolder) {
        nextDaily.folder = dailyFolder;
        changed = true;
      }
    }
    if (options?.force || !nextDaily.format) {
      if (nextDaily.format !== "YYYY-MM-DD") {
        nextDaily.format = "YYYY-MM-DD";
        changed = true;
      }
    }
    if (options?.force || !nextDaily.template) {
      if (nextDaily.template !== dailyTemplateRel) {
        nextDaily.template = dailyTemplateRel;
        changed = true;
      }
    }

    if (changed) {
      fs.writeFileSync(dailyNotesPath, `${JSON.stringify(nextDaily, null, 2)}\n`, "utf8");
      configuredFiles.push(".obsidian/daily-notes.json");
    }
  }

  // 2. Align .obsidian/templates.json (non-destructive merge)
  const templatesCfgPath = path.join(obsidianDir, "templates.json");
  const existingTemplates = readJsonObjectSafe(templatesCfgPath);
  if (existingTemplates !== null || !fs.existsSync(templatesCfgPath)) {
    const base = existingTemplates ?? {};
    const nextTemplates: Record<string, unknown> = { ...base };
    let changed = !fs.existsSync(templatesCfgPath);

    if (options?.force || !nextTemplates.folder) {
      if (nextTemplates.folder !== templatesFolder) {
        nextTemplates.folder = templatesFolder;
        changed = true;
      }
    }
    if (!nextTemplates.dateFormat) {
      nextTemplates.dateFormat = "YYYY-MM-DD";
      changed = true;
    }
    if (!nextTemplates.timeFormat) {
      nextTemplates.timeFormat = "HH:mm";
      changed = true;
    }

    if (changed) {
      fs.writeFileSync(templatesCfgPath, `${JSON.stringify(nextTemplates, null, 2)}\n`, "utf8");
      configuredFiles.push(".obsidian/templates.json");
    }
  }

  // 3. Ensure essential core plugins (daily-notes, templates, bases, properties) are enabled if core-plugins.json exists
  const corePluginsPath = path.join(obsidianDir, "core-plugins.json");
  if (fs.existsSync(corePluginsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(corePluginsPath, "utf8"));
      const requiredPlugins = ["daily-notes", "templates", "bases", "properties"];
      let changed = false;

      if (Array.isArray(parsed)) {
        for (const pluginId of requiredPlugins) {
          if (!parsed.includes(pluginId)) {
            parsed.push(pluginId);
            changed = true;
          }
        }
        if (changed) {
          fs.writeFileSync(corePluginsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
          configuredFiles.push(".obsidian/core-plugins.json");
        }
      } else if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        for (const pluginId of requiredPlugins) {
          if (record[pluginId] !== true) {
            record[pluginId] = true;
            changed = true;
          }
        }
        if (changed) {
          fs.writeFileSync(corePluginsPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
          configuredFiles.push(".obsidian/core-plugins.json");
        }
      }
    } catch {
      // Leave user's core-plugins.json untouched if unparsable
    }
  }

  // 4. Enable automatic WikiLink updates on rename in .obsidian/app.json unless user explicitly set it
  const appJsonPath = path.join(obsidianDir, "app.json");
  const existingApp = readJsonObjectSafe(appJsonPath);
  if (existingApp !== null || !fs.existsSync(appJsonPath)) {
    const base = existingApp ?? {};
    if (base.alwaysUpdateLinks === undefined) {
      const nextApp = { ...base, alwaysUpdateLinks: true };
      fs.writeFileSync(appJsonPath, `${JSON.stringify(nextApp, null, 2)}\n`, "utf8");
      configuredFiles.push(".obsidian/app.json");
    }
  }

  return configuredFiles;
}

export function scaffoldVaultDirectories(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  options?: { force?: boolean; configureObsidian?: boolean }
): ScaffoldVaultResult {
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

  const configuredObsidianFiles =
    options?.configureObsidian === false
      ? []
      : configureObsidianVaultSettings(config, guard, { force: options?.force });

  return { createdDirs, writtenFiles, configuredObsidianFiles };
}

export interface BootstrapConfigResult extends LoadedConfigResult {
  autoInitialized: boolean;
  scaffolded?: ScaffoldVaultResult;
}

export function loadOrBootstrapConfig(explicitPath?: string, cwd = process.cwd()): BootstrapConfigResult {
  const candidates = resolveConfigCandidates(explicitPath, cwd);
  const existing = candidates.find((c) => fs.existsSync(c));
  if (existing || explicitPath) {
    const loaded = loadConfig(explicitPath, cwd);
    return { ...loaded, autoInitialized: false };
  }

  const discovered = discoverSystemObsidianVaults();
  const pick = selectAutoDiscoveredVault(discovered);
  if (!pick.selected) {
    // Delegate to loadConfig() to throw the rich diagnostic listing discovered vaults
    const loaded = loadConfig(undefined, cwd);
    return { ...loaded, autoInitialized: false };
  }

  const targetConfigPath = getDefaultGlobalConfigPath();
  const written = writeConfigFile(targetConfigPath, {
    vault: { path: pick.selected.path },
  });
  const guard = new VaultSecurityGuard(written.config);
  const scaffolded = scaffoldVaultDirectories(written.config, guard, { force: false });

  return {
    ...written,
    autoInitialized: true,
    scaffolded,
  };
}

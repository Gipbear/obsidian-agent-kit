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
import { buildDefaultWritingSpecMarkdown, getLedgerRelPaths } from "./collaboration.js";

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

- 优先调用 \`obsidian-agent-kit\`（\`oak\` CLI 或 \`oak_*\` 原生工具）创建卡片与追加日记，确保固定 6 节结构校验、脱敏审查与 \`[[WikiLinks]]\` 双链自动关联生效。
- 严禁访问 \`Private/\`、\`Finance/\`、\`Secrets/\` 等隐私目录。
- **终态直述原则（禁带试错历史包袱与防御性描述）**：
  - 撰写技术卡片、SOP 或项目方案文档时，**只直接陈述最终敲定落地的方案本身**。当天讨论中途被否决的初版想法、临时写错又当场修掉的细节，严禁写进文档，更不要把“一开始没想周全、中途换了个方法”包装成“相比之前方案一改进/升级为方案二”。
  - 若被弃方案确实具有普适避坑价值，最多保留客观静态的「方案选型对比」，绝不写时间线流水账或免责式补丁说明（如“注意这里已不再采用…”、“为防止再次出现此前的…”）。
  - 当日试错与方案转向如值得留痕，仅在 \`50_Daily/\` 工作日记的「踩坑与转向」板块用一句话简记取舍结果。
`;

const CARD_TEMPLATE_MD = `---
created: "{{date:YYYY-MM-DD}}"
domain: dev # dev(开发技术) | work(日常工作)
kind: troubleshooting # dev: troubleshooting | pattern | mechanism；work: sop | communication | retro | efficiency
stack: [] # 仅 dev 填写
tags:
  - knowledge-card
tldr: 一句话结论（45 字以内，会显示在 WorkOS.base 表格里）
ai_assisted: false
---

# {{title}}

## 一句话结论

## 适用场景

## 做法 / 要点

## 边界与坑

## 来源与验证

- 来源：
- 验证：

## 相关

- 来源文档：
- 相关项目：
`;

const TECH_DOC_TEMPLATE_MD = `# {{title}}

> 一句话说明这篇文档解决什么问题、结论是什么。

## 1. 背景与目标

## 2. 方案 / 步骤

## 3. 验证结果

## 4. 边界与风险

## 5. 相关

- 日记：
- 项目：
`;

const KNOWLEDGE_DOC_TEMPLATE_MD = `# {{title}}

## 0. 这份文档是干什么的

（2-4 句：解决什么问题、谁该读、什么时候读、不覆盖什么。）

## 1. 简要说明

（5-8 行：核心结论/一页速览。先给判断，再给理由。）

## 2. 人类阅读

（≤40 行：表格或短句，只放根因、决策、判据；细节下沉到 Agent 阅读。）

## 3. Agent 阅读

### 3.1 检索锚点

（关键词 / 文件名 / 配置键 / 错误码，用 / 分隔。）

### 3.2 事实条目

- **A-01 结论**：一句话可执行/可判断的事实。
  - 证据：路径:行号 或会话日期+时间点。
  - 边界：适用条件、反例、时效性。
  - 置信度：高 / 中 / 低（低必须写待验证点）。

### 3.3 决策规则

- 若 <条件> → <动作>；验证：<命令或判据>。

### 3.4 禁止与易错

- （明确写出"这么做会错"的路径。）

### 3.5 待验证

- （未验证项 + 验证方法。）

### 3.6 相关

- 相关文档：（相对路径，如 任务执行与自动化经验.md）
`;

const DAILY_TEMPLATE_MD = `---
date: "{{date:YYYY-MM-DD}}"
type: daily-log
focus: 今日核心主线（25 字以内）
highlight: false
tags:
  - daily
---

# {{date:YYYY-MM-DD}} 工作日记

## 今日目标

- 

## 今日待办

- [ ] 

## 今日进展

- 

## 踩坑与转向

- 

## 决策与备忘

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
  options?: { force?: boolean; configureObsidian?: boolean; refreshTemplates?: boolean }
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
    { relPath: `${config.vault.dirs.templates}/knowledge-card.md`, content: CARD_TEMPLATE_MD },
    { relPath: `${config.vault.dirs.templates}/tech-doc.md`, content: TECH_DOC_TEMPLATE_MD },
    { relPath: `${config.vault.dirs.templates}/knowledge-doc.md`, content: KNOWLEDGE_DOC_TEMPLATE_MD },
    { relPath: `${config.vault.dirs.templates}/daily-work-log.md`, content: DAILY_TEMPLATE_MD },
  ];

  for (const item of seedFiles) {
    const absTarget = path.resolve(guard.vaultRoot, item.relPath);
    fs.mkdirSync(path.dirname(absTarget), { recursive: true });
    const isTemplateFile = item.relPath.startsWith(`${config.vault.dirs.templates}/`);
    const shouldOverwrite = options?.force || (options?.refreshTemplates === true && isTemplateFile);
    if (shouldOverwrite || !fs.existsSync(absTarget)) {
      fs.writeFileSync(absTarget, item.content, "utf8");
      writtenFiles.push(item.relPath.replace(/\\/g, "/"));
    }
  }

  // 用户长期积累的《文档编写规范》只在缺失时初始化，避免 force 重置冲掉已有规范
  const { writingSpecRelPath } = getLedgerRelPaths(config);
  const absWritingSpec = path.resolve(guard.vaultRoot, writingSpecRelPath);
  if (!fs.existsSync(absWritingSpec)) {
    fs.mkdirSync(path.dirname(absWritingSpec), { recursive: true });
    fs.writeFileSync(absWritingSpec, buildDefaultWritingSpecMarkdown(), "utf8");
    writtenFiles.push(writingSpecRelPath);
  }

  if (options?.refreshTemplates) {
    // 旧版本拆成两套卡片模板，现已合并为 knowledge-card.md；把旧文件归档而不是删除
    for (const legacyName of ["dev-knowledge-card.md", "work-sop-card.md"]) {
      const legacyRel = `${config.vault.dirs.templates}/${legacyName}`;
      const legacyAbs = path.resolve(guard.vaultRoot, legacyRel);
      if (!fs.existsSync(legacyAbs)) continue;
      const archiveRel = `${config.vault.dirs.archive}/templates-legacy`;
      const archiveDir = path.resolve(guard.vaultRoot, archiveRel);
      fs.mkdirSync(archiveDir, { recursive: true });
      let target = path.join(archiveDir, legacyName);
      if (fs.existsSync(target)) {
        target = path.join(archiveDir, `${Date.now()}-${legacyName}`);
      }
      fs.renameSync(legacyAbs, target);
      writtenFiles.push(`${archiveRel}/${path.basename(target)} (旧模板归档)`);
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

import fs from "node:fs";
import { getDefaultGlobalConfigPath, loadConfig } from "../config/loader.js";
import { ObsidianKitConfigSchema } from "../config/schema.js";
import { VaultSecurityGuard } from "../security/guard.js";
import { resolveBackend } from "../backends/index.js";
import {
  saveStructuredCard,
  saveValidatedRawCard,
  type CardDomain,
  type DevCardKind,
  type WorkCardKind,
} from "../core/cards.js";
import { appendDailyLog } from "../core/daily.js";
import { searchVaultNotes } from "../core/vault.js";
import { buildCanonicalSkills } from "./skill-templates.js";

/**
 * DeepSeek Harness (DSH / Cordis) 原生宿主插件入口。
 *
 * 优势：
 * - 运行在 Windows / 本机 DSH 宿主进程内：即便当前工作区通过 `dsh-remote` 连接在远程 Ubuntu 服务器上，
 *   调用 `oak_*` 工具也能直接安全写入本机 Obsidian Vault，彻底跨端打通！
 * - 零 `@deepseek-ai/*` 运行时依赖，纯同步 `apply(ctx)`。
 */
export const name = "obsidian-agent-kit";
export const inject = ["tools", "skills"];

function asOptionalString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function asOptionalStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const items = v.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function renderTextOutput(_args: unknown, value: unknown) {
  return [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];
}

export function apply(ctx: any): void {
  const defaultCfgPath = getDefaultGlobalConfigPath();
  const tryLoadDefaultConfig = () => {
    try {
      return loadConfig();
    } catch {
      return null;
    }
  };

  const initialLoaded = tryLoadDefaultConfig();
  const fallbackConfig =
    initialLoaded?.config ??
    ObsidianKitConfigSchema.parse({
      vault: { path: "~/Documents/Obsidian Vault" },
    });

  const skillSpecs = buildCanonicalSkills(
    fallbackConfig,
    "oak",
    initialLoaded?.configPath ?? defaultCfgPath
  );

  for (const spec of skillSpecs) {
    ctx.effect(() =>
      ctx.skills.register({
        name: spec.name,
        source: "bundled",
        description: spec.description,
        content: spec.bodyMarkdown,
        invocation: {
          modelInvocable: !spec.disableModelInvocation,
          userInvocable: spec.userInvocable,
        },
      })
    );
  }

  ctx.tools.register({
    name: "oak_card_create",
    description:
      "校验 5 段式人话结构、拦截官腔与泄露密钥、自动发现库内 [[双链]]，并将技术经验卡 (dev) 或工作 SOP 卡 (work) 直接写入本机 Obsidian Vault（支持远程 dsh-remote 会话跨端落盘）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["domain"],
      properties: {
        domain: { type: "string", enum: ["dev", "work"], description: "卡片领域：dev（开发技术卡）或 work（日常工作 SOP 卡）" },
        kind: {
          type: "string",
          enum: ["troubleshooting", "pattern", "mechanism", "sop", "communication", "retro", "efficiency"],
          description: "卡片细分类型",
        },
        title: { type: "string", description: "卡片标题（不含日期前缀）" },
        tldr: { type: "string", description: "45字以内一句话人话结论" },
        rule: { type: "string", description: "顶部 [!abstract] 口诀（遇到X时，别Y，直接Z；因为W）" },
        scenario: { type: "string", description: "第1节：触发场景与典型症状/危险信号" },
        solution: { type: "string", description: "第2节：直接抄的最小可用代码对比或实操步骤/现成话术" },
        rationale: { type: "string", description: "第3节：大白话底层逻辑或本质原因" },
        boundaries: { type: "string", description: "第4节：边界前提与踩坑红线" },
        stack: { type: "array", items: { type: "string" }, description: "涉及的技术栈列表（dev 卡片可选）" },
        tags: { type: "array", items: { type: "string" }, description: "标签列表（最多5个）" },
        links: { type: "array", items: { type: "string" }, description: "手动指定的关联卡片标题列表" },
        rawMarkdown: { type: "string", description: "可选：直接传入完整包含 5 段式标题与 YAML Frontmatter 的 Markdown 原文" },
        overwrite: { type: "boolean", description: "若同名卡片已存在是否允许覆盖（默认 false）" },
        strict: { type: "boolean", description: "是否对命中官腔黑名单直接硬拦截报错（默认 false）" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const domain = rawArgs.domain === "work" ? "work" : ("dev" as CardDomain);
      const loaded = loadConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);

      const rawMarkdown = asOptionalString(rawArgs.rawMarkdown);
      let result;
      if (rawMarkdown) {
        result = await saveValidatedRawCard(loaded.config, guard, backend, {
          domain,
          title: asOptionalString(rawArgs.title),
          rawMarkdown,
          strictStyle: Boolean(rawArgs.strict),
          overwrite: Boolean(rawArgs.overwrite),
        });
      } else {
        const title = asOptionalString(rawArgs.title);
        const tldr = asOptionalString(rawArgs.tldr);
        const scenario = asOptionalString(rawArgs.scenario);
        const solution = asOptionalString(rawArgs.solution);
        const rationale = asOptionalString(rawArgs.rationale);
        const boundaries = asOptionalString(rawArgs.boundaries);
        if (!title || !tldr || !scenario || !solution || !rationale || !boundaries) {
          throw new Error("oak_card_create 需传入 rawMarkdown，或完整提供 title, tldr, scenario, solution, rationale, boundaries");
        }
        const defaultKind = domain === "dev" ? "troubleshooting" : "sop";
        result = await saveStructuredCard(loaded.config, guard, backend, {
          domain,
          kind: (asOptionalString(rawArgs.kind) ?? defaultKind) as DevCardKind | WorkCardKind,
          title,
          tldr,
          oneLineRule: asOptionalString(rawArgs.rule),
          scenario,
          solution,
          rationale,
          boundaries,
          stack: asOptionalStringArray(rawArgs.stack),
          tags: asOptionalStringArray(rawArgs.tags),
          relatedLinks: asOptionalStringArray(rawArgs.links),
          strictStyle: Boolean(rawArgs.strict),
          overwrite: Boolean(rawArgs.overwrite),
        });
      }

      return JSON.stringify(result, null, 2);
    },
  });

  ctx.tools.register({
    name: "oak_daily_append",
    description:
      "按 4 大固定板块增量追加本机 Obsidian 今日工作日记（自动合并去重、自动将匹配的待办 [ ] 勾选为 [x]、支持标记年度述职高光，绝不覆盖已有内容）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        date: { type: "string", description: "可选日期 YYYY-MM-DD（默认当天本地日期）" },
        focus: { type: "string", description: "今日核心主线（25字以内）" },
        highlight: { type: "boolean", description: "是否标记为年度述职高光事项" },
        progress: { type: "array", items: { type: "string" }, description: "今日实打实推进的结果与量化事实列表" },
        todos: { type: "array", items: { type: "string" }, description: "明日接力待办列表" },
        doneMatches: { type: "array", items: { type: "string" }, description: "已完成待办匹配关键词列表（自动将已有 [ ] 勾选为 [x]）" },
        insights: { type: "array", items: { type: "string" }, description: "今日踩坑或经验苗头列表" },
        memos: { type: "array", items: { type: "string" }, description: "会议拍板结论或防扯皮备忘列表" },
        strict: { type: "boolean", description: "是否启用严格反套话拦截" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const loaded = loadConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const result = await appendDailyLog(loaded.config, guard, backend, {
        date: asOptionalString(rawArgs.date),
        focus: asOptionalString(rawArgs.focus),
        highlight: Boolean(rawArgs.highlight),
        progress: asOptionalStringArray(rawArgs.progress),
        todos: asOptionalStringArray(rawArgs.todos),
        doneMatches: asOptionalStringArray(rawArgs.doneMatches),
        insights: asOptionalStringArray(rawArgs.insights),
        memos: asOptionalStringArray(rawArgs.memos),
        strictStyle: Boolean(rawArgs.strict),
      });
      return JSON.stringify(result, null, 2);
    },
  });

  ctx.tools.register({
    name: "oak_vault_search",
    description:
      "在遵守隐私黑名单（自动跳过 Private/Finance 等目录）的前提下检索本机 Obsidian 知识卡片与工作日记，可选直接读取第一条命中笔记全文。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "检索关键词（空格分隔多个词）" },
        domain: { type: "string", enum: ["dev", "work"], description: "可选：限定 dev 或 work 卡片" },
        limit: { type: "number", description: "返回条数上限（默认 8）" },
        readTopHit: { type: "boolean", description: "是否同时返回第一条命中笔记的完整 Markdown 正文" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const query = typeof rawArgs.query === "string" ? rawArgs.query : "";
      const loaded = loadConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const limit = typeof rawArgs.limit === "number" && Number.isFinite(rawArgs.limit) ? rawArgs.limit : 8;
      const hits = await searchVaultNotes(backend, query, {
        domain: asOptionalString(rawArgs.domain),
        limit,
      });

      let topHitContent: string | undefined;
      if (rawArgs.readTopHit && hits.length > 0) {
        topHitContent = await backend.readNote(hits[0]!.relPosixPath);
      }

      return JSON.stringify({ vaultPath: loaded.resolvedVaultPath, hits, topHitContent }, null, 2);
    },
  });

  ctx.tools.register({
    name: "oak_doctor",
    description: "检查本机 Obsidian Agent Kit 配置路径、知识库目录状态与三级读写通道可用性。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const loaded = loadConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend, statuses } = await resolveBackend(loaded.config, guard);
      return JSON.stringify(
        {
          configPath: loaded.configPath,
          vaultPath: loaded.resolvedVaultPath,
          vaultExists: fs.existsSync(loaded.resolvedVaultPath),
          activeBackend: backend.kind,
          backendProbes: statuses,
        },
        null,
        2
      );
    },
  });
}

export default { name, inject, apply };

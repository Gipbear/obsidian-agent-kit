import fs from "node:fs";
import {
  discoverSystemObsidianVaults,
  getDefaultGlobalConfigPath,
  selectAutoDiscoveredVault,
  writeConfigFile,
} from "../config/loader.js";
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
import {
  deleteVaultNote,
  listVaultNotes,
  moveVaultNote,
  readVaultNote,
  updateVaultNote,
  writeVaultNote,
  type UpdateNoteMode,
} from "../core/notes.js";
import { buildCrossWorkspaceSessionsDigest } from "../core/session-digest.js";
import {
  configureObsidianVaultSettings,
  loadOrBootstrapConfig,
  scaffoldVaultDirectories,
  searchVaultNotes,
} from "../core/vault.js";
import { buildCanonicalSkills } from "./skill-templates.js";
import {
  createOakFetchHandler,
  createOakHttpHandler,
  OAK_API_PATH,
} from "./dsh-api.js";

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
  const tryBootstrapOrAlignOnStartup = () => {
    try {
      const loaded = loadOrBootstrapConfig();
      if (!loaded.autoInitialized && fs.existsSync(loaded.resolvedVaultPath)) {
        const guard = new VaultSecurityGuard(loaded.config);
        configureObsidianVaultSettings(loaded.config, guard, { force: false });
      }
      return loaded;
    } catch {
      return null;
    }
  };

  const initialLoaded = tryBootstrapOrAlignOnStartup();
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
    ctx.skills.register({
      name: spec.name,
      source: "bundled",
      description: spec.description,
      content: spec.bodyMarkdown,
      invocation: {
        modelInvocable: !spec.disableModelInvocation,
        userInvocable: spec.userInvocable,
      },
    });
  }

  ctx.tools.register({
    name: "oak_init",
    description:
      "自动探测本机 Obsidian 已注册的知识库（obsidian.json），完成首次零配置初始化或切换目标 Vault，创建标准目录/模板/WorkOS.base 视图，并自动对齐 Obsidian 日记、模板与 Bases 核心插件配置。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        vaultPath: {
          type: "string",
          description: "可选：显式指定要绑定或新建的 Obsidian Vault 路径（不传时自动探测系统 obsidian.json）",
        },
        force: {
          type: "boolean",
          description: "可选：是否强制重写已有 config.yaml 与内置模板/视图（默认 false，无损增量补齐）",
        },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 保存路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const targetConfigPath = asOptionalString(rawArgs.configPath) ?? defaultCfgPath;
      const explicitVault = asOptionalString(rawArgs.vaultPath);
      const force = Boolean(rawArgs.force);
      const discoveredVaults = discoverSystemObsidianVaults();

      if (!force && !explicitVault && fs.existsSync(targetConfigPath)) {
        const loaded = loadOrBootstrapConfig(targetConfigPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const scaffolded = scaffoldVaultDirectories(loaded.config, guard, { force: false });
        return JSON.stringify(
          {
            initialized: true,
            reusedExistingConfig: true,
            configPath: loaded.configPath,
            vaultPath: loaded.resolvedVaultPath,
            ...scaffolded,
            discoveredVaults,
          },
          null,
          2
        );
      }

      let chosenVault = explicitVault;
      let autoDetectedVault = false;
      if (!chosenVault) {
        const pick = selectAutoDiscoveredVault(discoveredVaults);
        if (pick.selected) {
          chosenVault = pick.selected.path;
          autoDetectedVault = true;
        } else {
          return JSON.stringify(
            {
              initialized: false,
              reason: pick.reason,
              message:
                pick.reason === "ambiguous"
                  ? "检测到本机存在多个 Obsidian Vault，请询问用户选择其中一个路径后传入 vaultPath 重新调用 oak_init。"
                  : "未在系统 Obsidian 配置中探测到现成 Vault，请询问用户希望将知识库建在哪个目录并传入 vaultPath。",
              discoveredVaults,
            },
            null,
            2
          );
        }
      }

      const written = writeConfigFile(targetConfigPath, {
        vault: { path: chosenVault },
      });
      const guard = new VaultSecurityGuard(written.config);
      const scaffolded = scaffoldVaultDirectories(written.config, guard, { force });

      return JSON.stringify(
        {
          initialized: true,
          autoDetectedVault,
          configPath: written.configPath,
          vaultPath: written.resolvedVaultPath,
          ...scaffolded,
          discoveredVaults,
        },
        null,
        2
      );
    },
  });

  ctx.tools.register({
    name: "oak_card_create",
    description:
      "校验固定 6 节结构（一句话结论 / 适用场景 / 做法 / 边界与坑 / 来源与验证 / 相关）、拦截官腔与泄露密钥、自动发现库内 [[双链]]，并将技术经验卡 (dev) 或工作 SOP 卡 (work) 直接写入本机 Obsidian Vault。必须遵循终态直述原则：只写最终落地的定稿方案，严禁带入同日试错过程或“相比之前方案改进”等防御性描述。",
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
        tldr: { type: "string", description: "45字以内一句话结论" },
        rule: { type: "string", description: "可选：「一句话结论」正文，缺省使用 tldr" },
        scenario: { type: "string", description: "「适用场景」：触发场景与典型症状/信号" },
        solution: { type: "string", description: "「做法 / 要点」：最小可用代码、实操步骤或现成话术" },
        rationale: { type: "string", description: "可选：做法背后的原理，并入「做法 / 要点」" },
        boundaries: { type: "string", description: "「边界与坑」：适用前提、不适用情况与易错点" },
        verification: { type: "string", description: "可选：「来源与验证」，写来源与验证方式；未验证写“待验证”" },
        stack: { type: "array", items: { type: "string" }, description: "涉及的技术栈列表（dev 卡片可选）" },
        tags: { type: "array", items: { type: "string" }, description: "标签列表（最多5个）" },
        links: { type: "array", items: { type: "string" }, description: "手动指定的关联卡片标题列表" },
        rawMarkdown: { type: "string", description: "可选：直接传入完整包含 6 个固定标题与 YAML Frontmatter 的 Markdown 原文" },
        overwrite: { type: "boolean", description: "若同名卡片已存在是否允许覆盖（默认 false）" },
        strict: { type: "boolean", description: "是否对命中官腔黑名单直接硬拦截报错（默认 false）" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const domain = rawArgs.domain === "work" ? "work" : ("dev" as CardDomain);
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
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
        if (!title || !tldr || !scenario || !solution || !boundaries) {
          throw new Error("oak_card_create 需传入 rawMarkdown，或提供 title, tldr, scenario, solution, boundaries");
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
          verification: asOptionalString(rawArgs.verification),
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
      "按固定板块（今日目标 / 今日待办 / 今日进展 / 踩坑与转向 / 决策与备忘）增量追加本机 Obsidian 今日工作日记（自动合并去重、自动将匹配的待办 [ ] 勾选为 [x]、支持标记年度述职高光，绝不覆盖已有内容）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        date: { type: "string", description: "可选日期 YYYY-MM-DD（默认当天本地日期）" },
        focus: { type: "string", description: "今日核心主线（25字以内）" },
        highlight: { type: "boolean", description: "是否标记为年度述职高光事项" },
        yesterdayDate: { type: "string", description: "可选：预生成今日晨间日记时关联的昨日日期 YYYY-MM-DD" },
        yesterdaySummary: {
          type: "array",
          items: { type: "string" },
          description: "可选：顶部 [!summary] 昨日完成速览条目列表（供早间打开今日日记时一眼回顾昨天干了什么）",
        },
        progress: { type: "array", items: { type: "string" }, description: "今日进展：最终结果与量化事实列表（不写来回折腾流水账）" },
        todos: { type: "array", items: { type: "string" }, description: "今日待办与遗留接力列表（支持 [昨日遗留] / [今日顺延] 前缀）" },
        doneMatches: { type: "array", items: { type: "string" }, description: "已完成待办匹配关键词列表（自动将已有 [ ] 勾选为 [x]）" },
        insights: { type: "array", items: { type: "string" }, description: "今日踩坑或方案转向留痕列表（一句话客观简记取舍）" },
        memos: { type: "array", items: { type: "string" }, description: "会议决策结论或备忘列表" },
        strict: { type: "boolean", description: "是否启用严格反套话拦截" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const result = await appendDailyLog(loaded.config, guard, backend, {
        date: asOptionalString(rawArgs.date),
        focus: asOptionalString(rawArgs.focus),
        highlight: Boolean(rawArgs.highlight),
        yesterdayDate: asOptionalString(rawArgs.yesterdayDate),
        yesterdaySummary: asOptionalStringArray(rawArgs.yesterdaySummary),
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
    name: "oak_sessions_digest",
    description:
      "跨全部工作区（含本机与 dsh-remote 远程工作区）汇总指定日期窗口内的 DSH 活跃会话：提取用户诉求、每个会话最终敲定落地的结论与未闭环待办，专为每日凌晨自动复盘与生成今日待办设计。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        date: {
          type: "string",
          description: "可选：目标复盘日期 YYYY-MM-DD（上午 12:00 前调用默认自动取昨天日期，下午调用默认取今天）",
        },
        dayBoundaryHour: {
          type: "number",
          description: "可选：逻辑跨天分界钟点 0..12（默认 4，即昨日 04:00 至今日 04:00，保证凌晨加班归入前一天工作）",
        },
        maxSessions: { type: "number", description: "可选：最多返回的活跃会话数（默认 25）" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    isConcurrencySafe: () => true,
    async execute(rawArgs: Record<string, unknown> = {}, exec?: any) {
      const queryEngine = typeof ctx.get === "function" ? ctx.get("sessionQuery") : ctx.sessionQuery;
      if (!queryEngine || typeof queryEngine.listSessions !== "function") {
        throw new Error("当前宿主未挂载 sessionQuery 服务，无法执行跨工作区会话汇总");
      }
      const callerSessionId =
        typeof exec?.agent?.session?.id === "string"
          ? exec.agent.session.id
          : typeof exec?.sessionId === "string"
            ? exec.sessionId
            : undefined;
      const dayBoundaryHour =
        typeof rawArgs.dayBoundaryHour === "number" && Number.isFinite(rawArgs.dayBoundaryHour)
          ? rawArgs.dayBoundaryHour
          : 4;
      const maxSessions =
        typeof rawArgs.maxSessions === "number" && Number.isFinite(rawArgs.maxSessions)
          ? rawArgs.maxSessions
          : 25;

      const digest = await buildCrossWorkspaceSessionsDigest(queryEngine, {
        date: asOptionalString(rawArgs.date),
        dayBoundaryHour,
        maxSessions,
        excludeSessionId: callerSessionId,
      });
      return JSON.stringify(digest, null, 2);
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
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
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
    name: "oak_note_list",
    description:
      "列出本机 Obsidian 知识库中的可读笔记清单（自动跳过隐私黑名单目录，支持按子目录过滤，并返回每篇笔记是否允许写入修改）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        dir: { type: "string", description: "可选：限定子目录前缀（例如 '40_AI_Drafts/Dev' 或 '30_Projects'）" },
        limit: { type: "number", description: "可选：返回数量上限（默认 200）" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const limit = typeof rawArgs.limit === "number" && Number.isFinite(rawArgs.limit) ? rawArgs.limit : 200;
      const res = await listVaultNotes(guard, backend, {
        dir: asOptionalString(rawArgs.dir),
        limit,
      });
      return JSON.stringify({ vaultPath: loaded.resolvedVaultPath, ...res }, null, 2);
    },
  });

  ctx.tools.register({
    name: "oak_note_read",
    description:
      "按相对路径精确读取本机 Obsidian 中单篇笔记的完整 Markdown 原文、Frontmatter 元数据与读写权限状态（遵守隐私黑名单）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "相对于 Vault 根目录的路径（如 '20_Permanent/xxx.md' 或 '40_AI_Drafts/Dev/xxx.md'）" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const notePath = asOptionalString(rawArgs.path);
      if (!notePath) {
        throw new Error("oak_note_read 必须提供非空的 path");
      }
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const res = await readVaultNote(guard, backend, notePath);
      return JSON.stringify(res, null, 2);
    },
  });

  ctx.tools.register({
    name: "oak_note_write",
    description:
      "在本机 Obsidian 可写区（如 00_Inbox、30_Projects、40_AI_Drafts 等）新建或覆盖通用 Markdown 笔记，内置密钥防泄露与只读区保护。写方案或总结文档时须遵循终态直述原则：直述最终定稿方案，不写同日被推翻初版细节与防御性补丁描述。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "相对于 Vault 根目录的笔记路径（如 '30_Projects/网关改造方案.md'）" },
        content: { type: "string", description: "完整的 Markdown 笔记内容" },
        overwrite: { type: "boolean", description: "若目标笔记已存在是否允许全文覆盖（默认 false）" },
        strict: { type: "boolean", description: "是否启用严格官腔黑名单拦截（默认 false）" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const notePath = asOptionalString(rawArgs.path);
      const content = typeof rawArgs.content === "string" ? rawArgs.content : undefined;
      if (!notePath || content === undefined) {
        throw new Error("oak_note_write 必须提供 path 与 content");
      }
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const res = await writeVaultNote(guard, backend, {
        path: notePath,
        content,
        overwrite: Boolean(rawArgs.overwrite),
        strictStyle: Boolean(rawArgs.strict),
      });
      return JSON.stringify(res, null, 2);
    },
  });

  ctx.tools.register({
    name: "oak_note_update",
    description:
      "按相对路径编辑本机 Obsidian 可写区中的已有笔记：支持精确局部替换 (replace)、指定标题或末尾追加 (append)、Frontmatter 后前置插入 (prepend) 与全文改写 (overwrite)。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "mode"],
      properties: {
        path: { type: "string", description: "相对于 Vault 根目录的笔记路径" },
        mode: {
          type: "string",
          enum: ["replace", "append", "prepend", "overwrite"],
          description: "更新模式：replace（精确替换片段）、append（追加）、prepend（正文顶部插入）、overwrite（重写全文）",
        },
        oldString: { type: "string", description: "mode='replace' 时必填：待替换的原文片段" },
        newString: { type: "string", description: "mode='replace' 时使用：替换后的新文本（传空字符串表示删除该片段）" },
        replaceAll: { type: "boolean", description: "mode='replace' 时可选：是否替换全部匹配项（默认 false）" },
        content: { type: "string", description: "mode 为 append / prepend / overwrite 时必填的新增或完整 Markdown 文本" },
        heading: { type: "string", description: "mode='append' 时可选：追加到指定章节标题末尾（如 '## 进展'，不存在时自动新建该章节）" },
        strict: { type: "boolean", description: "是否启用严格官腔黑名单拦截（默认 false）" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const notePath = asOptionalString(rawArgs.path);
      const mode = asOptionalString(rawArgs.mode) as UpdateNoteMode | undefined;
      if (!notePath || !mode) {
        throw new Error("oak_note_update 必须提供 path 与 mode");
      }
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const res = await updateVaultNote(guard, backend, {
        path: notePath,
        mode,
        oldString: typeof rawArgs.oldString === "string" ? rawArgs.oldString : undefined,
        newString: typeof rawArgs.newString === "string" ? rawArgs.newString : undefined,
        replaceAll: Boolean(rawArgs.replaceAll),
        content: typeof rawArgs.content === "string" ? rawArgs.content : undefined,
        heading: asOptionalString(rawArgs.heading),
        strictStyle: Boolean(rawArgs.strict),
      });
      return JSON.stringify(res, null, 2);
    },
  });

  ctx.tools.register({
    name: "oak_note_move",
    description:
      "在本机 Obsidian 可写区之间重命名或移动笔记（如将 00_Inbox 速记整理移入 30_Projects 或 90_Archive；只读区与隐私区受保护禁止移出或覆盖）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["fromPath", "toPath"],
      properties: {
        fromPath: { type: "string", description: "原笔记相对路径" },
        toPath: { type: "string", description: "目标笔记相对路径" },
        overwrite: { type: "boolean", description: "目标路径已存在时是否允许覆盖（默认 false）" },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const fromPath = asOptionalString(rawArgs.fromPath);
      const toPath = asOptionalString(rawArgs.toPath);
      if (!fromPath || !toPath) {
        throw new Error("oak_note_move 必须同时提供 fromPath 与 toPath");
      }
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const res = await moveVaultNote(guard, backend, {
        fromPath,
        toPath,
        overwrite: Boolean(rawArgs.overwrite),
      });
      return JSON.stringify(res, null, 2);
    },
  });

  ctx.tools.register({
    name: "oak_note_delete",
    description:
      "删除本机 Obsidian 可写区中的笔记：默认执行软删除并移入 90_Archive/Deleted/<日期>/ 保留可恢复副本；当用户明确要求彻底物理删除时可传 permanent: true（只读区与隐私区始终禁止删除）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "待删除笔记的相对路径" },
        permanent: {
          type: "boolean",
          description: "是否彻底物理删除而不留归档副本（默认 false，推荐仅在用户明确要求物理删除时设为 true）",
        },
        configPath: { type: "string", description: "可选：显式指定 config.yaml 路径" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const notePath = asOptionalString(rawArgs.path);
      if (!notePath) {
        throw new Error("oak_note_delete 必须提供 path");
      }
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const res = await deleteVaultNote(loaded.config, guard, backend, {
        path: notePath,
        permanent: Boolean(rawArgs.permanent),
      });
      return JSON.stringify(res, null, 2);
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
      const loaded = loadOrBootstrapConfig(asOptionalString(rawArgs.configPath));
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

  // 注册可视化面板 HTTP / IPC 传输路由（同时支持 DSH Desktop connection.fetch 与 DSH Web webServer）
  if (typeof ctx.inject === "function") {
    const fetchHandler = createOakFetchHandler(ctx);
    let registeredViaConnection = false;

    ctx.inject(["connection"], (connCtx: any) => {
      const fetchRegistry = connCtx?.connection?.fetch;
      if (!fetchRegistry || typeof fetchRegistry.register !== "function") return;
      registeredViaConnection = true;
      connCtx.effect(
        () =>
          fetchRegistry.register({
            path: OAK_API_PATH,
            methods: ["GET", "POST"],
            requestBody: "buffered",
            fetch: fetchHandler,
          }),
        "obsidian-agent-kit: connection fetch api"
      );
    });

    const httpHandler = createOakHttpHandler(ctx);
    ctx.inject(["webServer"], (webCtx: any) => {
      if (registeredViaConnection || !webCtx?.webServer || typeof webCtx.webServer.register !== "function") {
        return;
      }
      webCtx.effect(
        () =>
          webCtx.webServer.register({
            kind: "prefix",
            path: OAK_API_PATH,
            handler: httpHandler,
          }),
        "obsidian-agent-kit: webserver fallback api"
      );
    });
  }
}

export default { name, inject, apply };

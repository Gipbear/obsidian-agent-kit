import fs from "node:fs";
import {
  discoverSystemObsidianVaults,
  getDefaultGlobalConfigPath,
  loadConfig,
  resolveConfigCandidates,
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
import {
  appendDailyLog,
  appendQuestionTodoToDaily,
  listDailyBacklog,
  syncQuestionCompletionToDaily,
  type DailyTodoInput,
  type DailyTodoOrigin,
} from "../core/daily.js";
import { formatLocalDate } from "../core/markdown.js";
import {
  deleteVaultNote,
  listVaultNotes,
  moveVaultNote,
  readVaultNote,
  updateVaultNote,
  writeVaultNote,
  type UpdateNoteMode,
} from "../core/notes.js";
import {
  addDocFeedback,
  addQuestion,
  addWritingConvention,
  archiveOldQuestions,
  DEFAULT_WRITING_CONVENTIONS,
  getLedgerRelPaths,
  isQuestionBackReply,
  isQuestionDecidedPending,
  listDocFeedback,
  listQuestions,
  listWritingConventions,
  matchesQuestionOrigin,
  parseQuestionsMarkdown,
  parseWritingSpecMarkdown,
  removeDocFeedback,
  removeQuestion,
  removeWritingConvention,
  renderPromptConventionsBlock,
  updateDocFeedback,
  updateQuestion,
  updateWritingConvention,
  type FeedbackScope,
  type FeedbackStatus,
  type OakWritingConvention,
  type QuestionOrigin,
  type QuestionSource,
  type QuestionStatus,
  type WritingConventionCategory,
} from "../core/collaboration.js";
import { buildCrossWorkspaceSessionsDigest, formatWorkspaceLabel } from "../core/session-digest.js";
import { inspectVaultHealth } from "../core/health.js";
import { recordOakToolUsage } from "../core/usage.js";
import {
  configureObsidianVaultSettings,
  detectStaleVaultFiles,
  loadOrBootstrapConfig,
  scaffoldVaultDirectories,
  searchVaultNotes,
} from "../core/vault.js";
import { commitVaultChangesIfRepo } from "../core/vault-git.js";
import { buildCanonicalSkills } from "./skill-templates.js";
import {
  createOakFetchHandler,
  markNightlyCompleted,
  readNightlyPluginState,
  reportPromptInjectionStatus,
  rotateWeeklyNightlySessionIfNeeded,
  writeNightlyPluginState,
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

function callerSessionId(exec: any): string | undefined {
  return asOptionalString(exec?.agent?.session?.id) ?? asOptionalString(exec?.sessionId);
}

/** 与会话摘要和面板复用同一套宿主数据；缺少身份时不以插件进程的 cwd 猜测当前项目。 */
function questionOrigin(ctx: any, exec: any): QuestionOrigin {
  const sourceSessionId = callerSessionId(exec);
  const cwd = asOptionalString(exec?.agent?.session?.cwd);
  const origin: QuestionOrigin = sourceSessionId ? { sourceSessionId } : {};
  if (!sourceSessionId && !cwd) return origin;
  try {
    const registry = ctx.get?.("workspaceRegistry") ?? ctx.workspaceRegistry;
    const entries = registry?.list?.();
    if (Array.isArray(entries)) {
      const workspace = entries.find((w) => sourceSessionId && Array.isArray(w?.sessionIds) && w.sessionIds.includes(sourceSessionId))
        ?? entries.find((w) => cwd && w?.path === cwd);
      if (workspace) {
        const id = asOptionalString(workspace.id);
        const path = asOptionalString(workspace.path);
        const title = asOptionalString(workspace.title);
        if (id) origin.sourceWorkspaceId = id;
        if (title || path) origin.sourceProject = title ?? formatWorkspaceLabel(path);
      }
    }
  } catch {
    // workspaceRegistry 是可选服务；仍可按会话 ID 匹配。
  }
  if (!origin.sourceProject && cwd) origin.sourceProject = formatWorkspaceLabel(cwd);
  return origin;
}

/**
 * 模型可调用的工具默认不允许改变安全配置的来源：`configPath` / `force` 这类参数只有在宿主显式设置
 * 环境变量 OAK_ALLOW_TOOL_OVERRIDES=1（例如测试、脚本化运维）时才生效，否则一律忽略并使用默认配置。
 * 这样即使模型自己写了一份把 denyDirs 置空的 config.yaml，也无法让工具改用它。
 */
export function toolOverridesAllowed(): boolean {
  return process.env.OAK_ALLOW_TOOL_OVERRIDES === "1";
}

function toolConfigPath(rawArgs: Record<string, unknown> | undefined): string | undefined {
  return toolOverridesAllowed() ? asOptionalString(rawArgs?.configPath) : undefined;
}

function asOptionalStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const items = v.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function renderTextOutput(_args: unknown, value: unknown) {
  return [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];
}

function shortLabel(v: unknown, maxLen = 40): string | undefined {
  const s = asOptionalString(v);
  if (!s) return undefined;
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function presentGeneric(kind: "read" | "write", title: string) {
  return { card: "generic" as const, kind, title };
}

export function apply(ctx: any): void {
  const defaultCfgPath = getDefaultGlobalConfigPath();
  const registerTool = (def: any) => {
    const originalExecute = def.execute;
    ctx.tools.register({
      ...def,
      async execute(rawArgs: Record<string, unknown> = {}, exec?: any) {
        const explicit = toolConfigPath(rawArgs);
        const candidates = resolveConfigCandidates(explicit);
        const targetConfigPath = explicit
          ? candidates[0]
          : def.name === "oak_init"
            ? defaultCfgPath
            : candidates.find((candidate) => fs.existsSync(candidate)) ?? defaultCfgPath;
        recordOakToolUsage(targetConfigPath, def.name);
        return originalExecute.call(this, rawArgs, exec);
      },
    });
  };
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

  registerTool({
    name: "oak_init",
    description:
      "自动探测本机 Obsidian 已注册的知识库（obsidian.json），完成首次零配置初始化（已有配置时只补齐缺失目录，不会改绑 Vault；切换 Vault 由用户在面板中操作），创建标准目录/模板/WorkOS.base 视图，并自动对齐 Obsidian 日记、模板与 Bases 核心插件配置。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const vault = shortLabel(args.vaultPath);
      return presentGeneric("write", vault ? `初始化知识库: ${vault}` : "初始化 Obsidian 知识库");
    },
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
          description: "已弃用：模型调用时会被忽略，强制重写请由用户在面板中操作",
        },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const targetConfigPath = resolveConfigCandidates(toolConfigPath(rawArgs) ?? defaultCfgPath)[0];
      const overrides = toolOverridesAllowed();
      const explicitVault = asOptionalString(rawArgs.vaultPath);
      const force = overrides && Boolean(rawArgs.force);
      const discoveredVaults = discoverSystemObsidianVaults();
      const configExists = fs.existsSync(targetConfigPath);

      // 已有配置时，模型无权改绑 Vault 或强制重写模板：这类操作只能由用户在 DSH 面板里完成。
      if (configExists && (!overrides || (!force && !explicitVault))) {
        const loaded = loadOrBootstrapConfig(targetConfigPath);
        const guard = new VaultSecurityGuard(loaded.config);
        const scaffolded = scaffoldVaultDirectories(loaded.config, guard, { force: false });
        const ignored = [
          ...(explicitVault ? ["vaultPath"] : []),
          ...(rawArgs.force ? ["force"] : []),
        ];
        return JSON.stringify(
          {
            initialized: true,
            reusedExistingConfig: true,
            ...(ignored.length > 0 && !overrides
              ? {
                  ignoredArguments: ignored,
                  notice: "已存在配置，已忽略 vaultPath / force。切换 Vault 或重写模板请让用户在 DSH「插件 → obsidian-agent-kit」面板中操作。",
                }
              : {}),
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

  registerTool({
    name: "oak_card_create",
    description:
      "校验固定 6 个二级标题（`一句话结论`、`适用场景`、`做法 / 要点`、`边界与坑`、`来源与验证`、`相关`）、拦截官腔与泄露密钥、自动发现库内 [[双链]]，并将技术经验卡 (dev) 或工作 SOP 卡 (work) 直接写入本机 Obsidian Vault。必须遵循终态直述原则：只写最终落地的定稿方案，严禁带入同日试错过程或“相比之前方案改进”等防御性描述。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const title = shortLabel(args.title);
      return presentGeneric("write", title ? `创建知识卡: ${title}` : "创建知识卡");
    },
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
        source: { type: "string", description: "可选：知识来源（会话日期、提交号、文档链接），写入 frontmatter source，便于日后追溯" },
        confidence: { type: "string", enum: ["high", "medium", "low"], description: "可选：把握程度，写入 frontmatter confidence；没验证过选 low" },
        tags: { type: "array", items: { type: "string" }, description: "标签列表（最多5个）" },
        links: { type: "array", items: { type: "string" }, description: "手动指定的关联卡片标题列表" },
        rawMarkdown: { type: "string", description: "可选：直接传入完整包含 6 个固定标题与 YAML Frontmatter 的 Markdown 原文" },
        overwrite: { type: "boolean", description: "若同名卡片已存在是否允许覆盖（默认 false）" },
        strict: { type: "boolean", description: "是否对命中官腔黑名单直接硬拦截报错（默认 false）" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const domain = rawArgs.domain === "work" ? "work" : ("dev" as CardDomain);
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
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
          source: asOptionalString(rawArgs.source),
          confidence: ["high", "medium", "low"].includes(String(rawArgs.confidence))
            ? (rawArgs.confidence as "high" | "medium" | "low")
            : undefined,
          tags: asOptionalStringArray(rawArgs.tags),
          relatedLinks: asOptionalStringArray(rawArgs.links),
          strictStyle: Boolean(rawArgs.strict),
          overwrite: Boolean(rawArgs.overwrite),
        });
      }

      return JSON.stringify(result, null, 2);
    },
  });

  registerTool({
    name: "oak_daily_append",
    description:
      "增量更新工作日记。仅用户明确要求时用 userRequestedTodos=true 新增正式待办。完成有明确证据时，按原日记 date 和 doneIds 回勾，不猜测。nightlyCompleted=true 只做晨间准备和自动对账，不滚转未完成项，不添加 AI 建议或新待办。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const date = shortLabel(args.date, 20);
      return presentGeneric("write", date ? `更新日记: ${date}` : "更新今日工作日记");
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        date: { type: "string", description: "可选日期 YYYY-MM-DD（默认当天本地日期）" },
        focus: { type: "string", description: "今日核心主线（25字以内）" },
        highlight: {
          type: "boolean",
          description:
            "三态控制年度述职高光：省略=不改变原值（新日记默认 false）；true=置为高光（仅用户明确指定或有可核验量化成果/里程碑依据时传）；false=显式清除高光",
        },
        yesterdayDate: { type: "string", description: "可选：预生成今日晨间日记时关联的昨日日期 YYYY-MM-DD" },
        yesterdaySummary: {
          type: "array",
          items: { type: "string" },
          description: "可选：顶部 [!summary] 昨日完成速览条目列表（供早间打开今日日记时一眼回顾昨天干了什么）",
        },
        progress: { type: "array", items: { type: "string" }, description: "今日进展：最终结果与量化事实列表（增量追加，不写来回折腾流水账）" },
        consolidateProgress: {
          type: "array",
          items: { type: "string" },
          description:
            "可选（通常在每晚复盘或收尾时使用）：将「今日进展」整体收敛替换为本最终态条目列表（自动去重），不改动其它板块、frontmatter 或用户手写段落",
        },
        userRequestedTodos: { type: "boolean", description: "仅用户明确要求新增正式待办时传 true；默认忽略 todos 和 todoItems，不影响回勾与进展等其他字段。夜间收尾不接受新增待办。" },
        todos: { type: "array", items: { type: "string" }, description: "用户明确要求的正式待办（需 userRequestedTodos=true），自动分配稳定 ID 并去重；不得添加 AI 建议或复制旧任务。" },
        todoItems: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["text"],
            properties: {
              text: { type: "string", description: "待办正文" },
              id: { type: "string", description: "可选稳定待办 ID（如 T-20261219-01）" },
              source: { type: "string", description: "可选来源标识（如 Q-20261218-08、session:xxx、manual）" },
              origin: { type: "string", enum: ["manual", "session", "question"], description: "可选产生方式" },
            },
          },
          description: "可选：用户明确要求的结构化正式待办（需 userRequestedTodos=true，可指定 source / origin / id）",
        },
        doneIds: {
          type: "array",
          items: { type: "string" },
          description: "仅凭明确完成证据，按原日记 date 和稳定 ID（T-...）回勾；Q-... 仅用于待确认项，拍板不等于后续执行完成。",
        },
        doneMatches: { type: "array", items: { type: "string" }, description: "仅无稳定 ID 且用户明确指出完成的原文时使用；禁止根据摘要模糊猜测。" },
        doneBy: { type: "string", description: "可选：完成依据/来源说明（如 Q-20261218-08 或会话任务名），写入完成元数据" },
        insights: { type: "array", items: { type: "string" }, description: "今日踩坑或方案转向留痕列表（一句话客观简记取舍）" },
        memos: { type: "array", items: { type: "string" }, description: "会议决策结论或备忘列表；拍板不代表执行完成" },
        strict: { type: "boolean", description: "是否启用严格反套话拦截" },
        rolloverFromDate: { type: "string", description: "兼容参数：指定夜间对账源日期 YYYY-MM-DD，默认前一天；不滚转待办" },
        nightlyCompleted: {
          type: "boolean",
          description: "仅 nightly-review 收尾时传 true：自动对账，不滚转、不追加 AI 建议，成功后记录完成时间并提交 Vault Git 变更。按原日期回勾请另用普通调用。",
        },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const rawTodoItems = Array.isArray(rawArgs.todoItems)
        ? rawArgs.todoItems
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
            .map((item): DailyTodoInput => ({
              text: typeof item.text === "string" ? item.text : "",
              ...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
              ...(typeof item.source === "string" && item.source.trim() ? { source: item.source.trim() } : {}),
              ...(typeof item.origin === "string" ? { origin: item.origin as DailyTodoOrigin } : {}),
            }))
            .filter((item) => item.text.trim().length > 0)
        : undefined;
      const nightly = rawArgs.nightlyCompleted === true;
      const allowTodos = !nightly && rawArgs.userRequestedTodos === true;
      const todos = asOptionalStringArray(rawArgs.todos);
      const allowedItems = allowTodos
        ? rawTodoItems?.filter((item) => item.origin !== "ai-suggested" && item.origin !== "carryover")
        : undefined;
      const ignoredTodos = (allowTodos ? 0 : todos?.length ?? 0) + (rawTodoItems?.length ?? 0) - (allowedItems?.length ?? 0);
      const notice = ignoredTodos ? {
        ignoredTodos,
        notice: nightly
          ? "夜间收尾仅对账，不滚转、不添加 AI 建议或新待办；已忽略传入的待办。"
          : "已忽略未授权的待办或 AI 建议、滚转项。仅用户明确要求新增正式待办时传 userRequestedTodos=true。",
      } : {};
      const input = {
        date: asOptionalString(rawArgs.date),
        focus: asOptionalString(rawArgs.focus),
        highlight: typeof rawArgs.highlight === "boolean" ? rawArgs.highlight : undefined,
        yesterdayDate: asOptionalString(rawArgs.yesterdayDate),
        yesterdaySummary: asOptionalStringArray(rawArgs.yesterdaySummary),
        progress: asOptionalStringArray(rawArgs.progress),
        consolidateProgress: asOptionalStringArray(rawArgs.consolidateProgress),
        todos: allowTodos ? todos : undefined,
        todoItems: allowedItems,
        doneIds: asOptionalStringArray(rawArgs.doneIds),
        doneMatches: asOptionalStringArray(rawArgs.doneMatches),
        doneBy: asOptionalString(rawArgs.doneBy),
        insights: asOptionalStringArray(rawArgs.insights),
        memos: asOptionalStringArray(rawArgs.memos),
        strictStyle: Boolean(rawArgs.strict),
        rolloverFromDate: asOptionalString(rawArgs.rolloverFromDate),
        todosOnly: nightly,
      };
      if (ignoredTodos && !nightly && !input.todos && !input.todoItems?.length && !input.focus &&
          input.highlight === undefined && !input.yesterdayDate && !input.yesterdaySummary && !input.progress &&
          !input.consolidateProgress && !input.doneIds && !input.doneMatches && !input.insights && !input.memos) {
        return JSON.stringify({ skipped: true, ...notice }, null, 2);
      }
      const result = { ...await appendDailyLog(loaded.config, guard, backend, input), ...notice };
      if (nightly) {
        let archivedQuestions:
          | { archivedCount: number; archivePaths: string[] }
          | undefined;
        try {
          const archived = await archiveOldQuestions(loaded.config, guard, backend, {
            olderThanDays: 14,
          });
          if (archived.archivedCount > 0) {
            archivedQuestions = {
              archivedCount: archived.archivedCount,
              archivePaths: archived.archivePaths,
            };
          }
        } catch {
          // 归档失败不阻塞夜间复盘主流程
        }
        const nightlyGitCommit = commitVaultChangesIfRepo(
          loaded.resolvedVaultPath,
          `chore(nightly): review & prep daily (${result.date})`,
          {
            excludeDirs: loaded.config.security.denyDirs,
            actor: "nightly-review",
            runId: result.date,
          }
        );
        if (nightlyGitCommit.skippedReason === "error") {
          const prev = readNightlyPluginState(loaded.configPath);
          writeNightlyPluginState(loaded.configPath, {
            ...prev,
            lastError: `Git 提交失败: ${nightlyGitCommit.error ?? "unknown error"}`,
          });
          return JSON.stringify(
            { ...result, ...(archivedQuestions ? { archivedQuestions } : {}), nightlyGitCommit },
            null,
            2
          );
        }
        const nightlyCompletedAt = markNightlyCompleted(loaded.configPath);
        await rotateWeeklyNightlySessionIfNeeded(ctx, loaded.configPath);
        return JSON.stringify(
          {
            ...result,
            ...(archivedQuestions ? { archivedQuestions } : {}),
            nightlyCompletedAt,
            nightlyGitCommit,
          },
          null,
          2
        );
      }
      return JSON.stringify(result, null, 2);
    },
  });

  registerTool({
    name: "oak_sessions_digest",
    description:
      "汇总跨工作区会话的用户诉求与最终结论，附近期未完成日记待办候选。仅凭明确完成证据按原日期、原 ID 回勾；禁止模糊猜测或将会话建议转为正式待办。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const date = shortLabel(args.date, 20);
      return presentGeneric("read", date ? `汇总会话: ${date}` : "汇总跨工作区会话");
    },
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
        excludeSessionId: callerSessionId(exec),
      });
      const guidance = "仅在会话有明确完成证据时，按候选原日期 date 分组，用 oak_daily_append 的 doneIds 传原待办 ID、doneBy 写明证据。禁止模糊猜测、跨日复制或将拍板视作执行完成。";
      try {
        const { config } = loadConfig(toolConfigPath(rawArgs));
        const guard = new VaultSecurityGuard(config);
        const { backend } = await resolveBackend(config, guard);
        const [backlog, questions] = await Promise.all([
          listDailyBacklog(config, guard, backend, digest.targetDate, { days: 7 }),
          listQuestions(config, guard, backend, { status: "active" }).catch(() => []),
        ]);
        // 当前会话漏掉 reply 时，复盘只核对来源会话中已有的问题，不做全库语义猜测。
        const sessions = new Set(digest.sessions.map((s) => s.sessionId));
        const pendingDecisions = questions
          .filter((q) => q.sourceSessionId && sessions.has(q.sourceSessionId))
          .slice(0, 12)
          .map(({ id, question, sourceSessionId, createdAt }) => ({ id, question, sourceSessionId, createdAt }));
        const unfinishedTodos = backlog
          .filter((item) => item.id && /^T-\d{8}-\d{2,}$/.test(item.id))
          .slice(0, 30)
          .map(({ date, id, text, source }) => ({ date, id, text, source }));
        return JSON.stringify({ ...digest, pendingDecisions, unfinishedTodos, todoGuidance: guidance }, null, 2);
      } catch {
        // 可选的日记候选不可用时，仍能正常读取会话摘要。
        return JSON.stringify({ ...digest, unfinishedTodos: [], todoGuidance: "未能读取日记待办，跳过回勾。" }, null, 2);
      }
    },
  });

  registerTool({
    name: "oak_vault_search",
    description:
      "在遵守隐私黑名单（自动跳过 Private/Finance 等目录）的前提下检索本机 Obsidian 知识卡片与工作日记，可选直接读取第一条命中笔记全文。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const query = shortLabel(args.query);
      return presentGeneric("read", query ? `检索知识库: ${query}` : "检索知识库");
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "检索关键词（空格分隔多个词）" },
        domain: { type: "string", enum: ["dev", "work"], description: "可选：限定 dev 或 work 卡片" },
        limit: { type: "number", description: "返回条数上限（默认 8）" },
        readTopHit: { type: "boolean", description: "是否同时返回第一条命中笔记的完整 Markdown 正文" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const query = typeof rawArgs.query === "string" ? rawArgs.query : "";
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const limit = typeof rawArgs.limit === "number" && Number.isFinite(rawArgs.limit) ? rawArgs.limit : 8;
      const hits = await searchVaultNotes(backend, query, {
        domain: asOptionalString(rawArgs.domain),
        limit,
        excludeDirs: [loaded.config.vault.dirs.archive, loaded.config.vault.dirs.templates],
      });

      let topHitContent: string | undefined;
      if (rawArgs.readTopHit && hits.length > 0) {
        topHitContent = await backend.readNote(hits[0]!.relPosixPath);
      }

      return JSON.stringify({ vaultPath: loaded.resolvedVaultPath, hits, topHitContent }, null, 2);
    },
  });

  registerTool({
    name: "oak_note_list",
    description:
      "列出本机 Obsidian 知识库中的可读笔记清单（自动跳过隐私黑名单目录，支持按子目录过滤，并返回每篇笔记是否允许写入修改）。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const dir = shortLabel(args.dir);
      return presentGeneric("read", dir ? `列出笔记: ${dir}` : "列出知识库笔记");
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        dir: { type: "string", description: "可选：限定子目录前缀（例如 '40_AI_Drafts/Dev' 或 '30_Projects'）" },
        limit: { type: "number", description: "可选：返回数量上限（默认 200）" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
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

  registerTool({
    name: "oak_note_read",
    description:
      "按相对路径精确读取本机 Obsidian 中单篇笔记的完整 Markdown 原文、Frontmatter 元数据与读写权限状态（遵守隐私黑名单）。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const notePath = shortLabel(args.path);
      return presentGeneric("read", notePath ? `读取笔记: ${notePath}` : "读取笔记");
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "相对于 Vault 根目录的路径（如 '20_Permanent/xxx.md' 或 '40_AI_Drafts/Dev/xxx.md'）" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const notePath = asOptionalString(rawArgs.path);
      if (!notePath) {
        throw new Error("oak_note_read 必须提供非空的 path");
      }
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const res = await readVaultNote(guard, backend, notePath);
      return JSON.stringify(res, null, 2);
    },
  });

  registerTool({
    name: "oak_note_write",
    description:
      "在本机 Obsidian 可写区（如 00_Inbox、30_Projects、40_AI_Drafts 等）新建或覆盖通用 Markdown 笔记，内置密钥防泄露与只读区保护。写方案或总结文档时须遵循终态直述原则：直述最终定稿方案，不写同日被推翻初版细节与防御性补丁描述。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const notePath = shortLabel(args.path);
      return presentGeneric("write", notePath ? `写入笔记: ${notePath}` : "写入笔记");
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "相对于 Vault 根目录的笔记路径（如 '30_Projects/网关改造方案.md'）" },
        content: { type: "string", description: "完整的 Markdown 笔记内容" },
        overwrite: { type: "boolean", description: "若目标笔记已存在是否允许全文覆盖（默认 false）" },
        strict: { type: "boolean", description: "是否启用严格官腔黑名单拦截（默认 false）" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const notePath = asOptionalString(rawArgs.path);
      const content = typeof rawArgs.content === "string" ? rawArgs.content : undefined;
      if (!notePath || content === undefined) {
        throw new Error("oak_note_write 必须提供 path 与 content");
      }
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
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

  registerTool({
    name: "oak_note_update",
    description:
      "按相对路径编辑本机 Obsidian 可写区中的已有笔记：支持精确局部替换 (replace)、指定标题或末尾追加 (append)、Frontmatter 后前置插入 (prepend) 与全文改写 (overwrite)。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const notePath = shortLabel(args.path);
      return presentGeneric("write", notePath ? `编辑笔记: ${notePath}` : "编辑笔记");
    },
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
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const notePath = asOptionalString(rawArgs.path);
      const mode = asOptionalString(rawArgs.mode) as UpdateNoteMode | undefined;
      if (!notePath || !mode) {
        throw new Error("oak_note_update 必须提供 path 与 mode");
      }
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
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

  registerTool({
    name: "oak_note_move",
    description:
      "在本机 Obsidian 可写区之间重命名或移动笔记（如将 00_Inbox 速记整理移入 30_Projects 或 90_Archive；只读区与隐私区受保护禁止移出或覆盖）。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const from = shortLabel(args.fromPath, 24);
      const to = shortLabel(args.toPath, 24);
      return presentGeneric("write", from && to ? `移动笔记: ${from} → ${to}` : "移动笔记");
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["fromPath", "toPath"],
      properties: {
        fromPath: { type: "string", description: "原笔记相对路径" },
        toPath: { type: "string", description: "目标笔记相对路径" },
        overwrite: { type: "boolean", description: "目标路径已存在时是否允许覆盖（默认 false）" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const fromPath = asOptionalString(rawArgs.fromPath);
      const toPath = asOptionalString(rawArgs.toPath);
      if (!fromPath || !toPath) {
        throw new Error("oak_note_move 必须同时提供 fromPath 与 toPath");
      }
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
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

  registerTool({
    name: "oak_note_delete",
    description:
      "删除本机 Obsidian 可写区中的笔记：默认执行软删除并移入 90_Archive/Deleted/<日期>/ 保留可恢复副本；当用户明确要求彻底物理删除时可传 permanent: true（只读区与隐私区始终禁止删除）。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const notePath = shortLabel(args.path);
      return presentGeneric("write", notePath ? `删除笔记: ${notePath}` : "删除笔记");
    },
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
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const notePath = asOptionalString(rawArgs.path);
      if (!notePath) {
        throw new Error("oak_note_delete 必须提供 path");
      }
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);
      const res = await deleteVaultNote(loaded.config, guard, backend, {
        path: notePath,
        permanent: Boolean(rawArgs.permanent),
      });
      return JSON.stringify(res, null, 2);
    },
  });

  registerTool({
    name: "oak_doctor",
    description: "检查本机 Obsidian Agent Kit 配置路径、知识库目录状态、健康度与三级读写通道可用性。",
    presentCall: () => presentGeneric("read", "检查知识库健康与环境"),
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend, statuses } = await resolveBackend(loaded.config, guard, { fresh: true });
      return JSON.stringify(
        {
          configPath: loaded.configPath,
          vaultPath: loaded.resolvedVaultPath,
          vaultExists: fs.existsSync(loaded.resolvedVaultPath),
          activeBackend: backend.kind,
          backendProbes: statuses,
          vaultFiles: detectStaleVaultFiles(loaded.config, guard),
          vaultHealth: inspectVaultHealth(loaded.config, guard),
        },
        null,
        2
      );
    },
  });

  registerTool({
    name: "oak_questions",
    description:
      "普通技术选择和当场可答的问题不入台账。仅用户明确要求记录或跨天/跨会话需外部确认时 add，必传 trackReason。用户回答已有问题时当轮按 ID reply/resolve，反问保留讨论；实际执行后才 mark_handled。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const action = asOptionalString(args.action) ?? "list";
      if (action === "list") return presentGeneric("read", "查询待决策问题");
      const label = shortLabel(args.question ?? args.id, 30);
      const actionMap: Record<string, string> = {
        add: "新增待决策问题",
        reply: "回复问题",
        resolve: "记录用户拍板",
        reopen: "重开问题",
        mark_handled: "标记决策已落地",
        archive: "归档历史已闭环问题",
        remove: "删除问题",
      };
      const prefix = actionMap[action] ?? "更新待决策问题";
      return presentGeneric("write", label ? `${prefix}: ${label}` : prefix);
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["list", "add", "reply", "resolve", "reopen", "mark_handled", "archive", "remove"],
          description:
            "list 查询 | add 跟踪待确认问题 | reply/resolve 保存用户原话，默认已拍板待执行；反问或 resolve=false 保持讨论 | reopen 重开 | mark_handled 确实执行后置 done 并记录 conclusion/evidence | archive 归档 | remove 删除",
        },
        status: {
          type: "string",
          enum: ["open", "discussing", "decided", "done", "dropped", "resolved", "active", "closed", "unhandled_resolved"],
          description:
            "list 过滤：active 待回答/讨论，unhandled_resolved 已拍板待执行，closed 非待回答（含未落地）。reply/resolve 可指定 open/discussing/decided/resolved（旧格式）/dropped（明确放弃）；done 只能通过 mark_handled。",
        },
        id: { type: "string", description: "问题 ID（如 Q-20261207-01；reply/resolve/reopen/mark_handled/remove 必填）" },
        question: { type: "string", description: "问题标题（add 时必填）" },
        trackReason: {
          type: "string",
          enum: ["requested", "external"],
          description: "add 必填：requested 仅用户明确要求跟踪；external 仅跨天或跨会话需外部确认。普通选择或本轮能答的问题不记录。",
        },
        context: { type: "string", description: "可选：问题背景、候选方案对比或判断依据" },
        relatedPath: { type: "string", description: "可选：关联的知识库笔记相对路径（如 30_Projects/xxx.md）" },
        reply: { type: "string", description: "用户实际答复，不能用 AI 推断代替。reply 必填，resolve 可复用已保存的答复。" },
        conclusion: { type: "string", description: "仅 mark_handled：实际落地结论摘要（与用户原话 reply 分开记录）" },
        evidence: { type: "string", description: "可选（推荐在 mark_handled 时填写）：落地证据（如修改的笔记路径、commit hash 或日记日期）" },
        resolve: { type: "boolean", description: "reply 时是否同时标为已拍板（默认 true；若回复属于反问句会自动置 discussing）" },
        source: { type: "string", enum: ["ai", "user"], description: "提问来源（默认 ai）" },
        since: { type: "string", description: "仅 list 有效：过滤创建时间 >= since（YYYY-MM-DD）" },
        limit: { type: "number", description: "仅 list 有效：返回最多 N 条" },
        project: { type: "string", description: "仅 list 有效：按来源项目、关联路径或问题文本关键词过滤" },
        relatedOnly: { type: "boolean", description: "仅 list 有效：只查宿主当前会话或工作区关联的记录，无来源上下文时返回空列表。" },
        olderThanDays: { type: "number", description: "仅 archive 有效：归档超过 N 天的已闭环问题（默认 14）" },
        syncDailyTodo: {
          type: "boolean",
          description: "仅用户明确要求在日记另挂 [待确认] 待办时，add 才传 true；默认不创建。",
        },
        userRequestedTodos: { type: "boolean", description: "仅用户明确要求将决定产生的执行动作列入正式待办时传 true。" },
        actionItems: {
          type: "array",
          items: { type: "string" },
          description: "需 userRequestedTodos=true；禁止从拍板自动派生行动项。后续执行与问题确认分开跟踪。",
        },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}, exec?: any) {
      const action = asOptionalString(rawArgs.action) ?? "list";
      const trackReason = rawArgs.trackReason === "requested" || rawArgs.trackReason === "external" ? rawArgs.trackReason : undefined;
      if (action === "add" && !trackReason) {
        return JSON.stringify({
          ok: false,
          skipped: true,
          reason: "missing_or_invalid_track_reason",
          notice: "未写入台账。普通技术选择自行判断，当前会话能答的直接沟通；仅用户明确要求跟踪（trackReason=\"requested\"）或跨天/跨会话需外部确认（trackReason=\"external\"）才可新增。已有问题按 ID reply/resolve。",
        });
      }
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);

      if (action === "list") {
        const status = asOptionalString(rawArgs.status) as
          | QuestionStatus
          | "unhandled_resolved"
          | "active"
          | "closed"
          | undefined;
        const since = asOptionalString(rawArgs.since);
        const project = asOptionalString(rawArgs.project);
        const limit = typeof rawArgs.limit === "number" && Number.isFinite(rawArgs.limit) ? rawArgs.limit : undefined;
        const items = await listQuestions(loaded.config, guard, backend, {
          ...(rawArgs.relatedOnly === true ? { origin: questionOrigin(ctx, exec) } : {}),
          ...(status ? { status } : {}),
          ...(since ? { since } : {}),
          ...(project ? { project } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return JSON.stringify({ count: items.length, items }, null, 2);
      }
      if (action === "archive") {
        const olderThanDays =
          typeof rawArgs.olderThanDays === "number" && Number.isFinite(rawArgs.olderThanDays)
            ? rawArgs.olderThanDays
            : 14;
        const archived = await archiveOldQuestions(loaded.config, guard, backend, { olderThanDays });
        return JSON.stringify({ ok: true, ...archived }, null, 2);
      }
      if (action === "add") {
        const question = asOptionalString(rawArgs.question);
        if (!question) throw new Error("oak_questions add 需要提供 question");
        const created = await addQuestion(loaded.config, guard, backend, {
          question,
          ...questionOrigin(ctx, exec),
          trackReason,
          context: asOptionalString(rawArgs.context),
          relatedPath: asOptionalString(rawArgs.relatedPath),
          source: (asOptionalString(rawArgs.source) as QuestionSource | undefined) ?? "ai",
        });
        const dailyTodo =
          rawArgs.syncDailyTodo === true && !isQuestionDecidedPending(created.item)
            ? await appendQuestionTodoToDaily(loaded.config, guard, backend, created.item)
            : undefined;
        return JSON.stringify(
          {
            ok: true, deduplicated: created.deduplicated, item: created.item, ...(dailyTodo ? { dailyTodo } : {}),
            guidance: isQuestionDecidedPending(created.item)
              ? "该问题已拍板，不要重复提问。实际执行后再 mark_handled。"
              : `用户明确回答时当轮按 ${created.item.id} reply/resolve；反问只讨论，实际执行后再 mark_handled。`,
          },
          null,
          2
        );
      }

      const id = asOptionalString(rawArgs.id);
      if (!id) throw new Error(`oak_questions ${action} 需要提供 id`);
      const actionItems = rawArgs.userRequestedTodos === true ? asOptionalStringArray(rawArgs.actionItems) : undefined;
      const conclusion = asOptionalString(rawArgs.conclusion);
      const evidence = asOptionalString(rawArgs.evidence);
      const explicitStatusRaw = asOptionalString(rawArgs.status);
      if (action === "reply" || action === "resolve") {
        const reply = asOptionalString(rawArgs.reply);
        if (!reply && (action === "reply" || rawArgs.reply !== undefined)) {
          throw new Error("请提供用户的实际答复 reply，不能空白拍板。");
        }
        const status = explicitStatusRaw === "open" || explicitStatusRaw === "discussing" ||
          explicitStatusRaw === "resolved" || explicitStatusRaw === "dropped" ? explicitStatusRaw : "decided";
        const updated = await updateQuestion(loaded.config, guard, backend, {
          id,
          reply,
          status: rawArgs.resolve === false ? "discussing" : status,
          requireDecision: true,
        });
        const isQuestionBack = isQuestionBackReply(updated.item.reply);
        const dailySync = isQuestionDecidedPending(updated.item) || updated.item.status === "dropped"
          ? await syncQuestionCompletionToDaily(loaded.config, guard, backend, updated.item, { actionItems })
          : undefined;
        return JSON.stringify(
          {
            ok: true,
            item: updated.item,
            ...(isQuestionBack ? { detectedQuestionBack: true } : {}),
            ...(dailySync ? { dailySync, guidance: updated.item.status === "dropped"
              ? "已放弃，无需执行。" : "已拍板，尚未执行。仅在实际落地后调用 mark_handled 并附凭证。" } : {}),
          },
          null,
          2
        );
      }
      if (action === "reopen") {
        const updated = await updateQuestion(loaded.config, guard, backend, { id, status: "open" });
        return JSON.stringify({ ok: true, item: updated.item }, null, 2);
      }
      if (action === "mark_handled") {
        const updated = await updateQuestion(loaded.config, guard, backend, {
          id,
          status: "done",
          requireDecision: true,
          followupHandled: true,
          ...(conclusion ? { conclusion } : {}),
          ...(evidence ? { evidence } : {}),
        });
        const dailySync = await syncQuestionCompletionToDaily(loaded.config, guard, backend, updated.item, {
          actionItems,
        });
        return JSON.stringify(
          {
            ok: true,
            item: updated.item,
            dailySync,
            ...(!evidence ? { warning: "建议在 mark_handled 时填写 evidence（落地文档路径/commit/日记日期）以便溯源抽查。" } : {}),
          },
          null,
          2
        );
      }
      if (action === "remove") {
        const remaining = await removeQuestion(loaded.config, guard, backend, id);
        return JSON.stringify({ ok: true, remainingCount: remaining.length }, null, 2);
      }

      throw new Error(`未知 oak_questions action: ${action}`);
    },
  });

  registerTool({
    name: "oak_feedback",
    description:
      "管理「文章审阅与修改建议队列」（00_Inbox/Doc_Feedback.md）：读取用户针对具体笔记提出的格式、语气、内容批注，并在完成改稿后标记为已处理。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const action = asOptionalString(args.action) ?? "list";
      if (action === "list") return presentGeneric("read", "查询文章修改批注");
      const label = shortLabel(args.targetPath ?? args.id, 30);
      const actionMap: Record<string, string> = {
        add: "新增文章批注",
        mark_applied: "标记批注已处理",
        reopen: "重开批注",
        remove: "删除批注",
      };
      const prefix = actionMap[action] ?? "更新文章批注";
      return presentGeneric("write", label ? `${prefix}: ${label}` : prefix);
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["list", "add", "mark_applied", "reopen", "remove"],
          description: "list（查询批注）| add（新增修改建议）| mark_applied（改稿完成后标为已处理）| reopen | remove",
        },
        status: { type: "string", enum: ["pending", "applied"], description: "list 时按状态过滤" },
        targetPath: { type: "string", description: "目标笔记相对路径（add 必填；list 可用于过滤单篇笔记）" },
        scope: {
          type: "string",
          enum: ["general", "tone", "format", "content"],
          description: "建议维度：general（综合）| tone（语气文风）| format（格式排版）| content（内容增删纠错）",
        },
        comment: { type: "string", description: "具体修改建议（add 必填）" },
        promoteToSpec: {
          type: "boolean",
          description: "是否需要将该条修改建议同时提炼进长期《文档编写规范》（默认 false）",
        },
        id: { type: "string", description: "建议 ID（如 F-20261207-01；mark_applied/reopen/remove 必填）" },
        resolution: { type: "string", description: "可选：mark_applied 时简述如何修改了目标文档" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const action = asOptionalString(rawArgs.action) ?? "list";
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);

      if (action === "list") {
        const status = asOptionalString(rawArgs.status) as FeedbackStatus | undefined;
        const targetPath = asOptionalString(rawArgs.targetPath);
        const items = await listDocFeedback(loaded.config, guard, backend, { status, targetPath });
        return JSON.stringify({ count: items.length, items }, null, 2);
      }
      if (action === "add") {
        const targetPath = asOptionalString(rawArgs.targetPath);
        const comment = asOptionalString(rawArgs.comment);
        if (!targetPath || !comment) throw new Error("oak_feedback add 需要提供 targetPath 与 comment");
        const created = await addDocFeedback(loaded.config, guard, backend, {
          targetPath,
          scope: (asOptionalString(rawArgs.scope) as FeedbackScope | undefined) ?? "general",
          comment,
          promoteToSpec: Boolean(rawArgs.promoteToSpec),
        });
        return JSON.stringify({ ok: true, item: created.item }, null, 2);
      }

      const id = asOptionalString(rawArgs.id);
      if (!id) throw new Error(`oak_feedback ${action} 需要提供 id`);

      if (action === "mark_applied") {
        const updated = await updateDocFeedback(loaded.config, guard, backend, {
          id,
          status: "applied",
          resolution: asOptionalString(rawArgs.resolution),
        });
        return JSON.stringify({ ok: true, item: updated.item }, null, 2);
      }
      if (action === "reopen") {
        const updated = await updateDocFeedback(loaded.config, guard, backend, { id, status: "pending" });
        return JSON.stringify({ ok: true, item: updated.item }, null, 2);
      }
      if (action === "remove") {
        const remaining = await removeDocFeedback(loaded.config, guard, backend, id);
        return JSON.stringify({ ok: true, remainingCount: remaining.length }, null, 2);
      }

      throw new Error(`未知 oak_feedback action: ${action}`);
    },
  });

  registerTool({
    name: "oak_conventions",
    description:
      "读取已生效的《文档编写规范与用户偏好》，或从用户的修改意见/对话纠正中提炼通用规则存入「候选规范」（Vault 根目录 Writing_Spec.md）。注意：add 提炼的规则必须是脱离单篇文章上下文的通用规范（切勿原样复制单篇批注原话），写入后处于 candidate 待确认状态，经用户在面板点击「确认启用」后正式生效。",
    presentCall: (args: Record<string, unknown> = {}) => {
      const action = asOptionalString(args.action) ?? "list";
      if (action === "list") return presentGeneric("read", "读取文档编写规范");
      const label = shortLabel(args.rule ?? args.id, 30);
      const actionMap: Record<string, string> = {
        add: "提炼候选编写规范",
        update: "更新编写规范",
        remove: "删除编写规范",
      };
      const prefix = actionMap[action] ?? "更新编写规范";
      return presentGeneric("write", label ? `${prefix}: ${label}` : prefix);
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["list", "add", "update", "remove"],
          description: "list（读取生效规范与待确认候选）| add（提炼通用候选规范，自动去重）| update（修改规则措辞）| remove（删除条目）",
        },
        checkpointBeforeNightly: {
          type: "boolean",
          description: "仅 list 生效：凌晨复盘改动文件前，为 Git Vault 的用户改动建立快照提交",
        },
        status: {
          type: "string",
          enum: ["active", "candidate"],
          description: "可选：list 时仅过滤 active（已生效）或 candidate（待用户确认）",
        },
        category: {
          type: "string",
          enum: ["tone", "format", "content", "ban"],
          description: "规范分类：tone（语气与表达）| format（格式与排版）| content（内容与事实要求）| ban（明确禁止）",
        },
        rule: {
          type: "string",
          description: "抽象提炼后的一句话通用规范（add 必填，必须脱离单篇具体文件名或段落号，禁止照搬批注原文）",
        },
        reason: {
          type: "string",
          description: "可选：简述提炼来源与依据（如：来自批注 F-20261208-01《网关改造》，用户要求去掉铺垫直给配置）",
        },
        source: { type: "string", description: "可选：来源标记（如 session:2026-12-08 / feedback:F-...）" },
        id: { type: "string", description: "规范条目 ID（如 S-20261208-01；update/remove 必填）" },
      },
    },
    output: { schema: { type: "string" }, render: renderTextOutput },
    async execute(rawArgs: Record<string, unknown> = {}) {
      const action = asOptionalString(rawArgs.action) ?? "list";
      const loaded = loadOrBootstrapConfig(toolConfigPath(rawArgs));
      const guard = new VaultSecurityGuard(loaded.config);
      const { backend } = await resolveBackend(loaded.config, guard);

      if (action === "list") {
        const checkpointBeforeNightly = rawArgs.checkpointBeforeNightly === true;
        const vaultCheckpoint = checkpointBeforeNightly
          ? commitVaultChangesIfRepo(
              loaded.resolvedVaultPath,
              `chore(vault): snapshot human edits before nightly review (${formatLocalDate()})`,
              {
                excludeDirs: loaded.config.security.denyDirs,
                actor: "human-checkpoint",
                runId: formatLocalDate(),
              }
            )
          : undefined;
        const filterStatus =
          rawArgs.status === "active" || rawArgs.status === "candidate" ? rawArgs.status : undefined;
        const items = await listWritingConventions(
          loaded.config,
          guard,
          backend,
          { status: filterStatus, readOnly: checkpointBeforeNightly }
        );
        const activeItems = items.filter((i) => i.status !== "candidate");
        const candidateItems = items.filter((i) => i.status === "candidate");
        return JSON.stringify(
          {
            activeCount: activeItems.length,
            candidateCount: candidateItems.length,
            activeItems,
            candidateItems,
            vaultCheckpoint,
          },
          null,
          2
        );
      }
      if (action === "add") {
        const rule = asOptionalString(rawArgs.rule);
        if (!rule) throw new Error("oak_conventions add 需要提供通用规则文本 rule");
        const category =
          (asOptionalString(rawArgs.category) as WritingConventionCategory | undefined) ?? "tone";
        // AI 提炼的规则一律先存为 candidate，由用户在面板审核点「确认启用」后再正式生效
        const created = await addWritingConvention(loaded.config, guard, backend, {
          category,
          rule,
          status: "candidate",
          source: asOptionalString(rawArgs.source) ?? "agent",
          reason: asOptionalString(rawArgs.reason),
        });
        return JSON.stringify(
          {
            ok: true,
            pendingUserApproval: created.item.status === "candidate",
            deduplicated: created.deduplicated,
            item: created.item,
          },
          null,
          2
        );
      }

      const id = asOptionalString(rawArgs.id);
      if (!id) throw new Error(`oak_conventions ${action} 需要提供 id`);

      if (action === "update") {
        const updated = await updateWritingConvention(loaded.config, guard, backend, {
          id,
          category: asOptionalString(rawArgs.category) as WritingConventionCategory | undefined,
          rule: asOptionalString(rawArgs.rule),
          reason: asOptionalString(rawArgs.reason),
        });
        return JSON.stringify({ ok: true, item: updated.item }, null, 2);
      }
      if (action === "remove") {
        const remaining = await removeWritingConvention(loaded.config, guard, backend, id);
        return JSON.stringify({ ok: true, remainingCount: remaining.length }, null, 2);
      }

      throw new Error(`未知 oak_conventions action: ${action}`);
    },
  });

  // 实时将长期《文档编写规范》与待落地的用户决策注入 DSH 系统提示词（带 mtime 缓存，改完面板下一句立即生效）
  if (typeof ctx.inject === "function") {
    let cachedKey = "";
    let cachedText = "";

    const buildLiveSystemSection = (origin: QuestionOrigin): string => {
      try {
        const loaded = loadOrBootstrapConfig();
        const { questionsRelPath, writingSpecRelPath } = getLedgerRelPaths(loaded.config);
        const guard = new VaultSecurityGuard(loaded.config);
        const specAbs = guard.resolveVaultPath(writingSpecRelPath).absPath;
        const qAbs = guard.resolveVaultPath(questionsRelPath).absPath;

        const specMtime = fs.existsSync(specAbs) ? fs.statSync(specAbs).mtimeMs : -1;
        const qMtime = Object.keys(origin).length && fs.existsSync(qAbs) ? fs.statSync(qAbs).mtimeMs : -1;
        const key = JSON.stringify([loaded.resolvedVaultPath, specMtime, qMtime, origin]);
        if (key === cachedKey && cachedText) {
          return cachedText;
        }

        const conventions: OakWritingConvention[] =
          specMtime >= 0
            ? parseWritingSpecMarkdown(fs.readFileSync(specAbs, "utf8"))
            : DEFAULT_WRITING_CONVENTIONS.map((c) => ({
                ...c,
                status: "active" as const,
                source: "builtin",
                createdAt: "",
              }));

        const related =
          qMtime >= 0
            ? parseQuestionsMarkdown(fs.readFileSync(qAbs, "utf8")).filter((q) => matchesQuestionOrigin(q, origin))
            : [];
        const unhandledQuestions = related.filter(isQuestionDecidedPending);
        const active = related.filter((q) => q.status === "open" || q.status === "discussing");

        cachedKey = key;
        cachedText = renderPromptConventionsBlock(conventions, unhandledQuestions, active);
        reportPromptInjectionStatus({
          ok: true,
          conventionsCount: conventions.filter((c) => c.status === "active").length,
          unhandledQuestionsCount: unhandledQuestions.length,
          updatedAt: new Date().toISOString(),
        });
        return cachedText;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportPromptInjectionStatus({
          ok: false,
          error: message,
          conventionsCount: 0,
          unhandledQuestionsCount: 0,
          updatedAt: new Date().toISOString(),
        });
        try {
          ctx.logger?.warn?.(`[obsidian-agent-kit] 系统提示词注入失败：${message}`);
        } catch {
          // ignore logger failures
        }
        return "";
      }
    };

    ctx.inject(["systemPrompt"], (spCtx: any) => {
      if (!spCtx?.systemPrompt || typeof spCtx.systemPrompt.section !== "function") return;
      spCtx.effect(
        () =>
          spCtx.systemPrompt.section({
            name: "obsidian-agent-kit:writing-conventions",
            order: 850,
            interpolate: false,
            // 仅在渲染时确有可识别的会话上下文时展示问题。不能沿用上一次工具调用的会话。
            text: (context?: unknown) => buildLiveSystemSection(questionOrigin(ctx, context ?? spCtx)),
          }),
        "obsidian-agent-kit: live writing conventions section"
      );
    });
  }

  // 注册可视化面板路由（仅通过 DSH 宿主 connection.fetch.register，由宿主执行 Peer 准入校验）
  if (typeof ctx.inject === "function") {
    ctx.inject(["schedule"], (schedCtx: any) => {
      const checkRotate = () => {
        const cfgPath = initialLoaded?.configPath ?? defaultCfgPath;
        void rotateWeeklyNightlySessionIfNeeded(schedCtx, cfgPath);
      };
      checkRotate();
      if (typeof schedCtx.effect === "function") {
        schedCtx.effect(() => {
          const timer = setInterval(checkRotate, 30 * 60 * 1000);
          if (typeof (timer as any).unref === "function") (timer as any).unref();
          return () => clearInterval(timer);
        }, "obsidian-agent-kit: weekly nightly session rotation");
      }
    });

    const fetchHandler = createOakFetchHandler(ctx);
    ctx.inject(["connection"], (connCtx: any) => {
      const fetchRegistry = connCtx?.connection?.fetch;
      if (!fetchRegistry || typeof fetchRegistry.register !== "function") return;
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
  }
}

export default { name, inject, apply };

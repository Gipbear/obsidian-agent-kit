import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { expandHome } from "../config/loader.js";
import { buildCanonicalSkills } from "./skill-templates.js";
import type {
  AdapterContext,
  AdapterInspectResult,
  AdapterSyncResult,
  AgentAdapter,
  CanonicalSkillSpec,
} from "./types.js";

const KEBAB_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MANAGED_START = "<!-- OAK-MANAGED:START -->";
const MANAGED_END = "<!-- OAK-MANAGED:END -->";

export function renderDshSkillFile(spec: CanonicalSkillSpec): string {
  if (!KEBAB_NAME_RE.test(spec.name)) {
    throw new Error(`DSH 技能名称必须为小写连字符格式 (kebab-case): "${spec.name}"`);
  }
  if (spec.description.length < 3 || spec.description.length > 500) {
    throw new Error(`DSH 技能 "${spec.name}" 的 description 长度必须在 3..500 字符之间`);
  }

  const frontmatter = {
    name: spec.name,
    description: spec.description,
    whenToUse: spec.whenToUse,
    "user-invocable": spec.userInvocable,
    "disable-model-invocation": spec.disableModelInvocation,
  };

  const yamlHeader = YAML.stringify(frontmatter, { indent: 2 }).trimEnd();
  return `---\n${yamlHeader}\n---\n\n${spec.bodyMarkdown.trim()}\n`;
}

/**
 * 把受管区块写进已有的 AGENTS.md，区块以外的用户内容原样保留：
 * - 已有一个完整区块：只替换它；多余的完整区块（重复运行或手工复制产生）一并清掉；
 * - 标记残缺（只有 START 或 END、顺序颠倒）：先清掉游离的标记再追加新区块，避免留下无法识别的残片；
 * - 没有区块：追加到末尾。
 */
export function upsertManagedAgentsBlock(existingContent: string, managedBody: string): string {
  const wrapped = `${MANAGED_START}\n${managedBody.trim()}\n${MANAGED_END}`;

  const startIdx = existingContent.indexOf(MANAGED_START);
  const endIdx = startIdx === -1 ? -1 : existingContent.indexOf(MANAGED_END, startIdx + MANAGED_START.length);

  if (startIdx !== -1 && endIdx !== -1) {
    const before = existingContent.slice(0, startIdx).trimEnd();
    const after = stripManagedMarkers(existingContent.slice(endIdx + MANAGED_END.length)).trim();
    const parts = [before, wrapped, after].filter((part) => part.length > 0);
    return `${parts.join("\n\n")}\n`;
  }

  const cleaned = stripManagedMarkers(existingContent).trimEnd();
  return cleaned ? `${cleaned}\n\n${wrapped}\n` : `${wrapped}\n`;
}

/** 删除内容里所有完整的受管区块和游离的单个标记。 */
function stripManagedMarkers(content: string): string {
  let out = content;
  for (;;) {
    const start = out.indexOf(MANAGED_START);
    if (start === -1) break;
    const end = out.indexOf(MANAGED_END, start + MANAGED_START.length);
    if (end === -1) {
      out = out.slice(0, start) + out.slice(start + MANAGED_START.length);
    } else {
      out = out.slice(0, start) + out.slice(end + MANAGED_END.length);
    }
  }
  return out.split(MANAGED_END).join("");
}

/** 先写临时文件再改名，进程中途退出也不会留下写了一半的文件。 */
function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * 覆盖前备份：内容有变化时，把旧内容存到 <dshHome>/.oak-backups/<name>.last（只保留最近一次），
 * 首次接管时再额外存一份永不覆盖的 <name>.orig。备份放在技能目录之外，不会被 DSH 当作技能加载。
 */
function backupBeforeOverwrite(dshHome: string, backupName: string, existing: string, next: string): boolean {
  if (existing === next || !existing.trim()) return false;
  const dir = path.join(dshHome, ".oak-backups");
  const last = path.join(dir, `${backupName}.last`);
  const orig = path.join(dir, `${backupName}.orig`);
  fs.mkdirSync(path.dirname(last), { recursive: true });
  fs.writeFileSync(last, existing, "utf8");
  if (!fs.existsSync(orig)) {
    fs.writeFileSync(orig, existing, "utf8");
  }
  return true;
}

export class DshAdapter implements AgentAdapter {
  public readonly id = "dsh" as const;
  public readonly displayName = "DeepSeek Harness (dsh)";
  public readonly maturity = "ready" as const;

  public async sync(ctx: AdapterContext): Promise<AdapterSyncResult> {
    const dshHome = path.resolve(expandHome(ctx.config.agents.dsh.dshHome));
    const skillsRoot = path.join(dshHome, "skills");
    const specs = buildCanonicalSkills(ctx.config, ctx.oakCliInvocation, ctx.configPath);
    const writtenFiles: string[] = [];
    const backedUp: string[] = [];

    for (const spec of specs) {
      const skillFile = path.join(skillsRoot, spec.name, "SKILL.md");
      const rendered = renderDshSkillFile(spec);
      if (!ctx.dryRun) {
        const previous = fs.existsSync(skillFile) ? fs.readFileSync(skillFile, "utf8") : "";
        if (backupBeforeOverwrite(dshHome, `skills/${spec.name}.SKILL.md`, previous, rendered)) {
          backedUp.push(`skills/${spec.name}`);
        }
        writeFileAtomic(skillFile, rendered);
      }
      writtenFiles.push(skillFile);
    }

    if (ctx.config.agents.dsh.manageGlobalAgentsMd) {
      const agentsMdPath = path.join(dshHome, "AGENTS.md");
      const existing = fs.existsSync(agentsMdPath) ? fs.readFileSync(agentsMdPath, "utf8") : "";
      const managedBody = [
        "# Obsidian Agent Kit 全局路由规则（由 `oak sync --agent dsh` 自动维护）",
        "",
        `- 本地 Obsidian 知识库根目录：\`${ctx.resolvedVaultPath}\`（禁止直接改写 \`${ctx.config.security.readOnlyDirs.join("`、`")}\`，严禁访问 \`${ctx.config.security.denyDirs.join("`、`")}\`）。`,
        "- 经验与日志工具路由（若存在原生 `oak_*` 工具优先调用，支持在 `dsh-remote` 远程会话中直接跨端落盘本机 Obsidian；否则调用 `oak` CLI）：",
        "  0. 首次初始化、配置对齐或切换 Obsidian Vault -> 调用 `skill` 加载 `obsidian-init`，通过 `oak_init` 或 `oak init` 自动探测 `obsidian.json` 并对齐 `.obsidian` 核心插件配置。",
        "  1. 沉淀代码排障、技术方案或底层机制 -> 调用 `skill` 加载 `dev-note`，通过 `oak_card_create`（`domain: \"dev\"`）或 `oak card create --domain dev` 落盘。",
        "  2. 沉淀日常工作经验、沟通套路或流程 SOP -> 调用 `skill` 加载 `work-sop`，通过 `oak_card_create`（`domain: \"work\"`）或 `oak card create --domain work` 落盘。",
        "  3. 记录或补充今日工作日记、待办与会议备忘 -> 调用 `skill` 加载 `daily-log`，通过 `oak_daily_append` 或 `oak daily append` 增量更新。仅用户明确要求时新增正式待办（原生工具传 `userRequestedTodos: true`）；仅凭明确完成证据按原日记日期和待办 ID 回勾。",
        "  4. 每日凌晨总结昨日全工作区会话并自动对账（或配置定时任务） -> 调用 `skill` 加载 `nightly-review`，配合 `oak_sessions_digest`、`oak_daily_append` 与 `schedule_create`。夜间不滚转未完成项、不加 AI 建议。",
        "  5. 检索过往踩坑记录或工作打法 -> 调用 `skill` 加载 `vault-search`，通过 `oak_vault_search` 或 `oak search` 查询。",
        "  6. 通用笔记增删改查（浏览目录、按路径精读、新建/局部编辑/重命名移动可写区笔记、归档或物理删除） -> 优先调用 `oak_note_list`、`oak_note_read`、`oak_note_write`、`oak_note_update`、`oak_note_move`、`oak_note_delete`（或 `oak note <list|read|write|update|move|delete>`）；删除默认软删除归档至 `90_Archive/Deleted/`，仅在用户明确要求彻底删除时传 `permanent: true`。",
        "  7. 普通技术选择自行判断，当前会话能答的问题当场沟通，不进台账。仅用户明确要求记录（`trackReason: \"requested\"`）或跨天/跨会话需外部确认（`trackReason: \"external\"`）才用 `oak_questions` add。用户回答已有问题时，当轮按 ID reply/resolve；不确定对应关系先核对，反问用 `resolve: false` 保持讨论。拍板不等于执行，实际落地后才 mark_handled 并附凭证。",
        "  8. 文章审阅批注与长期《文档编写规范》 -> 调用 `oak_feedback`（读取并应用文章修改建议）、`oak_conventions`（读取或沉淀用户强调的语气/格式/内容规范，文件位于 Vault 根目录 `Writing_Spec.md`）；收到改稿或落地请求时可加载 skill `doc-review`。",
        "- **用户偏好自动沉淀规则**：当用户在对话中纠正文档语气、格式结构，或第二次强调某类写作要求时，主动调用 `oak_conventions`（`action: \"add\"`）写入长期规范；所有新建或修改的卡片、文档、日记必须先遵守 `Writing_Spec.md`。",
        "- **全局文档与笔记文风铁律（终态直述，禁带过程包袱与防御性描述）**：",
        "  - 写任何方案文档、技术卡片或总结时，**只直接描述最终敲定落地的方案本身**。如果同一天讨论中途推翻了方案一改用方案二，或当场修掉了初版问题，严禁把未想好的初版细节写进定稿，禁止反复渲染“相比之前方案改进/优化”、“注意这里已不再采用…”、“为避免再次出现刚才的…”等防御性补丁话术。",
        "  - 若确需体现取舍，在正式方案中最多保留静态客观的「方案对比」模块直陈优劣边界；当天讨论中的转向过程仅在 `50_Daily` 工作日记的「踩坑与转向」简记一句即可。",
      ].join("\n");

      const updated = upsertManagedAgentsBlock(existing, managedBody);
      if (!ctx.dryRun) {
        if (backupBeforeOverwrite(dshHome, "AGENTS.md", existing, updated)) {
          backedUp.push("AGENTS.md");
        }
        writeFileAtomic(agentsMdPath, updated);
      }
      writtenFiles.push(agentsMdPath);
    }

    const allowedDirs = ctx.config.agents.dsh.sandboxAllowedDirKeys.map((key) =>
      path.resolve(ctx.resolvedVaultPath, ctx.config.vault.dirs[key])
    );
    const addDirFlags = allowedDirs.map((dir) => `--add-dir "${dir}"`).join(" ");
    const recommendedLaunchCommand = `dsh --profile cli ${addDirFlags}`;

    return {
      agent: "dsh",
      writtenFiles,
      recommendedLaunchCommand,
      notes: [
        ...(backedUp.length > 0
          ? [`已将被改写文件的旧内容备份到 ${path.join(dshHome, ".oak-backups")}：${backedUp.join("、")}（仅保留最近一次，首次接管前的原始内容另存为 .orig）`]
          : []),
        `已同步 ${specs.length} 个 DSH 原生技能 (${specs.map((s) => s.name).join(", ")})`,
        "在任意业务代码仓库启动 dsh 时附带上方 --add-dir 参数，即可在 workspace-write 沙盒下直接写入 Obsidian 指定目录",
        "使用 DeepSeek-V4.1-Flash 生成卡片或日记时，建议在 dsh 内切换 `/effort low` 提速并避免学术化过度发散",
      ],
    };
  }

  public async inspect(ctx: AdapterContext): Promise<AdapterInspectResult> {
    const dshHome = path.resolve(expandHome(ctx.config.agents.dsh.dshHome));
    const expectedSkills = [
      "obsidian-init",
      "dev-note",
      "work-sop",
      "daily-log",
      "nightly-review",
      "doc-review",
      "vault-search",
    ];
    const presentSkills = expectedSkills.filter((name) =>
      fs.existsSync(path.join(dshHome, "skills", name, "SKILL.md"))
    );
    const agentsMdPath = path.join(dshHome, "AGENTS.md");
    const hasManagedBlock =
      fs.existsSync(agentsMdPath) && fs.readFileSync(agentsMdPath, "utf8").includes(MANAGED_START);

    return {
      agent: "dsh",
      maturity: "ready",
      enabledInConfig: ctx.config.agents.dsh.enabled,
      installed: presentSkills.length === expectedSkills.length,
      details: [
        `DSH 配置目录: ${dshHome} (${fs.existsSync(dshHome) ? "已存在" : "尚未创建"})`,
        `已安装技能 (${presentSkills.length}/${expectedSkills.length}): ${presentSkills.join(", ") || "无"}`,
        `全局 AGENTS.md 受管规则块: ${hasManagedBlock ? "已配置" : "未配置"}`,
      ],
    };
  }
}

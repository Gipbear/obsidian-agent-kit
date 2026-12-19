import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  discoverSystemObsidianVaults,
  getDefaultGlobalConfigPath,
  selectAutoDiscoveredVault,
  writeConfigFile,
} from "../config/loader.js";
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
import { inspectVaultHealth } from "../core/health.js";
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
  listDocFeedback,
  listQuestions,
  listWritingConventions,
  removeDocFeedback,
  removeQuestion,
  removeWritingConvention,
  updateDocFeedback,
  updateQuestion,
  updateWritingConvention,
  type FeedbackScope,
  type FeedbackStatus,
  type QuestionSource,
  type QuestionStatus,
  type WritingConventionCategory,
  type WritingConventionStatus,
} from "../core/collaboration.js";
import {
  detectStaleVaultFiles,
  loadOrBootstrapConfig,
  scaffoldVaultDirectories,
  searchVaultNotes,
  type VaultFileRefreshReport,
} from "../core/vault.js";
import { getAdapter, listAdapters } from "../adapters/index.js";

function resolveDefaultOakCliInvocation(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const pkgRoot = path.resolve(path.dirname(currentFile), "../..");
  const binScript = path.join(pkgRoot, "bin", "oak.js");
  if (fs.existsSync(binScript)) {
    return `node "${binScript}"`;
  }
  return "oak";
}

function readStdinSync(): string {
  return fs.readFileSync(0, "utf8");
}

function printHelp(): void {
  const help = `obsidian-agent-kit (oak) — 配置驱动的 Obsidian 操作内核与多 Agent 技能套件

用法:
  oak <command> [options]

核心命令:
  init            初始化统一配置文件并创建 Obsidian 标准目录与 WorkOS.base 视图
  sync            编译并同步技能与全局路由规则至目标 Agent（一期默认: --agent dsh）
  doctor          诊断配置文件、Obsidian 连接通道、目录权限与 Agent 技能安装状态
  adapters        查看当前已就绪与二期预留的 Agent 适配器列表
  card create     校验固定 6 节结构、脱敏审查并写入技术卡 (dev) 或职场打法卡 (work)
  daily append    按章节增量合并更新每日工作日记（支持勾选已完成待办与述职高光标记）
  search <query>  在遵守隐私黑名单的前提下快速检索库内卡片与日记
  note list       列出可读笔记清单（支持 --dir 按子目录过滤并显示是否可写）
  note read       按相对路径读取单篇笔记原文与 Frontmatter 元数据
  note write      在可写区新建或覆盖通用 Markdown 笔记（如 00_Inbox / 30_Projects）
  note update     对可写区已有笔记做局部替换 (--old/--new)、章节追加 (--append) 或前置插入 (--prepend)
  note move       在可写区之间重命名或移动笔记
  note delete     删除可写区笔记（默认软删除归档至 90_Archive/Deleted/，加 --permanent 执行物理删除）
  question <op>   管理待决策问题台账（list | add | reply | resolve | reopen | remove）
  feedback <op>   管理文章审阅修改建议队列（list | add | apply | remove）
  spec <op>       管理长期《文档编写规范与用户偏好》（list | add | remove）

常用示例:
  oak init --vault ~/ObsidianVault
  oak sync --agent dsh
  oak doctor
  cat card.md | oak card create --domain dev --stdin
  oak daily append --focus "支付联调" --progress "慢SQL从4.2s降到180ms" --done "联调回调" --highlight
  oak search "慢SQL 索引" --domain dev --json

全局选项:
  --config <path> 显式指定配置文件路径（默认依次查找 ./obsidian.config.yaml 与 ~/.config/obsidian-agent-kit/config.yaml）
  --json          以结构化 JSON 格式输出结果（便于 Agent 调用解析）
  -h, --help      查看帮助信息
`;
  process.stdout.write(help);
}

function printVaultFileRefresh(report: VaultFileRefreshReport | undefined): void {
  if (!report) return;
  if (report.files.length === 0) {
    process.stdout.write(`Vault 文件版本: AGENTS.md 与 WorkOS.base 均与内置版本一致，无需刷新。\n`);
    return;
  }
  const apply = report.mode === "apply";
  process.stdout.write(
    apply
      ? `\n已用内置版本覆盖以下 Vault 文件（旧文件已归档）:\n`
      : `\n[预览模式] 以下 Vault 文件与内置版本不同（- 为 Vault 当前内容，+ 为内置新版），未写入任何文件:\n`
  );
  for (const file of report.files) {
    process.stdout.write(`\n  ${file.relPath}  (+${file.added} / -${file.removed})\n`);
    for (const line of file.diffLines) {
      process.stdout.write(`    ${line}\n`);
    }
    if (file.truncated) {
      process.stdout.write(`    ... 其余差异已省略（每文件最多显示 40 行）\n`);
    }
    if (file.archivedTo) {
      process.stdout.write(`    旧文件已归档至: ${file.archivedTo}\n`);
    }
  }
  if (!apply) {
    process.stdout.write(`\n确认覆盖请追加 --apply（覆盖前旧文件会归档到归档目录的 vault-files-legacy/<日期>/）。\n`);
  }
}

async function cmdInit(rawArgs: string[]): Promise<void> {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      vault: { type: "string" },
      config: { type: "string" },
      local: { type: "boolean", default: false },
      "dsh-home": { type: "string" },
      force: { type: "boolean", default: false },
      "refresh-templates": { type: "boolean", default: false },
      "include-vault-files": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  if (values["include-vault-files"] && !values["refresh-templates"]) {
    throw new Error("--include-vault-files 需与 --refresh-templates 一起使用");
  }
  if (values.apply && !values["include-vault-files"]) {
    throw new Error("--apply 需与 --refresh-templates --include-vault-files 一起使用（默认仅预览 diff，不写文件）");
  }

  const targetConfigPath =
    values.config ??
    (values.local
      ? path.resolve(process.cwd(), "obsidian.config.yaml")
      : getDefaultGlobalConfigPath());

  if (!values.force && !values.vault && fs.existsSync(targetConfigPath)) {
    const loaded = loadOrBootstrapConfig(targetConfigPath);
    const guard = new VaultSecurityGuard(loaded.config);
    const scaffolded = scaffoldVaultDirectories(loaded.config, guard, {
      force: false,
      refreshTemplates: values["refresh-templates"],
      includeVaultFiles: values["include-vault-files"],
      apply: values.apply,
    });
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify({ reusedExistingConfig: true, configPath: loaded.configPath, vaultPath: loaded.resolvedVaultPath, ...scaffolded }, null, 2)}\n`
      );
      return;
    }
    process.stdout.write(
      `已存在配置文件 (${loaded.configPath})，已补齐缺失的知识库目录、视图与 Obsidian 核心插件配置（如需重写配置请加 --force）。\n`
    );
    if (scaffolded.configuredObsidianFiles.length > 0) {
      process.stdout.write(`对齐 Obsidian 配置: ${scaffolded.configuredObsidianFiles.join(", ")}\n`);
    }
    printVaultFileRefresh(scaffolded.vaultFileRefresh);
    return;
  }

  let targetVaultPath = values.vault;
  let autoDetectedVault = false;
  if (!targetVaultPath) {
    const discovered = discoverSystemObsidianVaults();
    const pick = selectAutoDiscoveredVault(discovered);
    if (pick.selected) {
      targetVaultPath = pick.selected.path;
      autoDetectedVault = true;
    } else {
      const existingList = discovered.filter((v) => v.exists);
      const hint =
        existingList.length > 1
          ? `本机检测到多个 Obsidian 知识库，请通过 --vault 明确指定其中一个:\n${existingList.map((v) => `  - "${v.path}"${v.open ? " [当前打开]" : ""}`).join("\n")}`
          : "未在本机 Obsidian 配置中探测到现成知识库，请通过 --vault <路径> 指定，例如: oak init --vault \"~/Documents/Obsidian Vault\"";
      throw new Error(hint);
    }
  }

  if (!values.force && fs.existsSync(targetConfigPath)) {
    const loaded = loadOrBootstrapConfig(targetConfigPath);
    const guard = new VaultSecurityGuard(loaded.config);
    const scaffolded = scaffoldVaultDirectories(loaded.config, guard, {
      force: false,
      refreshTemplates: values["refresh-templates"],
      includeVaultFiles: values["include-vault-files"],
      apply: values.apply,
    });
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify({ reusedExistingConfig: true, configPath: loaded.configPath, vaultPath: loaded.resolvedVaultPath, ...scaffolded }, null, 2)}\n`
      );
      return;
    }
    process.stdout.write(
      `已存在配置文件 (${loaded.configPath})，已补齐缺失的知识库目录、视图与 Obsidian 核心插件配置（如需切换 Vault 或重写配置请加 --force）。\n`
    );
    if (scaffolded.configuredObsidianFiles.length > 0) {
      process.stdout.write(`对齐 Obsidian 配置: ${scaffolded.configuredObsidianFiles.join(", ")}\n`);
    }
    printVaultFileRefresh(scaffolded.vaultFileRefresh);
    return;
  }

  const written = writeConfigFile(targetConfigPath, {
    vault: { path: targetVaultPath },
    ...(values["dsh-home"]
      ? {
          agents: {
            dsh: {
              enabled: true,
              dshHome: values["dsh-home"],
              manageGlobalAgentsMd: true,
              sandboxAllowedDirKeys: ["devNotes", "workSops", "dailyLogs", "inbox"],
            },
            opencode: { enabled: false, configDir: "~/.config/opencode" },
            cursor: { enabled: false, rulesDir: ".cursor/rules" },
          },
        }
      : {}),
  });

  const guard = new VaultSecurityGuard(written.config);
  const scaffolded = scaffoldVaultDirectories(written.config, guard, { force: values.force });

  if (values.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          autoDetectedVault,
          configPath: written.configPath,
          vaultPath: written.resolvedVaultPath,
          ...scaffolded,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  process.stdout.write(`配置已生成: ${written.configPath}\n`);
  process.stdout.write(
    `Obsidian 知识库目录已就绪${autoDetectedVault ? "（自动从系统 obsidian.json 识别）" : ""}: ${written.resolvedVaultPath}\n`
  );
  if (scaffolded.createdDirs.length > 0) {
    process.stdout.write(`新建子目录: ${scaffolded.createdDirs.join(", ")}\n`);
  }
  if (scaffolded.writtenFiles.length > 0) {
    process.stdout.write(`写入库级文件: ${scaffolded.writtenFiles.join(", ")}\n`);
  }
  if (scaffolded.configuredObsidianFiles.length > 0) {
    process.stdout.write(`对齐 Obsidian 核心插件配置: ${scaffolded.configuredObsidianFiles.join(", ")}\n`);
  }
  process.stdout.write(`\n下一步请运行: oak sync --agent dsh\n`);
}

async function cmdSync(rawArgs: string[]): Promise<void> {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      agent: { type: "string", default: "dsh" },
      config: { type: "string" },
      "oak-bin": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const loaded = loadOrBootstrapConfig(values.config);
  const adapter = getAdapter(values.agent ?? "dsh");
  const result = await adapter.sync({
    config: loaded.config,
    configPath: loaded.configPath,
    resolvedVaultPath: loaded.resolvedVaultPath,
    oakCliInvocation: values["oak-bin"] ?? resolveDefaultOakCliInvocation(),
    dryRun: values["dry-run"],
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(
    `${values["dry-run"] ? "[预览模式] " : ""}已完成 ${adapter.displayName} 同步:\n`
  );
  for (const file of result.writtenFiles) {
    process.stdout.write(`  - ${file}\n`);
  }
  if (result.recommendedLaunchCommand) {
    process.stdout.write(`\n推荐启动命令（建议写入 ~/.bashrc 或 ~/.zshrc 别名）:\n  ${result.recommendedLaunchCommand}\n`);
  }
  for (const note of result.notes) {
    process.stdout.write(`  * ${note}\n`);
  }
}

async function cmdDoctor(rawArgs: string[]): Promise<void> {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend, statuses } = await resolveBackend(loaded.config, guard, { fresh: true });

  const adapterChecks = await Promise.all(
    listAdapters().map((adapter) =>
      adapter.inspect({
        config: loaded.config,
        configPath: loaded.configPath,
        resolvedVaultPath: loaded.resolvedVaultPath,
        oakCliInvocation: resolveDefaultOakCliInvocation(),
      })
    )
  );

  const report = {
    configPath: loaded.configPath,
    vaultPath: loaded.resolvedVaultPath,
    vaultExists: fs.existsSync(loaded.resolvedVaultPath),
    activeBackend: backend.kind,
    backendProbes: statuses,
    security: {
      readOnlyDirs: loaded.config.security.readOnlyDirs,
      denyDirs: loaded.config.security.denyDirs,
      blockSecretsOnWrite: loaded.config.security.blockSecretsOnWrite,
    },
    adapters: adapterChecks,
    vaultFiles: detectStaleVaultFiles(loaded.config, guard),
    vaultHealth: inspectVaultHealth(loaded.config, guard),
  };

  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  process.stdout.write(`=== Obsidian Agent Kit 环境诊断 ===\n`);
  process.stdout.write(`配置文件  : ${report.configPath}\n`);
  process.stdout.write(`知识库路径: ${report.vaultPath} (${report.vaultExists ? "正常" : "目录不存在"})\n`);
  process.stdout.write(`当前激活通道: ${report.activeBackend}\n\n`);
  process.stdout.write(`[Obsidian 连接通道检测]\n`);
  for (const st of statuses) {
    process.stdout.write(`  - ${st.kind}: ${st.available ? "可用" : "未就绪"} (${st.detail})\n`);
  }
  process.stdout.write(`\n[安全读写边界]\n`);
  process.stdout.write(`  - 只读保护区: ${report.security.readOnlyDirs.join(", ")}\n`);
  process.stdout.write(`  - 私密禁区  : ${report.security.denyDirs.join(", ")}\n`);
  process.stdout.write(`\n[Vault 文件版本]\n`);
  for (const f of report.vaultFiles.files) {
    process.stdout.write(`  - ${f.relPath}: ${f.status}\n`);
  }
  if (report.vaultFiles.hint) {
    process.stdout.write(`  提示: ${report.vaultFiles.hint}\n`);
  }
  const { score, orphanCount, brokenLinkCount, staleDraftCount } = report.vaultHealth;
  process.stdout.write(`\n[知识库健康度]\n`);
  process.stdout.write(`  - 健康分: ${score}/100\n`);
  process.stdout.write(`  - 孤立笔记: ${orphanCount}，断链: ${brokenLinkCount}，陈旧草稿: ${staleDraftCount}\n`);
  process.stdout.write(`\n[多 Agent 适配器状态]\n`);
  for (const ad of adapterChecks) {
    process.stdout.write(
      `  - ${ad.agent} [${ad.maturity === "ready" ? "一期已就绪" : "二期预留"}]: ${ad.installed ? "已安装同步" : "未同步"}\n`
    );
    for (const detail of ad.details) {
      process.stdout.write(`      ${detail}\n`);
    }
  }
}

async function cmdAdapters(rawArgs: string[]): Promise<void> {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const rows = listAdapters().map((a) => ({
    id: a.id,
    displayName: a.displayName,
    maturity: a.maturity,
  }));

  if (values.json) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }

  for (const row of rows) {
    process.stdout.write(
      `- ${row.id.padEnd(10)} | ${row.displayName.padEnd(24)} | ${row.maturity === "ready" ? "一期已就绪" : "二期预留接口"}\n`
    );
  }
}

async function cmdCardCreate(rawArgs: string[]): Promise<void> {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      domain: { type: "string", default: "dev" },
      kind: { type: "string" },
      title: { type: "string" },
      tldr: { type: "string" },
      rule: { type: "string" },
      scenario: { type: "string" },
      solution: { type: "string" },
      rationale: { type: "string" },
      boundaries: { type: "string" },
      verification: { type: "string" },
      stack: { type: "string" },
      tags: { type: "string" },
      links: { type: "string" },
      stdin: { type: "boolean", default: false },
      file: { type: "string" },
      "delete-file": { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      overwrite: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  if (values.domain !== "dev" && values.domain !== "work") {
    throw new Error(`--domain 仅支持 "dev" 或 "work"，当前值: "${values.domain}"`);
  }
  const domain = values.domain as CardDomain;

  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);

  let result;
  if (values.stdin || values.file) {
    const resolvedInputFile = values.file ? path.resolve(values.file) : undefined;
    const rawMarkdown = resolvedInputFile
      ? fs.readFileSync(resolvedInputFile, "utf8")
      : readStdinSync();
    result = await saveValidatedRawCard(loaded.config, guard, backend, {
      domain,
      title: values.title,
      rawMarkdown,
      strictStyle: values.strict,
      overwrite: values.overwrite,
    });
    if (resolvedInputFile && values["delete-file"] && fs.existsSync(resolvedInputFile)) {
      fs.unlinkSync(resolvedInputFile);
    }
  } else {
    if (!values.title || !values.tldr || !values.scenario || !values.solution || !values.boundaries) {
      throw new Error(
        "结构化创建卡片需提供 --title, --tldr, --scenario, --solution, --boundaries（可选 --rationale, --verification），或使用 --stdin 直接传入完整的 6 节 Markdown"
      );
    }
    const defaultKind = domain === "dev" ? "troubleshooting" : "sop";
    result = await saveStructuredCard(loaded.config, guard, backend, {
      domain,
      kind: (values.kind ?? defaultKind) as DevCardKind | WorkCardKind,
      title: values.title,
      tldr: values.tldr,
      oneLineRule: values.rule,
      scenario: values.scenario,
      solution: values.solution,
      rationale: values.rationale,
      boundaries: values.boundaries,
      verification: values.verification,
      stack: values.stack ? values.stack.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      tags: values.tags ? values.tags.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      relatedLinks: values.links ? values.links.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      strictStyle: values.strict,
      overwrite: values.overwrite,
    });
  }

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(`知识卡片已落盘: ${result.absPath}\n`);
  if (result.autoDiscoveredLinks.length > 0) {
    process.stdout.write(`自动关联库内已有卡片: ${result.autoDiscoveredLinks.map((l) => `[[${l}]]`).join(", ")}\n`);
  }
  if (result.styleWarnings.length > 0) {
    process.stdout.write(`文风提醒（检测到官腔套话，建议精简）: ${result.styleWarnings.join("、")}\n`);
  }
}

async function cmdDailyAppend(rawArgs: string[]): Promise<void> {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      date: { type: "string" },
      focus: { type: "string" },
      highlight: { type: "boolean" },
      "no-highlight": { type: "boolean" },
      "yesterday-date": { type: "string" },
      "yesterday-summary": { type: "string", multiple: true },
      progress: { type: "string", multiple: true },
      "consolidate-progress": { type: "string", multiple: true },
      todo: { type: "string", multiple: true },
      done: { type: "string", multiple: true },
      "done-id": { type: "string", multiple: true },
      "done-by": { type: "string" },
      insight: { type: "string", multiple: true },
      memo: { type: "string", multiple: true },
      strict: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);

  const result = await appendDailyLog(loaded.config, guard, backend, {
    date: values.date,
    focus: values.focus,
    highlight: values.highlight ? true : values["no-highlight"] ? false : undefined,
    yesterdayDate: values["yesterday-date"],
    yesterdaySummary: values["yesterday-summary"],
    progress: values.progress,
    consolidateProgress: values["consolidate-progress"],
    todos: values.todo,
    doneIds: values["done-id"],
    doneMatches: values.done,
    doneBy: values["done-by"],
    insights: values.insight,
    memos: values.memo,
    strictStyle: values.strict,
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(
    `${result.createdNew ? "已新建" : "已增量更新"}工作日记: ${result.absPath}${result.highlight ? " [已标记述职高光]" : ""}\n`
  );
  if (result.checkedOffCount > 0) {
    process.stdout.write(`自动勾选已完成待办: ${result.checkedOffCount} 项\n`);
  }
  if (result.styleWarnings.length > 0) {
    process.stdout.write(`文风提醒（检测到官腔套话）: ${result.styleWarnings.join("、")}\n`);
  }
}

async function cmdSearch(rawArgs: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      domain: { type: "string" },
      limit: { type: "string", default: "10" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const query = positionals.join(" ");
  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);

  const hits = await searchVaultNotes(backend, query, {
    domain: values.domain,
    limit: Number.parseInt(values.limit ?? "10", 10) || 10,
    excludeDirs: [loaded.config.vault.dirs.archive, loaded.config.vault.dirs.templates],
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(hits, null, 2)}\n`);
    return;
  }

  if (hits.length === 0) {
    process.stdout.write("未检索到匹配的笔记。\n");
    return;
  }

  for (const hit of hits) {
    process.stdout.write(
      `- [${hit.domain ?? hit.kind ?? "note"}] ${hit.title} (${hit.relPosixPath})${hit.tldr ? `\n    结论: ${hit.tldr}` : ""}\n`
    );
  }
}

async function cmdNoteList(rawArgs: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      dir: { type: "string" },
      limit: { type: "string", default: "200" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);

  const result = await listVaultNotes(guard, backend, {
    dir: values.dir ?? positionals[0],
    limit: Number.parseInt(values.limit ?? "200", 10) || 200,
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(`共匹配 ${result.totalMatched} 篇笔记（显示前 ${result.notes.length} 篇）:\n`);
  for (const note of result.notes) {
    process.stdout.write(`- [${note.writable ? "rw" : "ro"}] ${note.relPosixPath}\n`);
  }
}

async function cmdNoteRead(rawArgs: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      path: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const targetPath = values.path ?? positionals[0];
  if (!targetPath) {
    throw new Error("请提供要读取的笔记相对路径，例如: oak note read \"40_AI_Drafts/Dev/xxx.md\"");
  }

  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);
  const result = await readVaultNote(guard, backend, targetPath);

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(result.content.endsWith("\n") ? result.content : `${result.content}\n`);
}

async function cmdNoteWrite(rawArgs: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      path: { type: "string" },
      content: { type: "string" },
      file: { type: "string" },
      "delete-file": { type: "boolean", default: false },
      stdin: { type: "boolean", default: false },
      overwrite: { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const targetPath = values.path ?? positionals[0];
  if (!targetPath) {
    throw new Error("请提供目标笔记相对路径，例如: oak note write \"00_Inbox/idea.md\" --content \"...\"");
  }

  const resolvedInputFile = values.file ? path.resolve(values.file) : undefined;
  const content =
    values.content !== undefined
      ? values.content
      : resolvedInputFile
        ? fs.readFileSync(resolvedInputFile, "utf8")
        : values.stdin
          ? readStdinSync()
          : undefined;

  if (content === undefined) {
    throw new Error("请通过 --content、--file 或 --stdin 提供笔记正文内容");
  }

  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);

  const result = await writeVaultNote(guard, backend, {
    path: targetPath,
    content,
    overwrite: values.overwrite,
    strictStyle: values.strict,
  });

  if (resolvedInputFile && values["delete-file"] && fs.existsSync(resolvedInputFile)) {
    fs.unlinkSync(resolvedInputFile);
  }

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(`${result.createdNew ? "已新建" : "已覆盖更新"}笔记: ${result.absPath}\n`);
}

async function cmdNoteUpdate(rawArgs: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      path: { type: "string" },
      mode: { type: "string" },
      old: { type: "string" },
      new: { type: "string" },
      all: { type: "boolean", default: false },
      append: { type: "string" },
      prepend: { type: "string" },
      heading: { type: "string" },
      content: { type: "string" },
      file: { type: "string" },
      "delete-file": { type: "boolean", default: false },
      stdin: { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const targetPath = values.path ?? positionals[0];
  if (!targetPath) {
    throw new Error("请提供待更新的笔记相对路径，例如: oak note update \"30_Projects/plan.md\" --append \"- 新增事项\"");
  }

  const resolvedInputFile = values.file ? path.resolve(values.file) : undefined;
  const externalBody = resolvedInputFile
    ? fs.readFileSync(resolvedInputFile, "utf8")
    : values.stdin
      ? readStdinSync()
      : values.content;

  let mode: UpdateNoteMode;
  let content: string | undefined;

  if (values.mode) {
    mode = values.mode as UpdateNoteMode;
    content = values.append ?? values.prepend ?? externalBody;
  } else if (values.old !== undefined) {
    mode = "replace";
  } else if (values.append !== undefined) {
    mode = "append";
    content = values.append;
  } else if (values.prepend !== undefined) {
    mode = "prepend";
    content = values.prepend;
  } else if (externalBody !== undefined) {
    mode = values.heading ? "append" : "overwrite";
    content = externalBody;
  } else {
    throw new Error("请指定更新操作：局部替换 (--old/--new)、追加 (--append)、前置插入 (--prepend) 或全文替换 (--content/--file/--stdin)");
  }

  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);

  const result = await updateVaultNote(guard, backend, {
    path: targetPath,
    mode,
    oldString: values.old,
    newString: values.new ?? "",
    replaceAll: values.all,
    content,
    heading: values.heading,
    strictStyle: values.strict,
  });

  if (resolvedInputFile && values["delete-file"] && fs.existsSync(resolvedInputFile)) {
    fs.unlinkSync(resolvedInputFile);
  }

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(`已更新笔记 (${result.mode}): ${result.absPath}\n`);
}

async function cmdNoteMove(rawArgs: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      overwrite: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const fromPath = values.from ?? positionals[0];
  const toPath = values.to ?? positionals[1];
  if (!fromPath || !toPath) {
    throw new Error("请提供源路径与目标路径，例如: oak note move \"00_Inbox/draft.md\" \"30_Projects/draft.md\"");
  }

  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);

  const result = await moveVaultNote(guard, backend, {
    fromPath,
    toPath,
    overwrite: values.overwrite,
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(`已移动笔记: ${result.fromRelPosixPath} -> ${result.toRelPosixPath}\n`);
}

async function cmdNoteDelete(rawArgs: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      path: { type: "string" },
      permanent: { type: "boolean", default: false },
      hard: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const targetPath = values.path ?? positionals[0];
  if (!targetPath) {
    throw new Error("请提供要删除的笔记相对路径，例如: oak note delete \"40_AI_Drafts/Dev/old.md\"");
  }

  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);

  const result = await deleteVaultNote(loaded.config, guard, backend, {
    path: targetPath,
    permanent: Boolean(values.permanent || values.hard),
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (result.mode === "permanent") {
    process.stdout.write(`已永久物理删除笔记: ${result.deletedRelPosixPath}\n`);
  } else {
    process.stdout.write(`已软删除并归档笔记: ${result.deletedRelPosixPath} -> ${result.archivedToRelPosixPath}\n`);
  }
}

function extractLeadingGlobalArgs(argv: string[]): { remaining: string[]; globalConfig?: string } {
  const remaining: string[] = [];
  let globalConfig: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--config" && i + 1 < argv.length) {
      globalConfig = argv[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith("--config=")) {
      globalConfig = token.slice("--config=".length);
      continue;
    }
    remaining.push(token);
  }

  return { remaining, globalConfig };
}

function injectGlobalConfig(subArgs: string[], globalConfig?: string): string[] {
  if (!globalConfig) {
    return subArgs;
  }
  if (subArgs.includes("--config") || subArgs.some((arg) => arg.startsWith("--config="))) {
    return subArgs;
  }
  return ["--config", globalConfig, ...subArgs];
}

export async function runCli(argv = process.argv.slice(2)): Promise<void> {
  const { remaining, globalConfig } = extractLeadingGlobalArgs(argv);

  if (remaining.length === 0 || remaining[0] === "-h" || remaining[0] === "--help") {
    printHelp();
    return;
  }

  const [first, second, ...rest] = remaining;
  if (second === "-h" || second === "--help") {
    printHelp();
    return;
  }

  if (first === "init") {
    await cmdInit(injectGlobalConfig(remaining.slice(1), globalConfig));
    return;
  }
  if (first === "sync") {
    await cmdSync(injectGlobalConfig(remaining.slice(1), globalConfig));
    return;
  }
  if (first === "doctor") {
    await cmdDoctor(injectGlobalConfig(remaining.slice(1), globalConfig));
    return;
  }
  if (first === "adapters") {
    await cmdAdapters(remaining.slice(1));
    return;
  }
  if (first === "card" && second === "create") {
    await cmdCardCreate(injectGlobalConfig(rest, globalConfig));
    return;
  }
  if (first === "daily" && second === "append") {
    await cmdDailyAppend(injectGlobalConfig(rest, globalConfig));
    return;
  }
  if (first === "search") {
    await cmdSearch(injectGlobalConfig(remaining.slice(1), globalConfig));
    return;
  }
  if (first === "note") {
    if (second === "list") {
      await cmdNoteList(injectGlobalConfig(rest, globalConfig));
      return;
    }
    if (second === "read") {
      await cmdNoteRead(injectGlobalConfig(rest, globalConfig));
      return;
    }
    if (second === "write" || second === "create") {
      await cmdNoteWrite(injectGlobalConfig(rest, globalConfig));
      return;
    }
    if (second === "update" || second === "edit") {
      await cmdNoteUpdate(injectGlobalConfig(rest, globalConfig));
      return;
    }
    if (second === "move" || second === "rename") {
      await cmdNoteMove(injectGlobalConfig(rest, globalConfig));
      return;
    }
    if (second === "delete" || second === "rm") {
      await cmdNoteDelete(injectGlobalConfig(rest, globalConfig));
      return;
    }
  }

  if (first === "question") {
    await cmdQuestion(second, injectGlobalConfig(rest, globalConfig));
    return;
  }
  if (first === "feedback") {
    await cmdFeedback(second, injectGlobalConfig(rest, globalConfig));
    return;
  }
  if (first === "spec") {
    await cmdSpec(second, injectGlobalConfig(rest, globalConfig));
    return;
  }

  throw new Error(`未知命令: "${argv.join(" ")}"。请运行 oak --help 查看可用命令。`);
}

async function cmdQuestion(sub: string | undefined, rawArgs: string[]): Promise<void> {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      status: { type: "string" },
      id: { type: "string" },
      question: { type: "string" },
      context: { type: "string" },
      related: { type: "string" },
      reply: { type: "string" },
      source: { type: "string" },
      keep: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);
  const op = sub ?? "list";

  if (op === "list") {
    const items = await listQuestions(
      loaded.config,
      guard,
      backend,
      values.status ? { status: values.status as QuestionStatus | "unhandled_resolved" } : undefined
    );
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
    return;
  }
  if (op === "add") {
    if (!values.question) throw new Error("oak question add 需传入 --question");
    const res = await addQuestion(loaded.config, guard, backend, {
      question: values.question,
      context: values.context,
      relatedPath: values.related,
      source: (values.source as QuestionSource | undefined) ?? "user",
    });
    process.stdout.write(`${JSON.stringify(res.item, null, 2)}\n`);
    return;
  }
  if (!values.id) throw new Error(`oak question ${op} 需传入 --id`);
  if (op === "reply" || op === "resolve") {
    const res = await updateQuestion(loaded.config, guard, backend, {
      id: values.id,
      ...(values.reply !== undefined ? { reply: values.reply } : {}),
      status: values.keep ? undefined : "resolved",
    });
    process.stdout.write(`${JSON.stringify(res.item, null, 2)}\n`);
    return;
  }
  if (op === "reopen") {
    const res = await updateQuestion(loaded.config, guard, backend, { id: values.id, status: "open" });
    process.stdout.write(`${JSON.stringify(res.item, null, 2)}\n`);
    return;
  }
  if (op === "remove") {
    const remaining = await removeQuestion(loaded.config, guard, backend, values.id);
    process.stdout.write(`${JSON.stringify({ ok: true, remainingCount: remaining.length }, null, 2)}\n`);
    return;
  }
  throw new Error(`未知 question 子命令: ${op}`);
}

async function cmdFeedback(sub: string | undefined, rawArgs: string[]): Promise<void> {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      status: { type: "string" },
      path: { type: "string" },
      scope: { type: "string" },
      comment: { type: "string" },
      promote: { type: "boolean", default: false },
      id: { type: "string" },
      resolution: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);
  const op = sub ?? "list";

  if (op === "list") {
    const items = await listDocFeedback(loaded.config, guard, backend, {
      status: values.status as FeedbackStatus | undefined,
      targetPath: values.path,
    });
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
    return;
  }
  if (op === "add") {
    if (!values.path || !values.comment) throw new Error("oak feedback add 需传入 --path 与 --comment");
    const res = await addDocFeedback(loaded.config, guard, backend, {
      targetPath: values.path,
      scope: (values.scope as FeedbackScope | undefined) ?? "general",
      comment: values.comment,
      promoteToSpec: values.promote,
    });
    process.stdout.write(`${JSON.stringify(res.item, null, 2)}\n`);
    return;
  }
  if (!values.id) throw new Error(`oak feedback ${op} 需传入 --id`);
  if (op === "apply") {
    const res = await updateDocFeedback(loaded.config, guard, backend, {
      id: values.id,
      status: "applied",
      resolution: values.resolution,
    });
    process.stdout.write(`${JSON.stringify(res.item, null, 2)}\n`);
    return;
  }
  if (op === "remove") {
    const remaining = await removeDocFeedback(loaded.config, guard, backend, values.id);
    process.stdout.write(`${JSON.stringify({ ok: true, remainingCount: remaining.length }, null, 2)}\n`);
    return;
  }
  throw new Error(`未知 feedback 子命令: ${op}`);
}

async function cmdSpec(sub: string | undefined, rawArgs: string[]): Promise<void> {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      config: { type: "string" },
      status: { type: "string" },
      category: { type: "string" },
      rule: { type: "string" },
      reason: { type: "string" },
      source: { type: "string" },
      candidate: { type: "boolean", default: false },
      id: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const loaded = loadOrBootstrapConfig(values.config);
  const guard = new VaultSecurityGuard(loaded.config);
  const { backend } = await resolveBackend(loaded.config, guard);
  const op = sub ?? "list";

  if (op === "list") {
    const statusFilter =
      values.status === "active" || values.status === "candidate"
        ? (values.status as WritingConventionStatus)
        : undefined;
    const items = await listWritingConventions(
      loaded.config,
      guard,
      backend,
      statusFilter ? { status: statusFilter } : undefined
    );
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
    return;
  }
  if (op === "add") {
    if (!values.rule) throw new Error("oak spec add 需传入 --rule");
    const res = await addWritingConvention(loaded.config, guard, backend, {
      category: (values.category as WritingConventionCategory | undefined) ?? "tone",
      status: values.candidate ? "candidate" : "active",
      rule: values.rule,
      reason: values.reason,
      source: values.source ?? "cli",
    });
    process.stdout.write(`${JSON.stringify(res.item, null, 2)}\n`);
    return;
  }
  if (op === "approve") {
    if (!values.id) throw new Error("oak spec approve 需传入 --id");
    const res = await updateWritingConvention(loaded.config, guard, backend, {
      id: values.id,
      status: "active",
      ...(values.category ? { category: values.category as WritingConventionCategory } : {}),
      ...(values.rule ? { rule: values.rule } : {}),
    });
    process.stdout.write(`${JSON.stringify(res.item, null, 2)}\n`);
    return;
  }
  if (op === "remove") {
    if (!values.id) throw new Error("oak spec remove 需传入 --id");
    const remaining = await removeWritingConvention(loaded.config, guard, backend, values.id);
    process.stdout.write(`${JSON.stringify({ ok: true, remainingCount: remaining.length }, null, 2)}\n`);
    return;
  }
  throw new Error(`未知 spec 子命令: ${op}`);
}

const invokedDirectly =
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.normalize("cli/index.js")) ||
  (process.argv[1] && path.resolve(process.argv[1]).endsWith(path.normalize("cli/index.ts"))) ||
  (process.argv[1] && path.resolve(process.argv[1]).endsWith(path.normalize("bin/oak.js")));

if (invokedDirectly) {
  runCli().catch((err) => {
    process.stderr.write(`[oak 错误] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

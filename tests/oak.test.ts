import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { reportPromptInjectionStatus } from "../src/adapters/dsh-api.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addWritingConvention,
  apply,
  appendDailyLog,
  buildOakPanelSnapshot,
  buildVaultActivityHeatmap,
  commitVaultChangesIfRepo,
  createOakFetchHandler,
  dispatchOakPanelAction,
  DshAdapter,
  FilesystemBackend,
  formatLocalDate,
  getAdapter,
  getUsageStatePath,
  inspectVaultHealth,
  launchObsidianUri,
  listWritingConventions,
  loadConfig,
  NIGHTLY_SCHEDULE_MARKER,
  NIGHTLY_WEEKLY_REPORT_MARKER,
  parseQuestionsMarkdown,
  parseWritingSpecMarkdown,
  readOakUsageDailyMap,
  readOakUsageSummary,
  recordOakToolUsage,
  renderPromptConventionsBlock,
  resolveBackend,
  rotateWeeklyNightlySessionIfNeeded,
  saveStructuredCard,
  saveValidatedRawCard,
  scaffoldVaultDirectories,
  searchVaultNotes,
  updateWritingConvention,
  VaultSecurityGuard,
  writeConfigFile,
  writeNightlyPluginState,
} from "../src/index.js";

// 测试需要通过工具参数 / 面板请求传入隔离用的 configPath；生产环境默认忽略这些覆盖项（见 toolOverridesAllowed）。
process.env.OAK_ALLOW_TOOL_OVERRIDES = "1";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("obsidian-agent-kit core & DSH adapter", () => {
  it("initializes config, scaffolds vault, and enforces security boundaries", async () => {
    const root = makeTempDir("oak-vault-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "MyVault");

    writeConfigFile(cfgFile, { vault: { path: vaultDir } });
    const loaded = loadConfig(cfgFile);
    const guard = new VaultSecurityGuard(loaded.config);
    const scaffolded = scaffoldVaultDirectories(loaded.config, guard);

    expect(scaffolded.writtenFiles).toContain("WorkOS.base");
    expect(fs.existsSync(path.join(vaultDir, "40_AI_Drafts/Dev"))).toBe(true);
    expect(fs.existsSync(path.join(vaultDir, "50_Daily"))).toBe(true);

    // Path traversal blocked
    expect(() => guard.assertCanRead("../../etc/passwd")).toThrow(/路径越界拦截/);
    // Deny list blocked for both read and write
    expect(() => guard.assertCanRead("Private/diary.md")).toThrow(/隐私黑名单拦截/);
    // Read-only allowed for read, blocked for write
    expect(() => guard.assertCanRead("20_Permanent/idea.md")).not.toThrow();
    expect(() => guard.assertCanWrite("20_Permanent/idea.md")).toThrow(/只读目录保护拦截/);
    // Secret leak blocked
    expect(() =>
      guard.assertContentSafeForWrite("const key = 'sk-proj-1234567890abcdefghijklmnop';")
    ).toThrow(/敏感凭据泄露拦截/);
  });

  it("blocks read and write through a junction or symlink escaping the Vault", () => {
    const root = makeTempDir("oak-realpath-");
    const vaultDir = path.join(root, "Vault");
    const outsideDir = path.join(root, "Vault-extra");
    const { config } = writeConfigFile(path.join(root, "config.yaml"), { vault: { path: vaultDir } });
    const guard = new VaultSecurityGuard(config);
    expect(guard.assertCanWrite("New/missing.md").absPath).toBe(path.join(vaultDir, "New", "missing.md"));

    fs.mkdirSync(vaultDir);
    fs.mkdirSync(outsideDir);
    fs.mkdirSync(path.join(vaultDir, "Internal"));
    fs.mkdirSync(path.join(vaultDir, "20_Permanent"));
    fs.writeFileSync(path.join(outsideDir, "existing.md"), "# Outside");
    const linkKind = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outsideDir, path.join(vaultDir, "Outside"), linkKind);
    fs.symlinkSync(path.join(vaultDir, "Internal"), path.join(vaultDir, "Inside"), linkKind);
    fs.symlinkSync(path.join(vaultDir, "20_Permanent"), path.join(vaultDir, "PermanentAlias"), linkKind);
    expect(() => guard.assertCanRead("Outside/existing.md")).toThrow(
      '软链接越界拦截: "Outside/existing.md" 指向了知识库外部目录'
    );
    expect(() => guard.assertCanWrite("Outside/missing/child.md")).toThrow(/软链接越界拦截/);
    expect(() => guard.assertCanWrite("Inside/missing.md")).not.toThrow();
    expect(() => guard.assertCanWrite("PermanentAlias/missing.md")).toThrow(/只读目录保护拦截/);
  });

  it("persists lifetime usage outside the Vault and keeps rolling local-day counts", () => {
    const root = makeTempDir("oak-usage-");
    const vaultDir = path.join(root, "Vault");
    const configPath = path.join(root, "config", "config.yaml");
    writeConfigFile(configPath, { vault: { path: vaultDir } });
    const today = new Date(2026, 11, 10, 12);
    const daysAgo = (n: number) => new Date(2026, 11, 10 - n, 12);
    const usagePath = getUsageStatePath(configPath);
    expect(usagePath).toBe(path.join(root, "config", "usage.json"));
    expect(readOakUsageSummary(configPath, today)).toMatchObject({ total: 0, lastUsedAt: null });
    expect(readOakUsageDailyMap(configPath)).toEqual({});

    for (const n of [365, 364, 30, 29, 7, 6, 0, 0]) {
      recordOakToolUsage(configPath, "oak_doctor", daysAgo(n));
    }
    for (let i = 0; i < 9; i++) recordOakToolUsage(configPath, `oak_demo_${i}`, today);

    const summary = readOakUsageSummary(configPath, today);
    expect(summary).toMatchObject({ total: 17, today: 11, last7: 12, last30: 14, lastUsedAt: today.toISOString() });
    expect(summary.byTool).toHaveLength(8);
    expect(summary.byTool[0]).toEqual({ name: "oak_doctor", count: 8 });
    expect(summary.daily).toHaveLength(14);
    expect(summary.daily[0]).toEqual({ date: formatLocalDate(daysAgo(13)), count: 0 });
    expect(summary.daily[13]).toEqual({ date: "2026-12-10", count: 11 });
    const stored = JSON.parse(fs.readFileSync(usagePath, "utf8"));
    expect(stored.daily).not.toHaveProperty(formatLocalDate(daysAgo(365)));
    expect(stored.daily).toHaveProperty(formatLocalDate(daysAgo(364)), 1);
    expect(readOakUsageDailyMap(configPath)).toEqual(stored.daily);
    expect(fs.existsSync(path.join(vaultDir, "usage.json"))).toBe(false);
    expect(fs.readdirSync(path.dirname(usagePath)).sort()).toEqual(["config.yaml", "usage.json"]);
    fs.writeFileSync(usagePath, "{ broken json");
    expect(readOakUsageDailyMap(configPath)).toEqual({});
  });

  it("includes 364 local days of journal, card and tool activity in the panel snapshot", async () => {
    const root = makeTempDir("oak-heatmap-panel-");
    const vaultDir = path.join(root, "Vault");
    const configPath = path.join(root, "config.yaml");
    const now = new Date(2026, 11, 10, 12);
    const yesterday = new Date(2026, 11, 9, 12);
    writeConfigFile(configPath, { vault: { path: vaultDir }, backend: { mode: "filesystem" } });
    const seed = (rel: string, text: string) => {
      const abs = path.join(vaultDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, "utf8");
      fs.utimesSync(abs, now, now);
    };
    seed("50_Daily/2026-12-10.md", "---\r\nhighlight: true\r\n---\r\n# Today");
    seed("50_Daily/2026-12-09.md", '---\nhighlight: "true"\n---\n# Yesterday');
    seed("40_AI_Drafts/Dev/2026-12-10-card.md", "---\ncreated: 2026-12-10\n---\n# New card");
    recordOakToolUsage(configPath, "oak_doctor", yesterday);
    recordOakToolUsage(configPath, "oak_daily_append", now);
    recordOakToolUsage(configPath, "oak_vault_search", now);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now);
      const snapshot = await buildOakPanelSnapshot({}, { configPath, date: "2026-12-01" });
      expect(snapshot.daily.date).toBe("2026-12-01");
      expect(snapshot.activityHeatmap).toHaveLength(364);
      expect(snapshot.activityHeatmap.map(({ date }) => date)).toEqual(
        Array.from({ length: 364 }, (_, i) => formatLocalDate(new Date(2026, 11, 10 - 363 + i, 12)))
      );
      expect(snapshot.activityHeatmap.slice(-2)).toEqual([
        { date: "2026-12-09", hasDaily: true, highlight: false, notes: 0, aiCalls: 1 },
        { date: "2026-12-10", hasDaily: true, highlight: true, notes: 1, aiCalls: 2 },
      ]);
      expect(snapshot.usage.daily.slice(-2)).toEqual([
        { date: "2026-12-09", count: 1 },
        { date: "2026-12-10", count: 2 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts each readable note once and honors configured Vault exclusions and journal paths", () => {
    const root = makeTempDir("oak-heatmap-vault-");
    const vaultDir = path.join(root, "Vault");
    const configPath = path.join(root, "config.yaml");
    const { config } = writeConfigFile(configPath, {
      vault: { path: vaultDir, dirs: { dailyLogs: "Work/Journals/", templates: "Work/Templates", archive: "Old" } },
      security: { denyDirs: ["Work/Private"] },
    });
    const guard = new VaultSecurityGuard(config);
    const now = new Date(2026, 0, 3, 12);
    const seed = (rel: string, text = "# Note", mtime = now) => {
      const abs = path.join(vaultDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, "utf8");
      fs.utimesSync(abs, mtime, mtime);
    };
    seed("Work/Journals/2025-12-31.md", "---\nhighlight: true\n---");
    seed("00_Inbox/Updated.md", "---\ncreated: 2025-12-30\n---\n# Modified on January 3");
    seed("00_Inbox/Recorded.md", "---\ncreated: 2025-02-29\ndate: 2026-01-02\n---\n# Use a valid date", new Date(2024, 0, 1, 12));
    seed("20_Permanent/Fallback.md", "---\ncreated: [broken\n---\n# Use mtime", new Date(2026, 0, 1, 12));
    seed("00_Inbox/Old.md", "# Outside the window", new Date(2024, 0, 1, 12));
    for (const dir of ["Work/Private", "Work/Templates", "Old", "99_Templates", "90_Archive"]) {
      seed(`${dir}/Excluded.md`);
    }
    for (const file of ["AGENTS.md", "Writing_Spec.md", "00_Inbox/Pending_Questions.md", "00_Inbox/Doc_Feedback.md"]) {
      seed(file);
    }
    seed("00_Inbox/attachment.txt");

    const days = buildVaultActivityHeatmap(config, guard, configPath, now, 1);
    expect(days.map(({ date, hasDaily, notes, aiCalls, highlight }) => [date, hasDaily, notes, aiCalls, highlight])).toEqual([
      ["2025-12-28", false, 0, 0, false],
      ["2025-12-29", false, 0, 0, false],
      ["2025-12-30", false, 0, 0, false],
      ["2025-12-31", true, 0, 0, true],
      ["2026-01-01", false, 1, 0, false],
      ["2026-01-02", false, 1, 0, false],
      ["2026-01-03", false, 1, 0, false],
    ]);
  });

  it("inspects note health using readable wiki links, aliases and draft modification times", () => {
    const root = makeTempDir("oak-health-");
    const vaultDir = path.join(root, "Vault");
    const { config } = writeConfigFile(path.join(root, "config.yaml"), { vault: { path: vaultDir } });
    const guard = new VaultSecurityGuard(config);
    const now = new Date("2026-12-10T12:00:00Z");
    expect(inspectVaultHealth(config, guard, now)).toMatchObject({ totalNotes: 0, score: 100 });

    const seed = (rel: string, text: string, daysOld = 0) => {
      const abs = path.join(vaultDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, "utf8");
      const mtime = new Date(now.getTime() - daysOld * 24 * 60 * 60 * 1000);
      fs.utimesSync(abs, mtime, mtime);
    };
    seed("00_Inbox/Isolated.md", [
      "```md",
      "[[Example Fenced]]",
      "```",
      "> ~~~nested",
      "> [[Example Quoted]]",
      "> ~~~",
      "",
      "    [[Example Indented]]",
      "",
      "- `[[Example Inline]]` and `` ` [[Example Longer Inline]] ` ``",
    ].join("\n"));
    seed("40_AI_Drafts/Dev/Old.md", "[[Missing Note#heading|label]]", 15);
    seed("40_AI_Drafts/Dev/Fresh.md", "[[50_Daily/2026-12-10]]", 14);
    seed("40_AI_Drafts/Work/Verified.md", "---\nstatus: verified\n---\n\n[[../Dev/Fresh.md]]", 20);
    seed("20_Permanent/Target.md", "---\naliases: [Known Alias]\n---\n\n# Linked via alias");
    seed("20_Permanent/ByPath.md", "# Linked via path");
    seed("50_Daily/2026-12-10.md", "[[Known Alias#part|display]] [[20_Permanent/ByPath]] ![[photo.png]] [[#today]]");
    seed("50_Daily/2026-12-09.md", "# No links, but not an orphan");
    seed("attachments/photo.png", "");
    for (const dir of ["Private", "90_Archive", "99_Templates"]) seed(`${dir}/Excluded.md`, "[[Not Scanned]]");
    for (const name of ["AGENTS.md", "Writing_Spec.md", "00_Inbox/Pending_Questions.md", "00_Inbox/Doc_Feedback.md"]) {
      seed(name, "[[Isolated]] [[Not Scanned]]");
    }

    expect(inspectVaultHealth(config, guard, now)).toEqual({
      totalNotes: 8,
      orphans: ["00_Inbox/Isolated.md"],
      orphanCount: 1,
      brokenLinks: [{ source: "40_AI_Drafts/Dev/Old.md", target: "Missing Note" }],
      brokenLinkCount: 1,
      staleDrafts: ["40_AI_Drafts/Dev/Old.md"],
      staleDraftCount: 1,
      reviewDue: [],
      reviewDueCount: 0,
      score: 94,
    });

    for (let i = 0; i < 40; i++) {
      seed(`00_Inbox/Orphan-${i}.md`, "# Orphan");
      seed(`00_Inbox/Broken-${i}.md`, `[[Missing-${i}]]`);
    }
    expect(inspectVaultHealth(config, guard, now)).toMatchObject({ orphanCount: 41, brokenLinkCount: 41, score: 0 });
    const limited = inspectVaultHealth(config, guard, now);
    expect(limited.orphans).toHaveLength(20);
    expect(limited.brokenLinks).toHaveLength(20);
  });

  it("validates 6-section cards, rejects AI-slop under strict mode, and auto-discovers [[WikiLinks]]", async () => {
    const root = makeTempDir("oak-cards-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    const { config } = writeConfigFile(cfgFile, { vault: { path: vaultDir } });
    const guard = new VaultSecurityGuard(config);
    scaffoldVaultDirectories(config, guard);
    const backend = new FilesystemBackend(guard);

    // Seed an existing permanent note in read-only dir directly on disk to test auto-linking
    const permNotePath = path.join(vaultDir, "20_Permanent", "Redis分布式锁.md");
    fs.writeFileSync(
      permNotePath,
      "---\naliases:\n  - Redlock\n---\n\n# Redis分布式锁\n核心原理解析。\n",
      "utf8"
    );

    // Reject malformed structure missing required headings
    await expect(
      saveValidatedRawCard(config, guard, backend, {
        domain: "dev",
        rawMarkdown: "---\ntldr: 测试\n---\n# 随便写写\n## 一、背景介绍\n乱写一通",
      })
    ).rejects.toThrow(/知识卡片结构校验失败/);

    // Save structured dev card mentioning "Redlock" -> should auto-link [[Redis分布式锁]]
    const created = await saveStructuredCard(config, guard, backend, {
      domain: "dev",
      kind: "troubleshooting",
      title: "定时任务并发重入踩坑",
      tldr: "多实例定时任务必须加锁并设小于续期周期的过期时间",
      scenario: "- 双实例部署时凌晨跑批重复扣款，排查 Redlock 超时配置",
      solution: "```ts\nawait lock.acquire('job:settle', 30_000);\n```",
      rationale: "1. 直觉以为单机 cron 只跑一次；\n2. 多副本容器同时触发。",
      boundaries: "- 锁过期时间必须大于任务 P99 耗时",
      stack: ["Node.js", "Redis"],
      created: "2026-12-04",
    });

    expect(created.autoDiscoveredLinks).toContain("Redis分布式锁");
    const savedText = fs.readFileSync(created.absPath, "utf8");
    expect(savedText).toContain("[[Redis分布式锁]]");
    expect(savedText).toContain("domain: dev");

    // Strict mode blocks forbidden corporate jargon
    await expect(
      saveStructuredCard(config, guard, backend, {
        domain: "work",
        kind: "sop",
        title: "需求对齐方法",
        tldr: "提前对齐颗粒度并拉通闭环",
        scenario: "跨部门评审",
        solution: "总而言之要赋能团队",
        rationale: "原因",
        boundaries: "边界",
        strictStyle: true,
      })
    ).rejects.toThrow(/文风审查未通过/);
  });

  it("incrementally merges daily work logs without clobbering morning entries and checks off completed todos", async () => {
    const root = makeTempDir("oak-daily-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    const { config } = writeConfigFile(cfgFile, { vault: { path: vaultDir } });
    const guard = new VaultSecurityGuard(config);
    scaffoldVaultDirectories(config, guard);
    const backend = new FilesystemBackend(guard);

    // Morning write
    const morning = await appendDailyLog(config, guard, backend, {
      date: "2026-12-04",
      focus: "订单导出优化",
      progress: ["[订单模块] 慢 SQL 从 4.2s 优化至 180ms"],
      todos: ["催老王确认自动退款阈值", "补齐导出单元测试"],
      highlight: true,
    });
    expect(morning.createdNew).toBe(true);
    expect(morning.highlight).toBe(true);

    // Evening incremental update (highlight omitted -> must stay true!)
    const evening = await appendDailyLog(config, guard, backend, {
      date: "2026-12-04",
      progress: ["[订单模块] 流式导出 CSV 压测通过"],
      doneMatches: ["老王确认"],
      insights: ["大文件导出用 Stream 内存稳定在 40MB -> 建议拆卡：[[流式导出CSV]]"],
      memos: ["架构评审拍板：双十二前冻结 Node 版本升级"],
    });

    expect(evening.createdNew).toBe(false);
    expect(evening.checkedOffCount).toBe(1);
    expect(evening.highlight).toBe(true);

    const content = fs.readFileSync(evening.absPath, "utf8");
    expect(content).toContain("慢 SQL 从 4.2s 优化至 180ms");
    expect(content).toContain("流式导出 CSV 压测通过");
    expect(content).toContain("- [x] 催老王确认自动退款阈值");
    expect(content).toContain("- [ ] 补齐导出单元测试");
    expect(content).toContain("冻结 Node 版本升级");

    // Search hits daily log and respects domain filters
    const hits = await searchVaultNotes(backend, "180ms");
    expect(hits.length).toBe(1);
    expect(hits[0]?.relPosixPath).toBe("50_Daily/2026-12-04.md");
  });

  it("uses unified card/daily templates, refreshes old templates on demand, and still merges legacy-heading daily logs", async () => {
    const root = makeTempDir("oak-restyle-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    const { config } = writeConfigFile(cfgFile, { vault: { path: vaultDir } });
    const guard = new VaultSecurityGuard(config);
    scaffoldVaultDirectories(config, guard);
    const backend = new FilesystemBackend(guard);

    const tplDir = path.join(vaultDir, config.vault.dirs.templates);
    const devTplPath = path.join(tplDir, "knowledge-card.md");
    fs.writeFileSync(devTplPath, "## 旧版模板\n", "utf8");
    // Legacy split templates left by older versions
    fs.writeFileSync(path.join(tplDir, "dev-knowledge-card.md"), "旧技术卡模板\n", "utf8");
    fs.writeFileSync(path.join(tplDir, "work-sop-card.md"), "旧 SOP 卡模板\n", "utf8");
    expect(fs.existsSync(path.join(tplDir, "tech-doc.md"))).toBe(true);
    expect(fs.existsSync(path.join(tplDir, "knowledge-doc.md"))).toBe(true);

    // Default scaffold must not clobber a user's edited template
    scaffoldVaultDirectories(config, guard);
    expect(fs.readFileSync(devTplPath, "utf8")).toBe("## 旧版模板\n");

    // Explicit refresh rewrites only template files
    const agentsPath = path.join(vaultDir, "AGENTS.md");
    fs.writeFileSync(agentsPath, "# 我的自定义 AGENTS\n", "utf8");
    const refreshed = scaffoldVaultDirectories(config, guard, { refreshTemplates: true });
    const refreshedDev = fs.readFileSync(devTplPath, "utf8");
    for (const heading of ["## 一句话结论", "## 适用场景", "## 做法 / 要点", "## 边界与坑", "## 来源与验证", "## 相关"]) {
      expect(refreshedDev).toContain(heading);
    }
    expect(refreshedDev).not.toContain("大白话");
    // Legacy templates are archived, not deleted
    expect(fs.existsSync(path.join(tplDir, "dev-knowledge-card.md"))).toBe(false);
    expect(fs.existsSync(path.join(tplDir, "work-sop-card.md"))).toBe(false);
    const archivedDir = path.join(vaultDir, config.vault.dirs.archive, "templates-legacy");
    expect(fs.readFileSync(path.join(archivedDir, "dev-knowledge-card.md"), "utf8")).toBe("旧技术卡模板\n");
    expect(refreshed.writtenFiles).not.toContain("AGENTS.md");
    expect(fs.readFileSync(agentsPath, "utf8")).toBe("# 我的自定义 AGENTS\n");

    // Legacy-heading daily log is still recognised and merged
    const dailyAbs = path.join(vaultDir, config.vault.dirs.dailyLogs, "2026-12-01.md");
    fs.writeFileSync(
      dailyAbs,
      [
        "---",
        'date: "2026-12-01"',
        "type: daily-log",
        "---",
        "",
        "# 2026-12-01 工作日记",
        "",
        "## 1. 今日待办与遗留接力（早上打开直接增删调整）",
        "",
        "- [ ] 催老王确认阈值",
        "",
        "## 2. 今日实打实推进（结果与量化事实）",
        "",
        "- 旧推进项",
        "",
      ].join("\n"),
      "utf8"
    );
    await appendDailyLog(config, guard, backend, {
      date: "2026-12-01",
      progress: ["新推进项"],
      doneMatches: ["老王"],
    });
    const merged = fs.readFileSync(dailyAbs, "utf8");
    expect(merged).toContain("## 今日目标");
    expect(merged).toContain("## 今日待办");
    expect(merged).toContain("## 今日进展");
    expect(merged).not.toContain("实打实");
    expect(merged).toContain("旧推进项");
    expect(merged).toContain("新推进项");
    expect(merged).toContain("- [x] 催老王确认阈值");

    // Generated cards use the new headings
    const card = await saveStructuredCard(config, guard, backend, {
      domain: "dev",
      kind: "troubleshooting",
      title: "测试卡片",
      tldr: "示例结论",
      scenario: "场景描述",
      solution: "解法描述",
      rationale: "原因描述",
      boundaries: "边界描述",
    });
    const cardText = fs.readFileSync(card.absPath, "utf8");
    for (const heading of ["## 一句话结论", "## 适用场景", "## 做法 / 要点", "## 边界与坑", "## 来源与验证", "## 相关"]) {
      expect(cardText).toContain(heading);
    }
    expect(cardText).toContain("**原理**");
    expect(cardText).toContain("- 验证：待验证");

    // rationale / verification are optional; the generated card is accepted by the raw validator
    const minimal = await saveStructuredCard(config, guard, backend, {
      domain: "work",
      kind: "sop",
      title: "最小字段卡片",
      tldr: "只填必填字段也能生成完整卡片",
      scenario: "场景",
      solution: "做法",
      boundaries: "边界",
      verification: "- 来源：2026-12-07 会话\n- 验证：已跑通",
    });
    const minimalText = fs.readFileSync(minimal.absPath, "utf8");
    expect(minimalText).not.toContain("**原理**");
    expect(minimalText).toContain("- 验证：已跑通");
    const roundTrip = await saveValidatedRawCard(config, guard, backend, {
      domain: "work",
      title: "回环校验卡片",
      rawMarkdown: minimalText,
    });
    expect(roundTrip.relPosixPath).toContain("回环校验卡片");

    // A goal edited by hand in the body wins over stale frontmatter on the next append
    const goalDaily = path.join(vaultDir, config.vault.dirs.dailyLogs, "2026-12-02.md");
    fs.writeFileSync(
      goalDaily,
      '---\ndate: "2026-12-02"\ntype: daily-log\nfocus: 旧主线\n---\n\n# 2026-12-02 工作日记\n\n## 今日目标\n\n- 手改后的新主线\n\n## 今日待办\n\n- [ ] 事项甲\n',
      "utf8"
    );
    await appendDailyLog(config, guard, backend, { date: "2026-12-02", progress: ["推进乙"] });
    const goalText = fs.readFileSync(goalDaily, "utf8");
    expect(goalText).toContain("focus: 手改后的新主线");
    expect(goalText).toContain("- 手改后的新主线");
    expect(goalText).toContain("- [ ] 事项甲");
  });

  it("supports Obsidian Local REST API backend when online", async () => {
    const store = new Map<string, string>();
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer test-rest-token") {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      if (req.method === "GET" && req.url === "/") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "OK", authenticated: true }));
        return;
      }
      if (req.url?.startsWith("/vault/")) {
        const key = decodeURIComponent(req.url.slice("/vault/".length));
        if (req.method === "GET") {
          if (!store.has(key)) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "text/markdown" });
          res.end(store.get(key));
          return;
        }
        if (req.method === "PUT") {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            store.set(key, Buffer.concat(chunks).toString("utf8"));
            res.writeHead(204);
            res.end();
          });
          return;
        }
        if (req.method === "DELETE") {
          if (!store.has(key)) {
            res.writeHead(404);
            res.end();
            return;
          }
          store.delete(key);
          res.writeHead(204);
          res.end();
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    process.env.TEST_OBSIDIAN_KEY = "test-rest-token";
    try {
      const root = makeTempDir("oak-rest-");
      const cfgFile = path.join(root, "config.yaml");
      const vaultDir = path.join(root, "Vault");
      const { config } = writeConfigFile(cfgFile, {
        vault: { path: vaultDir },
        backend: {
          mode: "auto",
          obsidianCli: { bin: "obsidian-nonexistent-bin", timeoutMs: 1000 },
          restApi: {
            baseUrl: `http://127.0.0.1:${port}`,
            apiKeyEnv: "TEST_OBSIDIAN_KEY",
            insecureTls: true,
            timeoutMs: 2000,
          },
        },
      });
      const guard = new VaultSecurityGuard(config);
      const { backend } = await resolveBackend(config, guard);
      expect(backend.kind).toBe("rest-api");

      await appendDailyLog(config, guard, backend, {
        date: "2026-12-04",
        progress: ["通过 REST API 成功写入"],
      });
      expect(store.get("50_Daily/2026-12-04.md")).toContain("通过 REST API 成功写入");

      await backend.deleteNote("50_Daily/2026-12-04.md");
      expect(store.has("50_Daily/2026-12-04.md")).toBe(false);
    } finally {
      delete process.env.TEST_OBSIDIAN_KEY;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("syncs DSH skills and idempotently updates ~/.dsh/AGENTS.md while preserving user content", async () => {
    const root = makeTempDir("oak-dsh-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    const dshHome = path.join(root, ".dsh");

    fs.mkdirSync(dshHome, { recursive: true });
    const globalAgentsPath = path.join(dshHome, "AGENTS.md");
    fs.writeFileSync(globalAgentsPath, "# 我原有的个人全局规则\n\n- 永远使用中文回答。\n", "utf8");

    const { config, configPath, resolvedVaultPath } = writeConfigFile(cfgFile, {
      vault: { path: vaultDir },
      agents: {
        dsh: {
          enabled: true,
          dshHome,
          manageGlobalAgentsMd: true,
          sandboxAllowedDirKeys: ["devNotes", "workSops", "dailyLogs"],
        },
        opencode: { enabled: false, configDir: "~/.config/opencode" },
        cursor: { enabled: false, rulesDir: ".cursor/rules" },
      },
    });

    const dshAdapter = new DshAdapter();
    const syncRes = await dshAdapter.sync({
      config,
      configPath,
      resolvedVaultPath,
      oakCliInvocation: "oak",
    });

    expect(syncRes.writtenFiles).toHaveLength(8);
    expect(fs.existsSync(path.join(dshHome, "skills/obsidian-init/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(dshHome, "skills/nightly-review/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(dshHome, "skills/doc-review/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(dshHome, "skills/dev-note/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(dshHome, "skills/work-sop/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(dshHome, "skills/daily-log/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(dshHome, "skills/vault-search/SKILL.md"))).toBe(true);

    // Run sync a second time to verify idempotency on AGENTS.md
    await dshAdapter.sync({
      config,
      configPath,
      resolvedVaultPath,
      oakCliInvocation: "oak",
    });

    const agentsMd = fs.readFileSync(globalAgentsPath, "utf8");
    expect(agentsMd).toContain("我原有的个人全局规则");
    expect(agentsMd.match(/<!-- OAK-MANAGED:START -->/g)?.length).toBe(1);

    // Planned Phase 2 adapters expose crisp roadmap errors when invoked early
    const openCode = getAdapter("opencode");
    expect(openCode.maturity).toBe("planned");
    await expect(
      openCode.sync({ config, configPath, resolvedVaultPath, oakCliInvocation: "oak" })
    ).rejects.toThrow(/二期规划预留接口/);
  });

  it("supports leading --config before CLI subcommands and registers native DSH plugin tools", async () => {
    const { runCli } = await import("../src/cli/index.js");
    const dshPlugin = await import("../src/adapters/dsh-plugin.js");

    const root = makeTempDir("oak-cli-plugin-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");

    await runCli(["init", "--vault", vaultDir, "--config", cfgFile, "--json"]);
    await runCli([
      "--config",
      cfgFile,
      "daily",
      "append",
      "--date",
      "2026-12-04",
      "--focus",
      "本地联调验证",
      "--progress",
      "修复 CLI 前置 --config 参数解析",
      "--json",
    ]);

    expect(fs.existsSync(path.join(vaultDir, "50_Daily/2026-12-04.md"))).toBe(true);

    // Case-insensitive deny check on Windows/macOS
    if (process.platform === "win32" || process.platform === "darwin") {
      const { config } = loadConfig(cfgFile);
      const guard = new VaultSecurityGuard(config);
      expect(() => guard.assertCanRead("private/secret.md")).toThrow(/隐私黑名单拦截/);
      expect(() => guard.assertCanWrite("20_permanent/note.md")).toThrow(/只读目录保护拦截/);
    }

    // Native DSH host plugin registration & execution
    const registeredSkills: any[] = [];
    const registeredTools = new Map<string, any>();
    const mockCtx = {
      effect: (fn: () => void) => fn(),
      skills: { register: (s: any) => registeredSkills.push(s) },
      tools: { register: (t: any) => registeredTools.set(t.name, t) },
    };
    const prevOakCfg = process.env.OAK_CONFIG;
    process.env.OAK_CONFIG = cfgFile;
    try {
      dshPlugin.apply(mockCtx);
    } finally {
      if (prevOakCfg === undefined) delete process.env.OAK_CONFIG;
      else process.env.OAK_CONFIG = prevOakCfg;
    }

    expect(registeredSkills.map((s) => s.name)).toEqual([
      "obsidian-init",
      "dev-note",
      "work-sop",
      "daily-log",
      "nightly-review",
      "doc-review",
      "vault-search",
    ]);
    expect([...registeredTools.keys()]).toEqual([
      "oak_init",
      "oak_card_create",
      "oak_daily_append",
      "oak_sessions_digest",
      "oak_vault_search",
      "oak_note_list",
      "oak_note_read",
      "oak_note_write",
      "oak_note_update",
      "oak_note_move",
      "oak_note_delete",
      "oak_doctor",
      "oak_questions",
      "oak_feedback",
      "oak_conventions",
    ]);
    const readTools = new Set([
      "oak_sessions_digest", "oak_vault_search", "oak_note_list", "oak_note_read",
      "oak_doctor", "oak_questions", "oak_feedback", "oak_conventions",
    ]);
    for (const [name, tool] of registeredTools) {
      expect(tool.presentCall({ action: "list" })).toEqual({
        card: "generic",
        kind: readTools.has(name) ? "read" : "write",
        title: expect.stringMatching(/\S/),
      });
    }
    for (const name of ["oak_questions", "oak_feedback", "oak_conventions"]) {
      expect(registeredTools.get(name).presentCall({ action: "add" })).toMatchObject({
        card: "generic", kind: "write", title: expect.stringMatching(/\S/),
      });
    }

    process.env.OAK_CONFIG = cfgFile;
    try {
      const report = JSON.parse(await registeredTools.get("oak_doctor").execute());
      expect(report.vaultHealth).toMatchObject({ totalNotes: 1, orphanCount: 0, score: 100 });
      await expect(registeredTools.get("oak_note_read").execute({})).rejects.toThrow();
    } finally {
      if (prevOakCfg === undefined) delete process.env.OAK_CONFIG;
      else process.env.OAK_CONFIG = prevOakCfg;
    }
    expect(readOakUsageSummary(cfgFile)).toMatchObject({
      total: 2,
      byTool: [{ name: "oak_doctor", count: 1 }, { name: "oak_note_read", count: 1 }],
    });

    const cardOut = JSON.parse(
      await registeredTools.get("oak_card_create").execute({
        configPath: cfgFile,
        domain: "dev",
        kind: "troubleshooting",
        title: "PowerShell管道UTF8乱码踩坑",
        tldr: "PowerShell 5.1 管道默认非UTF8，必须显式设置 OutputEncoding 或走原生工具",
        scenario: "- Windows 下通过管道传中文 Markdown 出现问号乱码",
        solution: "优先调用 oak_card_create 原生工具，或在 PowerShell 设置 UTF8Encoding($false)",
        rationale: "PowerShell 5.1 向外部进程写 stdin 默认采用系统活动代码页",
        boundaries: "- PowerShell 7+ 默认已改为 UTF-8",
        stack: ["PowerShell", "Node.js"],
      })
    );
    expect(fs.existsSync(cardOut.absPath)).toBe(true);

    const searchOut = JSON.parse(
      await registeredTools.get("oak_vault_search").execute({
        configPath: cfgFile,
        query: "PowerShell 乱码",
        domain: "dev",
        readTopHit: true,
      })
    );
    expect(searchOut.hits).toHaveLength(1);
    expect(searchOut.topHitContent).toContain("PowerShell管道UTF8乱码踩坑");

    // Full Vault CRUD lifecycle via native tools + CLI
    const writeRes = JSON.parse(
      await registeredTools.get("oak_note_write").execute({
        configPath: cfgFile,
        path: "00_Inbox/gateway-draft",
        content: "---\ntags:\n  - gateway\n---\n\n# 网关改造速记\n\n初始方案 v1。\n\n## 待办\n\n- [ ] 压测对比\n",
      })
    );
    expect(writeRes.relPosixPath).toBe("00_Inbox/gateway-draft.md");
    expect(writeRes.createdNew).toBe(true);

    // Duplicate create without overwrite should reject
    await expect(
      registeredTools.get("oak_note_write").execute({
        configPath: cfgFile,
        path: "00_Inbox/gateway-draft.md",
        content: "冲突覆盖",
      })
    ).rejects.toThrow(/目标笔记已存在/);

    // Update: replace, heading append, prepend after frontmatter
    await registeredTools.get("oak_note_update").execute({
      configPath: cfgFile,
      path: "00_Inbox/gateway-draft.md",
      mode: "replace",
      oldString: "初始方案 v1。",
      newString: "升级方案 v2（支持连接池复用）。",
    });
    await registeredTools.get("oak_note_update").execute({
      configPath: cfgFile,
      path: "00_Inbox/gateway-draft.md",
      mode: "append",
      heading: "## 待办",
      content: "- [ ] 灰度切流 10%",
    });
    await registeredTools.get("oak_note_update").execute({
      configPath: cfgFile,
      path: "00_Inbox/gateway-draft.md",
      mode: "prepend",
      content: "> [!note] 核心目标：降低 P99 延迟",
    });

    // Move from 00_Inbox to 30_Projects
    const moveRes = JSON.parse(
      await registeredTools.get("oak_note_move").execute({
        configPath: cfgFile,
        fromPath: "00_Inbox/gateway-draft.md",
        toPath: "30_Projects/gateway-plan.md",
      })
    );
    expect(moveRes.toRelPosixPath).toBe("30_Projects/gateway-plan.md");
    expect(fs.existsSync(path.join(vaultDir, "00_Inbox/gateway-draft.md"))).toBe(false);

    // Read moved note & verify frontmatter intact + edits applied
    const readRes = JSON.parse(
      await registeredTools.get("oak_note_read").execute({
        configPath: cfgFile,
        path: "30_Projects/gateway-plan.md",
      })
    );
    expect(readRes.writable).toBe(true);
    expect(readRes.frontmatter.tags).toEqual(["gateway"]);
    expect(readRes.content).toContain("> [!note] 核心目标：降低 P99 延迟");
    expect(readRes.content).toContain("升级方案 v2（支持连接池复用）。");
    expect(readRes.content).toContain("- [ ] 灰度切流 10%");

    // Seed a protected note in 20_Permanent -> readable, NOT writable/deletable
    fs.writeFileSync(path.join(vaultDir, "20_Permanent/核心原则.md"), "# 核心原则\n不可篡改。\n", "utf8");
    const listRes = JSON.parse(
      await registeredTools.get("oak_note_list").execute({
        configPath: cfgFile,
      })
    );
    const permItem = listRes.notes.find((n: any) => n.relPosixPath === "20_Permanent/核心原则.md");
    expect(permItem?.writable).toBe(false);

    await expect(
      registeredTools.get("oak_note_delete").execute({
        configPath: cfgFile,
        path: "20_Permanent/核心原则.md",
        permanent: true,
      })
    ).rejects.toThrow(/只读目录保护拦截/);

    // Soft delete (default) -> moves to 90_Archive/Deleted/<date>/...
    const softDel = JSON.parse(
      await registeredTools.get("oak_note_delete").execute({
        configPath: cfgFile,
        path: "30_Projects/gateway-plan.md",
      })
    );
    expect(softDel.mode).toBe("archive");
    expect(fs.existsSync(path.join(vaultDir, "30_Projects/gateway-plan.md"))).toBe(false);
    expect(fs.existsSync(softDel.archivedAbsPath)).toBe(true);

    // Hard physical delete (permanent: true) on archived copy must be blocked by archive guardrail
    await expect(
      registeredTools.get("oak_note_delete").execute({
        configPath: cfgFile,
        path: softDel.archivedToRelPosixPath,
        permanent: true,
      })
    ).rejects.toThrow(/归档区保护拦截/);
    expect(fs.existsSync(softDel.archivedAbsPath)).toBe(true);

    // CLI note subcommands end-to-end
    await runCli(["--config", cfgFile, "note", "write", "00_Inbox/cli-note.md", "--content", "# CLI笔记\n初始内容\n", "--json"]);
    await runCli(["--config", cfgFile, "note", "update", "00_Inbox/cli-note.md", "--old", "初始内容", "--new", "已替换内容", "--json"]);
    await runCli(["--config", cfgFile, "note", "move", "00_Inbox/cli-note.md", "30_Projects/cli-note.md", "--json"]);
    expect(fs.readFileSync(path.join(vaultDir, "30_Projects/cli-note.md"), "utf8")).toContain("已替换内容");
    await runCli(["--config", cfgFile, "note", "delete", "30_Projects/cli-note.md", "--permanent", "--json"]);
    expect(fs.existsSync(path.join(vaultDir, "30_Projects/cli-note.md"))).toBe(false);
  });

  it("auto-discovers Obsidian vaults from obsidian.json on first run and aligns .obsidian core plugin settings", async () => {
    const { loadOrBootstrapConfig } = await import("../src/core/vault.js");
    const dshPlugin = await import("../src/adapters/dsh-plugin.js");

    const root = makeTempDir("oak-autodiscover-");
    const xdgConfig = path.join(root, "xdg-config");
    const vaultA = path.join(root, "VaultA");
    const vaultB = path.join(root, "VaultB");
    fs.mkdirSync(path.join(vaultA, ".obsidian"), { recursive: true });
    fs.mkdirSync(path.join(vaultB, ".obsidian"), { recursive: true });

    // Seed an existing core-plugins.json in VaultB with bases disabled -> should be enabled non-destructively
    fs.writeFileSync(
      path.join(vaultB, ".obsidian", "core-plugins.json"),
      JSON.stringify({ "file-explorer": true, "daily-notes": false, templates: false, bases: false }, null, 2),
      "utf8"
    );

    const obsidianJsonPath = path.join(root, "obsidian.json");
    fs.writeFileSync(
      obsidianJsonPath,
      JSON.stringify({
        vaults: {
          aaa: { path: vaultA, open: false, ts: 100 },
          bbb: { path: vaultB, open: true, ts: 200 },
        },
      }),
      "utf8"
    );

    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevObsJson = process.env.OBSIDIAN_APP_JSON_PATH;
    process.env.XDG_CONFIG_HOME = xdgConfig;
    process.env.OBSIDIAN_APP_JSON_PATH = obsidianJsonPath;

    try {
      // Zero-config first-run bootstrap picks the single open vault (VaultB)
      const bootstrapped = loadOrBootstrapConfig(undefined, root);
      expect(bootstrapped.autoInitialized).toBe(true);
      expect(bootstrapped.resolvedVaultPath).toBe(path.resolve(vaultB));
      expect(fs.existsSync(path.join(vaultB, "WorkOS.base"))).toBe(true);

      const dailyCfg = JSON.parse(fs.readFileSync(path.join(vaultB, ".obsidian/daily-notes.json"), "utf8"));
      expect(dailyCfg).toEqual({
        folder: "50_Daily",
        format: "YYYY-MM-DD",
        template: "99_Templates/daily-work-log",
      });

      const templatesCfg = JSON.parse(fs.readFileSync(path.join(vaultB, ".obsidian/templates.json"), "utf8"));
      expect(templatesCfg.folder).toBe("99_Templates");

      const corePlugins = JSON.parse(fs.readFileSync(path.join(vaultB, ".obsidian/core-plugins.json"), "utf8"));
      expect(corePlugins["file-explorer"]).toBe(true);
      expect(corePlugins["daily-notes"]).toBe(true);
      expect(corePlugins.templates).toBe(true);
      expect(corePlugins.bases).toBe(true);

      const appCfg = JSON.parse(fs.readFileSync(path.join(vaultB, ".obsidian/app.json"), "utf8"));
      expect(appCfg.alwaysUpdateLinks).toBe(true);

      // Ambiguous multi-open vault check via oak_init when config doesn't exist yet
      const altCfgPath = path.join(root, "fresh-config.yaml");
      fs.writeFileSync(
        obsidianJsonPath,
        JSON.stringify({
          vaults: {
            aaa: { path: vaultA, open: true, ts: 100 },
            bbb: { path: vaultB, open: true, ts: 200 },
          },
        }),
        "utf8"
      );

      const registeredTools = new Map<string, any>();
      dshPlugin.apply({
        skills: { register: () => {} },
        tools: { register: (t: any) => registeredTools.set(t.name, t) },
      });

      const initAmbiguous = JSON.parse(
        await registeredTools.get("oak_init").execute({ configPath: altCfgPath })
      );
      expect(initAmbiguous.initialized).toBe(false);
      expect(initAmbiguous.reason).toBe("ambiguous");
      expect(initAmbiguous.discoveredVaults).toHaveLength(2);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      if (prevObsJson === undefined) delete process.env.OBSIDIAN_APP_JSON_PATH;
      else process.env.OBSIDIAN_APP_JSON_PATH = prevObsJson;
    }
  });

  it("summarizes cross-workspace sessions for nightly review, writes morning handoff logs, and blocks defensive history phrasing", async () => {
    const { buildCrossWorkspaceSessionsDigest, writeVaultNote } = await import("../src/index.js");

    const root = makeTempDir("oak-nightly-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    const { config } = writeConfigFile(cfgFile, { vault: { path: vaultDir } });
    const guard = new VaultSecurityGuard(config);
    scaffoldVaultDirectories(config, guard);
    const backend = new FilesystemBackend(guard);

    const tAfternoon = new Date(2026, 11, 4, 16, 20, 0).getTime();
    const tLateNight = new Date(2026, 11, 5, 1, 15, 0).getTime(); // 01:15 AM on Dec 5 -> still counts as Dec 4 workday (< 04:00)
    const nightlyCronNow = new Date(2026, 11, 5, 3, 30, 0); // 03:30 AM on Dec 5

    const mockSessionQuery = {
      async listSessions() {
        return [
          { header: { id: "s-remote-1", cwd: "C:/Users/me/.dsh/remote-workspaces/ubuntu-22/order-svc" } },
          { header: { id: "s-local-2", cwd: "D:/workspace/obsidian-agent-kit" } },
          { header: { id: "s-self-cron", cwd: "D:/workspace/default" } },
        ];
      },
      async readTitle(id: string) {
        if (id === "s-remote-1") return { title: "订单导出流式改造" };
        return undefined;
      },
      async readSession(id: string) {
        if (id === "s-remote-1") {
          return {
            session: { id, cwd: "C:/Users/me/.dsh/remote-workspaces/ubuntu-22/order-svc" },
            events: [
              {
                type: "user/message",
                time: tAfternoon,
                data: { content: [{ type: "text", text: "订单 CSV 导出偶发 OOM，先看看怎么改" }] },
              },
              {
                type: "user/message",
                time: tAfternoon + 1000,
                data: {
                  source: { kind: "skill-invocation", form: "instructions" },
                  content: [{ type: "text", text: "<skill_content>很长的注入指令不应被当作用户提问</skill_content>" }],
                },
              },
              {
                type: "assistant/message",
                time: tAfternoon + 5000,
                data: { message: { content: [{ type: "text", text: "初版打算分页查到内存拼接（后被推翻）" }] } },
              },
              {
                type: "assistant/message",
                time: tLateNight,
                data: { message: { content: [{ type: "text", text: "已改为游标流式响应直写 HTTP，压测峰值内存稳定在 38MB。" }] } },
              },
              {
                type: "todo/write",
                time: tLateNight + 100,
                data: {
                  todos: [
                    { content: "完成游标流式改造", status: "completed" },
                    { content: "补齐大租户灰度监控告警", status: "pending" },
                  ],
                },
              },
            ],
          };
        }
        if (id === "s-local-2") {
          return {
            session: { id, cwd: "D:/workspace/obsidian-agent-kit" },
            events: [
              {
                type: "user/message",
                time: tAfternoon,
                data: { content: [{ type: "text", text: "接入 Obsidian 自动对齐配置" }] },
              },
              {
                type: "assistant/message",
                time: tAfternoon + 2000,
                data: { message: { content: [{ type: "text", text: "已完成 obsidian.json 自发现与 .obsidian 配置对齐。" }] } },
              },
            ],
          };
        }
        return {
          session: { id, cwd: "D:/workspace/default" },
          events: [
            {
              type: "user/message",
              time: nightlyCronNow.getTime(),
              data: { content: [{ type: "text", text: "[OAK-NIGHTLY-REVIEW] 自动复盘" }] },
            },
          ],
        };
      },
    };

    const digest = await buildCrossWorkspaceSessionsDigest(mockSessionQuery, {
      now: nightlyCronNow,
      excludeSessionId: "s-self-cron",
    });

    expect(digest.targetDate).toBe("2026-12-04");
    expect(digest.todayDate).toBe("2026-12-05");
    expect(digest.activeSessionsCount).toBe(2);
    expect(digest.sessions[0]?.workspace).toBe("remote:ubuntu-22/order-svc");
    expect(digest.sessions[0]?.userRequests).toHaveLength(1); // injected skill block skipped
    expect(digest.sessions[0]?.todos.unfinished).toEqual(["补齐大租户灰度监控告警"]);

    // Nightly job pre-creates today's (2026-12-05) morning handoff note
    await appendDailyLog(config, guard, backend, {
      date: "2026-12-05",
      focus: "订单导出灰度监控收尾",
      yesterdayDate: "2026-12-04",
      yesterdaySummary: [
        "订单导出改为游标流式输出，峰值内存压至 38MB",
        "完成 Obsidian 零配置自发现接入",
      ],
      todos: [
        "[昨日遗留] 补齐大租户灰度监控告警",
        "[今日顺延] 观察早高峰导出接口 P99 指标",
      ],
    });

    // Daytime manual/AI update on 2026-12-05 must preserve top [!summary] callout and check off completed todo
    await appendDailyLog(config, guard, backend, {
      date: "2026-12-05",
      doneMatches: ["灰度监控告警"],
      progress: ["[订单服务] 大租户导出监控大盘与阈值告警上线"],
    });

    const morningNote = fs.readFileSync(path.join(vaultDir, "50_Daily/2026-12-05.md"), "utf8");
    expect(morningNote).toContain("> [!summary] 昨日完成速览（[[2026-12-04|查看昨日完整日记]]）");
    expect(morningNote).toContain("> - 订单导出改为游标流式输出，峰值内存压至 38MB");
    expect(morningNote).toContain("- [x] [昨日遗留] 补齐大租户灰度监控告警");
    expect(morningNote).toContain("- [ ] [今日顺延] 观察早高峰导出接口 P99 指标");

    // Formal project doc catches defensive/trial-and-error phrasing
    const warnNote = await writeVaultNote(guard, backend, {
      path: "30_Projects/export-design.md",
      content: "# 导出方案\n\n相比之前的方案，我们后来改用游标流式读取。\n",
    });
    expect(warnNote.styleWarnings).toContain("相比之前的方案");

    await expect(
      writeVaultNote(guard, backend, {
        path: "30_Projects/export-design-strict.md",
        content: "# 导出方案\n\n起初我们尝试全量加载，后来发现内存不够。\n",
        strictStyle: true,
      })
    ).rejects.toThrow(/文风审查未通过/);
  });

  it("supports DSH visual panel host API actions, schedule control, and client bundle slot registration", async () => {
    const root = makeTempDir("oak-panel-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultA = path.join(root, "VaultA");
    const vaultB = path.join(root, "VaultB");

    writeConfigFile(cfgFile, {
      version: 1,
      vault: { path: vaultA },
    });
    const { config } = loadConfig(cfgFile);
    const guard = new VaultSecurityGuard(config);
    scaffoldVaultDirectories(config, guard);
    const { backend } = await resolveBackend(config, guard);

    // Seed a draft card so we can test promoteDraft in the panel
    const draftCard = await saveStructuredCard(config, guard, backend, {
      domain: "dev",
      kind: "troubleshooting",
      title: "WSL 代理泄漏排障",
      tldr: "子进程清理 HTTP_PROXY 避免主界面被代理劫持",
      scenario: "- 桌面端安装插件后启动请求失败",
      solution: "在独立子进程设置代理，不污染父进程环境",
      rationale: "1. 全局代理变量传入 Electron 主进程导致本地回环失败",
      boundaries: "- 仅需访问外部 npm 仓库时在子 Shell 开启代理",
    });

    // Realistic in-memory mock of @deepseek-ai/dsh-schedule
    const storedTasks = new Map<string, Record<string, any>>();
    let runCount = 0;
    const mockScheduleSvc = {
      async catalog() {
        return [...storedTasks.values()];
      },
      async create(req: Record<string, any>) {
        const id = `schedule-${storedTasks.size + 1}`;
        const entry = {
          id,
          kind: req.timing.kind,
          title: req.title,
          prompt: req.prompt,
          time: `${req.timing.daily.time}.000`,
          timeZone: req.timing.daily.time_zone,
          scheduledAt: "2026-12-08T19:30:00.000Z",
          target: req.target,
          involvedSessionIds: [],
          status: "active",
        };
        storedTasks.set(id, entry);
        return entry;
      },
      async edit(req: Record<string, any>) {
        const cur = storedTasks.get(req.id);
        if (!cur) return { id: req.id, code: "schedule_not_found" };
        if (req.patch.active !== undefined) {
          cur.status = req.patch.active ? "active" : "paused";
        }
        if (req.patch.timing?.daily) {
          cur.time = `${req.patch.timing.daily.time}.000`;
          cur.timeZone = req.patch.timing.daily.time_zone;
        }
        if (req.patch.title) cur.title = req.patch.title;
        if (req.patch.prompt) cur.prompt = req.patch.prompt;
        return cur;
      },
      async run(req: { id: string }) {
        const cur = storedTasks.get(req.id);
        if (!cur) return { id: req.id, code: "schedule_not_found" };
        runCount += 1;
        cur.lastDelivery = {
          scheduledAt: cur.scheduledAt,
          deliveredAt: "2026-12-07T08:30:00.000Z",
          messageId: "msg-1",
          targetSessionId: "session-review-1",
        };
        return cur;
      },
    };
    const mockCtx = {
      get(serviceName: string) {
        return serviceName === "schedule" ? mockScheduleSvc : undefined;
      },
    };

    // 1. Initial status snapshot
    const initialRes = await dispatchOakPanelAction(mockCtx, "status", {
      configPath: cfgFile,
      date: "2026-12-07",
    });
    expect(initialRes.status).toBe(200);
    const snap1 = initialRes.body as any;
    expect(snap1.vaultExists).toBe(true);
    expect(snap1.vaultStats.byDir.devNotes).toBe(1);
    expect(snap1.vaultHealth).toMatchObject({ totalNotes: 1, orphanCount: 1, score: 99 });
    expect(snap1.usage).toMatchObject({ total: 0, today: 0, byTool: [] });
    expect(snap1.nightlySchedule.available).toBe(true);
    expect(snap1.nightlySchedule.configured).toBe(false);
    expect(snap1.collaboration.relPaths).toEqual({
      questionsRelPath: "00_Inbox/Pending_Questions.md",
      feedbackRelPath: "00_Inbox/Doc_Feedback.md",
      writingSpecRelPath: "Writing_Spec.md",
    });

    // 2. Interactive daily todos & focus/highlight
    const addRes = await dispatchOakPanelAction(mockCtx, "dailyAddTodo", {
      configPath: cfgFile,
      date: "2026-12-07",
      text: "验证 DSH 可视化面板交互",
    });
    expect(addRes.status).toBe(200);
    expect((addRes.body as any).daily.todos).toMatchObject([
      { index: 0, text: "验证 DSH 可视化面板交互", checked: false, id: "T-20261207-01" },
    ]);

    const toggleRes = await dispatchOakPanelAction(mockCtx, "dailyToggleTodo", {
      configPath: cfgFile,
      date: "2026-12-07",
      index: 0,
    });
    expect((toggleRes.body as any).daily.todos[0].checked).toBe(true);

    const metaRes = await dispatchOakPanelAction(mockCtx, "dailyUpdateMeta", {
      configPath: cfgFile,
      date: "2026-12-07",
      focus: "完成 Obsidian 可视化工作台",
      highlight: true,
    });
    expect((metaRes.body as any).daily.focus).toBe("完成 Obsidian 可视化工作台");
    expect((metaRes.body as any).daily.highlight).toBe(true);

    // 3. Promote draft card -> verified
    const promoteRes = await dispatchOakPanelAction(mockCtx, "promoteDraft", {
      configPath: cfgFile,
      relPosixPath: draftCard.relPosixPath,
    });
    expect(promoteRes.status).toBe(200);
    expect((promoteRes.body as any).promoted.status).toBe("verified");

    // 4. Configure nightly schedule (enable, pause, run now)
    const schedOn = await dispatchOakPanelAction(mockCtx, "scheduleConfigure", {
      configPath: cfgFile,
      active: true,
      time: "03:45",
      timeZone: "Asia/Shanghai",
    });
    expect(schedOn.status).toBe(200);
    expect((schedOn.body as any).nightlySchedule.status).toBe("active");
    expect((schedOn.body as any).nightlySchedule.time).toBe("03:45");
    expect([...storedTasks.values()][0]?.prompt).toContain(NIGHTLY_SCHEDULE_MARKER);

    const schedPause = await dispatchOakPanelAction(mockCtx, "scheduleConfigure", {
      configPath: cfgFile,
      active: false,
      time: "03:45",
      timeZone: "Asia/Shanghai",
    });
    expect((schedPause.body as any).nightlySchedule.status).toBe("paused");

    const runNowRes = await dispatchOakPanelAction(mockCtx, "scheduleRunNow", { configPath: cfgFile });
    expect(runNowRes.status).toBe(200);
    expect(runCount).toBe(1);
    expect((runNowRes.body as any).nightlySchedule.lastTargetSessionId).toBe("session-review-1");

    // 5. Fetch handler roundtrip & switchVault
    const fetchHandler = createOakFetchHandler(mockCtx);
    const postResp = await fetchHandler(
      new Request("http://127.0.0.1/api/obsidian-agent-kit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "switchVault",
          configPath: cfgFile,
          vaultPath: vaultB,
        }),
      })
    );
    expect(postResp.status).toBe(200);
    const switchedJson = (await postResp.json()) as any;
    expect(switchedJson.snapshot.resolvedVaultPath).toBe(path.resolve(vaultB));
    expect(fs.existsSync(path.join(vaultB, "WorkOS.base"))).toBe(true);

    // 6. Verify built dist/client.js registers via __ModuleLoader__ and wires all 3 UI surfaces
    const clientBundlePath = path.resolve(process.cwd(), "dist/client.js");
    expect(fs.existsSync(clientBundlePath)).toBe(true);
    const clientCode = fs.readFileSync(clientBundlePath, "utf8");

    let registeredModule: { id: string; factory: (req: (spec: string) => any) => any } | undefined;
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = {
      __ModuleLoader__: {
        load(entry: { id: string; factory: (req: (spec: string) => any) => any }) {
          registeredModule = entry;
        },
      },
    };
    try {
      new Function(clientCode)();
      expect(registeredModule?.id).toBe("obsidian-agent-kit");

      const clientExports = registeredModule!.factory((spec: string) => {
        if (spec === "react") {
          return {
            useState: (v: any) => [typeof v === "function" ? v() : v, () => {}],
            useEffect: () => {},
            useCallback: (fn: any) => fn,
            useMemo: (fn: any) => fn(),
            useRef: (v: any) => ({ current: v }),
          };
        }
        if (spec === "react/jsx-runtime") {
          return {
            Fragment: Symbol.for("react.fragment"),
            jsx: (type: any, props: any) => ({ type, props }),
            jsxs: (type: any, props: any) => ({ type, props }),
          };
        }
        return {};
      });

      expect(clientExports.inject).toEqual(["slots"]);
      expect(typeof clientExports.apply).toBe("function");

      const registeredSlots: Array<Record<string, unknown>> = [];
      const registeredRightTabs: Array<Record<string, unknown>> = [];
      const mockClientCtx = {
        effect(fn: () => any) {
          fn();
        },
        inject(_deps: string[], cb: (sub: any) => void) {
          cb({
            effect(fn: () => any) {
              fn();
            },
            sidebarRightTabs: {
              register(def: Record<string, unknown>) {
                registeredRightTabs.push(def);
                return () => {};
              },
            },
            slots: mockClientCtx.slots,
          });
        },
        slots: {
          inject(_name: string, factory: () => any) {
            factory();
            return () => {};
          },
          register(meta: Record<string, unknown>) {
            registeredSlots.push(meta);
            return () => {};
          },
        },
      };

      clientExports.apply(mockClientCtx);
      const slotNames = registeredSlots.map((s) => `${s.name}:${s.key ?? s.id}`);
      expect(slotNames).toContain("main:obsidian-workos");
      expect(slotNames).toContain("sidebar.panellist:obsidian-workos");
      expect(slotNames).toContain("plugins.bundle.config:obsidian-agent-kit");
      expect(slotNames).toContain("sidebar.right.pane.tab:obsidian-agent-kit");
      expect(slotNames).toContain("sidebar.right.pane.tab.title:obsidian-agent-kit");
      expect(registeredRightTabs).toHaveLength(1);
      expect(registeredRightTabs[0]?.id).toBe("obsidian-agent-kit");
    } finally {
      (globalThis as any).window = prevWindow;
    }
  });

  it("supports closed-loop pending questions, article review feedback dispatch, and live writing conventions injection", async () => {
    const dshPlugin = await import("../src/adapters/dsh-plugin.js");
    const root = makeTempDir("oak-collab-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    const { config } = writeConfigFile(cfgFile, { vault: { path: vaultDir } });
    const guard = new VaultSecurityGuard(config);
    scaffoldVaultDirectories(config, guard);
    const backend = new FilesystemBackend(guard);

    // Seed a knowledge card to review
    const card = await saveStructuredCard(config, guard, backend, {
      domain: "dev",
      kind: "troubleshooting",
      title: "网关超时排查",
      tldr: "上游超时需小于网关 30s 阈值",
      scenario: "大批量 CSV 导出",
      solution: "改为流式分片响应",
      boundaries: "Nginx proxy_read_timeout 需同步核对",
    });

    const createdTasks: any[] = [];
    const deletedTaskIds: string[] = [];
    let registeredPromptSection: any = null;
    const registeredTools = new Map<string, any>();

    const mockSchedule = {
      async catalog() {
        return createdTasks;
      },
      async create(req: any) {
        const entry = {
          id: `sched-${createdTasks.length + 1}`,
          title: req.title,
          prompt: req.prompt,
          kind: req.timing.kind,
          status: "active",
          target: { kind: req.target?.kind ?? "new_once", sessionId: `sess-${createdTasks.length + 1}` },
        };
        createdTasks.push(entry);
        return entry;
      },
      async edit(req: any) {
        if (req.action === "delete") {
          deletedTaskIds.push(req.id);
        }
        return { id: req.id, deleted: true };
      },
    };

    const mockCtx: any = {
      schedule: mockSchedule,
      get(name: string) {
        if (name === "schedule") return mockSchedule;
        return undefined;
      },
      effect(fn: () => any) {
        return fn();
      },
      skills: { register: () => {} },
      tools: { register: (t: any) => registeredTools.set(t.name, t) },
      inject(deps: string[], cb: (sub: any) => void) {
        if (deps.includes("systemPrompt")) {
          cb({
            effect: (fn: () => any) => fn(),
            systemPrompt: {
              section(sec: any) {
                registeredPromptSection = sec;
                return () => {};
              },
            },
          });
        }
      },
    };

    const prevOakCfg = process.env.OAK_CONFIG;
    process.env.OAK_CONFIG = cfgFile;
    try {
      dshPlugin.apply(mockCtx);

      // 1. AI files an open decision question via oak_questions native tool
      const qAddRaw = await registeredTools.get("oak_questions")!.execute({
        action: "add",
        question: "超过 10 万行的导出是直接限流还是走后台异步下载中心？",
        context: "目前流式导出在 50 万行时耗时 24s",
        relatedPath: card.relPosixPath,
        configPath: cfgFile,
      });
      const qAdded = JSON.parse(qAddRaw);
      expect(qAdded.item.status).toBe("open");

      // User replies & resolves right from the panel API
      const qReplied = await dispatchOakPanelAction(mockCtx, "questionUpdate", {
        configPath: cfgFile,
        id: qAdded.item.id,
        reply: "超过 5 万行一律走异步任务并推飞书通知",
        status: "resolved",
      });
      expect(qReplied.status).toBe(200);
      expect((qReplied.body as any).item.status).toBe("resolved");
      expect((qReplied.body as any).item.followupHandled).toBe(false);

      // Live systemPrompt section immediately surfaces both baseline conventions and the newly answered decision!
      expect(registeredPromptSection).toBeTruthy();
      const livePrompt1 = registeredPromptSection.text();
      expect(livePrompt1).toContain("超过 5 万行一律走异步任务并推飞书通知");
      expect(livePrompt1).toContain("终态直述");

      // 2. Full-text noteSearch finds articles by body content & returns snippet + subFolder without 80-note cap
      const searchRes = await dispatchOakPanelAction(mockCtx, "noteSearch", {
        configPath: cfgFile,
        query: "proxy_read_timeout",
      });
      expect(searchRes.status).toBe(200);
      expect((searchRes.body as any).totalMatched).toBe(1);
      expect((searchRes.body as any).notes[0].relPosixPath).toBe(card.relPosixPath);
      expect((searchRes.body as any).notes[0].subFolder).toBe("40_AI_Drafts/Dev");
      expect((searchRes.body as any).notes[0].snippet).toContain("proxy_read_timeout");

      // 3. User reads the card in the panel, confirms no edits needed (noteMarkReviewed promotes draft -> verified), then submits revision feedback
      const readRes = await dispatchOakPanelAction(mockCtx, "noteRead", {
        configPath: cfgFile,
        relPosixPath: card.relPosixPath,
      });
      expect(readRes.status).toBe(200);
      expect((readRes.body as any).status).toBe("draft");
      expect((readRes.body as any).reviewed).toBe(false);
      expect((readRes.body as any).content).toContain("## 做法 / 要点");

      const revRes = await dispatchOakPanelAction(mockCtx, "noteMarkReviewed", {
        configPath: cfgFile,
        relPosixPath: card.relPosixPath,
        reviewed: true,
      });
      expect(revRes.status).toBe(200);
      expect((revRes.body as any).promotedToVerified).toBe(true);
      const revNoteItem = (revRes.body as any).snapshot.collaboration.reviewableNotes.find(
        (n: any) => n.relPosixPath === card.relPosixPath
      );
      expect(revNoteItem?.reviewed).toBe(true);
      expect(revNoteItem?.status).toBe("verified");

      // Unmarking reviewed puts it back into pending review
      const unrevRes = await dispatchOakPanelAction(mockCtx, "noteMarkReviewed", {
        configPath: cfgFile,
        relPosixPath: card.relPosixPath,
        reviewed: false,
      });
      expect(unrevRes.status).toBe(200);
      const unrevNoteItem = (unrevRes.body as any).snapshot.collaboration.reviewableNotes.find(
        (n: any) => n.relPosixPath === card.relPosixPath
      );
      expect(unrevNoteItem?.reviewed).toBe(false);

      const fbRes = await dispatchOakPanelAction(mockCtx, "feedbackAdd", {
        configPath: cfgFile,
        targetPath: card.relPosixPath,
        scope: "format",
        comment: "把第 3 段代码压缩到 10 行以内，并写明 Nginx 具体配置项名称",
        promoteToSpec: true,
        runNow: true,
      });
      expect(fbRes.status).toBe(200);
      const fbBody = fbRes.body as any;
      expect(fbBody.dispatched?.scheduled).toBe(true);
      expect(createdTasks).toHaveLength(1);
      expect(createdTasks[0].prompt).toContain("[OAK-DISPATCH]");

      // 4. AI distills a generalized candidate rule via oak_conventions -> lands in status="candidate" (NOT injected yet!)
      const aiSpecRaw = await registeredTools.get("oak_conventions")!.execute({
        action: "add",
        category: "format",
        rule: "技术卡片中的配置与代码示例控制在 10 行以内，只保留关键行。",
        source: `feedback:${fbBody.item.id}`,
        reason: `提炼自《网关超时排查》批注 ${fbBody.item.id}`,
        configPath: cfgFile,
      });
      const aiSpec = JSON.parse(aiSpecRaw);
      expect(aiSpec.pendingUserApproval).toBe(true);
      expect(aiSpec.item.status).toBe("candidate");

      // Candidate rule MUST NOT be injected into live systemPrompt before user confirmation!
      const livePromptBeforeApprove = registeredPromptSection.text();
      expect(livePromptBeforeApprove).not.toContain("技术卡片中的配置与代码示例控制在 10 行以内");

      // User reviews & tweaks wording slightly, then clicks "确认启用" (conventionUpdate status="active")
      const approveRes = await dispatchOakPanelAction(mockCtx, "conventionUpdate", {
        configPath: cfgFile,
        id: aiSpec.item.id,
        category: "format",
        rule: "卡片中的代码示例一律控制在 10 行以内，只保留关键配置行。",
        status: "active",
      });
      expect(approveRes.status).toBe(200);
      expect((approveRes.body as any).item.status).toBe("active");

      // Deduplicated on repeat add and now immediately reflected in live systemPrompt!
      const dupSpec = await dispatchOakPanelAction(mockCtx, "conventionAdd", {
        configPath: cfgFile,
        category: "format",
        rule: "卡片中的代码示例一律控制在 10 行以内，只保留关键配置行",
      });
      expect((dupSpec.body as any).deduplicated).toBe(true);

      const livePrompt2 = registeredPromptSection.text();
      expect(livePrompt2).toContain("卡片中的代码示例一律控制在 10 行以内");

      // feedbackExtractSpec dispatches AI extraction task without copying raw comment into conventions
      const extractRes = await dispatchOakPanelAction(mockCtx, "feedbackExtractSpec", {
        configPath: cfgFile,
        id: fbBody.item.id,
      });
      expect(extractRes.status).toBe(200);
      expect((extractRes.body as any).dispatched?.scheduled).toBe(true);
      expect(registeredPromptSection.text()).not.toContain("把第 3 段代码压缩到 10 行以内");

      // Mark question handled & feedback applied via native tools -> unhandled decision disappears from prompt
      await registeredTools.get("oak_questions")!.execute({
        action: "mark_handled",
        id: qAdded.item.id,
        configPath: cfgFile,
      });
      await registeredTools.get("oak_feedback")!.execute({
        action: "mark_applied",
        id: fbBody.item.id,
        resolution: "已精简代码并补充 proxy_read_timeout",
        configPath: cfgFile,
      });

      const livePrompt3 = registeredPromptSection.text();
      expect(livePrompt3).not.toContain("用户最新拍板的待落地决策");

      // Ended one-shot tasks are cleaned up automatically on next dispatch
      createdTasks[0].status = "ended";
      await dispatchOakPanelAction(mockCtx, "dispatchCollaboration", {
        configPath: cfgFile,
        mode: "all",
      });
      expect(deletedTaskIds).toContain("sched-1");

      // 5. Discarding an unnecessary note moves it to 90_Archive/Deleted and optionally dispatches boundary rule extraction
      const discardRes = await dispatchOakPanelAction(mockCtx, "noteArchiveDiscard", {
        configPath: cfgFile,
        relPosixPath: card.relPosixPath,
        reason: "一次性排查太琐碎，不值得单独建卡",
        extractRule: true,
      });
      expect(discardRes.status).toBe(200);
      const discardBody = discardRes.body as any;
      expect(discardBody.archivedRelPosixPath).toContain("90_Archive/Deleted/");
      expect(discardBody.dispatched?.scheduled).toBe(true);
      expect(
        discardBody.snapshot.collaboration.reviewableNotes.some(
          (n: any) => n.relPosixPath === card.relPosixPath
        )
      ).toBe(false);
    } finally {
      if (prevOakCfg === undefined) delete process.env.OAK_CONFIG;
      else process.env.OAK_CONFIG = prevOakCfg;
    }
  });

  it("detects stale vault files, previews refresh by default, and archives before --apply overwrite", async () => {
    const { detectStaleVaultFiles } = await import("../src/core/vault.js");
    const { runCli } = await import("../src/cli/index.js");

    const root = makeTempDir("oak-stale-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    const { config } = writeConfigFile(cfgFile, { vault: { path: vaultDir } });
    const guard = new VaultSecurityGuard(config);
    scaffoldVaultDirectories(config, guard);

    const statusOf = (rel: string) => detectStaleVaultFiles(config).files.find((f) => f.relPath === rel)?.status;
    const agentsPath = path.join(vaultDir, "AGENTS.md");
    const basePath = path.join(vaultDir, "WorkOS.base");

    // Fresh scaffold is entirely up-to-date; no hint
    const fresh = detectStaleVaultFiles(config);
    expect(fresh.files.every((f) => f.status === "up-to-date")).toBe(true);
    expect(fresh.hint).toBeUndefined();

    // Windows-style CRLF + trailing whitespace of the same content is still up-to-date
    const builtinAgents = fs.readFileSync(agentsPath, "utf8");
    fs.writeFileSync(agentsPath, `${builtinAgents.replace(/\n/g, "\r\n")}\r\n\r\n  `, "utf8");
    expect(statusOf("AGENTS.md")).toBe("up-to-date");

    // Legacy AGENTS.md ("5 段式") is outdated; missing file is reported as missing
    const legacyAgents = builtinAgents.replace("固定 6 节结构校验", "5 段式结构校验");
    expect(legacyAgents).not.toBe(builtinAgents);
    fs.writeFileSync(agentsPath, legacyAgents, "utf8");
    fs.rmSync(basePath);
    const stale = detectStaleVaultFiles(config);
    expect(stale.files.find((f) => f.relPath === "AGENTS.md")?.status).toBe("outdated");
    expect(stale.files.find((f) => f.relPath === "WorkOS.base")?.status).toBe("missing");
    expect(stale.files.filter((f) => f.kind === "template").length).toBeGreaterThanOrEqual(3);
    expect(stale.hint).toContain("--include-vault-files");
    expect(stale.hint).toContain("--apply");
    // Restore the base view so the apply scenario only concerns AGENTS.md
    scaffoldVaultDirectories(config, guard);
    expect(statusOf("WorkOS.base")).toBe("up-to-date");

    // Plain refreshTemplates keeps its old behaviour: never touches AGENTS.md
    const plain = scaffoldVaultDirectories(config, guard, { refreshTemplates: true });
    expect(plain.vaultFileRefresh).toBeUndefined();
    expect(fs.readFileSync(agentsPath, "utf8")).toBe(legacyAgents);

    // Preview mode: reports a diff but writes nothing and archives nothing
    const archiveRoot = path.join(vaultDir, config.vault.dirs.archive, "vault-files-legacy");
    const preview = scaffoldVaultDirectories(config, guard, { refreshTemplates: true, includeVaultFiles: true });
    expect(preview.vaultFileRefresh?.mode).toBe("preview");
    expect(preview.vaultFileRefresh?.files.map((f) => f.relPath)).toEqual(["AGENTS.md"]);
    const previewEntry = preview.vaultFileRefresh!.files[0]!;
    expect(previewEntry.diffLines.some((l) => l.startsWith("- ") && l.includes("5 段式"))).toBe(true);
    expect(previewEntry.diffLines.some((l) => l.startsWith("+ ") && l.includes("固定 6 节"))).toBe(true);
    expect(previewEntry.diffLines.length).toBeLessThanOrEqual(40);
    expect(fs.readFileSync(agentsPath, "utf8")).toBe(legacyAgents);
    expect(fs.existsSync(archiveRoot)).toBe(false);
    expect(preview.writtenFiles).not.toContain("AGENTS.md");

    // CLI preview (no --apply) also leaves the file alone
    await runCli(["--config", cfgFile, "init", "--refresh-templates", "--include-vault-files", "--json"]);
    expect(fs.readFileSync(agentsPath, "utf8")).toBe(legacyAgents);
    // --apply without --include-vault-files is rejected
    await expect(runCli(["--config", cfgFile, "init", "--refresh-templates", "--apply"])).rejects.toThrow(/--apply/);

    // Diff summary is capped at 40 lines per file
    fs.writeFileSync(agentsPath, Array.from({ length: 200 }, (_, i) => `旧行 ${i}`).join("\n"), "utf8");
    const bigPreview = scaffoldVaultDirectories(config, guard, { refreshTemplates: true, includeVaultFiles: true });
    expect(bigPreview.vaultFileRefresh?.files[0]?.diffLines.length).toBe(40);
    expect(bigPreview.vaultFileRefresh?.files[0]?.truncated).toBe(true);
    fs.writeFileSync(agentsPath, legacyAgents, "utf8");

    // --apply: overwrites with the built-in version and archives the old file first
    const applied = scaffoldVaultDirectories(config, guard, {
      refreshTemplates: true,
      includeVaultFiles: true,
      apply: true,
    });
    expect(applied.vaultFileRefresh?.mode).toBe("apply");
    expect(fs.readFileSync(agentsPath, "utf8")).toBe(builtinAgents);
    expect(applied.writtenFiles).toContain("AGENTS.md");
    const archivedTo = applied.vaultFileRefresh!.files[0]!.archivedTo!;
    expect(archivedTo).toMatch(/^90_Archive\/vault-files-legacy\/\d{4}-\d{2}-\d{2}\/AGENTS\.md$/);
    expect(fs.readFileSync(path.join(vaultDir, archivedTo), "utf8")).toBe(legacyAgents);
    expect(statusOf("AGENTS.md")).toBe("up-to-date");

    // A second apply is a no-op (nothing outdated, nothing new archived)
    const again = scaffoldVaultDirectories(config, guard, {
      refreshTemplates: true,
      includeVaultFiles: true,
      apply: true,
    });
    expect(again.vaultFileRefresh?.files).toEqual([]);

    // doctor --json exposes the section
    fs.writeFileSync(agentsPath, legacyAgents, "utf8");
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any) => {
      chunks.push(String(chunk));
      return true;
    };
    try {
      await runCli(["--config", cfgFile, "doctor", "--json"]);
    } finally {
      process.stdout.write = origWrite;
    }
    const report = JSON.parse(chunks.join(""));
    expect(report.vaultFiles.files.find((f: any) => f.relPath === "AGENTS.md").status).toBe("outdated");
    expect(report.vaultFiles.hint).toContain("--refresh-templates --include-vault-files");
    expect(report.vaultHealth).toMatchObject({ totalNotes: 0, score: 100 });
  });

  it("exposes nightlyReview status (missing/active/paused) and records nightlyCompleted write-back", async () => {
    const dshPlugin = await import("../src/adapters/dsh-plugin.js");
    const root = makeTempDir("oak-nightly-review-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    writeConfigFile(cfgFile, { version: 1, vault: { path: vaultDir } });
    const { config } = loadConfig(cfgFile);
    scaffoldVaultDirectories(config, new VaultSecurityGuard(config));

    const storedTasks = new Map<string, Record<string, any>>();
    const mockScheduleSvc = {
      async catalog() {
        return [...storedTasks.values()];
      },
      async create(req: Record<string, any>) {
        const id = `schedule-${storedTasks.size + 1}`;
        const entry = {
          id,
          kind: req.timing.kind,
          title: req.title,
          prompt: req.prompt,
          time: `${req.timing.daily.time}.000`,
          timeZone: req.timing.daily.time_zone,
          scheduledAt: "2026-12-08T19:30:00.000Z",
          target: req.target,
          involvedSessionIds: [],
          status: "active",
        };
        storedTasks.set(id, entry);
        return entry;
      },
      async edit(req: Record<string, any>) {
        const cur = storedTasks.get(req.id);
        if (!cur) return { id: req.id, code: "schedule_not_found" };
        if (req.patch.active !== undefined) cur.status = req.patch.active ? "active" : "paused";
        return cur;
      },
    };
    const mockCtx = {
      get(serviceName: string) {
        return serviceName === "schedule" ? mockScheduleSvc : undefined;
      },
    };
    const snapshotOf = async () =>
      (await dispatchOakPanelAction(mockCtx, "status", { configPath: cfgFile, date: "2026-12-07" }))
        .body as any;

    // missing: 尚未创建任务
    const missingSnap = await snapshotOf();
    expect(missingSnap.nightlyReview.status).toBe("missing");
    expect(missingSnap.nightlyReview.available).toBe(true);
    expect(missingSnap.nightlyReview.nextRunAt).toBeUndefined();
    expect(missingSnap.nightlyReview.lastCompletedAt).toBeUndefined();

    // 宿主未挂载 schedule 服务同样视为 missing（但 available=false）
    const noSchedSnap = (
      await dispatchOakPanelAction({ get: () => undefined }, "status", {
        configPath: cfgFile,
        date: "2026-12-07",
      })
    ).body as any;
    expect(noSchedSnap.nightlyReview.status).toBe("missing");
    expect(noSchedSnap.nightlyReview.available).toBe(false);

    // active
    await dispatchOakPanelAction(mockCtx, "scheduleConfigure", {
      configPath: cfgFile,
      active: true,
      time: "03:30",
      timeZone: "Asia/Shanghai",
    });
    const activeSnap = await snapshotOf();
    expect(activeSnap.nightlyReview.status).toBe("active");
    expect(activeSnap.nightlyReview.nextRunAt).toBe("2026-12-08T19:30:00.000Z");

    // delivery 信息透传 + lastError 可选
    storedTasks.get("schedule-1")!.lastDelivery = {
      scheduledAt: "2026-12-08T19:30:00.000Z",
      deliveredAt: "2026-12-08T19:30:05.000Z",
      targetSessionId: "session-review-9",
      error: "model timeout",
    };
    const deliveredSnap = await snapshotOf();
    expect(deliveredSnap.nightlyReview.lastDeliveredAt).toBe("2026-12-08T19:30:05.000Z");
    expect(deliveredSnap.nightlyReview.lastError).toBe("model timeout");
    expect(deliveredSnap.nightlyReview.lastCompletedAt).toBeUndefined();

    // paused（并校验 scheduleConfigure 响应同步携带 nightlyReview）
    const pausedRes = await dispatchOakPanelAction(mockCtx, "scheduleConfigure", {
      configPath: cfgFile,
      active: false,
      time: "03:30",
      timeZone: "Asia/Shanghai",
    });
    expect((pausedRes.body as any).nightlyReview.status).toBe("paused");
    const pausedSnap = await snapshotOf();
    expect(pausedSnap.nightlyReview.status).toBe("paused");
    expect(pausedSnap.nightlyReview.nextRunAt).toBeUndefined();

    // nightlyCompleted: true -> 状态文件写入 lastCompletedAt（位于 Vault 之外，配置文件同目录）
    const registeredTools = new Map<string, any>();
    const prevOakCfg = process.env.OAK_CONFIG;
    process.env.OAK_CONFIG = cfgFile;
    try {
      dshPlugin.apply({
        effect: (fn: () => void) => fn(),
        skills: { register: () => undefined },
        tools: { register: (t: any) => registeredTools.set(t.name, t) },
      });
    } finally {
      if (prevOakCfg === undefined) delete process.env.OAK_CONFIG;
      else process.env.OAK_CONFIG = prevOakCfg;
    }

    // 不带 nightlyCompleted 的普通追加不会写入完成时间
    await registeredTools.get("oak_daily_append").execute({
      configPath: cfgFile,
      date: "2026-12-07",
      progress: ["普通追加"],
    });
    expect((await snapshotOf()).nightlyReview.lastCompletedAt).toBeUndefined();
    expect(fs.existsSync(path.join(root, "nightly-state.json"))).toBe(false);

    const before = Date.now();
    const appendOut = JSON.parse(
      await registeredTools.get("oak_daily_append").execute({
        configPath: cfgFile,
        date: "2026-12-07",
        todos: ["复盘后续事项"],
        nightlyCompleted: true,
      })
    );
    expect(typeof appendOut.nightlyCompletedAt).toBe("string");

    const stateFile = path.join(root, "nightly-state.json");
    expect(fs.existsSync(stateFile)).toBe(true);
    expect(path.relative(vaultDir, stateFile).startsWith("..")).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    expect(persisted.lastCompletedAt).toBe(appendOut.nightlyCompletedAt);

    const doneSnap = await snapshotOf();
    expect(doneSnap.nightlyReview.lastCompletedAt).toBe(appendOut.nightlyCompletedAt);
    expect(Date.parse(doneSnap.nightlyReview.lastCompletedAt)).toBeGreaterThanOrEqual(before - 1000);
    // 完成回写不影响 schedule 状态
    expect(doneSnap.nightlyReview.status).toBe("paused");
  });

  it("records updatedAt / activatedAt for writing conventions with legacy fallback", async () => {
    // 旧条目只有 created 时，修改与生效时间都回退到创建时间
    const legacy = parseWritingSpecMarkdown(
      [
        "# 文档编写规范与用户偏好",
        "",
        "## 语气与表达习惯",
        "",
        "- [S-DEFAULT-01] 平实直接。 <!-- source:builtin | created:2026-12-07 18:42 -->",
      ].join("\n")
    );
    expect(legacy).toHaveLength(1);
    expect(legacy[0]!.updatedAt).toBe("2026-12-07 18:42");
    expect(legacy[0]!.activatedAt).toBe("2026-12-07 18:42");

    const root = makeTempDir("oak-spec-times-");
    const cfgFile = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    const { config } = writeConfigFile(cfgFile, { vault: { path: vaultDir } });
    const guard = new VaultSecurityGuard(config);
    scaffoldVaultDirectories(config, guard);
    const backend = new FilesystemBackend(guard);
    const timeRe = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

    // 候选规范：有创建时间与修改时间，无生效时间
    const added = await addWritingConvention(config, guard, backend, {
      category: "format",
      status: "candidate",
      rule: "代码示例只保留关键行。",
      source: "agent",
    });
    expect(added.item.createdAt).toMatch(timeRe);
    expect(added.item.updatedAt).toBe(added.item.createdAt);
    expect(added.item.activatedAt).toBeUndefined();

    // 确认启用：写入生效时间
    const approved = await updateWritingConvention(config, guard, backend, {
      id: added.item.id,
      status: "active",
    });
    expect(approved.item.activatedAt).toMatch(timeRe);
    expect(approved.item.updatedAt).toMatch(timeRe);

    // 已生效条目编辑正文：只更新修改时间，不重置生效时间
    const edited = await updateWritingConvention(config, guard, backend, {
      id: added.item.id,
      rule: "代码示例只保留关键行，不贴整段文件。",
    });
    expect(edited.item.rule).toContain("不贴整段文件");
    expect(edited.item.activatedAt).toBe(approved.item.activatedAt);
    expect(edited.item.updatedAt).toMatch(timeRe);

    // 落盘元数据包含 updated / activated，且重新读取能还原
    const raw = fs.readFileSync(path.join(vaultDir, "Writing_Spec.md"), "utf8");
    expect(raw).toContain("updated:");
    expect(raw).toContain("activated:");
    const listed = await listWritingConventions(config, guard, backend);
    const persisted = listed.find((c) => c.id === added.item.id)!;
    expect(persisted.updatedAt).toBe(edited.item.updatedAt);
    expect(persisted.activatedAt).toBe(edited.item.activatedAt);
  });

  it.each(["list", "scaffold"] as const)(
    "migrates a legacy writing spec without overwriting user rules (%s)",
    async (entryPoint) => {
      const root = makeTempDir("oak-spec-migration-");
      const vaultDir = path.join(root, "Vault");
      const { config } = writeConfigFile(path.join(root, "config.yaml"), { vault: { path: vaultDir } });
      const guard = new VaultSecurityGuard(config);
      const backend = new FilesystemBackend(guard);
      const specPath = path.join(vaultDir, "Writing_Spec.md");
      const legacyPath = path.join(vaultDir, config.vault.dirs.inbox, "Writing_Spec.md");
      const legacyRule = "故障复盘先写影响范围，再写处置经过。";
      const legacyMarkdown = [
        "# 文档编写规范与用户偏好",
        "",
        "## 内容与事实要求",
        "",
        `- [S-CUSTOM-01] ${legacyRule} <!-- source:manual | created:2026-12-07 18:42 -->`,
        "",
      ].join("\n");
      fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
      fs.writeFileSync(legacyPath, legacyMarkdown, "utf8");

      const triggerMigration = async () => {
        if (entryPoint === "list") return listWritingConventions(config, guard, backend);
        scaffoldVaultDirectories(config, guard, { configureObsidian: false });
      };

      const migrated = await triggerMigration();
      expect(fs.readFileSync(specPath, "utf8")).toBe(legacyMarkdown);
      expect(fs.existsSync(legacyPath)).toBe(false);
      expect(migrated ?? (await listWritingConventions(config, guard, backend))).toMatchObject([
        { id: "S-CUSTOM-01", rule: legacyRule, source: "manual", status: "active", category: "content" },
      ]);

      // 根目录已有手改内容时，即使旧文件仍存在也以根目录为准。
      const editedRule = "每份复盘用简短列表列出后续行动。";
      const editedMarkdown = `# 文档编写规范与用户偏好\n\n## 格式与排版规范\n\n- ${editedRule}\n`;
      fs.writeFileSync(specPath, editedMarkdown, "utf8");
      fs.writeFileSync(legacyPath, legacyMarkdown, "utf8");

      const current = await triggerMigration();
      expect(fs.readFileSync(specPath, "utf8")).toBe(editedMarkdown);
      expect(current ?? (await listWritingConventions(config, guard, backend))).toMatchObject([
        { rule: editedRule, source: "manual", status: "active", category: "format" },
      ]);
    }
  );
});

describe("nightly Vault checkpoints and morning todos", () => {
  function makeNightlyVault() {
    const root = makeTempDir("oak-nightly-vault-");
    const configPath = path.join(root, "config.yaml");
    const vaultRoot = path.join(root, "Vault");
    writeConfigFile(configPath, { vault: { path: vaultRoot }, backend: { mode: "filesystem" } });
    const tools = new Map<string, { execute(args: unknown): Promise<string> }>();
    const previousConfig = process.env.OAK_CONFIG;
    process.env.OAK_CONFIG = configPath;
    try {
      apply({
        skills: { register: () => undefined },
        tools: { register: (tool: { name: string; execute(args: unknown): Promise<string> }) => tools.set(tool.name, tool) },
      });
    } finally {
      if (previousConfig === undefined) delete process.env.OAK_CONFIG;
      else process.env.OAK_CONFIG = previousConfig;
    }
    fs.mkdirSync(vaultRoot);
    return {
      root,
      vaultRoot,
      call: async (tool: string, args: Record<string, unknown>) =>
        JSON.parse(await tools.get(tool)!.execute({ configPath, ...args })),
      git: (...args: string[]) => execFileSync("git", args, {
        cwd: vaultRoot, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    };
  }

  const checkpointArgs = { action: "list", checkpointBeforeNightly: true };
  const morningArgs = { date: "2026-12-10", todos: ["确认接口超时配置"], nightlyCompleted: true };

  it("isolates daytime edits from the nightly commit and skips clean retries", async () => {
    const { vaultRoot, call, git } = makeNightlyVault();
    git("init");
    git("config", "user.name", "Vault Test");
    git("config", "user.email", "vault-test@example.test");
    git("config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(vaultRoot, "Human.md"), "# 用户白天手改\n");

    const today = formatLocalDate();
    const first = await call("oak_conventions", checkpointArgs);
    expect(first.vaultCheckpoint).toMatchObject({ committed: true, changedFilesCount: 1 });
    expect(first.activeItems.length).toBeGreaterThan(0);
    expect(first.candidateItems).toEqual([]);
    expect((await call("oak_conventions", checkpointArgs)).vaultCheckpoint).toEqual({
      committed: false, skippedReason: "clean",
    });

    fs.writeFileSync(path.join(vaultRoot, "Review.md"), "# 前序步骤落盘的成果\n");
    const done = await call("oak_daily_append", morningArgs);
    expect(done.nightlyGitCommit).toMatchObject({ committed: true, changedFilesCount: 2 });
    const morningNote = fs.readFileSync(path.join(vaultRoot, "50_Daily/2026-12-10.md"), "utf8");
    expect(morningNote).toContain("- [ ] [AI建议] 确认接口超时配置 <!-- id:T-20261210-01 | src:nightly-ai | origin:ai-suggested -->");
    expect(morningNote).not.toContain("昨日完成速览");
    expect(morningNote.slice(morningNote.indexOf("# 2026-12-10 工作日记"))).toBe(
      "# 2026-12-10 工作日记\n\n## 今日目标\n\n## 今日待办\n- [ ] [AI建议] 确认接口超时配置 <!-- id:T-20261210-01 | src:nightly-ai | origin:ai-suggested -->\n\n" +
      "## 今日进展\n\n## 踩坑与转向\n\n## 决策与备忘\n"
    );
    expect((await call("oak_daily_append", morningArgs)).nightlyGitCommit.skippedReason).toBe("clean");
    expect(git("log", "--oneline").split(/\r?\n/)).toEqual([
      `${done.nightlyGitCommit.commitHash} chore(nightly): review & prep daily (2026-12-10)`,
      `${first.vaultCheckpoint.commitHash} chore(vault): snapshot human edits before nightly review (${today})`,
    ]);
    expect(git("diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "HEAD^")).toBe("Human.md");
    expect(git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").split(/\r?\n/)).toEqual([
      "50_Daily/2026-12-10.md", "Review.md",
    ]);
    expect(git("status", "--short")).toBe("");
  }, 20_000);

  it("only inserts new todos in a non-Git Vault and preserves a user's morning note", async () => {
    const { vaultRoot, call } = makeNightlyVault();
    const dailyDir = path.join(vaultRoot, "50_Daily");
    const dailyPath = path.join(dailyDir, "2026-12-10.md");
    fs.mkdirSync(dailyDir);
    const raw = [
      "---", "highlight: true # 用户备注", "aliases: [晨间记录]", "---", "",
      "# 自定义标题", "", "> [!summary]- 昨日完成速览", "> - 用户自己写的内容", "",
      "```md", "## 今日待办", "- [ ] 示例，不是待办", "```", "",
      "## 今日目标", "", "第一行", "", "第二行  ", "",
      "## 今日待办", "", "- [x] 已完成事项", "",
      "## 用户自定义板块", "", "保留这段内容及其空格。  ", "",
    ].join("\r\n");
    fs.writeFileSync(dailyPath, raw);

    const skipped = { committed: false, skippedReason: "not_a_git_repo" };
    expect((await call("oak_conventions", checkpointArgs)).vaultCheckpoint).toEqual(skipped);
    const done = await call("oak_daily_append", {
      ...morningArgs, todos: ["已完成事项", ...morningArgs.todos, ...morningArgs.todos],
      yesterdaySummary: ["不要插入"], yesterdayDate: "2026-12-09", focus: "不要替换", progress: ["不要追加"],
    });
    expect(done).toMatchObject({ createdNew: false, highlight: true, nightlyGitCommit: skipped });
    expect(fs.readFileSync(dailyPath, "utf8")).toBe(
      raw.replace(
        "- [x] 已完成事项\r\n",
        "- [x] 已完成事项\r\n- [ ] [AI建议] 确认接口超时配置 <!-- id:T-20261210-01 | src:nightly-ai | origin:ai-suggested -->\r\n"
      )
    );

    fs.writeFileSync(dailyPath, "# 用户自建日记\n\n## 随手记录\n\n原文无结尾换行");
    await call("oak_daily_append", morningArgs);
    expect(fs.readFileSync(dailyPath, "utf8")).toBe(
      "# 用户自建日记\n\n## 随手记录\n\n原文无结尾换行\n\n## 今日待办\n\n- [ ] [AI建议] 确认接口超时配置 <!-- id:T-20261210-01 | src:nightly-ai | origin:ai-suggested -->\n"
    );
  });

  it("keeps configured Git identity fields and fills in only missing ones", () => {
    const { root, vaultRoot, git } = makeNightlyVault();
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "no-global-git-config"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    try {
      git("init");
      git("config", "user.name", "Vault Test");
      git("config", "user.useConfigOnly", "true");
      fs.writeFileSync(path.join(vaultRoot, "Human.md"), "# 用户白天手改\n");
      expect(commitVaultChangesIfRepo(vaultRoot, "checkpoint")).toMatchObject({
        committed: true, changedFilesCount: 1,
      });
      expect(git("log", "-1", "--format=%an <%ae>")).toBe("Vault Test <oak@local>");
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it("records lastError instead of marking completion when nightly Git commit fails", async () => {
    const { root, vaultRoot, call } = makeNightlyVault();
    fs.writeFileSync(path.join(vaultRoot, ".git"), "invalid gitfile");
    const failure = { committed: false, skippedReason: "error", error: expect.any(String) };
    expect((await call("oak_conventions", checkpointArgs)).vaultCheckpoint).toEqual(failure);
    const done = await call("oak_daily_append", morningArgs);
    expect(done.nightlyCompletedAt).toBeUndefined();
    expect(done.nightlyGitCommit).toEqual(failure);
    const persisted = JSON.parse(fs.readFileSync(path.join(root, "nightly-state.json"), "utf8"));
    expect(persisted.lastCompletedAt).toBeUndefined();
    expect(persisted.lastError).toMatch(/Git 提交失败/);
    expect(fs.readFileSync(done.absPath, "utf8")).toContain(
      "- [ ] [AI建议] 确认接口超时配置 <!-- id:T-20261210-01 | src:nightly-ai | origin:ai-suggested -->"
    );
  });
});

describe("DSH open in Obsidian", () => {
  it("loads the built DSH host as a native Node ES module", () => {
    const url = pathToFileURL(path.resolve("dist/dsh.js")).href;
    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "--eval", `import { apply } from ${JSON.stringify(url)}; console.log(typeof apply);`],
      { encoding: "utf8", windowsHide: true }
    );
    expect(output.trim()).toBe("function");
  });

  it("creates a missing daily before launching and leaves an existing daily untouched", async () => {
    const root = makeTempDir("oak-open-daily-");
    const configPath = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "工作 Vault & Notes");
    const date = "2026-12-10";
    const dailyDir = "Journal/Daily";
    const relPosixPath = `${dailyDir}/${date}.md`;
    const dailyPath = path.join(vaultDir, relPosixPath);
    const uri = `obsidian://open?path=${encodeURIComponent(dailyPath)}`;
    writeConfigFile(configPath, {
      vault: { path: vaultDir, dirs: { dailyLogs: `${dailyDir}/` } },
      backend: { mode: "filesystem", obsidianCli: { bin: path.join(root, "unused-obsidian") } },
    });
    const launch = vi.fn(() => {
      expect(fs.existsSync(dailyPath)).toBe(true);
    });

    expect(fs.existsSync(dailyPath)).toBe(false);
    const created = await dispatchOakPanelAction(
      {}, "openInObsidian", { configPath, ensureDailyDate: date }, launch
    );
    expect(created).toEqual({ status: 200, body: { ok: true, uri, createdDaily: true } });
    const template = fs.readFileSync(dailyPath, "utf8");
    expect(template).toContain(`# ${date} 工作日记`);
    expect(template).toContain("## 今日待办\n\n- [ ] 暂无待办阻塞项");

    const edited = `${template}\n## 手动添加的内容\n\n保留原文。\n`;
    fs.writeFileSync(dailyPath, edited, "utf8");
    const reopened = await dispatchOakPanelAction(
      {},
      "openInObsidian",
      { configPath, relPosixPath, ensureDailyDate: date, uri: "http://evil.com" },
      launch
    );
    expect(reopened).toEqual({ status: 200, body: { ok: true, uri, createdDaily: false } });
    expect(fs.readFileSync(dailyPath, "utf8")).toBe(edited);
    expect(launch.mock.calls).toEqual([[uri], [uri]]);
  });

  it("accepts an Obsidian URI without loading a vault", async () => {
    const uri = "obsidian://open?vault=My%20Vault&file=Test.md";
    const launch = vi.fn();
    const result = await dispatchOakPanelAction({}, "openInObsidian", { uri }, launch);
    expect(result).toEqual({ status: 200, body: { ok: true, uri, createdDaily: false } });
    expect(launch).toHaveBeenCalledExactlyOnceWith(uri);
  });

  it.each([
    "http://evil.com",
    "calc.exe",
    "obsidian://open?vault=test\r\n",
    "obsidian://open?vault=te\u0000st",
    "obsidian://open?vault=te\u2028st",
  ])("rejects unsafe URI %j without launching", async (uri) => {
    const launch = vi.fn();
    const result = await dispatchOakPanelAction({}, "openInObsidian", { uri }, launch);
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: expect.stringContaining("obsidian://") });
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([
    ["Private/secret.md", "隐私黑名单拦截"],
    ["50_Daily\\..\\Private\\secret.md", "隐私黑名单拦截"],
    ["../outside.md", "路径越界拦截"],
  ])("blocks %s even with a valid URI fallback", async (relPosixPath, reason) => {
    const root = makeTempDir("oak-open-guard-");
    const configPath = path.join(root, "config.yaml");
    writeConfigFile(configPath, { vault: { path: path.join(root, "Vault") } });
    const launch = vi.fn();
    const result = await dispatchOakPanelAction(
      {}, "openInObsidian", { configPath, relPosixPath, uri: "obsidian://open?vault=Test" }, launch
    );
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.body).toEqual({ error: expect.stringContaining(reason) });
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(["outside", "denied"] as const)("blocks a missing daily via an %s link", async (destination) => {
    const root = makeTempDir("oak-open-link-");
    const configPath = path.join(root, "config.yaml");
    const vaultDir = path.join(root, "Vault");
    const destinationDir = destination === "outside" ? path.join(root, "Outside") : path.join(vaultDir, "Private");
    fs.mkdirSync(vaultDir);
    fs.mkdirSync(destinationDir);
    fs.symlinkSync(destinationDir, path.join(vaultDir, "Linked"), process.platform === "win32" ? "junction" : "dir");
    writeConfigFile(configPath, { vault: { path: vaultDir, dirs: { dailyLogs: "Linked" } } });

    const launch = vi.fn();
    const result = await dispatchOakPanelAction(
      {}, "openInObsidian", { configPath, relPosixPath: "WorkOS.base", ensureDailyDate: "2026-12-10" }, launch
    );
    const reason = destination === "outside" ? "软链接越界拦截" : "隐私黑名单拦截";
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.body).toEqual({ error: expect.stringContaining(reason) });
    expect(fs.readdirSync(destinationDir)).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([
    ["win32", "rundll32.exe", ["url.dll,FileProtocolHandler"]],
    ["darwin", "open", []],
    ["linux", "xdg-open", []],
  ] as const)("launches on %s with the URI in one detached argument without hiding the window", async (platform, command, args) => {
    const uri = "obsidian://open?vault=My%20Vault&file=Test.md";
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const spawnProcess = vi.fn().mockReturnValue(child);
    const launching = launchObsidianUri(uri, spawnProcess, platform);
    expect(spawnProcess).toHaveBeenCalledExactlyOnceWith(
      command, [...args, uri], { detached: true, stdio: "ignore" }
    );
    child.emit("spawn");
    await launching;
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it("reports an asynchronous launcher failure through the panel API", async () => {
    const child = new EventEmitter();
    const spawnProcess = vi.fn().mockReturnValue(child);
    const result = dispatchOakPanelAction(
      {}, "openInObsidian", { uri: "obsidian://open?vault=Test" },
      (uri) => launchObsidianUri(uri, spawnProcess, "win32")
    );
    child.emit("error", new Error("Cannot spawn rundll32.exe"));
    await expect(result).resolves.toEqual({ status: 500, body: { error: "Cannot spawn rundll32.exe" } });
  });
});

describe("DSH schedule workspace and session targeting", () => {
  it("supports targeting a workspace cwd or existing session and propagates workspace to one-shot dispatch", async () => {
    const root = makeTempDir("oak-sched-target-");
    const vaultDir = path.join(root, "vault");
    const wsAlpha = path.join(root, "ws-alpha");
    const wsBeta = path.join(root, "ws-beta");
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(wsAlpha, { recursive: true });
    fs.mkdirSync(wsBeta, { recursive: true });

    const configPath = path.join(root, "config.yaml");
    writeConfigFile(configPath, {
      vault: { path: vaultDir },
      backend: { mode: "filesystem", obsidianCli: { bin: path.join(root, "unused-obsidian") } },
    });

    const entries: Array<Record<string, any>> = [];
    const scheduleSvc = {
      async catalog() {
        return entries;
      },
      async create(req: Record<string, any>) {
        const entry = {
          id: `sched-${entries.length + 1}`,
          title: req.title,
          prompt: req.prompt,
          kind: req.timing.kind,
          time: req.timing.daily?.time ?? "03:30:00",
          timeZone: req.timing.daily?.time_zone ?? "Asia/Shanghai",
          target: req.target,
          status: "active",
        };
        entries.push(entry);
        return entry;
      },
      async edit(req: Record<string, any>) {
        const idx = entries.findIndex((e) => e.id === req.id);
        if (idx < 0) return { deleted: false };
        if (req.action === "delete") {
          entries.splice(idx, 1);
          return { deleted: true };
        }
        if (req.action === "update" && req.patch) {
          const cur = entries[idx]!;
          if (req.patch.title !== undefined) cur.title = req.patch.title;
          if (req.patch.prompt !== undefined) cur.prompt = req.patch.prompt;
          if (req.patch.timing?.daily) {
            cur.time = req.patch.timing.daily.time;
            cur.timeZone = req.patch.timing.daily.time_zone;
          }
          if (req.patch.target !== undefined) cur.target = req.patch.target;
          if (req.patch.active !== undefined) cur.status = req.patch.active ? "active" : "paused";
          return cur;
        }
        return entries[idx];
      },
      async run(req: Record<string, any>) {
        return { id: req.id, ok: true };
      },
    };

    const registeredWorkspaces: Array<{ id: string; title: string; path: string; sessionIds: string[] }> = [
      { id: "ws-1", title: "Alpha 项目", path: wsAlpha, sessionIds: ["sess-alpha-1"] },
      { id: "ws-2", title: "Beta 项目", path: wsBeta, sessionIds: ["sess-beta-1"] },
    ];
    const workspaceRegistry = {
      list() {
        return registeredWorkspaces;
      },
      async resolveByPath(p: string) {
        return registeredWorkspaces.find((w) => path.resolve(w.path) === path.resolve(p));
      },
      async create(p: string, title?: string) {
        const existing = registeredWorkspaces.find((w) => path.resolve(w.path) === path.resolve(p));
        if (existing) return existing;
        const created = {
          id: `ws-${registeredWorkspaces.length + 1}`,
          title: title ?? path.basename(p),
          path: path.resolve(p),
          sessionIds: [],
        };
        registeredWorkspaces.push(created);
        return created;
      },
    };

    const ctx = { schedule: scheduleSvc, workspaceRegistry };

    // 1. Status exposes workspaces
    const statusRes = await dispatchOakPanelAction(ctx, "status", { configPath });
    expect(statusRes.status).toBe(200);
    const snap = statusRes.body as any;
    expect(snap.workspaces).toHaveLength(2);
    expect(snap.workspaces[0].title).toBe("Alpha 项目");

    // 1b. Zero-config scheduleConfigure auto-creates dedicated "Obsidian 知识库" workspace for the Vault
    const autoRes = await dispatchOakPanelAction(ctx, "scheduleConfigure", {
      configPath,
      active: true,
      time: "03:30",
      timeZone: "Asia/Shanghai",
    });
    expect(autoRes.status).toBe(200);
    expect(entries[0]!.target).toEqual({ kind: "new", create: { cwd: path.resolve(vaultDir) } });
    expect((autoRes.body as any).nightlySchedule.targetWorkspaceTitle).toBe("Obsidian 知识库");

    // 2. Configure nightly schedule targeting Alpha workspace via targetCwd
    const cfgWsRes = await dispatchOakPanelAction(ctx, "scheduleConfigure", {
      configPath,
      active: true,
      time: "03:30",
      timeZone: "Asia/Shanghai",
      targetKind: "new",
      targetCwd: wsAlpha,
    });
    expect(cfgWsRes.status).toBe(200);
    expect(entries[0]!.target).toEqual({ kind: "new", create: { cwd: wsAlpha } });
    expect((cfgWsRes.body as any).nightlySchedule.targetWorkspaceId).toBe("ws-1");
    expect((cfgWsRes.body as any).nightlySchedule.targetWorkspaceTitle).toBe("Alpha 项目");

    // 3. Toggling active without target fields preserves existing workspace target
    const pauseRes = await dispatchOakPanelAction(ctx, "scheduleConfigure", {
      configPath,
      active: false,
      time: "03:30",
      timeZone: "Asia/Shanghai",
    });
    expect(pauseRes.status).toBe(200);
    expect(entries[0]!.target).toEqual({ kind: "new", create: { cwd: wsAlpha } });

    // 4. One-shot dispatch reuses configured nightly workspace (Alpha) automatically
    const dispatchReuse = await dispatchOakPanelAction(ctx, "dispatchCollaboration", {
      configPath,
      mode: "all",
      currentSessionId: "sess-beta-1",
    });
    expect(dispatchReuse.status).toBe(200);
    expect(entries[entries.length - 1]!.target).toEqual({ kind: "new_once", create: { cwd: wsAlpha } });

    // 5. Configure nightly schedule with reuse policy + Sunday weekly report
    const cfgReuseRes = await dispatchOakPanelAction(ctx, "scheduleConfigure", {
      configPath,
      active: true,
      time: "03:30",
      timeZone: "Asia/Shanghai",
      sessionPolicy: "reuse",
      weeklyReportEnabled: true,
    });
    expect(cfgReuseRes.status).toBe(200);
    expect(entries[0]!.target).toEqual({ kind: "new_once", create: { cwd: wsAlpha } });
    expect(entries[0]!.prompt).toContain(NIGHTLY_WEEKLY_REPORT_MARKER);
    expect((cfgReuseRes.body as any).nightlySchedule.sessionPolicy).toBe("reuse");
    expect((cfgReuseRes.body as any).nightlySchedule.weeklyReportEnabled).toBe(true);

    // 6. Configure weekly session policy and verify ISO-week boundary rotation
    const cfgWeeklyRes = await dispatchOakPanelAction(ctx, "scheduleConfigure", {
      configPath,
      active: true,
      time: "03:30",
      timeZone: "Asia/Shanghai",
      sessionPolicy: "weekly",
      weeklyReportEnabled: true,
    });
    expect(cfgWeeklyRes.status).toBe(200);
    expect(entries[0]!.target).toEqual({ kind: "new_once", create: { cwd: wsAlpha } });
    expect((cfgWeeklyRes.body as any).nightlySchedule.sessionPolicy).toBe("weekly");

    // Simulate DSH having converted new_once -> session during week 2026-W50, then advancing scheduledAt to Monday of 2026-W51
    entries[0]!.target = { kind: "session", sessionId: "sess-week-50" };
    entries[0]!.scheduledAt = "2026-12-13T19:30:00.000Z"; // 2026-12-14 03:30 Asia/Shanghai (Monday of 2026-W51)
    writeNightlyPluginState(configPath, { weeklySessionIsoWeek: "2026-W50" });

    const rotated = await rotateWeeklyNightlySessionIfNeeded(ctx, configPath, new Date("2026-12-13T20:00:00.000Z"));
    expect(rotated).toEqual({ rotated: true, isoWeek: "2026-W51" });
    expect(entries[0]!.target).toEqual({ kind: "new_once", create: { cwd: path.resolve(vaultDir) } });

    // Running rotation again in the same ISO week is a no-op
    const rotatedAgain = await rotateWeeklyNightlySessionIfNeeded(ctx, configPath, new Date("2026-12-14T20:00:00.000Z"));
    expect(rotatedAgain).toEqual({ rotated: false, isoWeek: "2026-W51" });

    // 7. Configure nightly schedule targeting an existing session directly
    const cfgSessionRes = await dispatchOakPanelAction(ctx, "scheduleConfigure", {
      configPath,
      active: true,
      time: "04:00",
      timeZone: "Asia/Shanghai",
      targetKind: "session",
      targetSessionId: "sess-beta-1",
    });
    expect(cfgSessionRes.status).toBe(200);
    expect(entries[0]!.target).toEqual({ kind: "session", sessionId: "sess-beta-1" });
    expect((cfgSessionRes.body as any).nightlySchedule.targetKind).toBe("session");
    expect((cfgSessionRes.body as any).nightlySchedule.targetSessionId).toBe("sess-beta-1");
    expect((cfgSessionRes.body as any).nightlySchedule.targetWorkspaceTitle).toBe("Beta 项目");

    // 8. Investigate note in a target project workspace
    const devNoteRel = "40_AI_Drafts/Dev/2026-12-11-retry-check.md";
    const devNoteAbs = path.join(vaultDir, devNoteRel);
    fs.mkdirSync(path.dirname(devNoteAbs), { recursive: true });
    fs.writeFileSync(devNoteAbs, "# 重试策略说明\n\n默认重试 5 次。\n", "utf8");

    const invRes = await dispatchOakPanelAction(ctx, "noteInvestigateInWorkspace", {
      configPath,
      relPosixPath: devNoteRel,
      workspaceCwd: wsBeta,
      question: "源码里默认重试次数好像是 3 次不是 5 次，请核对并修正",
      alsoRecordFeedback: true,
    });
    expect(invRes.status).toBe(200);
    const invBody = invRes.body as any;
    expect(invBody.dispatched.scheduled).toBe(true);
    expect(invBody.feedbackId).toBeTruthy();
    const invTask = entries[entries.length - 1]!;
    expect(invTask.target).toEqual({ kind: "new_once", create: { cwd: wsBeta } });
    expect(invTask.prompt).toContain(devNoteRel);
    expect(invTask.prompt).toContain("默认重试次数好像是 3 次不是 5 次");
    expect(invTask.prompt).toContain(invBody.feedbackId);

    // 9. questionUpdate with dispatchNow auto-dispatches execution, and manual Obsidian edits default followupHandled=false
    const qAddRes = await dispatchOakPanelAction(ctx, "questionAdd", {
      configPath,
      question: "旧日记按方案 A 还是方案 B 迁移？",
      source: "ai",
    });
    expect(qAddRes.status).toBe(200);
    const qId = (qAddRes.body as any).item.id as string;

    const qReplyRes = await dispatchOakPanelAction(ctx, "questionUpdate", {
      configPath,
      id: qId,
      reply: "按方案 A 迁移",
      status: "resolved",
      dispatchNow: true,
    });
    expect(qReplyRes.status).toBe(200);
    expect((qReplyRes.body as any).dispatched?.scheduled).toBe(true);
    expect(entries[entries.length - 1]!.prompt).toContain(qId);
    expect(entries[entries.length - 1]!.prompt).toContain("按方案 A 迁移");

    const manualParsed = parseQuestionsMarkdown(
      "## 已解决\n\n### [Q-20261211-99] 手工回复测试\n- 回复：按方案 B 执行\n"
    );
    expect(manualParsed).toHaveLength(1);
    expect(manualParsed[0]!.status).toBe("resolved");
    expect(manualParsed[0]!.followupHandled).toBe(false);

    const manyQuestions = Array.from({ length: 10 }, (_, idx) => ({
      id: `Q-20261211-${String(idx + 1).padStart(2, "0")}`,
      question: `问题 ${idx + 1}`,
      context: "",
      reply: `决策 ${idx + 1}`,
      status: "resolved" as const,
      source: "ai" as const,
      followupHandled: false,
      createdAt: "2026-12-11",
    }));
    const renderedPrompt = renderPromptConventionsBlock([], manyQuestions);
    expect(renderedPrompt).toContain("另有 2 条待落地决策未展开");

    // 10. dispatchTasksStatus tracks running/queued/done/error and filters stale done tasks (> 30 min)
    const nowMs = Date.now();
    entries.push(
      {
        id: "oak-disp-running",
        title: "Obsidian：按批注改稿",
        status: "active",
        executionActive: true,
        prompt: "[OAK-DISPATCH]\n正在改稿",
        createdAt: new Date(nowMs - 10_000).toISOString(),
        scheduledAt: new Date(nowMs - 8_000).toISOString(),
        target: { kind: "new_once" },
      },
      {
        id: "oak-disp-done",
        title: "Obsidian：提炼规范",
        status: "ended",
        prompt: "[OAK-DISPATCH]\n完成",
        createdAt: new Date(nowMs - 60_000).toISOString(),
        lastDelivery: { deliveredAt: new Date(nowMs - 30_000).toISOString() },
        target: { kind: "new_once" },
      },
      {
        id: "oak-disp-error",
        title: "Obsidian：排查失败",
        status: "ended",
        prompt: "[OAK-DISPATCH]\n失败",
        createdAt: new Date(nowMs - 50_000).toISOString(),
        lastDelivery: { deliveredAt: new Date(nowMs - 20_000).toISOString(), error: "Workspace unavailable" },
        target: { kind: "new_once" },
      },
      {
        id: "oak-disp-expired",
        title: "Obsidian：很早之前完成",
        status: "ended",
        prompt: "[OAK-DISPATCH]\n过期",
        createdAt: new Date(nowMs - 60 * 60_000).toISOString(),
        lastDelivery: { deliveredAt: new Date(nowMs - 45 * 60_000).toISOString() },
        target: { kind: "new_once" },
      }
    );
    const taskStatusRes = await dispatchOakPanelAction(ctx, "dispatchTasksStatus", { configPath });
    expect(taskStatusRes.status).toBe(200);
    const tasks = (taskStatusRes.body as any).tasks as Array<{ id: string; state: string; title: string; error?: string }>;
    expect(tasks.some((t) => t.id === "oak-disp-running" && t.state === "running" && t.title.includes("按批注改稿"))).toBe(true);
    expect(tasks.some((t) => t.id === "oak-disp-done" && t.state === "done")).toBe(true);
    expect(tasks.some((t) => t.id === "oak-disp-error" && t.state === "error" && t.error === "Workspace unavailable")).toBe(true);
    expect(tasks.some((t) => t.id === "oak-disp-expired")).toBe(false);
    // Running tasks should be sorted ahead of done/error tasks
    expect(tasks[0]!.state).toBe("running");

    // 11. Prompt injection failure is surfaced on the panel snapshot and clears on recovery
    reportPromptInjectionStatus({
      ok: false,
      error: "EACCES: permission denied",
      conventionsCount: 0,
      unhandledQuestionsCount: 0,
      updatedAt: new Date().toISOString(),
    });
    const failedSnapRes = await dispatchOakPanelAction(ctx, "status", { configPath });
    expect(failedSnapRes.status).toBe(200);
    expect((failedSnapRes.body as any).promptInjection?.ok).toBe(false);
    expect((failedSnapRes.body as any).promptInjection?.error).toContain("EACCES");

    reportPromptInjectionStatus({
      ok: true,
      conventionsCount: 3,
      unhandledQuestionsCount: 1,
      updatedAt: new Date().toISOString(),
    });
    const okSnapRes = await dispatchOakPanelAction(ctx, "status", { configPath });
    expect((okSnapRes.body as any).promptInjection?.ok).toBe(true);
  });

  it("reuses a dedicated weekly collaboration session for one-shot dispatches, rotates weekly, and falls back if deleted", async () => {
    const tmp = makeTempDir("oak-collab-reuse-");
    const vaultDir = path.join(tmp, "Vault");
    const projectDir = path.join(tmp, "ProjectX");
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const configPath = path.join(tmp, "config.yaml");

    writeConfigFile(configPath, {
      vault: { path: vaultDir },
      backend: { mode: "filesystem", obsidianCli: { bin: path.join(tmp, "unused-obsidian") } },
    });

    const noteRel = "40_AI_Drafts/Work/2026-12-15-spec.md";
    const noteAbs = path.join(vaultDir, noteRel);
    fs.mkdirSync(path.dirname(noteAbs), { recursive: true });
    fs.writeFileSync(noteAbs, "# 方案评审\n\n正文内容。\n", "utf8");

    const entries: Array<Record<string, any>> = [];
    let nextId = 1;
    let rejectSessionId: string | undefined;

    const scheduleSvc = {
      async catalog() {
        return entries;
      },
      async create(req: Record<string, any>) {
        if (req.target?.kind === "session" && req.target?.sessionId === rejectSessionId) {
          throw new Error("session not found");
        }
        const entry = {
          id: `sched-${nextId++}`,
          title: req.title,
          prompt: req.prompt,
          status: "active",
          createdAt: new Date().toISOString(),
          target: req.target,
        };
        entries.push(entry);
        return entry;
      },
      async edit(req: Record<string, any>) {
        const idx = entries.findIndex((e) => e.id === req.id);
        if (idx >= 0 && req.action === "delete") {
          entries.splice(idx, 1);
        }
        return { ok: true };
      },
    };
    const registeredWorkspaces: Array<{ id: string; title: string; path: string; sessionIds: string[] }> = [];
    const workspaceRegistry = {
      list() {
        return registeredWorkspaces;
      },
      async resolveByPath(p: string) {
        return registeredWorkspaces.find((w) => path.resolve(w.path) === path.resolve(p));
      },
      async create(p: string, title?: string) {
        const existing = registeredWorkspaces.find((w) => path.resolve(w.path) === path.resolve(p));
        if (existing) return existing;
        const ws = {
          id: `ws-${registeredWorkspaces.length + 1}`,
          title: title ?? path.basename(p),
          path: path.resolve(p),
          sessionIds: [],
        };
        registeredWorkspaces.push(ws);
        return ws;
      },
    };
    const ctx = { schedule: scheduleSvc, workspaceRegistry };

    // 1. First collaboration dispatch creates this week's new_once session
    const first = await dispatchOakPanelAction(ctx, "feedbackAdd", {
      configPath,
      targetPath: noteRel,
      scope: "tone",
      comment: "语气更紧凑些",
      runNow: true,
    });
    expect(first.status).toBe(200);
    expect((first.body as any).dispatched?.scheduled).toBe(true);
    expect((first.body as any).dispatched?.reusedSession).toBe(false);
    expect(entries[0]!.target).toEqual({ kind: "new_once", create: { cwd: path.resolve(vaultDir) } });

    // Simulate DSH asynchronously delivering the first task to session "sess-collab-w1"
    entries[0]!.status = "ended";
    entries[0]!.lastDelivery = {
      deliveredAt: new Date().toISOString(),
      targetSessionId: "sess-collab-w1",
    };

    // 2. Second collaboration dispatch (decision) in the same week discovers & reuses "sess-collab-w1"
    const qAdd = await dispatchOakPanelAction(ctx, "questionAdd", {
      configPath,
      question: "是否合并配置？",
      source: "ai",
    });
    const qId = (qAdd.body as any).item.id;

    // 2a. Saving decision with dispatchNow: false queues it without creating a schedule
    const qQueue = await dispatchOakPanelAction(ctx, "questionUpdate", {
      configPath,
      id: qId,
      reply: "合并到统一配置",
      status: "resolved",
      dispatchNow: false,
    });
    expect(qQueue.status).toBe(200);
    expect((qQueue.body as any).dispatched).toBeUndefined();
    expect(entries).toHaveLength(1);

    // 2b. Dispatching collaboration reuses "sess-collab-w1"
    const second = await dispatchOakPanelAction(ctx, "dispatchCollaboration", {
      configPath,
      mode: "questions",
    });
    expect(second.status).toBe(200);
    expect((second.body as any).dispatched?.reusedSession).toBe(true);
    expect((second.body as any).dispatched?.sessionId).toBe("sess-collab-w1");
    expect(entries[1]!.target).toEqual({ kind: "session", sessionId: "sess-collab-w1" });

    // 3. Project investigation still uses new_once in target project workspace (never reuses Vault collab session)
    const inv = await dispatchOakPanelAction(ctx, "noteInvestigateInWorkspace", {
      configPath,
      relPosixPath: noteRel,
      workspaceCwd: projectDir,
      question: "核对项目源码",
    });
    expect(inv.status).toBe(200);
    expect((inv.body as any).dispatched?.reusedSession).toBe(false);
    expect(entries[2]!.target).toEqual({ kind: "new_once", create: { cwd: projectDir } });

    // 4. If cached session was deleted in DSH, dispatch falls back to creating a fresh new_once session
    rejectSessionId = "sess-collab-w1";
    const fallback = await dispatchOakPanelAction(ctx, "dispatchCollaboration", {
      configPath,
      mode: "all",
    });
    expect(fallback.status).toBe(200);
    expect((fallback.body as any).dispatched?.scheduled).toBe(true);
    expect((fallback.body as any).dispatched?.reusedSession).toBe(false);
    expect(entries[3]!.target).toEqual({ kind: "new_once", create: { cwd: path.resolve(vaultDir) } });

    // 5. Rotating to a new ISO week ignores previous week's cached collabSessionId
    rejectSessionId = undefined;
    entries.length = 0;
    writeNightlyPluginState(configPath, {
      collabSessionId: "sess-old-week",
      collabSessionIsoWeek: "2020-W01",
      collabSessionCwd: path.resolve(vaultDir),
    });
    const nextWeek = await dispatchOakPanelAction(ctx, "dispatchCollaboration", {
      configPath,
      mode: "feedback",
    });
    expect(nextWeek.status).toBe(200);
    expect((nextWeek.body as any).dispatched?.reusedSession).toBe(false);
    expect(entries[0]!.target).toEqual({ kind: "new_once", create: { cwd: path.resolve(vaultDir) } });
  });
});


import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendDailyLog,
  DshAdapter,
  FilesystemBackend,
  getAdapter,
  loadConfig,
  resolveBackend,
  saveStructuredCard,
  saveValidatedRawCard,
  scaffoldVaultDirectories,
  searchVaultNotes,
  VaultSecurityGuard,
  writeConfigFile,
} from "../src/index.js";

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

  it("validates 5-section cards, rejects AI-slop under strict mode, and auto-discovers [[WikiLinks]]", async () => {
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

    expect(syncRes.writtenFiles).toHaveLength(6);
    expect(fs.existsSync(path.join(dshHome, "skills/obsidian-init/SKILL.md"))).toBe(true);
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
      "vault-search",
    ]);
    expect([...registeredTools.keys()]).toEqual([
      "oak_init",
      "oak_card_create",
      "oak_daily_append",
      "oak_vault_search",
      "oak_note_list",
      "oak_note_read",
      "oak_note_write",
      "oak_note_update",
      "oak_note_move",
      "oak_note_delete",
      "oak_doctor",
    ]);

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

    // Hard physical delete (permanent: true) on archived copy
    const hardDel = JSON.parse(
      await registeredTools.get("oak_note_delete").execute({
        configPath: cfgFile,
        path: softDel.archivedToRelPosixPath,
        permanent: true,
      })
    );
    expect(hardDel.mode).toBe("permanent");
    expect(fs.existsSync(softDel.archivedAbsPath)).toBe(false);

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
});

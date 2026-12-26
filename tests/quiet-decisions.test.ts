import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchOakPanelAction } from "../src/adapters/dsh-api.js";
import { apply } from "../src/adapters/dsh-plugin.js";
import { writeConfigFile } from "../src/config/loader.js";
import { parseQuestionsMarkdown } from "../src/core/collaboration.js";
import { scaffoldVaultDirectories } from "../src/core/vault.js";
import { VaultSecurityGuard } from "../src/security/guard.js";

const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oak-quiet-"));
  roots.push(root);
  const vault = path.join(root, "Vault");
  const configPath = path.join(root, "config.yaml");
  const { config } = writeConfigFile(configPath, { vault: { path: vault }, backend: { mode: "filesystem" } });
  vi.stubEnv("OAK_CONFIG", configPath);
  scaffoldVaultDirectories(config, new VaultSecurityGuard(config));
  const tools = new Map<string, any>();
  let prompt!: (context?: unknown) => string;
  const ctx = {
    workspaceRegistry: {
      list: () => [
        { id: "one", title: "网关", path: "/work/a", sessionIds: ["a", "a2"] },
        { id: "two", title: "网关", path: "/work/b", sessionIds: ["b"] },
      ],
    },
    sessionQuery: { listSessions: async () => [] },
    skills: { register() {} },
    tools: { register: (tool: any) => tools.set(tool.name, tool) },
    inject(deps: string[], cb: (sub: any) => void) {
      if (deps.includes("systemPrompt")) cb({
        effect: (fn: () => unknown) => fn(),
        systemPrompt: { section: (section: any) => { prompt = section.text; } },
      });
    },
  };
  apply(ctx);
  const call = async (name: string, args: Record<string, unknown>, exec?: unknown) =>
    JSON.parse(await tools.get(name).execute(args, exec));
  const questions = (args: Record<string, unknown>, exec?: unknown) => call("oak_questions", args, exec);
  const daily = (args: Record<string, unknown>) => call("oak_daily_append", args);
  return { vault, configPath, ctx, call, questions, daily, prompt };
}

describe("安静决策", () => {
  it("未明确跟踪理由时既不建台账也不挂待办；手动入口和旧格式仍可用", async () => {
    const { vault, ctx, configPath, questions, prompt } = setup();
    for (const trackReason of [undefined, "technical", true]) {
      const result = await questions({ action: "add", question: "用哪种排序？", source: "user", trackReason, syncDailyTodo: true });
      expect(result.skipped).toBe(true);
      expect(result.notice).toContain("trackReason");
    }
    expect(fs.existsSync(path.join(vault, "00_Inbox/Pending_Questions.md"))).toBe(false);
    expect(fs.readdirSync(path.join(vault, "50_Daily"))).toHaveLength(0);
    const manual = await dispatchOakPanelAction(ctx, "questionAdd", { question: "手工记录", configPath });
    expect(manual.status).toBe(200);
    expect((await questions({ action: "list" })).items[0].source).toBe("user");
    expect(prompt({ sessionId: "a" })).not.toContain("手工记录");
    const [legacy] = parseQuestionsMarkdown("## 已解决\n### [Q-20260101-01] 旧问题\n- 回复：这可以吗？");
    expect(legacy?.status).toBe("discussing");
  });

  it("按宿主来源去重、筛选和隔离提示缓存，缺少会话信息时不泄露内容", async () => {
    const { questions, prompt } = setup();
    const add = { action: "add", question: "确认  API 配额？", trackReason: "external" };
    const first = await questions(add, { agent: { session: { id: "a" } } });
    const { id } = first.item;
    expect(first.item).toMatchObject({ sourceProject: "网关", sourceSessionId: "a", sourceWorkspaceId: "one" });
    const duplicate = await questions({ ...add, question: "确认 api 配额?" }, { sessionId: "a2" });
    expect(duplicate).toMatchObject({ deduplicated: true, item: { id, trackReason: "external" } });
    const other = await questions(add, { sessionId: "b" });
    expect(other.item.id).not.toBe(id);
    const list = { action: "list", status: "active", relatedOnly: true };
    expect((await questions(list, { sessionId: "a2" })).items.map((q: any) => q.id)).toEqual([id]);
    expect((await questions(list)).count).toBe(0);
    expect(prompt({ sessionId: "a" })).toContain(id);
    expect(prompt({ sessionId: "b" })).not.toContain(id);
    expect(prompt()).not.toContain("确认  API 配额");
    expect(prompt()).toContain("trackReason");
    const session = { agent: { session: { id: "remote", cwd: "/tmp/.dsh/remote-workspaces/server/demo" } } };
    const remote = await questions({ ...add, trackReason: "requested" }, session);
    expect(remote.item.sourceProject).toBe("remote:server/demo");
    expect(prompt(session)).toContain(remote.item.id);
  });

  it("反问不能被强制关闭，拍板与执行分开且保留用户原话", async () => {
    const { questions, prompt } = setup();
    const exec = { sessionId: "a" };
    const add = { action: "add", question: "由谁签收？", trackReason: "requested", syncDailyTodo: true };
    const { item: { id } } = await questions(add, exec);
    await expect(questions({ action: "resolve", id })).rejects.toThrow("答复");
    for (const action of ["reply", "resolve"]) {
      const result = await questions({ action, id, status: "done", reply: "你觉得呢？", actionItems: ["不应写入"] });
      expect(result).toMatchObject({ detectedQuestionBack: true, item: { status: "discussing", followupHandled: false } });
      expect(result.dailySync).toBeUndefined();
    }
    expect((await questions({ action: "resolve", id })).item.status).toBe("discussing");
    await expect(questions({ action: "mark_handled", id })).rejects.toThrow("用户决策");
    const result = await questions({ action: "reply", id, status: "done", reply: "由甲方签收", conclusion: "未执行" });
    expect(result.item).toMatchObject({ status: "decided", followupHandled: false });
    expect(result.item.conclusion).toBeUndefined();
    expect(result.dailySync.checkedOff).toHaveLength(1);
    expect(prompt(exec)).toContain("由甲方签收");
    expect(prompt({ sessionId: "b" })).not.toContain("由甲方签收");
    expect((await questions(add, exec)).item.id).toBe(id);
    const done = await questions({ action: "mark_handled", id, conclusion: "已更新合同", evidence: "合同.md" });
    expect(done.item).toMatchObject({ status: "done", followupHandled: true, reply: "由甲方签收", evidence: "合同.md" });
    expect(prompt(exec)).not.toContain(id);
  });
});

describe("原生日记与会话摘要", () => {
  it("忽略未授权待办但不影响进展和回勾，夜间即使授权也不复制任务或新增建议", async () => {
    const { daily, vault } = setup();
    const date = "2026-12-19";
    const ignored = await daily({ date, userRequestedTodos: "true", todos: ["自动提议"] });
    expect(ignored).toMatchObject({ skipped: true, ignoredTodos: 1 });
    expect(fs.existsSync(path.join(vault, "50_Daily", `${date}.md`))).toBe(false);
    const added = await daily({ date, userRequestedTodos: true, todos: ["用户指定"], todoItems: [{ text: "留在原日记" }] });
    const result = await daily({
      date, todos: ["自动提议"], todoItems: [{ text: "建议二" }], progress: ["正式交付"],
      doneIds: [added.addedTodos[0].id], doneBy: "验收记录",
    });
    expect(result).toMatchObject({ checkedOffCount: 1, ignoredTodos: 2, addedTodos: [] });
    expect(result.notice).toContain("userRequestedTodos");
    expect(fs.readFileSync(result.absPath, "utf8")).toContain("正式交付");
    const nightly = await daily({ date: "2026-12-20", nightlyCompleted: true, userRequestedTodos: true, todos: ["自动提议"] });
    expect(nightly).toMatchObject({ ignoredTodos: 1, addedTodos: [], reconcileSummary: { carriedOverCount: 0 } });
    expect(fs.readFileSync(nightly.absPath, "utf8")).not.toMatch(/留在原日记|自动提议/);
  });

  it("摘要按目标日期筛选近期未完成的稳定 ID，保留原日期且不自动回勾", async () => {
    const { daily, call, vault } = setup();
    const date = "2026-12-19";
    const add = (date: string, text: string) => daily({ date, userRequestedTodos: true, todos: [text] });
    await add("2026-12-20", "目标日之后");
    await add("2026-12-12", "超过七天");
    const previous = await add("2026-12-18", "未确认事项");
    const target = await add(date, "待验收");
    const done = await add(date, "已经完成");
    await daily({ date, doneIds: [done.addedTodos[0].id] });
    const note = path.join(vault, "50_Daily", `${date}.md`);
    const original = fs.readFileSync(note, "utf8");
    const digest = await call("oak_sessions_digest", { date });
    expect(digest.unfinishedTodos).toEqual([
      expect.objectContaining({ date, id: target.addedTodos[0].id, text: "待验收" }),
      expect.objectContaining({ date: "2026-12-18", id: previous.addedTodos[0].id, text: "未确认事项" }),
    ]);
    expect(digest.todoGuidance).toContain("明确完成证据");
    expect(fs.readFileSync(note, "utf8")).toBe(original);
  });
});

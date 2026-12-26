import { describe, expect, it } from "vitest";
import { buildCanonicalSkills } from "../src/adapters/skill-templates.js";
import { ObsidianKitConfigSchema } from "../src/config/schema.js";
import { buildCrossWorkspaceSessionsDigest, type RawDshSessionEvent } from "../src/core/session-digest.js";

const start = new Date(2026, 11, 25, 10).getTime();
const user = (text: string, offset: number): RawDshSessionEvent => ({
  type: "user/message",
  time: start + offset,
  data: { content: [{ type: "text", text }] },
});
const assistant = (text: string, offset: number): RawDshSessionEvent => ({
  type: "assistant/message",
  time: start + offset,
  data: { message: { content: [{ type: "text", text }] } },
});

function digest(records: Array<{ id: string; cwd?: string; events: RawDshSessionEvent[] }>, maxSessions = 25) {
  return buildCrossWorkspaceSessionsDigest(
    {
      listSessions: async () => records.map(({ id, cwd }) => ({ header: { id, cwd } })),
      readSession: async (id) => ({ session: { id }, events: records.find((record) => record.id === id)!.events }),
    },
    { date: "2026-12-25", maxSessions }
  );
}

describe("quiet session digest", () => {
  it("keeps the initial goal and latest decisions without treating an older result as execution", async () => {
    const instructions = user("宿主注入的技能", 15);
    instructions.data.source = { form: "instructions" };
    const { sessions } = await digest([{
      id: "order",
      events: [
        ...Array.from({ length: 10 }, (_, i) => user(`需求${i}`, i)),
        assistant("旧草案", 10),
        assistant("导出已改为异步", 11),
        assistant("验证日志".repeat(200) + "压测通过", 12),
        user("<system-reminder>注入上下文</system-reminder>另一个要求：" + "背景".repeat(200) + "最终决定：不发通知", 13),
        user("<system-reminder>心跳</system-reminder>", 14),
        instructions,
        user("[OAK-DISPATCH] 批注", 16),
        assistant("批注已处理", 17),
      ],
    }]);
    const session = sessions[0]!;
    expect(session.userRequestsCount).toBe(11);
    expect(session.userRequests.slice(0, -1)).toEqual(["需求0", "需求4", "需求5", "需求6", "需求7", "需求8", "需求9"]);
    expect(session.userRequests.at(-1)).toMatch(/^另一个要求：.*最终决定：不发通知$/);
    expect(session.userRequests.at(-1)!.length).toBeLessThanOrEqual(280);
    expect(session.finalSettledConclusions).toEqual(["导出已改为异步", expect.stringMatching(/压测通过$/)]);
    expect(session.endsWithUserRequest).toBe(true);
  });

  it("groups only returned sessions by full workspace and keeps missing paths separate", async () => {
    const result = await digest([
      { id: "a", cwd: "/one/src/app", events: [user("部署", 6), assistant("部署完成", 7)] },
      { id: "b", cwd: "/two/src/app", events: [user("检查", 5)] },
      { id: "c", cwd: "/one/src/app/", events: [user("开发", 4)] },
      { id: "d", events: [user("未知项目", 3)] },
      { id: "e", events: [user("另一项目", 2)] },
      { id: "old", cwd: "/one/src/app", events: [user("旧请求", 1)] },
      { id: "review", events: [user("[OAK-NIGHTLY-REVIEW] 复盘", 8), user("继续", 9)] },
      { id: "agent", events: [user("Agent lead sent a message: 查文件", 10)] },
    ], 5);
    expect(result).toMatchObject({ activeSessionsCount: 6, filteredSystemCount: 1, delegatedSessionsCount: 1 });
    expect(result.sessions[0]).toMatchObject({ userRequests: ["部署"], endsWithUserRequest: false });
    expect(result.projectGroups.map((group) => group.sessionIds)).toEqual([["a", "c"], ["b"], ["d"], ["e"]]);
  });
});

describe("quiet review skills", () => {
  const config = ObsidianKitConfigSchema.parse({ vault: { path: "Vault" } });
  const skills = buildCanonicalSkills(config, "oak", "config.yaml");
  const body = (name: string) => skills.find((skill) => skill.name === name)!.bodyMarkdown;

  it("separates evidence-based checkoffs, incremental progress and the final checkpoint", () => {
    const nightly = body("nightly-review");
    expect(nightly).toContain("checkpointBeforeNightly: true");
    expect(nightly).toContain("projectGroups");
    expect(nightly).toContain("一项目一句成果");
    expect(nightly).toContain("允许零篇");
    expect(nightly).toContain("`progress`");
    expect(nightly).not.toContain("consolidateProgress");
    expect(nightly).toContain("{ date: digest.todayDate, nightlyCompleted: true }");
    expect(nightly).toContain("不新增待办、不滚转");
    expect(nightly).toContain("nightlyGitCommit");
  });

  it.each(["daily-log", "doc-review", "nightly-review"])("guards decisions and todo creation in %s", (name) => {
    const text = body(name);
    expect(text).toContain('trackReason: "requested"');
    expect(text).toContain('trackReason: "external"');
    expect(text).toContain('action: "reply"');
    expect(text).toContain('action: "mark_handled"');
    expect(text).toContain("doneIds");
    expect(text).toContain("doneBy");
    if (name !== "nightly-review") expect(text).toContain("userRequestedTodos: true");
    if (name !== "daily-log") expect(text).toContain("mark_applied");
  });
});

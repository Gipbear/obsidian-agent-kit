import { expandHome } from "../config/loader.js";
import { DshAdapter } from "./dsh.js";
import type {
  AdapterContext,
  AdapterInspectResult,
  AdapterSyncResult,
  AgentAdapter,
  AgentTargetId,
} from "./types.js";

class PlannedAgentAdapter implements AgentAdapter {
  public readonly maturity = "planned" as const;

  constructor(
    public readonly id: AgentTargetId,
    public readonly displayName: string,
    private readonly getEnabled: (ctx: AdapterContext) => boolean,
    private readonly getTargetDir: (ctx: AdapterContext) => string,
    private readonly roadmapNote: string
  ) {}

  public async sync(_ctx: AdapterContext): Promise<AdapterSyncResult> {
    throw new Error(
      `${this.displayName} 适配器属于二期规划预留接口 (${this.roadmapNote})。一期请使用: oak sync --agent dsh`
    );
  }

  public async inspect(ctx: AdapterContext): Promise<AdapterInspectResult> {
    return {
      agent: this.id,
      maturity: "planned",
      enabledInConfig: this.getEnabled(ctx),
      installed: false,
      details: [
        `预留目标路径: ${expandHome(this.getTargetDir(ctx))}`,
        `二期扩展说明: ${this.roadmapNote}`,
      ],
    };
  }
}

const ADAPTERS: readonly AgentAdapter[] = [
  new DshAdapter(),
  new PlannedAgentAdapter(
    "opencode",
    "OpenCode",
    (ctx) => ctx.config.agents.opencode.enabled,
    (ctx) => ctx.config.agents.opencode.configDir,
    "复用 buildCanonicalSkills 导出为 OpenCode Skills 与命令配置"
  ),
  new PlannedAgentAdapter(
    "cursor",
    "Cursor IDE",
    (ctx) => ctx.config.agents.cursor.enabled,
    (ctx) => ctx.config.agents.cursor.rulesDir,
    "复用同一配置内核生成 .cursor/rules/*.mdc 与 MCP 配置桥接"
  ),
];

export function listAdapters(): readonly AgentAdapter[] {
  return ADAPTERS;
}

export function getAdapter(id: string): AgentAdapter {
  const found = ADAPTERS.find((adapter) => adapter.id === id);
  if (!found) {
    throw new Error(
      `未知的 Agent 目标 "${id}"。支持的目标列表: ${ADAPTERS.map((a) => `${a.id}(${a.maturity})`).join(", ")}`
    );
  }
  return found;
}

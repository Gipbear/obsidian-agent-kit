import type { ObsidianKitConfig } from "../config/schema.js";

export type AgentTargetId = "dsh" | "opencode" | "cursor";

export interface CanonicalSkillSpec {
  name: string;
  description: string;
  whenToUse: string;
  userInvocable: boolean;
  disableModelInvocation: boolean;
  bodyMarkdown: string;
}

export interface AdapterContext {
  config: ObsidianKitConfig;
  configPath: string;
  resolvedVaultPath: string;
  oakCliInvocation: string;
  dryRun?: boolean;
}

export interface AdapterSyncResult {
  agent: AgentTargetId;
  writtenFiles: string[];
  recommendedLaunchCommand?: string;
  notes: string[];
}

export interface AdapterInspectResult {
  agent: AgentTargetId;
  maturity: "ready" | "planned";
  enabledInConfig: boolean;
  installed: boolean;
  details: string[];
}

export interface AgentAdapter {
  readonly id: AgentTargetId;
  readonly displayName: string;
  readonly maturity: "ready" | "planned";
  sync(ctx: AdapterContext): Promise<AdapterSyncResult>;
  inspect(ctx: AdapterContext): Promise<AdapterInspectResult>;
}

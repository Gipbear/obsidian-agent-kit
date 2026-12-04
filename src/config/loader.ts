import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { ObsidianKitConfigSchema, type ObsidianKitConfig } from "./schema.js";

export type ObsidianKitConfigInput = z.input<typeof ObsidianKitConfigSchema>;

export interface DiscoveredObsidianVault {
  id: string;
  path: string;
  open: boolean;
  ts: number;
  exists: boolean;
}

export function expandHome(inputPath: string): string {
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function getDefaultGlobalConfigPath(): string {
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  const baseDir = xdgConfig ? expandHome(xdgConfig) : path.join(os.homedir(), ".config");
  return path.join(baseDir, "obsidian-agent-kit", "config.yaml");
}

export function getSystemObsidianJsonPath(platform: NodeJS.Platform = process.platform): string {
  if (process.env.OBSIDIAN_APP_JSON_PATH) {
    return path.resolve(expandHome(process.env.OBSIDIAN_APP_JSON_PATH));
  }
  if (platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Obsidian", "obsidian.json");
  }
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Obsidian", "obsidian.json");
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(expandHome(xdgConfig), "obsidian", "obsidian.json");
}

export function discoverSystemObsidianVaults(
  obsidianJsonPath = getSystemObsidianJsonPath()
): DiscoveredObsidianVault[] {
  if (!fs.existsSync(obsidianJsonPath)) {
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(obsidianJsonPath, "utf8")) as {
      vaults?: Record<string, { path?: unknown; open?: unknown; ts?: unknown }>;
    };
    if (!raw || typeof raw !== "object" || !raw.vaults || typeof raw.vaults !== "object") {
      return [];
    }

    const list: DiscoveredObsidianVault[] = [];
    for (const [id, entry] of Object.entries(raw.vaults)) {
      if (!entry || typeof entry.path !== "string" || !entry.path.trim()) {
        continue;
      }
      const resolvedPath = path.resolve(entry.path);
      list.push({
        id,
        path: resolvedPath,
        open: Boolean(entry.open),
        ts: typeof entry.ts === "number" ? entry.ts : 0,
        exists: fs.existsSync(resolvedPath),
      });
    }

    list.sort((a, b) => Number(b.open) - Number(a.open) || b.ts - a.ts);
    return list;
  } catch {
    return [];
  }
}

export function selectAutoDiscoveredVault(
  vaults: DiscoveredObsidianVault[]
): { selected?: DiscoveredObsidianVault; reason: "single-existing" | "single-open" | "none" | "ambiguous" } {
  const existing = vaults.filter((v) => v.exists);
  if (existing.length === 0) {
    return { reason: "none" };
  }
  if (existing.length === 1) {
    return { selected: existing[0], reason: "single-existing" };
  }
  const openExisting = existing.filter((v) => v.open);
  if (openExisting.length === 1) {
    return { selected: openExisting[0], reason: "single-open" };
  }
  return { reason: "ambiguous" };
}

export interface LoadedConfigResult {
  config: ObsidianKitConfig;
  configPath: string;
  resolvedVaultPath: string;
  autoInitialized?: boolean;
}

export function resolveConfigCandidates(explicitPath?: string, cwd = process.cwd()): string[] {
  if (explicitPath) {
    return [path.resolve(cwd, expandHome(explicitPath))];
  }
  if (process.env.OAK_CONFIG) {
    return [path.resolve(cwd, expandHome(process.env.OAK_CONFIG))];
  }
  return [
    path.resolve(cwd, "obsidian.config.local.yaml"),
    path.resolve(cwd, "obsidian.config.yaml"),
    getDefaultGlobalConfigPath(),
  ];
}

export function loadConfig(explicitPath?: string, cwd = process.cwd()): LoadedConfigResult {
  const candidates = resolveConfigCandidates(explicitPath, cwd);
  const foundPath = candidates.find((candidate) => fs.existsSync(candidate));

  if (!foundPath) {
    const discovered = discoverSystemObsidianVaults().filter((v) => v.exists);
    const hint =
      discovered.length > 0
        ? `\n检测到本机 Obsidian 已注册知识库:\n${discovered.map((v) => `  * ${v.path}${v.open ? " [当前打开]" : ""}`).join("\n")}\n可调用 oak_init 工具（或执行 oak init）完成初始化。`
        : "\n请先调用 oak_init 工具或运行: oak init --vault <你的Obsidian知识库路径>";
    throw new Error(
      `未找到配置文件。已尝试路径:\n${candidates.map((c) => `  - ${c}`).join("\n")}${hint}`
    );
  }

  const rawText = fs.readFileSync(foundPath, "utf8");
  const parsedYaml = YAML.parse(rawText);
  const parsed = ObsidianKitConfigSchema.safeParse(parsedYaml);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("\n");
    throw new Error(`配置文件校验失败 (${foundPath}):\n${details}`);
  }

  const resolvedVaultPath = path.resolve(expandHome(parsed.data.vault.path));
  return {
    config: parsed.data,
    configPath: foundPath,
    resolvedVaultPath,
  };
}

export function writeConfigFile(targetPath: string, configInput: ObsidianKitConfigInput): LoadedConfigResult {
  const validated = ObsidianKitConfigSchema.parse(configInput);
  const resolvedTarget = path.resolve(expandHome(targetPath));
  fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });

  const yamlContent = YAML.stringify(validated, { indent: 2 });
  fs.writeFileSync(resolvedTarget, yamlContent, "utf8");

  return {
    config: validated,
    configPath: resolvedTarget,
    resolvedVaultPath: path.resolve(expandHome(validated.vault.path)),
  };
}

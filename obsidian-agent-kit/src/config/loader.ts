import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { ObsidianKitConfigSchema, type ObsidianKitConfig } from "./schema.js";

export type ObsidianKitConfigInput = z.input<typeof ObsidianKitConfigSchema>;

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

export interface LoadedConfigResult {
  config: ObsidianKitConfig;
  configPath: string;
  resolvedVaultPath: string;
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
    throw new Error(
      `未找到配置文件。已尝试路径:\n${candidates.map((c) => `  - ${c}`).join("\n")}\n请先运行: oak init --vault <你的Obsidian知识库路径>`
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

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { ObsidianKitConfig } from "../config/schema.js";
import { VaultSecurityGuard } from "../security/guard.js";

export type BackendKind = "rest-api" | "obsidian-cli" | "filesystem";

export interface BackendStatus {
  kind: BackendKind;
  available: boolean;
  detail: string;
}

export interface ObsidianBackend {
  readonly kind: BackendKind;
  /** Vault 根目录的绝对路径（用作索引缓存的命名空间） */
  readonly vaultRoot: string;
  exists(relPosixPath: string): Promise<boolean>;
  /**
   * 笔记的修改戳（mtime + 大小），用于“读-改-写”前后比对：戳变了说明期间有人（Obsidian、面板、
   * 另一个 Agent 工具）改过文件，调用方应重新读取并重算，而不是用旧内容覆盖。文件不存在返回 undefined。
   */
  stampNote(relPosixPath: string): Promise<string | undefined>;
  readNote(relPosixPath: string): Promise<string>;
  writeNote(relPosixPath: string, content: string): Promise<{ absPath: string; relPosixPath: string }>;
  deleteNote(relPosixPath: string): Promise<{ absPath: string; relPosixPath: string }>;
  listMarkdownFiles(): Promise<string[]>;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Windows 上目标文件被 Obsidian / 杀毒软件短暂占用时 rename 会报 EBUSY/EPERM/EACCES，稍等重试。 */
function renameWithRetry(from: string, to: string, attempts = 6): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= attempts || (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES")) throw error;
      sleepSync(30 * attempt);
    }
  }
}

export class FilesystemBackend implements ObsidianBackend {
  public readonly kind: BackendKind = "filesystem";

  constructor(private readonly guard: VaultSecurityGuard) {}

  public get vaultRoot(): string {
    return this.guard.vaultRoot;
  }

  public async exists(relPosixPath: string): Promise<boolean> {
    const { absPath } = this.guard.assertCanRead(relPosixPath);
    return fs.existsSync(absPath);
  }

  public async readNote(relPosixPath: string): Promise<string> {
    const { absPath } = this.guard.assertCanRead(relPosixPath);
    return fs.readFileSync(absPath, "utf8");
  }

  public async writeNote(
    relPosixPath: string,
    content: string
  ): Promise<{ absPath: string; relPosixPath: string }> {
    const resolved = this.guard.assertCanWrite(relPosixPath);
    const dir = path.dirname(resolved.absPath);
    fs.mkdirSync(dir, { recursive: true });
    // 临时文件放在同目录（保证 rename 原子）、以点号开头（Obsidian 与多数同步工具会忽略），
    // 名字带随机后缀，避免同一进程内并发写同一笔记时互相覆盖。
    const tmpPath = path.join(
      dir,
      `.${path.basename(resolved.absPath)}.oak-tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    );
    try {
      fs.writeFileSync(tmpPath, content, "utf8");
      renameWithRetry(tmpPath, resolved.absPath);
    } catch (error) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 临时文件可能尚未创建
      }
      throw error;
    }
    return resolved;
  }

  public async stampNote(relPosixPath: string): Promise<string | undefined> {
    const { absPath } = this.guard.assertCanRead(relPosixPath);
    try {
      const stat = fs.statSync(absPath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  public async deleteNote(
    relPosixPath: string
  ): Promise<{ absPath: string; relPosixPath: string }> {
    const resolved = this.guard.assertCanWrite(relPosixPath);
    if (!fs.existsSync(resolved.absPath)) {
      throw new Error(`待删除笔记不存在: ${resolved.relPosixPath}`);
    }
    fs.unlinkSync(resolved.absPath);
    return resolved;
  }

  public async listMarkdownFiles(): Promise<string[]> {
    if (!fs.existsSync(this.guard.vaultRoot)) {
      return [];
    }
    const results: string[] = [];
    const walk = (currentAbsDir: string) => {
      const entries = fs.readdirSync(currentAbsDir, { withFileTypes: true });
      for (const entry of entries) {
        const absChild = path.join(currentAbsDir, entry.name);
        const relPosix = path.relative(this.guard.vaultRoot, absChild).split(path.sep).join("/");
        if (!this.guard.isReadableRelPath(relPosix)) {
          continue;
        }
        if (entry.isDirectory()) {
          walk(absChild);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          results.push(relPosix);
        }
      }
    };
    walk(this.guard.vaultRoot);
    return results.sort();
  }
}

export class LocalRestApiBackend implements ObsidianBackend {
  public readonly kind: BackendKind = "rest-api";
  private readonly fsFallback: FilesystemBackend;

  constructor(
    private readonly config: ObsidianKitConfig,
    private readonly guard: VaultSecurityGuard
  ) {
    this.fsFallback = new FilesystemBackend(guard);
  }

  public get vaultRoot(): string {
    return this.guard.vaultRoot;
  }

  public async probe(): Promise<BackendStatus> {
    const apiKey = process.env[this.config.backend.restApi.apiKeyEnv];
    if (!apiKey) {
      return {
        kind: "rest-api",
        available: false,
        detail: `未设置环境变量 ${this.config.backend.restApi.apiKeyEnv}`,
      };
    }

    try {
      const res = await this.request("GET", "/");
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return {
          kind: "rest-api",
          available: true,
          detail: `已连接 Obsidian Local REST API (${this.config.backend.restApi.baseUrl})；笔记读写走 REST，目录枚举走本地文件`,
        };
      }
      return {
        kind: "rest-api",
        available: false,
        detail: `Local REST API 返回状态码 ${res.statusCode}`,
      };
    } catch (err) {
      return {
        kind: "rest-api",
        available: false,
        detail: `无法连接 ${this.config.backend.restApi.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  public async exists(relPosixPath: string): Promise<boolean> {
    this.guard.assertCanRead(relPosixPath);
    const encoded = relPosixPath.split("/").map(encodeURIComponent).join("/");
    const res = await this.request("GET", `/vault/${encoded}`);
    if (res.statusCode === 200) return true;
    // 只有明确的 404 才代表“不存在”；401/5xx 等一律报错，避免调用方误以为文件不在而整篇覆盖。
    if (res.statusCode === 404) return false;
    throw new Error(`Local REST API 判断笔记是否存在失败 (${res.statusCode}): ${relPosixPath}`);
  }

  public async stampNote(relPosixPath: string): Promise<string | undefined> {
    return this.fsFallback.stampNote(relPosixPath);
  }

  public async readNote(relPosixPath: string): Promise<string> {
    this.guard.assertCanRead(relPosixPath);
    const encoded = relPosixPath.split("/").map(encodeURIComponent).join("/");
    const res = await this.request("GET", `/vault/${encoded}`, undefined, "text/markdown");
    if (res.statusCode !== 200) {
      throw new Error(`Local REST API 读取笔记失败 (${res.statusCode}): ${relPosixPath}`);
    }
    return res.body;
  }

  public async writeNote(
    relPosixPath: string,
    content: string
  ): Promise<{ absPath: string; relPosixPath: string }> {
    const resolved = this.guard.assertCanWrite(relPosixPath);
    const encoded = resolved.relPosixPath.split("/").map(encodeURIComponent).join("/");
    const res = await this.request("PUT", `/vault/${encoded}`, content, "text/markdown");
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`Local REST API 写入笔记失败 (${res.statusCode}): ${resolved.relPosixPath}`);
    }
    return resolved;
  }

  public async deleteNote(
    relPosixPath: string
  ): Promise<{ absPath: string; relPosixPath: string }> {
    const resolved = this.guard.assertCanWrite(relPosixPath);
    const encoded = resolved.relPosixPath.split("/").map(encodeURIComponent).join("/");
    const res = await this.request("DELETE", `/vault/${encoded}`);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`Local REST API 删除笔记失败 (${res.statusCode}): ${resolved.relPosixPath}`);
    }
    return resolved;
  }

  public async listMarkdownFiles(): Promise<string[]> {
    return this.fsFallback.listMarkdownFiles();
  }

  private request(
    method: "GET" | "PUT" | "DELETE",
    urlPath: string,
    body?: string,
    contentType = "application/json"
  ): Promise<{ statusCode: number; body: string }> {
    const apiKey = process.env[this.config.backend.restApi.apiKeyEnv] ?? "";
    const targetUrl = new URL(urlPath, this.config.backend.restApi.baseUrl);
    const isHttps = targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;

    return new Promise((resolve, reject) => {
      const req = transport.request(
        targetUrl,
        {
          method,
          timeout: this.config.backend.restApi.timeoutMs,
          rejectUnauthorized: isHttps ? !this.config.backend.restApi.insecureTls : undefined,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: contentType,
            ...(body !== undefined
              ? {
                  "Content-Type": `${contentType}; charset=utf-8`,
                  "Content-Length": Buffer.byteLength(body, "utf8"),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolve({
              statusCode: res.statusCode ?? 500,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(new Error("请求超时"));
      });
      req.on("error", reject);
      if (body !== undefined) {
        req.write(body, "utf8");
      }
      req.end();
    });
  }
}

function resolveObsidianCliCandidates(configuredBin: string): string[] {
  const candidates = [configuredBin];
  if (process.platform === "win32" && configuredBin === "obsidian") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const winShim = path.join(localAppData, "Programs", "Obsidian", "Obsidian.com");
      if (fs.existsSync(winShim)) {
        candidates.push(winShim);
      }
    }
  }
  return candidates;
}

export function probeObsidianCli(config: ObsidianKitConfig): BackendStatus {
  const candidates = resolveObsidianCliCandidates(config.backend.obsidianCli.bin);
  let disabledShimDetail: string | null = null;

  for (const bin of candidates) {
    try {
      const output = execFileSync(bin, ["version"], {
        timeout: config.backend.obsidianCli.timeoutMs,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();

      if (/not enabled/i.test(output)) {
        disabledShimDetail = `检测到 Obsidian CLI 入口 (${bin})，但尚未在 Obsidian「设置 -> 通用 -> 高级 -> 命令行界面」中开启（当前自动使用安全文件引擎）`;
        continue;
      }

      return {
        kind: "obsidian-cli",
        available: true,
        detail: `检测到官方 CLI (${bin}: ${output || "available"})；目前仅用于探测，笔记读写仍由安全文件引擎完成`,
      };
    } catch {
      // Try next candidate
    }
  }

  return {
    kind: "obsidian-cli",
    available: false,
    detail:
      disabledShimDetail ??
      `本机未检测到已启用的 ${config.backend.obsidianCli.bin} 命令（离线状态下将自动使用安全文件引擎）`,
  };
}

export class ObsidianCliBackend extends FilesystemBackend {
  public override readonly kind: BackendKind = "obsidian-cli";
}

/**
 * 后端探测要发一次 HTTP 请求并同步拉起 `obsidian version` 子进程（最长数秒），
 * 面板每次刷新和每个 oak_* 工具调用都会走到这里，所以按“配置 + Vault”缓存一小段时间。
 * 需要实时结果的场景（doctor）传 `{ fresh: true }`。
 */
const PROBE_CACHE_TTL_MS = 30_000;
const probeCache = new Map<string, { at: number; rest: BackendStatus; cli: BackendStatus }>();

export function clearBackendProbeCache(): void {
  probeCache.clear();
}

export async function resolveBackend(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  options?: { fresh?: boolean }
): Promise<{ backend: ObsidianBackend; statuses: BackendStatus[] }> {
  const restBackend = new LocalRestApiBackend(config, guard);
  const cliBackend = new ObsidianCliBackend(guard);
  const fsBackend = new FilesystemBackend(guard);

  const cacheKey = JSON.stringify([
    config.backend,
    guard.vaultRoot,
    Boolean(process.env[config.backend.restApi.apiKeyEnv]),
  ]);
  const cached = probeCache.get(cacheKey);
  let restStatus: BackendStatus;
  let cliStatus: BackendStatus;
  if (cached && !options?.fresh && Date.now() - cached.at < PROBE_CACHE_TTL_MS) {
    restStatus = cached.rest;
    cliStatus = cached.cli;
  } else {
    restStatus = await restBackend.probe();
    cliStatus = probeObsidianCli(config);
    probeCache.set(cacheKey, { at: Date.now(), rest: restStatus, cli: cliStatus });
  }
  const fsStatus: BackendStatus = {
    kind: "filesystem",
    available: fs.existsSync(guard.vaultRoot),
    detail: fs.existsSync(guard.vaultRoot)
      ? `本地知识库目录就绪 (${guard.vaultRoot})`
      : `本地知识库目录尚不存在 (${guard.vaultRoot})，可执行 oak init 创建`,
  };

  const statuses = [restStatus, cliStatus, fsStatus];
  const mode = config.backend.mode;

  if (mode === "rest-api") {
    if (!restStatus.available) {
      throw new Error(`已强制指定 rest-api 模式，但连接不可用: ${restStatus.detail}`);
    }
    return { backend: restBackend, statuses };
  }

  if (mode === "obsidian-cli") {
    if (!cliStatus.available) {
      throw new Error(`已强制指定 obsidian-cli 模式，但不可用: ${cliStatus.detail}`);
    }
    return { backend: cliBackend, statuses };
  }

  // auto 只在 REST 可用时走 REST；官方 CLI 目前只用于探测，读写与文件引擎完全一致，
  // 自动模式下不再把它当作独立通道（否则面板会显示“obsidian-cli”，实际仍是文件读写）。
  if (mode === "auto" && restStatus.available) {
    return { backend: restBackend, statuses };
  }

  return { backend: fsBackend, statuses };
}

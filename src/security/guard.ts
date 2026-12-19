import fs from "node:fs";
import path from "node:path";
import type { ObsidianKitConfig } from "../config/schema.js";
import { expandHome } from "../config/loader.js";
import { COLLABORATION_LEDGER_BASENAMES } from "../core/collaboration.js";

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "OpenAI / DeepSeek / Generic sk- API Key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "AWS Access Key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub Personal Access Token", regex: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: "PEM Private Key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "Slack Token", regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "Google API Key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "npm Access Token", regex: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: "JSON Web Token (JWT)", regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: "HTTP Authorization Bearer 凭据", regex: /\bAuthorization:\s*Bearer\s+(?!<|\$|\{|your|xxx)[A-Za-z0-9._~+/=-]{24,}/i },
];

export interface ContentInspectionResult {
  leakedSecrets: string[];
  matchedForbiddenPhrases: string[];
  matchedDefensivePhrases: string[];
}

export class VaultSecurityGuard {
  public readonly vaultRoot: string;
  private readonly readOnlyPrefixes: string[];
  private readonly denyPrefixes: string[];

  constructor(private readonly config: ObsidianKitConfig) {
    this.vaultRoot = path.resolve(expandHome(config.vault.path));
    this.readOnlyPrefixes = config.security.readOnlyDirs.map((d) => this.normalizeRel(d));
    this.denyPrefixes = config.security.denyDirs.map((d) => this.normalizeRel(d));
  }

  public resolveVaultPath(vaultRelativePath: string): { absPath: string; relPosixPath: string } {
    const resolved = this.resolveLogicalPath(vaultRelativePath);
    this.resolveRealRelativePath(resolved.absPath, vaultRelativePath);
    return resolved;
  }

  private resolveLogicalPath(vaultRelativePath: string): { absPath: string; relPosixPath: string } {
    const cleaned = vaultRelativePath.replace(/^[/\\]+/, "");
    const absPath = path.resolve(this.vaultRoot, cleaned);
    const relativeBack = path.relative(this.vaultRoot, absPath);

    if (relativeBack.startsWith("..") || path.isAbsolute(relativeBack)) {
      throw new Error(`路径越界拦截: "${vaultRelativePath}" 超出了知识库根目录 (${this.vaultRoot})`);
    }

    const relPosixPath = relativeBack.split(path.sep).join("/");
    return { absPath, relPosixPath };
  }

  public assertCanRead(vaultRelativePath: string): { absPath: string; relPosixPath: string } {
    return this.assertCanAccess(vaultRelativePath, false);
  }

  public assertCanWrite(vaultRelativePath: string): { absPath: string; relPosixPath: string } {
    return this.assertCanAccess(vaultRelativePath, true);
  }

  private assertCanAccess(vaultRelativePath: string, write: boolean): { absPath: string; relPosixPath: string } {
    const resolved = this.resolveLogicalPath(vaultRelativePath);
    const checkPrefixes = (relPosixPath: string) => {
      if (this.matchesAnyPrefix(relPosixPath, this.denyPrefixes)) {
        throw new Error(`隐私黑名单拦截: 禁止读取或检索受保护目录 "${relPosixPath}"`);
      }
      if (write && this.matchesAnyPrefix(relPosixPath, this.readOnlyPrefixes)) {
        throw new Error(`只读目录保护拦截: 禁止向只读区 "${relPosixPath}" 新建或修改文件`);
      }
    };
    checkPrefixes(resolved.relPosixPath);
    const realRelPath = this.resolveRealRelativePath(resolved.absPath, vaultRelativePath);
    if (realRelPath !== undefined && realRelPath !== resolved.relPosixPath) checkPrefixes(realRelPath);
    return resolved;
  }

  private resolveRealRelativePath(absPath: string, vaultRelativePath: string): string | undefined {
    if (!fs.existsSync(this.vaultRoot)) return undefined;
    const realVaultRoot = fs.realpathSync(this.vaultRoot);
    let cursor = absPath;
    for (;;) {
      try {
        // lstat also finds dangling symlinks, which a later write could follow.
        fs.lstatSync(cursor);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code !== "ENOENT" && code !== "ENOTDIR") || cursor === this.vaultRoot) throw error;
        cursor = path.dirname(cursor);
      }
    }

    let realCursor: string;
    try {
      realCursor = fs.realpathSync(cursor);
    } catch (error) {
      throw new Error(`软链接越界拦截: 无法验证 "${vaultRelativePath}" 的真实路径`, { cause: error });
    }
    // On Windows, path.relative compares path components case-insensitively.
    const relative = path.relative(realVaultRoot, realCursor);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`软链接越界拦截: "${vaultRelativePath}" 指向了知识库外部目录`);
    }
    return path.join(relative, path.relative(cursor, absPath)).split(path.sep).join("/");
  }

  /** 受保护的元文件：Vault 根目录的 protectedFiles，以及协作台账（任意目录下的同名文件）。 */
  public isProtectedSystemFile(relPosixPath: string): boolean {
    const normalized = relPosixPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    if (this.config.security.protectedFiles.some((name) => name.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase() === normalized)) {
      return true;
    }
    const base = path.posix.basename(normalized);
    return [...COLLABORATION_LEDGER_BASENAMES].some((ledger) => ledger.toLowerCase() === base);
  }

  public isProtectedGeneralDir(relPosixPath: string): "archive" | "templates" | null {
    const archivePrefix = this.normalizeRel(this.config.vault.dirs.archive);
    const templatesPrefix = this.normalizeRel(this.config.vault.dirs.templates);
    if (this.matchesAnyPrefix(relPosixPath, [archivePrefix])) return "archive";
    if (this.matchesAnyPrefix(relPosixPath, [templatesPrefix])) return "templates";
    return null;
  }

  public isDailyLogPath(relPosixPath: string): boolean {
    const dailyPrefix = this.normalizeRel(this.config.vault.dirs.dailyLogs);
    return this.matchesAnyPrefix(relPosixPath, [dailyPrefix]);
  }

  /**
   * 通用写入入口（oak_note_write / update / move / delete）使用：在常规读写权限之外，
   * 额外拒绝修改受保护的元文件、历史归档区与模板区，防止提示词注入或误操作破坏核心资产。
   */
  public assertCanModifyGeneral(
    vaultRelativePath: string,
    options?: { operation?: "write" | "update" | "overwrite" | "move" | "delete" }
  ): { absPath: string; relPosixPath: string } {
    const resolved = this.assertCanWrite(vaultRelativePath);
    if (this.isProtectedSystemFile(resolved.relPosixPath)) {
      throw new Error(
        `受保护元文件拦截: "${resolved.relPosixPath}" 会影响 Agent 的系统提示词或协作规则，` +
          "请使用 oak_conventions / oak_questions / oak_feedback 等专用工具，或由用户在 Obsidian 中直接编辑"
      );
    }
    const protectedDir = this.isProtectedGeneralDir(resolved.relPosixPath);
    if (protectedDir === "archive") {
      throw new Error(
        `归档区保护拦截: 禁止通过通用笔记工具修改或删除归档文件 "${resolved.relPosixPath}"，请在 Obsidian 中手动处理`
      );
    }
    if (protectedDir === "templates") {
      throw new Error(
        `模板区保护拦截: 禁止通过通用笔记工具修改或删除模板文件 "${resolved.relPosixPath}"，请使用 oak init --refresh-templates 或在 Obsidian 中手动编辑`
      );
    }
    if (
      this.isDailyLogPath(resolved.relPosixPath) &&
      (options?.operation === "overwrite" || options?.operation === "move" || options?.operation === "delete")
    ) {
      throw new Error(
        `工作日记保护拦截: 禁止通过通用笔记工具覆盖、移动或删除日记 "${resolved.relPosixPath}"，请使用 oak_daily_append 增量更新`
      );
    }
    return resolved;
  }

  public isReadableRelPath(relPosixPath: string): boolean {
    return !this.matchesAnyPrefix(relPosixPath, this.denyPrefixes);
  }

  public isWritableRelPath(relPosixPath: string): boolean {
    return this.isReadableRelPath(relPosixPath) && !this.matchesAnyPrefix(relPosixPath, this.readOnlyPrefixes);
  }

  public inspectContent(markdown: string): ContentInspectionResult {
    const leakedSecrets: string[] = [];
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(markdown)) {
        leakedSecrets.push(pattern.name);
      }
    }

    const matchedForbiddenPhrases = this.config.notes.forbiddenPhrases.filter((phrase) =>
      phrase.length > 0 && markdown.includes(phrase)
    );

    const defensiveList = this.config.notes.defensiveHistoryPhrases ?? [];
    const matchedDefensivePhrases = defensiveList.filter(
      (phrase) => phrase.length > 0 && markdown.includes(phrase)
    );

    return { leakedSecrets, matchedForbiddenPhrases, matchedDefensivePhrases };
  }

  public assertContentSafeForWrite(
    markdown: string,
    options?: { strictStyle?: boolean; allowProcessNotes?: boolean }
  ): ContentInspectionResult {
    const inspection = this.inspectContent(markdown);
    if (this.config.security.blockSecretsOnWrite && inspection.leakedSecrets.length > 0) {
      throw new Error(
        `敏感凭据泄露拦截: 待写入内容中检测到疑似真实密钥 (${inspection.leakedSecrets.join(", ")})，请脱敏后重试`
      );
    }
    const styleHits = [
      ...inspection.matchedForbiddenPhrases,
      ...(options?.allowProcessNotes ? [] : inspection.matchedDefensivePhrases),
    ];
    if (options?.strictStyle && styleHits.length > 0) {
      throw new Error(
        `文风审查未通过（命中禁用官腔或试错演进包袱词: ${styleHits.join("、")}），请直接按终态定稿直述`
      );
    }
    return {
      ...inspection,
      matchedForbiddenPhrases: styleHits,
    };
  }

  private normalizeRel(dir: string): string {
    return dir
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
  }

  private matchesAnyPrefix(relPosixPath: string, prefixes: string[]): boolean {
    const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
    const target = caseInsensitive ? relPosixPath.toLowerCase() : relPosixPath;
    for (const rawPrefix of prefixes) {
      if (!rawPrefix) continue;
      const prefix = caseInsensitive ? rawPrefix.toLowerCase() : rawPrefix;
      if (target === prefix || target.startsWith(`${prefix}/`)) {
        return true;
      }
    }
    return false;
  }
}

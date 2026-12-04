import path from "node:path";
import type { ObsidianKitConfig } from "../config/schema.js";
import { expandHome } from "../config/loader.js";

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "OpenAI / DeepSeek / Generic sk- API Key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "AWS Access Key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub Personal Access Token", regex: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: "PEM Private Key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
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
    const resolved = this.resolveVaultPath(vaultRelativePath);
    if (this.matchesAnyPrefix(resolved.relPosixPath, this.denyPrefixes)) {
      throw new Error(`隐私黑名单拦截: 禁止读取或检索受保护目录 "${resolved.relPosixPath}"`);
    }
    return resolved;
  }

  public assertCanWrite(vaultRelativePath: string): { absPath: string; relPosixPath: string } {
    const resolved = this.assertCanRead(vaultRelativePath);
    if (this.matchesAnyPrefix(resolved.relPosixPath, this.readOnlyPrefixes)) {
      throw new Error(`只读目录保护拦截: 禁止向只读区 "${resolved.relPosixPath}" 新建或修改文件`);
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

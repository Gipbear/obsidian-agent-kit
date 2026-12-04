import path from "node:path";
import type { ObsidianKitConfig } from "../config/schema.js";
import type { ObsidianBackend } from "../backends/index.js";
import type { VaultSecurityGuard } from "../security/guard.js";
import { formatLocalDate, parseMarkdownNote } from "./markdown.js";

export interface VaultNoteEntry {
  relPosixPath: string;
  writable: boolean;
}

export interface ListVaultNotesResult {
  totalMatched: number;
  notes: VaultNoteEntry[];
}

export interface ReadVaultNoteResult {
  absPath: string;
  relPosixPath: string;
  writable: boolean;
  lineCount: number;
  frontmatter: Record<string, unknown>;
  content: string;
}

export interface WriteVaultNoteOptions {
  path: string;
  content: string;
  overwrite?: boolean;
  strictStyle?: boolean;
}

export interface WriteVaultNoteResult {
  absPath: string;
  relPosixPath: string;
  createdNew: boolean;
  styleWarnings: string[];
}

export type UpdateNoteMode = "replace" | "append" | "prepend" | "overwrite";

export interface UpdateVaultNoteOptions {
  path: string;
  mode: UpdateNoteMode;
  oldString?: string;
  newString?: string;
  replaceAll?: boolean;
  content?: string;
  heading?: string;
  strictStyle?: boolean;
}

export interface UpdateVaultNoteResult {
  absPath: string;
  relPosixPath: string;
  mode: UpdateNoteMode;
  replacementsCount?: number;
  styleWarnings: string[];
}

export interface MoveVaultNoteOptions {
  fromPath: string;
  toPath: string;
  overwrite?: boolean;
}

export interface MoveVaultNoteResult {
  fromRelPosixPath: string;
  toRelPosixPath: string;
  absPath: string;
}

export interface DeleteVaultNoteOptions {
  path: string;
  permanent?: boolean;
}

export interface DeleteVaultNoteResult {
  mode: "archive" | "permanent";
  deletedRelPosixPath: string;
  absPath: string;
  archivedToRelPosixPath?: string;
  archivedAbsPath?: string;
}

export function normalizeNoteRelPath(rawPath: string, options?: { allowNonMarkdownRead?: boolean }): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed) {
    throw new Error("笔记相对路径不能为空");
  }
  const ext = path.posix.extname(trimmed);
  if (!ext) {
    return `${trimmed}.md`;
  }
  if (!options?.allowNonMarkdownRead && ext.toLowerCase() !== ".md") {
    throw new Error(`仅支持操作 Markdown (.md) 笔记，当前路径: "${rawPath}"`);
  }
  return trimmed;
}

export async function listVaultNotes(
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options?: { dir?: string; limit?: number }
): Promise<ListVaultNotesResult> {
  const allFiles = await backend.listMarkdownFiles();
  const rawDir = options?.dir?.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

  if (rawDir) {
    // Trigger security check if caller explicitly asks to list a denied directory
    guard.assertCanRead(rawDir);
  }

  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const prefix = rawDir ? (caseInsensitive ? rawDir.toLowerCase() : rawDir) : undefined;

  const filtered = allFiles.filter((relPosixPath) => {
    if (!prefix) return true;
    const candidate = caseInsensitive ? relPosixPath.toLowerCase() : relPosixPath;
    return candidate === `${prefix}.md` || candidate.startsWith(`${prefix}/`);
  });

  const limit = options?.limit && options.limit > 0 ? options.limit : 200;
  const sliced = filtered.slice(0, limit);

  return {
    totalMatched: filtered.length,
    notes: sliced.map((relPosixPath) => ({
      relPosixPath,
      writable: guard.isWritableRelPath(relPosixPath),
    })),
  };
}

export async function readVaultNote(
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  rawPath: string
): Promise<ReadVaultNoteResult> {
  const relCandidate = normalizeNoteRelPath(rawPath, { allowNonMarkdownRead: true });
  const { absPath, relPosixPath } = guard.assertCanRead(relCandidate);

  if (!(await backend.exists(relPosixPath))) {
    throw new Error(`笔记不存在: "${relPosixPath}"`);
  }

  const content = await backend.readNote(relPosixPath);
  const { frontmatter } = parseMarkdownNote(content);
  const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;

  return {
    absPath,
    relPosixPath,
    writable: guard.isWritableRelPath(relPosixPath),
    lineCount,
    frontmatter,
    content,
  };
}

export async function writeVaultNote(
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options: WriteVaultNoteOptions
): Promise<WriteVaultNoteResult> {
  const relCandidate = normalizeNoteRelPath(options.path);
  const { relPosixPath } = guard.assertCanWrite(relCandidate);
  const inspection = guard.assertContentSafeForWrite(options.content, {
    strictStyle: options.strictStyle,
  });

  const alreadyExists = await backend.exists(relPosixPath);
  if (alreadyExists && !options.overwrite) {
    throw new Error(
      `目标笔记已存在: "${relPosixPath}"（如需覆盖全文请传 overwrite: true，或改用增量编辑 update）`
    );
  }

  const normalizedContent = options.content.endsWith("\n") ? options.content : `${options.content}\n`;
  const written = await backend.writeNote(relPosixPath, normalizedContent);

  return {
    absPath: written.absPath,
    relPosixPath: written.relPosixPath,
    createdNew: !alreadyExists,
    styleWarnings: inspection.matchedForbiddenPhrases,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

function appendUnderHeading(fullMarkdown: string, targetHeading: string, addition: string): string {
  const trimmedHeading = targetHeading.trim();
  const lines = fullMarkdown.replace(/\r\n/g, "\n").split("\n");
  const headingMatch = trimmedHeading.match(/^(#{1,6})\s+(.+)$/);
  const targetText = headingMatch ? headingMatch[2]!.trim() : trimmedHeading;

  let startIdx = -1;
  let startLevel = 2;

  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i]!.match(/^(#{1,6})\s+(.+)$/);
    if (!m) continue;
    const level = m[1]!.length;
    const text = m[2]!.trim();
    if (lines[i]!.trim() === trimmedHeading || text === targetText) {
      startIdx = i;
      startLevel = level;
      break;
    }
  }

  if (startIdx === -1) {
    const cleanBase = fullMarkdown.replace(/\s+$/, "");
    const headerLine = headingMatch ? trimmedHeading : `## ${trimmedHeading}`;
    return `${cleanBase}\n\n${headerLine}\n\n${addition.trim()}\n`;
  }

  let insertBeforeIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const m = lines[i]!.match(/^(#{1,6})\s+/);
    if (m && m[1]!.length <= startLevel) {
      insertBeforeIdx = i;
      break;
    }
  }

  // Trim trailing blank lines at the end of the target section before inserting
  let actualInsertIdx = insertBeforeIdx;
  while (actualInsertIdx > startIdx + 1 && lines[actualInsertIdx - 1]!.trim() === "") {
    actualInsertIdx -= 1;
  }

  const before = lines.slice(0, actualInsertIdx);
  const after = lines.slice(insertBeforeIdx);
  const rebuilt = [
    ...before,
    ...(before.length === startIdx + 1 ? [""] : []),
    addition.trim(),
    ...(after.length > 0 ? ["", ...after] : [""]),
  ].join("\n");

  return rebuilt.endsWith("\n") ? rebuilt : `${rebuilt}\n`;
}

function prependAfterFrontmatter(fullMarkdown: string, addition: string): string {
  const normalized = fullMarkdown.replace(/\r\n/g, "\n");
  const fmMatch = normalized.match(/^(---\n[\s\S]*?\n---\n*)/);
  if (fmMatch) {
    const header = fmMatch[1]!.replace(/\n*$/, "\n\n");
    const rest = normalized.slice(fmMatch[1]!.length).replace(/^\n+/, "");
    return `${header}${addition.trim()}\n\n${rest}`.replace(/\s+$/, "\n");
  }
  return `${addition.trim()}\n\n${normalized.replace(/^\n+/, "")}`.replace(/\s+$/, "\n");
}

export async function updateVaultNote(
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options: UpdateVaultNoteOptions
): Promise<UpdateVaultNoteResult> {
  const relCandidate = normalizeNoteRelPath(options.path);
  const { relPosixPath } = guard.assertCanWrite(relCandidate);

  if (!(await backend.exists(relPosixPath))) {
    throw new Error(`待更新笔记不存在: "${relPosixPath}"`);
  }

  const existingRaw = await backend.readNote(relPosixPath);
  let nextContent: string;
  let replacementsCount: number | undefined;

  if (options.mode === "replace") {
    const oldStr = options.oldString ?? "";
    const newStr = options.newString ?? "";
    if (!oldStr) {
      throw new Error("replace 模式必须提供非空的 oldString");
    }

    let source = existingRaw;
    let needle = oldStr;
    let replacement = newStr;
    let matches = countOccurrences(source, needle);

    // Fallback to LF-normalized matching when Windows CRLF prevents exact match
    if (matches === 0 && source.includes("\r\n")) {
      const lfSource = source.replace(/\r\n/g, "\n");
      const lfNeedle = needle.replace(/\r\n/g, "\n");
      const lfMatches = countOccurrences(lfSource, lfNeedle);
      if (lfMatches > 0) {
        source = lfSource;
        needle = lfNeedle;
        replacement = replacement.replace(/\r\n/g, "\n");
        matches = lfMatches;
      }
    }

    if (matches === 0) {
      throw new Error(`未能在 "${relPosixPath}" 中找到匹配的 oldString，请先读取笔记核对原文`);
    }
    if (matches > 1 && !options.replaceAll) {
      throw new Error(
        `oldString 在 "${relPosixPath}" 中匹配了 ${matches} 处，请补充上下文使其唯一，或开启 replaceAll: true`
      );
    }

    nextContent = options.replaceAll
      ? source.split(needle).join(replacement)
      : source.replace(needle, () => replacement);
    replacementsCount = options.replaceAll ? matches : 1;
  } else if (options.mode === "append") {
    const addition = options.content ?? "";
    if (!addition.trim()) {
      throw new Error("append 模式必须提供非空的 content");
    }
    if (options.heading?.trim()) {
      nextContent = appendUnderHeading(existingRaw, options.heading, addition);
    } else {
      const trimmedBase = existingRaw.replace(/\s+$/, "");
      nextContent = trimmedBase ? `${trimmedBase}\n\n${addition.trim()}\n` : `${addition.trim()}\n`;
    }
  } else if (options.mode === "prepend") {
    const addition = options.content ?? "";
    if (!addition.trim()) {
      throw new Error("prepend 模式必须提供非空的 content");
    }
    nextContent = prependAfterFrontmatter(existingRaw, addition);
  } else if (options.mode === "overwrite") {
    if (options.content === undefined) {
      throw new Error("overwrite 模式必须提供 content");
    }
    nextContent = options.content.endsWith("\n") ? options.content : `${options.content}\n`;
  } else {
    throw new Error(`不支持的更新模式: "${String(options.mode)}"`);
  }

  const inspection = guard.assertContentSafeForWrite(nextContent, {
    strictStyle: options.strictStyle,
  });
  const written = await backend.writeNote(relPosixPath, nextContent);

  return {
    absPath: written.absPath,
    relPosixPath: written.relPosixPath,
    mode: options.mode,
    ...(replacementsCount !== undefined ? { replacementsCount } : {}),
    styleWarnings: inspection.matchedForbiddenPhrases,
  };
}

export async function moveVaultNote(
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options: MoveVaultNoteOptions
): Promise<MoveVaultNoteResult> {
  const fromCandidate = normalizeNoteRelPath(options.fromPath);
  const toCandidate = normalizeNoteRelPath(options.toPath);

  const fromResolved = guard.assertCanWrite(fromCandidate);
  const toResolved = guard.assertCanWrite(toCandidate);

  if (fromResolved.relPosixPath === toResolved.relPosixPath) {
    return {
      fromRelPosixPath: fromResolved.relPosixPath,
      toRelPosixPath: toResolved.relPosixPath,
      absPath: toResolved.absPath,
    };
  }

  if (!(await backend.exists(fromResolved.relPosixPath))) {
    throw new Error(`源笔记不存在: "${fromResolved.relPosixPath}"`);
  }
  if (!options.overwrite && (await backend.exists(toResolved.relPosixPath))) {
    throw new Error(`目标路径已存在同名笔记: "${toResolved.relPosixPath}"（如需覆盖请传 overwrite: true）`);
  }

  const content = await backend.readNote(fromResolved.relPosixPath);
  const written = await backend.writeNote(toResolved.relPosixPath, content);
  await backend.deleteNote(fromResolved.relPosixPath);

  return {
    fromRelPosixPath: fromResolved.relPosixPath,
    toRelPosixPath: written.relPosixPath,
    absPath: written.absPath,
  };
}

export async function deleteVaultNote(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  backend: ObsidianBackend,
  options: DeleteVaultNoteOptions
): Promise<DeleteVaultNoteResult> {
  const relCandidate = normalizeNoteRelPath(options.path);
  const resolved = guard.assertCanWrite(relCandidate);

  if (!(await backend.exists(resolved.relPosixPath))) {
    throw new Error(`待删除笔记不存在: "${resolved.relPosixPath}"`);
  }

  if (options.permanent) {
    const deleted = await backend.deleteNote(resolved.relPosixPath);
    return {
      mode: "permanent",
      deletedRelPosixPath: deleted.relPosixPath,
      absPath: deleted.absPath,
    };
  }

  const archiveBaseDir = config.vault.dirs.archive.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const dateFolder = formatLocalDate();
  const parsed = path.posix.parse(resolved.relPosixPath);
  const subDir = parsed.dir ? `${parsed.dir}/` : "";

  let archiveRel = `${archiveBaseDir}/Deleted/${dateFolder}/${subDir}${parsed.name}${parsed.ext}`;
  let suffix = 1;
  while (await backend.exists(archiveRel)) {
    archiveRel = `${archiveBaseDir}/Deleted/${dateFolder}/${subDir}${parsed.name}-${suffix}${parsed.ext}`;
    suffix += 1;
  }

  const content = await backend.readNote(resolved.relPosixPath);
  const archived = await backend.writeNote(archiveRel, content);
  await backend.deleteNote(resolved.relPosixPath);

  return {
    mode: "archive",
    deletedRelPosixPath: resolved.relPosixPath,
    absPath: resolved.absPath,
    archivedToRelPosixPath: archived.relPosixPath,
    archivedAbsPath: archived.absPath,
  };
}

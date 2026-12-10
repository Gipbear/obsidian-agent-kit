import fs from "node:fs";
import path from "node:path";
import type { ObsidianKitConfig } from "../config/schema.js";
import type { VaultSecurityGuard } from "../security/guard.js";
import { formatLocalDate, parseMarkdownNote } from "./markdown.js";
import { readOakUsageDailyMap } from "./usage.js";

export interface OakVaultHealthReport {
  totalNotes: number;
  orphans: string[];
  orphanCount: number;
  brokenLinks: Array<{ source: string; target: string }>;
  brokenLinkCount: number;
  staleDrafts: string[];
  staleDraftCount: number;
  score: number;
}

export interface OakActivityHeatmapDay {
  date: string;
  hasDaily: boolean;
  notes: number;
  aiCalls: number;
  highlight: boolean;
}

const SYSTEM_NOTES = new Set(["agents.md", "writing_spec.md", "pending_questions.md", "doc_feedback.md"]);
const STALE_DRAFT_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_EXAMPLES = 20;

const pathKey = (value: string) => value.replace(/\\/g, "/").toLowerCase();
const dirKey = (value: string) => path.posix.normalize(pathKey(value)).replace(/^\/+|\/+$/g, "");
const within = (value: string, dir: string) => dir !== "" && (value === dir || value.startsWith(`${dir}/`));
const withoutMd = (value: string) => value.replace(/\.md$/i, "");

function* walkReadableVaultFiles(config: ObsidianKitConfig, guard: VaultSecurityGuard) {
  const { templates, archive } = config.vault.dirs;
  const skippedDirs = [".git", ".obsidian", "99_Templates", templates, "90_Archive", archive].map(dirKey);
  const directories = [""];
  while (directories.length > 0) {
    const dir = directories.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(guard.assertCanRead(dir).absPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relPath = dir ? `${dir}/${entry.name}` : entry.name;
      const key = pathKey(relPath);
      if (!guard.isReadableRelPath(relPath) || skippedDirs.some((skip) => within(key, skip))) continue;
      if (entry.isDirectory()) {
        directories.push(relPath);
      } else if (entry.isFile() && !SYSTEM_NOTES.has(path.posix.basename(key))) {
        // Match the filesystem backend: skip symlinks, special files and junctions.
        yield { relPath, key, markdown: key.endsWith(".md") };
      }
    }
  }
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++;
  return backslashes % 2 !== 0;
}

function* wikiTargets(markdown: string): Generator<string> {
  let fence: { marker: string; quoteDepth: number } | undefined;
  let lines: string[] = [];

  function* readParagraph(): Generator<string> {
    const text = lines.join("\n");
    lines = [];
    // Code spans close only on an equal-length run; unmatched ticks are literal.
    const ticks = [...text.matchAll(/`+/g)];
    const nextMatchingTick = new Map<number, number>();
    const lastTickByLength = new Map<number, number>();
    for (let i = ticks.length - 1; i >= 0; i--) {
      const { 0: run, index } = ticks[i];
      const closing = lastTickByLength.get(run.length);
      if (closing !== undefined) nextMatchingTick.set(index, closing);
      lastTickByLength.set(run.length, index);
    }

    const tokens = /`+|\[\[([^[\]\n]+)\]\]/g;
    for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
      if (isEscaped(text, match.index)) continue;
      if (match[1] === undefined) {
        const closing = nextMatchingTick.get(match.index);
        if (closing !== undefined) tokens.lastIndex = closing + match[0].length;
      } else {
        const target = match[1].split(/[|#]/, 1)[0].trim();
        if (target) yield target;
      }
    }
  }

  for (const rawLine of markdown.split("\n")) {
    // Obsidian also supports fenced examples in blockquotes and callouts.
    const quotePrefix = /^(?: {0,3}>[ \t]?)+/.exec(rawLine)?.[0] ?? "";
    const quoteDepth = quotePrefix.match(/>/g)?.length ?? 0;
    const line = rawLine.slice(quotePrefix.length);
    if (fence && quoteDepth < fence.quoteDepth) fence = undefined;
    if (fence !== undefined) {
      const closing = /^[ \t]*(`+|~+)[ \t]*$/.exec(line)?.[1];
      if (closing && closing[0] === fence.marker[0] && closing.length >= fence.marker.length) fence = undefined;
      continue;
    }
    // An indented code block begins outside a paragraph. Indentation inside
    // a paragraph may instead be a list continuation or a multiline code span.
    if (lines.length === 0 && /^(?: {4}| {0,3}\t)/.test(line)) continue;
    const opening = /^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening && (opening[1][0] === "~" || !opening[2].includes("`"))) {
      yield* readParagraph();
      fence = { marker: opening[1], quoteDepth };
    } else if (line.trim() === "") {
      yield* readParagraph();
    } else {
      lines.push(line);
    }
  }
  yield* readParagraph();
}

function readHealthMarkdown(raw: string): ReturnType<typeof parseMarkdownNote> {
  const markdown = `${raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")}\n`;
  try {
    return parseMarkdownNote(markdown);
  } catch {
    // Broken YAML should not hide links from the note body.
    return { frontmatter: {}, body: markdown.replace(/^---\n[\s\S]*?\n---\n/, "") };
  }
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function buildVaultActivityHeatmap(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  configPath: string,
  now = new Date(),
  weeks = 52
): OakActivityHeatmapDay[] {
  const counts = readOakUsageDailyMap(configPath);
  const days = Array.from({ length: weeks * 7 }, (_, index): OakActivityHeatmapDay => {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + index - weeks * 7 + 1, 12);
    const date = formatLocalDate(day);
    return { date, hasDaily: false, notes: 0, aiCalls: counts[date] ?? 0, highlight: false };
  });
  if (days.length === 0) return days;
  const byDate = new Map(days.map((day) => [day.date, day]));
  const dailyDir = dirKey(config.vault.dirs.dailyLogs);

  for (const { relPath, key, markdown } of walkReadableVaultFiles(config, guard)) {
    if (!markdown) continue;
    const dailyDate = path.posix.dirname(key) === dailyDir
      ? /^(\d{4}-\d{2}-\d{2})\.md$/.exec(path.posix.basename(key))?.[1]
      : undefined;
    const daily = dailyDate ? byDate.get(dailyDate) : undefined;
    if (dailyDate && !daily) continue;

    try {
      const { absPath } = guard.assertCanRead(relPath);
      const { frontmatter } = readHealthMarkdown(fs.readFileSync(absPath, "utf8"));
      if (daily) {
        daily.hasDaily = true;
        daily.highlight ||= frontmatter.highlight === true;
        continue;
      }

      const recordedDate = [frontmatter.created, frontmatter.date].find(isCalendarDate);
      const mtimeDate = formatLocalDate(fs.statSync(absPath).mtime);
      // Prefer an in-window modification; fall back to the recorded date and count each file once.
      const day = byDate.get(mtimeDate) ?? (recordedDate ? byDate.get(recordedDate) : undefined);
      if (day) day.notes++;
    } catch {
      // A file can become unreadable or disappear during the scan.
    }
  }
  return days;
}

function readAliases(frontmatter: Record<string, unknown>): string[] {
  return [frontmatter.aliases, frontmatter.alias]
    .flat()
    .filter((alias): alias is string => typeof alias === "string" && alias.trim() !== "");
}

interface HealthNote {
  relPath: string;
  daily: boolean;
  stale: boolean;
  targets: string[];
}

export function inspectVaultHealth(
  config: ObsidianKitConfig,
  guard: VaultSecurityGuard,
  now = new Date()
): OakVaultHealthReport {
  const dirs = config.vault.dirs;
  const dailyDirs = ["50_Daily", dirs.dailyLogs].map(dirKey);
  const draftDirs = ["40_AI_Drafts", dirs.devNotes, dirs.workSops].map(dirKey);
  const notes: HealthNote[] = [];
  const targetsByPath = new Map<string, string>();
  const targetsByName = new Map<string, string[]>();
  const targetsByAlias = new Map<string, string[]>();

  function addTarget(index: Map<string, string[]>, key: string, relPath: string) {
    const hits = index.get(key);
    if (hits) hits.push(relPath);
    else index.set(key, [relPath]);
  }

  for (const { relPath, key, markdown } of walkReadableVaultFiles(config, guard)) {
    if (markdown) {
      try {
        const { absPath } = guard.assertCanRead(relPath);
        const { frontmatter, body } = readHealthMarkdown(fs.readFileSync(absPath, "utf8"));
        const isDraft = draftDirs.some((draftDir) => within(key, draftDir));
        const isVerified =
          typeof frontmatter.status === "string" && frontmatter.status.trim().toLowerCase() === "verified";
        notes.push({
          relPath,
          daily: dailyDirs.some((dailyDir) => within(key, dailyDir)),
          stale: isDraft && !isVerified && now.getTime() - fs.statSync(absPath).mtimeMs > STALE_DRAFT_AGE_MS,
          targets: [...wikiTargets(body)],
        });
        for (const alias of readAliases(frontmatter)) {
          addTarget(targetsByAlias, pathKey(alias.trim()), relPath);
        }
      } catch {
        continue;
      }
    }
    // Attachments can also be valid wiki link targets, but are never scanned as notes.
    targetsByPath.set(key, relPath);
    if (markdown) targetsByPath.set(withoutMd(key), relPath);
    addTarget(targetsByName, path.posix.basename(withoutMd(key)), relPath);
  }
  notes.sort((a, b) => a.relPath.localeCompare(b.relPath));

  function resolveTarget(source: string, target: string): string | undefined {
    const key = pathKey(target);
    const sourceDir = path.posix.dirname(pathKey(source));
    const localPath = path.posix.normalize(path.posix.join(sourceDir, key));
    const rootPath = path.posix.normalize(key.replace(/^\/+/, ""));
    if (key.startsWith("/")) return targetsByPath.get(rootPath);
    if (key.startsWith("./") || key.startsWith("../")) return targetsByPath.get(localPath);
    if (key.includes("/")) {
      return targetsByPath.get(rootPath) ?? targetsByPath.get(localPath) ?? targetsByAlias.get(key)?.[0];
    }
    return (
      targetsByPath.get(localPath) ??
      targetsByName.get(withoutMd(key))?.[0] ??
      targetsByAlias.get(key)?.[0]
    );
  }

  const linkedNotes = new Set<string>();
  const brokenLinks: OakVaultHealthReport["brokenLinks"] = [];
  let brokenLinkCount = 0;
  for (const note of notes) {
    if (note.targets.length > 0) linkedNotes.add(note.relPath);
    for (const target of note.targets) {
      const resolved = resolveTarget(note.relPath, target);
      if (resolved) linkedNotes.add(resolved);
      else {
        brokenLinkCount++;
        if (brokenLinks.length < MAX_EXAMPLES) brokenLinks.push({ source: note.relPath, target });
      }
    }
  }

  const ordinaryNotes = notes.filter((note) => !note.daily);
  const orphans = ordinaryNotes.filter((note) => !linkedNotes.has(note.relPath)).map((note) => note.relPath);
  const staleDrafts = notes.filter((note) => note.stale).map((note) => note.relPath);
  const score = Math.max(0, 100 - 3 * brokenLinkCount - orphans.length - 2 * staleDrafts.length);
  return {
    totalNotes: notes.length,
    orphans: orphans.slice(0, MAX_EXAMPLES),
    orphanCount: orphans.length,
    brokenLinks,
    brokenLinkCount,
    staleDrafts,
    staleDraftCount: staleDrafts.length,
    score,
  };
}

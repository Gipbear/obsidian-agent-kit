import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface VaultGitCommitResult {
  committed: boolean;
  skippedReason?: "not_a_git_repo" | "clean" | "error";
  commitHash?: string;
  changedFilesCount?: number;
  error?: string;
}

export interface VaultGitCommitOptions {
  /** Relative directories excluded from git staging (e.g. privacy denyDirs). */
  excludeDirs?: string[];
  /** Machine-readable commit trailer identifying who triggered the commit (e.g. nightly-review, human-checkpoint). */
  actor?: string;
  /** Machine-readable run identifier (e.g. target date YYYY-MM-DD). */
  runId?: string;
}

export function commitVaultChangesIfRepo(
  vaultRoot: string,
  message: string,
  options: VaultGitCommitOptions = {}
): VaultGitCommitResult {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: vaultRoot,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, LC_ALL: "C" },
    });

  try {
    // Worktrees have a .git file rather than a directory; a parent repo does not count.
    if (!fs.existsSync(path.join(vaultRoot, ".git"))) {
      return { committed: false, skippedReason: "not_a_git_repo" };
    }
    if (!git("status", "--porcelain").trim()) {
      return { committed: false, skippedReason: "clean" };
    }

    const excludePathspecs = (options.excludeDirs ?? [])
      .map((dir) => dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
      .filter(Boolean)
      .map((dir) => `:(exclude)${dir}`);

    if (excludePathspecs.length > 0) {
      git("add", "-A", "--", ".", ...excludePathspecs);
    } else {
      git("add", "-A");
    }
    const changedFilesCount = git("diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean).length;
    if (changedFilesCount === 0) {
      return { committed: false, skippedReason: "clean" };
    }

    const trailers: string[] = [];
    if (options.actor) trailers.push(`Oak-Actor: ${options.actor}`);
    if (options.runId) trailers.push(`Oak-Run: ${options.runId}`);
    const fullMessage = trailers.length > 0 ? `${message}\n\n${trailers.join("\n")}` : message;

    try {
      git("commit", "-m", fullMessage);
    } catch (error) {
      // Git reports missing author/committer identity in C locale. Check the
      // effective config so that a fallback never overwrites an existing field.
      const stderr = (error as { stderr?: string }).stderr ?? "";
      if (!/unable to auto-detect (email address|name)|empty ident name|no (email|name) was given/i.test(stderr)) {
        throw error;
      }
      const overrides: string[] = [];
      for (const [key, fallback] of [["user.name", "oak"], ["user.email", "oak@local"]] as const) {
        let configured = "";
        try {
          configured = git("config", "--get", key).trim();
        } catch (configError) {
          if ((configError as { status?: number }).status !== 1) throw configError;
        }
        if (!configured) overrides.push("-c", `${key}=${fallback}`);
      }
      if (overrides.length === 0) throw error;
      git(...overrides, "commit", "-m", fullMessage);
    }

    const commitHash = git("rev-parse", "--short", "HEAD").trim();
    return { committed: true, commitHash, changedFilesCount };
  } catch (error) {
    return { committed: false, skippedReason: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

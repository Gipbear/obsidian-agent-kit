import type { ObsidianBackend } from "../backends/index.js";

export interface ModifyOutcome<T> {
  /** 新内容；返回 undefined 表示无需写入（内容未变化） */
  content: string | undefined;
  result: T;
}

export interface ModifyResult<T> {
  result: T;
  /** 是否实际写入了文件 */
  written: boolean;
  /** 因读取期间文件被他人改动而重算的次数 */
  retries: number;
  existed: boolean;
}

/**
 * 乐观并发的“读-改-写”：
 * 1. 记录修改戳并读取原文；2. 调 `compute` 算出新内容；3. 写入前再比对修改戳。
 * 戳变了说明 Obsidian / 面板 / 另一个 Agent 工具在期间改过该笔记，此时丢弃本次结果、重新读取并重算，
 * 而不是用旧内容覆盖对方的改动。最多重试 `maxRetries` 次，仍冲突则报错，让调用方提示用户重试。
 */
export async function modifyNote<T>(
  backend: ObsidianBackend,
  relPosixPath: string,
  compute: (raw: string | undefined) => Promise<ModifyOutcome<T>> | ModifyOutcome<T>,
  options?: { maxRetries?: number }
): Promise<ModifyResult<T>> {
  const maxRetries = options?.maxRetries ?? 3;
  for (let attempt = 0; ; attempt++) {
    const before = await backend.stampNote(relPosixPath);
    const raw = before === undefined ? undefined : await backend.readNote(relPosixPath);
    const outcome = await compute(raw);
    if (outcome.content === undefined) {
      return { result: outcome.result, written: false, retries: attempt, existed: raw !== undefined };
    }
    const after = await backend.stampNote(relPosixPath);
    if (after === before) {
      await backend.writeNote(relPosixPath, outcome.content);
      return { result: outcome.result, written: true, retries: attempt, existed: raw !== undefined };
    }
    if (attempt >= maxRetries) {
      throw new Error(`笔记 "${relPosixPath}" 正在被其他程序频繁修改，已放弃本次写入，请稍后重试`);
    }
  }
}

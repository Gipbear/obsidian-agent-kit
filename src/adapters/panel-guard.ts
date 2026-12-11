/** 允许走 GET 的只读动作；其余动作（写文件、改配置、启动任务）必须用 POST。 */
const READ_ONLY_GET_ACTIONS = new Set(["status", "dispatchTasksStatus", "noteRead", "noteSearch"]);

/**
 * 面板 API 只服务 DSH 自己的前端，浏览器里的其他网页不应能驱动它（CSRF / 跨站请求）：
 * - 跨站请求（Sec-Fetch-Site: cross-site，或 Origin 的主机与 Host 不一致）直接拒绝；
 * - POST 必须是 application/json，这会让跨站表单和 text/plain 简单请求失效；
 * - GET 只放行只读动作。
 * 返回拒绝原因；通过时返回 undefined。
 */
export function rejectUntrustedPanelRequest(
  method: string,
  getHeader: (name: string) => string | null | undefined,
  action: string | undefined
): { status: number; error: string } | undefined {
  if ((getHeader("sec-fetch-site") ?? "").toLowerCase() === "cross-site") {
    return { status: 403, error: "拒绝跨站请求" };
  }
  const origin = getHeader("origin");
  const host = getHeader("host");
  if (origin && origin !== "null" && host) {
    try {
      const originUrl = new URL(origin);
      if ((originUrl.protocol === "http:" || originUrl.protocol === "https:") && originUrl.host !== host) {
        return { status: 403, error: "拒绝来源与服务地址不一致的请求" };
      }
    } catch {
      return { status: 403, error: "Origin 头无效" };
    }
  }
  if (method === "POST" && !/^application\/json\b/i.test(getHeader("content-type") ?? "")) {
    return { status: 415, error: "POST 请求必须使用 Content-Type: application/json" };
  }
  if (method === "GET" && action !== undefined && !READ_ONLY_GET_ACTIONS.has(action)) {
    return { status: 405, error: `动作 ${action} 不允许使用 GET，请改用 POST` };
  }
  return undefined;
}

/** 面板前端从不传 configPath；HTTP 入口一律丢弃它，避免请求方把后端指到任意配置文件。 */
export function sanitizePanelPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (process.env.OAK_ALLOW_TOOL_OVERRIDES === "1" || !("configPath" in payload)) return payload;
  const { configPath: _ignored, ...rest } = payload;
  return rest;
}

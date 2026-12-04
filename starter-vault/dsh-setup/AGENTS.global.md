# Global Standing Orders (~/.dsh/AGENTS.md)

- Obsidian 写入边界：经验卡片（技术卡与工作技巧卡）默认写入 `~/ObsidianVault/40_AI_Drafts/`，每日工作日记固定写入 `~/ObsidianVault/50_Daily/YYYY-MM-DD.md`（请将 `~/ObsidianVault` 替换为你本机真实路径）；未经确认严禁改写 `20_Permanent/`。
- 技能强制路由：
  1. 沉淀代码排障、技术用法或底层机制 -> 必须先调用 `skill` 加载 `dev-note`。
  2. 沉淀日常工作经验、沟通汇报套路、流程 SOP 或效率技巧 -> 必须先调用 `skill` 加载 `work-sop`。
  3. 记录或补充今日工作进展、明日待办与会议备忘 -> 必须先调用 `skill` 加载 `daily-log`（若当日文件已存在，必须先读后改做增量合并，严禁覆盖）。

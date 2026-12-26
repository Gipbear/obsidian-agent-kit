# obsidian-agent-kit (`oak`)

配置驱动的 **Obsidian 确定性操作内核 + 多 Agent 技能编译套件**。

不再让大模型靠纯提示词去盲猜路径、乱编章节或暴力覆盖日记：由 `obsidian-agent-kit` 集中管理本地 Obsidian 配置项、读写安全边界、三级操作通道（`Local REST API` / 官方 `Obsidian CLI` / 内置安全文件引擎），并将确定性技能一键同步至 AI 编程宿主。

- **一期已完整实现**：**DeepSeek Harness (`dsh`)** 适配器（专为 `DeepSeek-V4.1-Flash` 调优文风与指令约束）
- **二期预留扩展接口**：`OpenCode`、`Cursor`（共享同一套配置与核心引擎，位于 `src/adapters/`）

---

## 目录结构

```text
obsidian-agent-kit/
├── bin/oak.js                     # CLI 可执行入口
├── obsidian.config.example.yaml   # Obsidian 完整配置项示例与注释说明
├── src/
│   ├── config/                    # Zod 配置 Schema、obsidian.json 自动发现与多级配置加载器
│   ├── security/                  # 只读保护区、隐私禁区黑名单、终态直述审查与密钥泄露硬拦截
│   ├── backends/                  # Local REST API / 官方 Obsidian CLI / 原子文件引擎自动降级
│   ├── core/                      # 6 节卡片校验器 + 双链发现 + 日记待办引擎 + 跨工作区会话摘要
│   ├── adapters/                  # DSH 原生宿主插件 / 面板 API / 多 Agent 技能编译接口
│   ├── client/                    # DSH 桌面端/Web 原生可视化控制台面板 (React + DSH Slots)
│   └── cli/                       # oak 命令行入口
├── tests/                         # 自动化单元与集成测试套件 (Vitest)
├── starter-vault/                 # 开箱即用 Obsidian AI 工作库模板（WorkOS.base、模板、AGENTS.md）
└── docs/                          # Obsidian × AI 深度调研全景报告与插件选型指南
```

---

## 本地快速开始（3 步打通 `dsh` + `Obsidian`）

### 1. 安装依赖并编译

```bash
npm install
npm run build
# 可选：全局注册 oak 命令（不执行也完全可用，sync 会自动写入当前仓库 bin/oak.js 的绝对路径）
npm link
```

### 2. 初始化你的本地 Obsidian 配置与视图

```bash
node ./bin/oak.js init --vault ~/ObsidianVault
```

该命令会：
1. 生成全局配置文件 `~/.config/obsidian-agent-kit/config.yaml`（可按需修改目录映射、禁区黑名单与 REST API 端口）；
2. 在你的 Obsidian 库内补齐标准分区目录（`00_Inbox`、`10_Sources`、`20_Permanent`、`40_AI_Drafts/Dev`、`40_AI_Drafts/Work`、`50_Daily` 等）；
3. 自动生成原生数据库视图 `WorkOS.base`（内置全库经验速查表、分类看板、工作日记时间线与**年度述职高光台账**）。

### 3. 一键编译并同步技能到 DeepSeek Harness (`dsh`)

```bash
node ./bin/oak.js sync --agent dsh
node ./bin/oak.js doctor
```

执行后会自动完成：
- 向 `~/.dsh/skills/` 安装 `obsidian-init`、`dev-note`、`work-sop`、`daily-log`、`nightly-review`、`doc-review` 和 `vault-search`；
- 以幂等标记块（`<!-- OAK-MANAGED:START/END -->`）更新 `~/.dsh/AGENTS.md` 全局路由规则，**绝不破坏你原有的个人全局规则**；
- 输出适配你本地目录的 `dsh --profile cli --add-dir ...` 启动命令，复制进 `~/.bashrc` 或 `~/.zshrc` 即可在任意代码仓库无感写入 Obsidian。

---

## DSH 桌面端可视化控制台（`v0.5.0+`）

作为原生 DSH Bundle 安装后，无需手改 YAML 或记命令，可直接在 DSH 桌面端以下 **3 个入口**打开 **Obsidian WorkOS 控制台**：

1. **左侧全局导航栏 → `Obsidian 知识库`**：「今日」默认显示主线、前三项重点、需要确认的问题和最多三条昨日成果；更多任务与已完成项折叠。「知识库」保留搜索、审阅、决策台账、日历及近期笔记。「设置」管理复盘、健康度、编写规范和 Vault。
2. **会话右侧边栏（Right Sidebar）→ `+` 新建标签页 → `Obsidian WorkOS`**：只显示主线、重点和能够匹配到当前会话或工作区的问题。宿主不提供会话身份时，不展示无关决策。
3. **左侧 `Plugins（插件）` → `Installed` → `obsidian-agent-kit`**：内嵌完整图形化配置表单，支持：
   - 自动扫描系统 `obsidian.json` 一键切换绑定的 Obsidian Vault 并无损对齐 `.obsidian/` 配置；
   - 一键开启/暂停 **每日凌晨跨工作区自动复盘**、调整触发时间（默认 `03:30`）与点击 **「立即触发一次跨会话复盘」**；
   - 图形化编辑九宫格目录映射、`readOnlyDirs` 只读目录、`denyDirs` 隐私黑名单、反周报黑话与反防御性试错流水账词库。

---

## 升级后如何处理积压

- 安装新 Bundle 后重新加载 DSH。曾经用 CLI 同步过技能的用户，重新运行 `node ./bin/oak.js sync --agent dsh`。已有定时任务可在「设置」中重新保存一次以更新任务文案。已有日记、手动模板和台账不会因升级批量重写。
- **今日 → 待跟进与历史整理**：从当前选中日期往前查看 30 天（含当天）。旧版滚转任务以同一 ID 的最新一份为准，AI 建议不列入；当天新任务单独列出。选中后可标为完成、继续跟进、设为不再需要或恢复。操作更新原日记，按文件保存，不删除记录。更早的任务可切换日记日期查看。
- **复盘**：按项目提炼成果，给模型提供近 7 天最多 30 条带 ID 的未完成候选和来源会话里的待确认问题。明确完成才按原日期和 ID 回勾；未勾选不代表仍需推进，不复制到今天。普通会话的决定和任务完成仍需模型调用工具回写，未能确认的留在历史中。
- **自定义自动化**：DSH 原生工具 `oak_questions` 的 `add` 需传 `trackReason: "requested"`（用户要求跟踪）或 `"external"`（跨会话等外部确认）。`oak_daily_append` 新增待办、`oak_questions` 派生 `actionItems` 需传 `userRequestedTodos: true`；`nightlyCompleted: true` 不接受新待办。面板和 CLI 手动录入不受此限制。

## 核心 CLI 命令速查

| 命令 | 作用说明 |
| :--- | :--- |
| `oak init --vault <path>` | 初始化全局或项目级 `config.yaml`，创建知识库目录与 `WorkOS.base`；已有知识库加 `--refresh-templates` 可把内置模板文件刷新为最新版（旧的两套卡片模板会归档到 `90_Archive/templates-legacy/`）；再加 `--include-vault-files` 会把 Vault 根的 `AGENTS.md` 与 `WorkOS.base` 纳入刷新，默认仅预览行级 diff（不写文件），同时加 `--apply` 才覆盖，覆盖前旧文件归档到 `90_Archive/vault-files-legacy/<日期>/` |
| `oak doctor [--json]` | 检查配置文件、Obsidian 连接通道（REST / CLI / 文件系统）、安全边界与 Agent 同步状态；新增 `[Vault 文件版本]` 一节，列出 `AGENTS.md`、`WorkOS.base` 与模板文件相对内置版本的状态（`up-to-date` / `outdated` / `missing`），`outdated` 仅表示与内置版本不同（可能是你手改过） |
| `oak sync --agent dsh` | 将配置与确定性操作命令编译同步至 `~/.dsh/skills/*` 与 `~/.dsh/AGENTS.md` |
| `oak adapters` | 查看当前已支持（`dsh`）与二期预留（`opencode`、`cursor`）的适配器状态 |
| `oak card create --domain dev\|work --stdin` | 校验 6 个固定标题、拦截官腔黑话与泄露密钥、自动发现库内 `[[双链]]` 并写入卡片 |
| `oak daily append ...` | 按固定板块增量追加今日工作日记，支持 `--done` 自动勾选待办与 `--highlight` 述职标记 |
| `oak question <list\|add\|reply\|resolve\|remove>` | 管理待决策问题台账（`00_Inbox/Pending_Questions.md`） |
| `oak feedback <list\|add\|apply\|remove>` | 管理文章审阅修改建议队列（`00_Inbox/Doc_Feedback.md`） |
| `oak spec <list\|add\|approve\|remove>` | 管理长期《文档编写规范与用户偏好》与 AI 候选规范审核（Vault 根目录 `Writing_Spec.md`） |
| `oak search "<关键词>" [--domain dev\|work]` | 在跳过 `Private`/`Finance` 等禁区的前提下检索库内卡片与日记 |

---

## 安全与数据保护约定

- **日记不丢内容**：`oak daily append` 与面板操作只改动对应板块的目标行，你手写的板块、段落、YAML 注释和嵌套列表会原样保留；勾选 / 删除待办会校验文本，日记在 Obsidian 里被改过时会拒绝并提示刷新，不会误改别的行。
- **并发写入保护**：读-改-写期间如果笔记被 Obsidian 或其他工具改动，会基于最新内容重算后再写，多次冲突则放弃并报错，不覆盖你的修改。
- **受保护元文件**：`Writing_Spec.md`（会注入系统提示词）与 `Pending_Questions.md` / `Doc_Feedback.md` 等协作台账，只能通过 `oak_conventions` / `oak_questions` / `oak_feedback` 或在 Obsidian 里手动编辑；`oak_note_write` / `update` / `move` / `delete` 会拦截。可在 `security.protectedFiles` 追加自定义路径。
- **工具参数不可改绑 Vault**：模型传入的 `configPath`、`force`、`oak_init` 的 Vault 切换默认被忽略，切换 Vault 请在插件面板操作。仅测试 / 自动化场景可设置环境变量 `OAK_ALLOW_TOOL_OVERRIDES=1` 开启。
- **面板 HTTP 接口**：拒绝跨站请求与 Origin 不一致的请求，写操作必须 `POST` + `application/json`，`GET` 只开放只读动作。
- **改名同步双链**：`oak_note_move` 会把其他笔记里指向旧名字的 `[[链接]]`（含别名与 `#小节` 写法）一并改到新名字。
- **通道状态如实显示**：`auto` 模式只会选择 Local REST API 或文件系统；`obsidian-cli` 通道只是文件系统的别名，不再被误报为“经 CLI 写入”。

## 知识管理约定

- `oak card create` 返回 `similarCards`：同领域已有相似卡片时，优先用 `oak_note_update` 补充旧卡，避免重复建卡。
- 卡片 frontmatter 支持 `source`（来源）与 `confidence`（`high` / `medium` / `low`）；修改卡片时自动刷新 `updated`。
- 搜索对中文使用二字切分打分，并默认跳过归档与模板目录。
- 健康度新增「待复审」：已转正（`status: verified`）且超过 180 天未复核（取 `last_reviewed` → `updated` → `created` → 文件修改时间）的卡片会在面板里列出。

---

## 开发与测试

```bash
npm run typecheck
npm test
```

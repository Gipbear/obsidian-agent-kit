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
│   ├── config/                    # Zod 配置 Schema、~ 路径展开与多级配置加载器
│   ├── security/                  # 只读保护区、隐私禁区黑名单、路径越界与密钥泄露硬拦截
│   ├── backends/                  # Local REST API / 官方 Obsidian CLI / 原子文件引擎自动降级
│   ├── core/                      # 5段式人话卡片校验器 + 双链自动发现 + 工作日记增量合并引擎
│   ├── adapters/                  # 多 Agent 技能编译接口（一期实现 dsh，预留 opencode / cursor）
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
- 向 `~/.dsh/skills/` 安装 4 个符合 `dsh` 规范的热更新技能：`dev-note`（开发技术卡）、`work-sop`（职场实战打法卡）、`daily-log`（增量工作日记）、`vault-search`（知识库检索）；
- 以幂等标记块（`<!-- OAK-MANAGED:START/END -->`）更新 `~/.dsh/AGENTS.md` 全局路由规则，**绝不破坏你原有的个人全局规则**；
- 输出适配你本地目录的 `dsh --profile cli --add-dir ...` 启动命令，复制进 `~/.bashrc` 或 `~/.zshrc` 即可在任意代码仓库无感写入 Obsidian。

---

## 核心 CLI 命令速查

| 命令 | 作用说明 |
| :--- | :--- |
| `oak init --vault <path>` | 初始化全局或项目级 `config.yaml`，创建知识库目录与 `WorkOS.base` |
| `oak doctor [--json]` | 检查配置文件、Obsidian 连接通道（REST / CLI / 文件系统）、安全边界与 Agent 同步状态 |
| `oak sync --agent dsh` | 将配置与确定性操作命令编译同步至 `~/.dsh/skills/*` 与 `~/.dsh/AGENTS.md` |
| `oak adapters` | 查看当前已支持（`dsh`）与二期预留（`opencode`、`cursor`）的适配器状态 |
| `oak card create --domain dev\|work --stdin` | 校验 5 段式标题、拦截官腔黑话与泄露密钥、自动发现库内 `[[双链]]` 并写入卡片 |
| `oak daily append ...` | 按 4 大固定板块增量追加今日工作日记，支持 `--done` 自动勾选待办与 `--highlight` 述职标记 |
| `oak search "<关键词>" [--domain dev\|work]` | 在跳过 `Private`/`Finance` 等禁区的前提下检索库内卡片与日记 |

---

## 开发与测试

```bash
npm run typecheck
npm test
```

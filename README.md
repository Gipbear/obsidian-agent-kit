# Obsidian 核心能力、AI 深度融合与插件生态全景调研报告

> **调研时间基准**：2026 年 12 月（对应 Obsidian `v1.15.x` 周期）  
> **调研团队分工**：由 4 个专项调研组并行完成——核心功能与架构演进组、AI 原生工作流架构组、非 AI 效率插件评测组、AI 专属插件与 MCP 工具链横评组。

---

## 核心结论速览（Executive Summary）

1. **为什么选择 Obsidian？——“File over App（文件高于应用）”在 AI 时代的巨大红利**  
   不同于将数据锁在私有云端 JSON 与限流 API 里的富文本笔记，Obsidian 的知识库（Vault）本质上就是**操作系统的普通本地文件夹**，不仅笔记是纯文本 `.md`，连无限白板（`.canvas`）与 2025 年推出的原生数据库 **Obsidian Bases（`.base`）** 也全部采用纯文本开放标准，且自 **2025 年 2 月起个人与商业办公场景完全免费**。
2. **先用足 2025–2026 原生新内核，少装过时老插件**  
   随着原生 `Properties`、`Obsidian Bases`（内置表格、卡片、列表及 `v1.14` 看板视图）、内置浏览器 `Web Viewer`、官方 `Obsidian Web Clipper` 以及终端 `Obsidian CLI`（`v1.12`）的成熟，曾经必装的 `Obsidian Projects`、`DB Folder`、`Settings Search`、`Extract URL` 等插件已被官方吸收或归档退役。
3. **Obsidian × AI 的范式跃迁：从“侧边栏聊天框”进化为“Vault as Codebase”**  
   2025–2026 年最高效的玩法不再是复制粘贴问 ChatGPT，而是把 Vault 当作代码库：通过根目录 `AGENTS.md` + 官方 [`obsidianmd/obsidian-skills`](https://github.com/obsidianmd/obsidian-skills)，让 **Cursor / Claude Code / Claudian** 在受控权限下读取 `[[WikiLinks]]` 双链图谱，完成跨百篇笔记综述、存量元数据治理、苏格拉底式追问与个人文风创作。
4. **两条不可逾越的安全铁律**  
   - **防 AI 垃圾污染（Anti-Slop）**：严禁把大量未经消化的 AI 生成长文直接混入永久笔记主区（否则会摧毁全局搜索权重与关系图谱），坚持“AI 写入隔离沙盒（`40_AI_Drafts/`）+ 强制 `ai_assisted: true` 属性 + 运行前 `git commit`”。
   - **防隐私裸奔**：`.cursorignore` 等忽略规则只是上下文过滤器而非系统级沙盒，财务密码、核心密钥与私密心理日记必须物理隔离在独立加密库中，或全链路走本地 `Ollama` + 本地 Embedding。

---

## 仓库目录结构与专题报告导航

| 路径 | 内容说明 |
| :--- | :--- |
| [`docs/01-obsidian-core-features.md`](./docs/01-obsidian-core-features.md) | **专题一：Obsidian 核心功能体系与最新演进**（底层哲学、双链与图谱、Properties 与 Bases 数据库边界、Canvas、PDF 坐标级深层引用、CLI/Headless、多端同步方案对比与原生痛点） |
| [`docs/02-ai-integration-workflows.md`](./docs/02-ai-integration-workflows.md) | **专题二：Obsidian 结合 AI 最大化效能实战指南**（四大主流架构对比、输入→连接→内化→产出全生命周期工作流、Karpathy LLM Wiki 实践、防污染与四层隐私防御体系） |
| [`docs/03-essential-plugins-guide.md`](./docs/03-essential-plugins-guide.md) | **专题三：非 AI 必装基础效率插件全景指南**（老插件退役避坑盘点、Bases vs Dataview vs Tasks 深度边界辨析、6 大场景精选插件与新手三阶段渐进装机路线图） |
| [`docs/04-ai-plugins-and-mcp-comparison.md`](./docs/04-ai-plugins-and-mcp-comparison.md) | **专题四：AI 专属插件与 MCP 连接工具深度横评**（Claudian、Copilot v4、Smart Connections、YOLO / Smart Composer、Khoj、Web Clipper Interpreter、Local REST API MCP 多维对比与三类人群配装方案） |
| [`starter-vault/`](./starter-vault/) | **开箱即用 AI 工作操作系统脚手架**：内含 `dsh-setup/`（**DeepSeek Harness 三大全局人话 Skill：`dev-note` 技术卡、`work-sop` 职场打法卡、`daily-log` 增量工作日记**）、`templates/` 对应纯模板、`WorkOS.base` 四合一原生数据库视图（含述职高光台账）及防冲突 `.gitignore` |

---

## 快速使用脚手架（Starter Vault & DeepSeek Harness 接入）

### 1. 在 DeepSeek Harness (`dsh`) 中一键挂载三大全局「说人话」Skills

将 `dsh-setup/skills/*` 安装到 `~/.dsh/skills/` 后，无论你在哪个代码仓库或日常目录下启动 `dsh`，它都会按需自动匹配对应模板（平时零额外 Token 消耗）：

```bash
mkdir -p ~/.dsh/skills
cp -r starter-vault/dsh-setup/skills/* ~/.dsh/skills/
# 将全局路由规则写入 ~/.dsh/AGENTS.md（请先将其中的 ~/ObsidianVault 改为你本机真实路径）
cat starter-vault/dsh-setup/AGENTS.global.md >> ~/.dsh/AGENTS.md
```

启动 `dsh` 时放行 Obsidian 草稿箱与日记目录的写入权限（建议配入 `~/.bashrc` 或 `~/.zshrc`）：

```bash
alias dshw='dsh --profile cli --add-dir ~/ObsidianVault/40_AI_Drafts --add-dir ~/ObsidianVault/50_Daily'
```

### 2. 初始化 Obsidian Vault 本地防护与原生数据库视图

```bash
mkdir -p /path/to/your-vault/{10_Sources,20_Permanent,30_Projects,40_AI_Drafts,50_Daily,90_Archive}
cp starter-vault/AGENTS.md /path/to/your-vault/
cp starter-vault/.gitignore /path/to/your-vault/
cp starter-vault/WorkOS.base /path/to/your-vault/
cd /path/to/your-vault && git init && git add -A && git commit -m "chore: baseline snapshot before AI integration"
```

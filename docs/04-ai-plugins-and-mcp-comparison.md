# 专题四：2026 Obsidian AI 插件与 MCP 工具链深度横评

截至 2026 年底，Obsidian AI 生态已分化出清晰的赛道：**驻场 CLI Agent 深度共创**、**类 Cursor `@` 上下文 Diff 改写**、**零配置本地语义雷达**、**多模态剪藏入库**以及**外部 MCP / 官方 CLI 桥接**。同时部分早期热门项目出现了停更分化或云服务关停，选型时需格外留意维护状态。

---

## 一、 2026 生态三大关键预警（避坑必读）

1. **Smart Composer 原版进入低频维护期，且慎用非官方 OAuth**：原版 `Smart Composer` 停留在 2026 年 1 月 `v1.2.9` 且作者声明暂停活跃开发；同时切勿使用第三方工具的订阅账号 OAuth 直连功能（2026 年初已有封号案例，请坚持使用正规 API Key 或本地模型）。新装用户推荐选择其持续日更的中文友好进化分支 **`YOLO`**。
2. **Khoj 官方托管云已于 2026 年 4 月关停**：目前 `Khoj` 仅支持通过 Docker Compose 或 Python 在本地/自有服务器**自托管运行**，适合有大量 PDF 异构文献且具备 16GB+ 内存与容器部署能力的硬核用户。
3. **严禁多个插件同时开启全库向量（Embedding）索引**：同时开启两个以上全库向量引擎会导致磁盘翻倍占用与冷启动发热卡顿，务必只指定唯一一款插件（如 `Smart Connections` 或 `Copilot Miyo`）负责语义索引。

---

## 二、 主流 AI 插件与连接工具多维对比总表

| 插件 / 工具名称 | 核心定位 | 全库检索 / RAG 机制 | 模型支持范围 | 费用与隐私模式 | 2026 维护状态与门槛 | 最推荐适用人群 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Claudian** (`16.2k Stars`) | 嵌入式 CLI Coding Agent 协作台 | 依托 Agent 原生全库 `grep`/`glob` 与跨会话共享项目记忆，定位极准 | 本地 `Claude Code`、`Codex`、`OpenCode`、`DeepSeek Harness` | MIT 开源免费；直接复用已有订阅或 API | **极活跃**；需本地预装 CLI Agent（中门槛） | 已订 Claude / ChatGPT 会员、追求词级行内 Diff 改稿与整库重构的写作者/开发者 |
| **Copilot for Obsidian v4** (`8.1k Stars`) | 全能旗舰：多 Agent 宿主 + Vault QA + 行内 Quick Ask | 内置免费 **Miyo** 本地语义引擎（含离线 PDF/EPUB 解析与目录权限控制） | 自有 CLI Agent + 全主流云 API + 本地 Ollama + 官方托管算力 | 核心自带 Key/订阅**免费**；托管模型与多 Agent 会诊需 Plus（~$9.33/月起） | **极活跃**；图形界面开箱即用（低门槛） | 从零配置新手到多模型进阶玩家的全能稳妥之选 |
| **Smart Connections** (`5.6k Stars`) | 被动语义关联雷达（实时浮现相关旧笔记块） | **内置本地轻量 Embedding 模型**，零配置离线向量化（v3 环境提速 33%） | Core 版内置本地嵌入模型（聊天已拆分至独立 Smart Chat Pro） | **Core 核心关联推荐完全免费且数据不出本机**（Pro 订阅较贵不必买） | **活跃**；装上即用零配置（零门槛） | 卡片盒实践者、拥有数千篇笔记希望写作时自动碰撞历史灵感的所有用户 |
| **YOLO** (`1.4k Stars`) | Smart Composer 活跃进化版（`@` 选资料 + 行内 Diff + 浮窗续写） | 本地向量语义检索 + `@` 精准挂载笔记/目录/图片/网页 | OpenAI / Claude / Gemini / DeepSeek / Qwen + 本地 Ollama & LM Studio | MIT 开源免费 + BYOK / 本地零成本 | **极活跃**（原生中文化极佳，低门槛） | 偏爱类 Cursor `@` 交互、使用多厂商 API Key 或本地模型的中文创作者 |
| **Agent Client** (`2.5k Stars`) | 基于开放 ACP 协议的多 Agent 统一前端 | ACP 原生检索 + 自动展开被提及笔记的 `[[双链]]` 供深读 | Claude Code / Gemini CLI / Codex 等 11 种 ACP Agent | Apache-2.0 开源免费 | **活跃**；需配置本地 CLI（中高门槛） | 跨多个 CLI Agent 对比、喜欢悬浮窗或笔记内嵌会话的极客 |
| **Smart Second Brain** (`1.4k Stars`) | 本地优先混合搜索 + 交互式主题图谱 + 问答 | 本地混合检索与主题聚类可视化 | Ollama 本地优先，兼容主流云 API | MIT 纯开源免费，无任何付费墙 | **活跃**（低-中门槛） | 注重数据主权与主题聚类图谱的离线派用户 |
| **Copilot Auto Completion Plus / Inscribe** | 光标处半透明灰字实时续写（接替已停更的原版 `Companion`） | 聚焦当前光标前后文（FIM）与局部语境，毫秒级响应 | DeepSeek / Groq / Claude / OpenAI / 本地 Ollama | 开源免费 + BYOK / 本地零费用 | **活跃**（低门槛） | 沉浸式长文写作者，喜欢停顿时按 `Tab` 顺畅接续句子或公式 |
| **Local GPT** (`678 Stars`) | 极简选中文本快捷指令（润色/翻译/摘要） | 自动附带当前笔记双链内容作为局部上下文，不建重型索引 | 深度亲和本地 **Ollama** 及兼容 API | MIT 开源免费 | **活跃**（零未决 Issue，极低门槛） | 讨厌复杂聊天框、只想选中段落一键离线改写/翻译的极简主义者 |
| **Text Generator** (`2.0k Stars`) | Handlebars 模板化批量生成与链式工作流 | 无内置向量库；按模板精确注入反链与 Frontmatter | 全主流云 API + 本地接口 | MIT 开源免费 + BYOK | **成熟维护期**；模板语法门槛较高 | 需要按严格固定格式批量制卡或生成标准化报告的效率控 |
| **Obsidian Web Clipper + Interpreter** (`5.8k Stars`) | 官方浏览器网页净化剪藏 + AI 字段提取 | 专职入库清洗：用自然语言变量抽取摘要与结构化属性写入 YAML | OpenAI / Claude / Gemini / DeepSeek + **本地 Ollama** | 官方 MIT 开源免费 + BYOK / 本地零费用 | **官方高频迭代**（极低门槛） | 所有阅读剪藏者（彻底替代已停更的 `Extract URL`） |
| **`Local REST API` 内置 MCP + `obsidian-skills`** (`56k Stars`) | 外部 AI IDE（Cursor / Claude Desktop）双向连接器 | 支持按标题/块引用外科手术式 Patch、JsonLogic 查询及官方 CLI 操作 | 取决于外部宿主客户端 | 全部 MIT 开源免费 | **2026 官方与社区主流标准**（中门槛） | 在外部 Cursor 或终端统筹代码与个人知识库的开发者 |

---

## 三、 三类典型人群“黄金配装方案”（零冲突精选）

### 方案一：零代码 / 稳健省心派（5 分钟图形化配齐，兼顾手机端）
- **主力问答与全局语义搜索**：`Copilot for Obsidian`（填入一个高性价比 API Key 如 DeepSeek / Gemini Flash 开启内置免费 **Miyo** 本地语义索引，或直接订 Plus 免配 Key）。
- **后台被动灵感关联**：`Smart Connections（免费 Core 版）`（保持默认本地模型不填 Key，挂在侧边栏或手机端笔记底部自动浮现相关旧笔记；关闭 Copilot 重复关联推荐）。
- **外部信息收集**：浏览器安装官方 `Obsidian Web Clipper`（开启 Interpreter 自动生成摘要属性）+ 按需装 `Whisper` 语音速记。

### 方案二：重度写作者与开发者（类 Cursor 丝滑共创 + 跨库记忆联动）
- **驻场 Agent 行内 Diff 改写（二选一）**：
  - 已有 Claude Pro/Max 或 ChatGPT Plus 订阅：**`Claudian`** + 官方 **`obsidian-skills`** + 开启 Obsidian `v1.12+` 原生 **CLI**（直接白嫖现有订阅享受单词级 Diff 改稿）。
  - 主用多模型 API Key（DeepSeek + Claude + Gemini）：**`YOLO`**（`@` 精准圈选参考卡片并一键 Apply Diff）。
- **沉浸行内灰字续写**：`Copilot Auto Completion Plus`（接 Groq 或 DeepSeek 低延迟接口，按 `Tab` 补全）。
- **外部 Cursor 双向记忆桥接**：安装 `Local REST API` 开启内置 `https://127.0.0.1:27124/mcp/` 端点挂载至 Cursor，写业务代码时随时检索历史笔记并精准回写排障复盘而不破坏双链。
- **安全底座**：必配 `Obsidian Git` 定时自动快照。

### 方案三：绝对隐私 / 100% 离线本地派（全链路数据不出本机网卡）
- **本地模型引擎**：本机运行 `Ollama` 或 `LM Studio`（推荐 16GB–32GB+ 内存，运行 `Qwen3` / `Llama` / `Gemma` 及 `bge-m3` 本地向量模型）。
- **离线语义关联与问答**：`Smart Connections（Core 版）` 或无付费墙的 `Smart Second Brain`。
- **离线润色与改稿**：轻量选中文本用 `Local GPT`；需要 `@` 多文档 Diff 改写用 `YOLO`（接口全部指向 `http://127.0.0.1:11434`）。
- **离线多模态录入**：官方 `Obsidian Web Clipper`（Interpreter 直连本地 Ollama）+ 本地 `faster-whisper-server` 对接 `Whisper` 插件。

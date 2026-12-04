import type { ObsidianKitConfig } from "../config/schema.js";
import type { CanonicalSkillSpec } from "./types.js";

function renderStdinPipeExample(
  cliWithCfg: string,
  subcommand: string,
  markdownTemplate: string,
  platform: NodeJS.Platform
): string {
  if (platform === "win32") {
    const fileSubcmd = subcommand.replace("--stdin", '--file "$tmpCard" --delete-file');
    return [
      "（Windows PowerShell 推荐通过 UTF-8 临时文件传入，彻底规避 PowerShell 5.1 管道编码乱码与内嵌代码转义冲突）：",
      "```powershell",
      '$tmpCard = Join-Path $env:TEMP "oak-card-draft.md"',
      "[System.IO.File]::WriteAllText($tmpCard, @'",
      markdownTemplate,
      "'@, [System.Text.UTF8Encoding]::new($false))",
      `${cliWithCfg} ${fileSubcmd}`,
      "```",
      "*（注：若卡片正文代码示例中恰好包含顶格的 `'@`，也可先用内置 `write` 工具把草稿写到临时文件，再执行上方最后一行 `oak ... --file` 命令）*",
    ].join("\n");
  }

  return [
    "```bash",
    `cat <<'__OAK_CARD_EOF__' | ${cliWithCfg} ${subcommand}`,
    markdownTemplate,
    "__OAK_CARD_EOF__",
    "```",
  ].join("\n");
}

export function buildCanonicalSkills(
  config: ObsidianKitConfig,
  oakCmd: string,
  configPath: string,
  platform: NodeJS.Platform = process.platform
): CanonicalSkillSpec[] {
  const cliWithCfg = `${oakCmd} --config "${configPath}"`;
  const bannedList = config.notes.forbiddenPhrases.map((w) => `「${w}」`).join("");
  const cont = platform === "win32" ? "`" : "\\";
  const shellLang = platform === "win32" ? "powershell" : "bash";

  const devCardMarkdown = `---
kind: troubleshooting
stack:
  - Python
tags:
  - bugfix
tldr: 一句话人话结论（不超过45字）
---

# [现象/动作 + 核心技术点]

> [!abstract] 一句话人话结论
> 遇到 **【具体症状或需求】** 时，别 **【踩坑做法】**，直接 **【正确做法】**；因为 **【一句大白话本质原因】**。

## 1. 什么时候会用到 / 撞见它？

- **触发场景**：（1-2句话说明写什么功能、什么环境下遇到）
- **典型症状 / 报错**：（保留原始英文报错关键词或肉眼可见异常）

## 2. 直接抄的解法（最小可用代码）

（给出 \`[反例 - 踩坑写法]\` 与 \`[正例 - 推荐写法]\` 最小代码或命令对比）

## 3. 为什么会这样？（大白话底层逻辑）

1. **直觉误区**：我们原本以为……
2. **底层真相**：实际上底层是这么干的……（说白了就是……，最多3-4步因果链）

## 4. 边界与踩坑红线

- **适用前提**：（版本、环境或配置前提；未验证写“待实测确认”）
- **什么时候别这么干**：（副作用或不适用场景）

## 5. 关联卡片

- [[核心技术概念]]`;

  const devNoteSkill: CanonicalSkillSpec = {
    name: "dev-note",
    description:
      "将代码排障踩坑、技术实现方案或底层机制通过 oak 工具沉淀为结构固定、只说工程师人话的 Obsidian 技术卡片。",
    whenToUse:
      "用户在开发或排障后希望把定位的 Bug、代码技巧或底层原理写成 .md 技术卡片存入 Obsidian 时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 开发技术「说人话」卡片沉淀技能

你必须使用 \`obsidian-agent-kit\` 的确定性工具落盘，严禁手动猜测目录或自由发挥章节标题。
> **优先通道**：若当前会话工具列表中已注册 \`oak_card_create\` / \`oak_vault_search\` 工具（例如在安装 DSH 插件或连接远程 Ubuntu 时），**直接调用原生工具**落盘本地 Obsidian，无需执行终端命令。

## 一、 标准执行步骤

1. **先查重（可选）**：优先调用 \`oak_vault_search\`，或在本地终端运行：
   \`\`\`${shellLang}
   ${cliWithCfg} search "关键词" --domain dev --json
   \`\`\`
2. **提炼并脱敏**：从当前会话提取真实报错、改前 vs 改后核心代码（剥离业务私有函数名与真实密钥，浓缩为 15 行内最小通用示例）以及底层机制。
3. **确定性校验并落盘**（自动校验 5 段式标题、拦截禁用官腔与泄露密钥、自动补全库内 \`[[双链]]\`）：
   - **方式 A（推荐，若 \`oak_card_create\` 工具可用）**：直接传入 \`domain: "dev"\` 与结构化字段（或 \`rawMarkdown\`）。
   - **方式 B（本地终端 CLI）**：
${renderStdinPipeExample(cliWithCfg, "card create --domain dev --stdin", devCardMarkdown, platform)}
   *（注：\`kind\` 仅限 \`troubleshooting\` / \`pattern\` / \`mechanism\` 三选一）*

## 二、 文风硬约束（针对 DeepSeek-V4.1-Flash）

- **严禁增删或改名 \`## 1.\` 至 \`## 5.\` 标题**（否则 \`oak\` 会直接报错拦截）。
- **禁用词黑名单**：全文禁止出现 ${bannedList}。
- **人话校准**：不说“状态引用未能响应式同步导致脏读”，直说“\`useEffect\` 漏写依赖项，定时器里拿到的永远是第一帧的旧值 \`0\`”。`,
  };

  const workSopMarkdown = `---
kind: sop
tags:
  - work-sop
tldr: 一句话实战口诀（45字以内，写具体动作而非口号）
---

# [具体局面 + 动作招式，例如：需求评审防口径反复横跳的三步确认法]

> [!abstract] 一句话实战口诀
> 碰到 **【什么具体工作局面】** 时，千万别 **【本能踩坑做法】**，直接 **【最管用的核心动作】**。

## 1. 适用局面（什么时候掏出这招？）

- **典型场景**：（开什么会、推进什么事、面对谁的时候遇到）
- **危险信号**：（对方说出什么话或出现什么苗头，说明马上要踩坑）

## 2. 实操打法（照着抄的步骤 / 现成话术清单）

1. **第一步**：……
2. **第二步**：……
3. **现成话术 / 检查项（可直接复制发出）**：
   > 「……」

## 3. 为什么这招管用？（点破本质）

- **以前为什么翻车**：（直白点破信息差、责任模糊或人性惰性在哪）
- **这招解决了什么**：（1-2句话讲清为什么这样改就能推得动）

## 4. 翻车红线（什么时候别硬套？）

- （例外情况说明，如线上紧急止血先救火再补单）

## 5. 关联卡片

- [[相关流程或项目]]`;

  const workSopSkill: CanonicalSkillSpec = {
    name: "work-sop",
    description:
      "将日常工作经验、跨部门沟通套路、需求评审防坑、项目复盘或效率技巧通过 oak 工具沉淀为去官腔的 Obsidian 实战打法卡（SOP）。",
    whenToUse:
      "用户希望沉淀非纯代码类的工作方法、沟通话术、推进流程、故障复盘或办公技巧时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 日常工作经验与实战技巧（SOP）沉淀技能

拒绝周报官腔与“加强沟通、提高重视”等正确的废话，产出一张**下次遇到同类局面 10 秒就能照着抄作业**的实战卡片，并通过 \`oak\` 落盘。

## 一、 确定性校验并落盘

- **方式 A（推荐，若 \`oak_card_create\` 原生工具可用）**：直接调用 \`oak_card_create\`，传入 \`domain: "work"\` 与对应字段（即使当前连接在远程 Ubuntu 也能直接写入本机 Obsidian）。
- **方式 B（本地终端 CLI）**：

${renderStdinPipeExample(cliWithCfg, "card create --domain work --stdin", workSopMarkdown, platform)}
*（注：\`kind\` 仅限 \`sop\` / \`communication\` / \`retro\` / \`efficiency\` 四选一）*

## 二、 反周报黑话禁令

- 严禁出现 ${bannedList} 及「提升协同意识」「加强前期沟通」。
- 凡是想写“加强沟通”的地方，必须改写成**具体发什么清单、找谁确认、设什么截止时间**。`,
  };

  const dailyLogSkill: CanonicalSkillSpec = {
    name: "daily-log",
    description:
      "通过 oak 工具增量记录或更新每日工作日记（Daily Work Journal），自动合并今日进展、勾选已完成待办、记录防扯皮备忘并标记述职高光。",
    whenToUse:
      "用户说“记一下今天日报/日记”、“今天干了xxx”、“下班总结一下”或补充明日待办与会议拍板结论时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 每日工作日记（增量合并模式）

严禁手动用通用 \`write\` 覆盖当日日记！必须调用 \`oak_daily_append\` 原生工具或 \`oak daily append\` 命令，它会自动读取当天已有的 \`YYYY-MM-DD.md\`，在 4 个固定板块内去重追加并勾选已完成事项，100% 保护早些时候记下的内容。

## 一、 调用方式

- **方式 A（推荐，若 \`oak_daily_append\` 原生工具可用）**：直接传入 \`focus\`、\`progress\`、\`doneMatches\`、\`todos\`、\`insights\`、\`memos\`、\`highlight\`。
- **方式 B（本地终端 CLI，每个列表型参数均可重复传入多次）**：

\`\`\`${shellLang}
${cliWithCfg} daily append ${cont}
  --focus "今日核心主线（25字以内）" ${cont}
  --progress "[模块名] 具体完成结果与量化数字（禁写‘积极参与、深入排查’等虚词）" ${cont}
  --done "已完成待办的匹配关键词（自动将早上的 [ ] 勾选为 [x]）" ${cont}
  --todo "找谁 / 干什么 / 期望截止时间（明早打开直接干）" ${cont}
  --insight "今日踩坑或新技巧速记 -> 建议拆卡：[[建议卡片标题]]" ${cont}
  --memo "[会议/沟通留痕] 谁拍板了什么决定或口头排期"
\`\`\`

- **述职高光标记**：若当天有明确的性能量化提升、重大线上止血或核心里程碑交付，额外加上 \`--highlight\` 参数（自动汇入 Obsidian \`WorkOS.base\` 的年度述职高光台账）。
- **补记历史日期**：如需补记昨天或指定日期，加上 \`--date YYYY-MM-DD\`。

## 二、 拆卡联动建议

执行完毕后，若 \`insights\` 中包含值得长期复用的技术坑或工作打法，可在回复末尾简短提醒用户：「如需将其中某条经验拆分为独立知识卡片，直接告诉我就行。」`,
  };

  const vaultSearchSkill: CanonicalSkillSpec = {
    name: "vault-search",
    description:
      "在本地 Obsidian 知识库中按关键词快速检索历史技术排障卡片、工作 SOP 与工作日记（自动遵守隐私黑名单过滤）。",
    whenToUse:
      "遇到似曾相识的 Bug、查找以前沉淀过的配置/流程打法、或需要核对过往工作日记决策时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# Obsidian 知识库检索技能

当需要调取用户过往沉淀的开发排障经验、工作 SOP 或历史工作日记时：

- **优先方式**：若 \`oak_vault_search\` 原生工具可用（支持带 \`readTopHit: true\` 直接返回最佳命中卡片全文），直接调用该工具。
- **本地终端 CLI**：

\`\`\`${shellLang}
# 全库检索（跳过 Private / Finance 等隐私黑名单目录）
${cliWithCfg} search "关键词1 关键词2" --limit 8 --json

# 仅检索开发技术卡片
${cliWithCfg} search "关键词" --domain dev --json

# 仅检索日常工作经验 SOP
${cliWithCfg} search "关键词" --domain work --json
\`\`\`

拿到 \`relPosixPath\` 后，如需查看任意单篇笔记的完整正文，优先调用 \`oak_note_read\`（或运行 \`${cliWithCfg} note read "<relPosixPath>"\`）；如需列出某个子目录的笔记清单，可调用 \`oak_note_list\`（或运行 \`${cliWithCfg} note list --dir "40_AI_Drafts"\`）。`,
  };

  const obsidianInitSkill: CanonicalSkillSpec = {
    name: "obsidian-init",
    description:
      "自动探测本机已安装的 Obsidian 知识库（obsidian.json），完成首次初始化或切换 Vault，并自动对齐 Obsidian 日记、模板与 Bases 核心插件配置。",
    whenToUse:
      "用户首次安装/运行本套件、询问如何配置 Obsidian、想要初始化新知识库或切换绑定另一个 Vault 时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# Obsidian 零配置初始化与核心插件对齐技能

当用户首次使用、希望检查或重新对齐 Obsidian 配置、或切换目标 Vault 时执行以下步骤：

## 一、 执行步骤

1. **优先调用原生 \`oak_init\` 工具**（若不可用则运行终端命令 \`${oakCmd} init\`）：
   - 不传 \`vaultPath\` 时，\`oak_init\` 会自动读取系统 \`Obsidian/obsidian.json\`，识别当前打开或唯一存在的 Vault；
   - 若本机存在多个 Vault 且无法自动唯一确定，工具会返回 \`discoveredVaults\` 列表，此时向用户展示候选路径并询问要绑定哪一个，再传入 \`vaultPath\` 重新调用 \`oak_init\`。
2. **自动完成的初始化内容**：
   - 生成或复用 \`~/.config/obsidian-agent-kit/config.yaml\`；
   - 创建 9 个标准目录（\`00_Inbox\` ~ \`99_Templates\`）、\`WorkOS.base\`（Obsidian 原生四视图总控台）、3 套卡片/日记模板、\`.gitignore\` 与 \`AGENTS.md\`；
   - 无损对齐 Vault 内 \`.obsidian/\` 核心插件配置：开启 \`daily-notes\` / \`templates\` / \`bases\` / \`properties\`，将今日日记目录指向 \`${config.vault.dirs.dailyLogs}\`（绑定 \`${config.vault.dirs.templates}/daily-work-log\` 模板），将模板目录指向 \`${config.vault.dirs.templates}\`，并开启重命名自动更新双链（\`alwaysUpdateLinks: true\`）。

\`\`\`${shellLang}
# 自动探测本机 Obsidian 已注册的 Vault 并初始化
${oakCmd} init

# 或显式指定路径（新建或绑定指定 Vault）
${oakCmd} init --vault "~/Documents/Obsidian Vault"
\`\`\``,
  };

  return [obsidianInitSkill, devNoteSkill, workSopSkill, dailyLogSkill, vaultSearchSkill];
}

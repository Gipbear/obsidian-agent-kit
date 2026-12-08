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
  const bannedList = [
    ...config.notes.forbiddenPhrases,
    ...(config.notes.defensiveHistoryPhrases ?? []),
  ]
    .map((w) => `「${w}」`)
    .join("");
  const cont = platform === "win32" ? "`" : "\\";
  const shellLang = platform === "win32" ? "powershell" : "bash";

  const devCardMarkdown = `---
domain: dev
kind: troubleshooting
stack:
  - Python
tags:
  - bugfix
tldr: 一句话结论（45 字以内）
---

# [现象或动作 + 核心技术点]

## 一句话结论

什么场景下，该怎么做，原因是什么。

## 适用场景

- **场景**：（1-2 句话说明在做什么功能、什么环境下遇到）
- **症状 / 报错**：（保留原始英文报错关键词或可见的异常现象）

## 做法 / 要点

（给出不推荐与推荐写法的最小代码或命令对比，再用 1-3 句话讲清原理）

## 边界与坑

- **适用前提**：（版本、环境或配置前提）
- **不适用的情况**：（副作用或不适用场景）

## 来源与验证

- 来源：（会话日期 / 官方文档 / 报错日志）
- 验证：（跑过什么命令、看到什么结果；未验证写“待验证”）

## 相关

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
3. **确定性校验并落盘**（自动校验 6 个固定标题、拦截禁用官腔与泄露密钥、自动补全库内 \`[[双链]]\`）：
   - **方式 A（推荐，若 \`oak_card_create\` 工具可用）**：直接传入 \`domain: "dev"\` 与结构化字段（或 \`rawMarkdown\`）。
   - **方式 B（本地终端 CLI）**：
${renderStdinPipeExample(cliWithCfg, "card create --domain dev --stdin", devCardMarkdown, platform)}
   *（注：\`kind\` 仅限 \`troubleshooting\` / \`pattern\` / \`mechanism\` 三选一）*

## 二、 文风硬约束（针对 DeepSeek-V4.1-Flash）

- **严禁增删或改名这 6 个标题**：「一句话结论 / 适用场景 / 做法 / 要点 / 边界与坑 / 来源与验证 / 相关」（否则 \`oak\` 会直接报错拦截）。
- **来源与验证必须如实写**：没跑过的写“待验证”，严禁编造验证结果。
- **终态直述铁律（严禁带入试错历史包袱与防御性描述）**：
  - **只写最终敲定落地的方案本身**：如果在当天会话里本来先试了方案一、聊着觉得不对改成了方案二，或者当场修掉了初版漏洞，**笔记里一字不提被推翻的方案一细节**，直接把方案二当作定稿写清楚。
  - **禁止伪造“迭代演进”叙事**：严禁因为一开始没想好、中途换了写法，就在文档里反复写「相比之前的方案一」「在上一版基础上改进为」「注意这里已不再使用…」「为防止再次出现此前的…」等防御性补丁口吻。
  - **客观选型对比替代过程流水账**：若被弃做法确实是典型易踩误区，最多以静态客观的「方案对比 / 为什么不用 X」说明两者的适用边界，绝不按对话先后顺序记流水账。
- **禁用词黑名单**：全文禁止出现 ${bannedList}。
- **人话校准**：不说“状态引用未能响应式同步导致脏读”，直说“\`useEffect\` 漏写依赖项，定时器里拿到的永远是第一帧的旧值 \`0\`”。`,
  };

  const workSopMarkdown = `---
domain: work
kind: sop
tags:
  - work-sop
tldr: 一句话结论（45 字以内，写具体动作而非口号）
---

# [具体局面 + 做法，例如：需求评审时用三步确认避免口径反复]

## 一句话结论

遇到什么局面，该怎么做，别怎么做。

## 适用场景

- **场景**：（开什么会、推进什么事、面对谁时遇到）
- **出现这些信号时用**：（对方说出什么话或出现什么苗头）

## 做法 / 要点

1. 第一步：……
2. 第二步：……
3. 可直接使用的话术 / 检查项：
   > 「……」

原因：（1-2 句话讲清为什么这样做就能推得动）

## 边界与坑

- （例外情况说明，如线上紧急止血先救火再补单）

## 来源与验证

- 来源：（哪次会议 / 哪个项目 / 谁的反馈）
- 验证：（用过几次、效果如何；未验证写“待验证”）

## 相关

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

## 二、 反周报黑话与反防御性流水账禁令

- 严禁出现 ${bannedList} 及「提升协同意识」「加强前期沟通」。
- **只写定稿打法，不带讨论摇摆过程**：不要写“起初我们打算怎么沟通、后来改成了…”，直接给出最终验证有效的步骤与现成话术；若需提醒反面做法，直接放进「边界与坑」客观直述。
- 凡是想写“加强沟通”的地方，必须改写成**具体发什么清单、找谁确认、设什么截止时间**。`,
  };

  const dailyLogSkill: CanonicalSkillSpec = {
    name: "daily-log",
    description:
      "通过 oak 工具增量记录或更新每日工作日记（Daily Work Journal），自动合并今日进展、勾选已完成待办、记录决策与备忘并标记述职高光。",
    whenToUse:
      "用户说“记一下今天日报/日记”、“今天干了xxx”、“下班总结一下”或补充明日待办与会议决策结论时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 每日工作日记（增量合并模式）

严禁手动用通用 \`write\` 覆盖当日日记！必须调用 \`oak_daily_append\` 原生工具或 \`oak daily append\` 命令，它会自动读取当天已有的 \`YYYY-MM-DD.md\`，在固定板块（今日目标 / 今日待办 / 今日进展 / 踩坑与转向 / 决策与备忘）内去重追加并勾选已完成事项，100% 保护早些时候记下的内容。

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
  --memo "[会议/沟通留痕] 谁决定了什么，或口头约定的排期"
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
   - 创建 9 个标准目录（\`00_Inbox\` ~ \`99_Templates\`）、\`WorkOS.base\`（Obsidian 原生四视图总控台）、4 套模板（知识卡片、技术文档、知识文档、工作日记）、\`.gitignore\` 与 \`AGENTS.md\`；
   - 无损对齐 Vault 内 \`.obsidian/\` 核心插件配置：开启 \`daily-notes\` / \`templates\` / \`bases\` / \`properties\`，将今日日记目录指向 \`${config.vault.dirs.dailyLogs}\`（绑定 \`${config.vault.dirs.templates}/daily-work-log\` 模板），将模板目录指向 \`${config.vault.dirs.templates}\`，并开启重命名自动更新双链（\`alwaysUpdateLinks: true\`）。

\`\`\`${shellLang}
# 自动探测本机 Obsidian 已注册的 Vault 并初始化
${oakCmd} init

# 或显式指定路径（新建或绑定指定 Vault）
${oakCmd} init --vault "~/Documents/Obsidian Vault"
\`\`\``,
  };

  const nightlyReviewSkill: CanonicalSkillSpec = {
    name: "nightly-review",
    description:
      "每日凌晨跨工作区汇总昨日 DSH 会话进展，处理文章批注与已回复决策，提炼知识卡片、待拍板问题与长期编写规范，并生成今日晨间日记。",
    whenToUse:
      "用户希望设置/调整每日凌晨自动总结会话的定时任务，或触发[OAK-NIGHTLY-REVIEW]跨会话复盘、沉淀卡片、汇总待拍板问题与今日待办时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 每日凌晨跨会话自动复盘、知识沉淀与晨间工作台接力技能

本技能支持 **「配置凌晨定时任务」** 与 **「执行跨会话复盘落盘」** 两种模式。

---

## 模式 A：当用户要求开启或修改「每日凌晨定时总结」任务时

直接调用 DSH 内置的 \`schedule_create\`（若已存在同类任务则先 \`schedule_list\` 查看并用 \`schedule_edit\` 更新），推荐参数如下：

- \`title\`: \`"每日工作会话复盘与今日待办生成"\`
- \`target\`: \`"new"\`（每次凌晨运行独立新建干净会话，避免历史上下文累积膨胀）
- \`rrule\`: \`"DTSTART;TZID=Asia/Shanghai:20261205T033000\\nRRULE:FREQ=DAILY"\`（若用户指定了其他时间如 02:00 / 04:00，按用户指定钟点调整 \`T033000\`）
- \`prompt\`:
  \`\`\`text
  [OAK-NIGHTLY-REVIEW] 请加载 skill "nightly-review" 执行每日凌晨复盘：读取长期编写规范、处理用户已回复的决策与待改文章批注，调用 oak_sessions_digest 汇总昨日全部会话，沉淀知识卡片、待用户拍板的问题及新发现的写作习惯，收尾昨日工作日记并预生成今日晨间日记（严守终态直述原则）。
  \`\`\`

> 说明：若夜间电脑休眠或 DSH 关闭，早上打开 DSH 桌面端时宿主会自动补跑最近错过的一次任务。

---

## 模式 B：执行复盘（凌晨定时触发或用户手动执行 \`/nightly-review\`）

### 第 0 步：先对齐规范并消化用户在工作台留下的反馈
1. 调用 \`oak_conventions\`（\`action: "list"\`）读取用户已确认生效的 \`activeItems\`，后续所有日记与卡片**必须逐条遵守**（同时查看 \`candidateItems\` 避免重复提议相同候选规范）。
2. 调用 \`oak_feedback\`（\`action: "list", status: "pending"\`）：若存在用户提交的待处理文章修改建议，逐条读取目标笔记（\`oak_note_read\`），按建议修改后落盘（可写目录直接 \`oak_note_write\`/\`oak_note_update\`；只读保护目录另存到 \`40_AI_Drafts/\`）。若 \`promoteToSpec === true\`，将该具体意见**抽象提炼为一条脱离单篇上下文的通用写作规则**（绝不照搬带段落号/具体名词的批注原话，也不把单篇事实纠错过度泛化），调用 \`oak_conventions\`（\`action: "add"\`，附上 \`reason\` 说明提炼自哪条批注）存入「候选规范」待用户早上确认，最后调用 \`oak_feedback\`（\`action: "mark_applied"\`）标记完成。
3. 调用 \`oak_questions\`（\`action: "list", status: "unhandled_resolved"\`）：若用户已在工作台回复拍板了问题，将拍板结论同步到关联文档或今日待办/备忘中，并调用 \`oak_questions\`（\`action: "mark_handled"\`）标记已落地。

### 第 1 步：拉取跨工作区会话摘要
调用 \`oak_sessions_digest\`（凌晨运行时不传 \`date\` 默认自动汇总昨天 \`04:00\` 至今天 \`04:00\` 窗口内的本机 + 远程 \`dsh-remote\` 全部活跃会话；若用户在白天手动说“复盘今天”，则传当天 \`date\`）。
- 若 \`activeSessionsCount === 0\`（昨天无任何实质对话）：在完成第 0 步的批注/决策消化后直接简短回复“昨日无活跃研发会话，跳过自动日记写入”即可结束。

### 第 2 步：沉淀知识卡片、候选写作规范与待决策问题
1. **沉淀知识卡片**：若昨日会话真正定位解决了有复用价值的 Bug、技术机制或工作打法，先 \`oak_vault_search\` 查重，再调用 \`oak_card_create\` 按 6 节固定模板与已生效《文档编写规范》落盘。
2. **提炼候选写作规范**：若用户在昨日会话中对文档语气、排版、结构或措辞多次提出通用性纠正，将其提炼为简洁可执行的通用规则，调用 \`oak_conventions\`（\`action: "add"\`，传入 \`reason\` 说明依据）生成「候选规范」，供用户早上在面板一键确认启用。
3. **汇总待用户决策的问题**：若昨日会话遗留了需要用户早上拍板的方案分叉、阈值取舍或待确认口径，调用 \`oak_questions\`（\`action: "add"\`）写入待决策台账（写清 \`question\`、简短 \`context\` 和 \`relatedPath\`），让用户早上打开工作台第一眼就能直接回复。

### 第 3 步：收尾更新【昨天】的工作日记（\`date = digest.targetDate\`）
调用 \`oak_daily_append\`（传入 \`date: digest.targetDate\`）：
- \`focus\`: 25 字以内概括昨日核心主线；
- \`progress\`: **只写昨日最终跑通、敲定或交付的实打实结果**（按 \`[项目/模块] 结果事实\` 提炼）；
- \`doneMatches\`: 若昨日会话完成了早间日记里列出的待办，传入匹配词自动将 \`[ ]\` 勾选为 \`[x]\`；
- \`insights\`: 若昨日会话经历过有参考价值的排障定位或**方案转向**，**仅在此板块用一句话客观简记取舍原因**，绝不在推进项或正式文档里反复啰嗦；
- \`highlight\`: 若昨日有显著性能优化量化成果或里程碑突破，设为 \`true\`。

### 第 4 步：预生成【今天】的晨间工作台日记（\`date = digest.todayDate\`）
调用 \`oak_daily_append\`（传入 \`date: digest.todayDate\`），方便用户早上打开工作台或 Obsidian 直接查看、手改：
- \`yesterdayDate\`: \`digest.targetDate\`
- \`yesterdaySummary\`: 3~5 条极简总结，浓缩昨天干成了什么（自动渲染为顶部 \`> [!summary] 昨日完成速览\` 折叠块并双链到昨日日记）；
- \`todos\`: 汇总昨天各会话未闭环的遗留项（\`[昨日遗留] ...\`）以及顺理成章今天接着要验证/推进的下一步（\`[今日顺延] ...\`），保持精炼可执行。

### 第 5 步：写作红线（必守）
- **严禁防御性描述与试错流水账**：同日会话里一开始没想好、中途换掉的初版草稿或当场修掉的小错，不要当作大事总结，更禁止出现「相比之前的方案」「在此前基础上改进」「为防止再次出现…」等防御性废话。`,
  };

  const docReviewSkill: CanonicalSkillSpec = {
    name: "doc-review",
    description:
      "处理用户在工作台提交的文章修改建议（格式/语气/内容）、已回复的待决策问题，并将通用偏好提炼进长期《文档编写规范》。",
    whenToUse:
      "用户在工作台点击“让 DSH 改稿 / 落地已回复决策”，或在对话中要求按批注修改某篇 Obsidian 笔记、沉淀写作习惯时调用。",
    userInvocable: true,
    disableModelInvocation: false,
    bodyMarkdown: `# 文章审阅改稿、问题决策落地与写作规范沉淀技能

当收到 \`[OAK-DISPATCH]\` 任务或用户要求处理文章批注/决策时，按以下步骤确定性执行：

1. **先读长期规范**：调用 \`oak_conventions\`（\`action: "list"\`）获取全部已确认生效的 \`activeItems\`。
2. **处理待改文章批注**（若存在待处理项或指定了 \`feedbackId\`）：
   - 调用 \`oak_feedback\`（\`action: "list", status: "pending"\`）查看批注详情；
   - 调用 \`oak_note_read\` 精读 \`targetPath\` 原文；
   - 严格按照用户的 \`comment\`（修改建议）与已生效《文档编写规范》改写全文：
     - 若目标位于可写目录（如 \`40_AI_Drafts/\`、\`30_Projects/\`、\`50_Daily/\`、\`00_Inbox/\`），调用 \`oak_note_write\`（\`overwrite: true\`）或 \`oak_note_update\` 直接更新原文件；若为知识卡片，确保保留 6 个固定二级标题；
     - 若目标位于只读保护目录（如 \`10_Sources/\`、\`20_Permanent/\`），不要强行覆盖，将修订稿写入 \`40_AI_Drafts/\` 并在 \`resolution\` 中注明新路径；
   - **提炼通用候选规范（禁止原样复制批注原话）**：若该条批注标记了 \`promoteToSpec: true\`，请理解用户修改意图背后的通用偏好，将其抽象提炼为一句**脱离当前文章具体段落号/业务细节、适用于后续同类文档的通用规则**（切勿把仅适用于单篇文档的事实纠错或临时字数删减强行过度泛化），调用 \`oak_conventions\`（\`action: "add"\`，填写 \`category\`、通用 \`rule\`、\`source: "feedback:<id>"\` 以及 \`reason\` 说明提炼依据），存入候选区等待用户点击「确认启用」；
   - 调用 \`oak_feedback\`（\`action: "mark_applied"\`）标记该条建议已处理，并附上简短 \`resolution\` 说明改了什么。
3. **落地已回复的待决策问题**（若存在 \`unhandled_resolved\` 问题）：
   - 调用 \`oak_questions\`（\`action: "list", status: "unhandled_resolved"\`）；
   - 根据用户的 \`reply\` 拍板结论：若关联了具体文档（\`relatedPath\`），更新对应文档中的待定项或方案结论；同时调用 \`oak_daily_append\` 将关键决策记入今日日记「决策与备忘」（如产生具体执行动作则记入「今日待办」）；
   - 调用 \`oak_questions\`（\`action: "mark_handled"\`）标记该决策已闭环落地。`,
  };

  return [
    obsidianInitSkill,
    devNoteSkill,
    workSopSkill,
    dailyLogSkill,
    nightlyReviewSkill,
    docReviewSkill,
    vaultSearchSkill,
  ];
}
